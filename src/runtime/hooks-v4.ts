import { MODULE_CONDITIONS_ATTRIBUTE, ModuleOperation } from '../types';
import type { SourceLocation, SourceResolveOptions } from '../load/providers';
import { sourceLocationUrl } from '../load/location';
import type { V4Runtime } from './v4';
import { err, ErrorKind, isErrorKind, setErrorCode } from '../errors';
import { dirname, errMsg, isAbsolute, isRelative, joinPaths, log, normalizePath, schemeId, toFileUrl } from '../utils';
import { URL } from '../utils/url';

const engine = import.meta.use('engine');

const SUPPORTED_ATTRS = new Set(['type', 'raw', 'text', 'bytes']);
let activeInstall = false;

export interface EngineHookV4Callbacks {
    onInitHook?: (specPath: string, location: SourceLocation) => void;
    onSyntaxError?: (error: SyntaxError) => never;
}

export interface EngineHooksV4 {
    clearLoadedModules(): void;
    dispose(): boolean;
}

const NO_REFERRER_CODE = 'ERR_DYNAMIC_IMPORT_NO_REFERRER';

function unsupportedAttribute(name: string, value: unknown): TypeError {
    const error = new TypeError(`Import attribute "${name}" with value "${String(value)}" is not supported`);
    setErrorCode(error, 'ERR_IMPORT_ATTRIBUTE_UNSUPPORTED');
    return error;
}

function stringAttributes(
    attr: Record<string, unknown> | undefined,
    allowInternal = true,
): Record<string, string> {
    const result: Record<string, string> = Object.create(null);
    for (const [name, value] of Object.entries(attr ?? {})) {
        if (allowInternal && (name === MODULE_CONDITIONS_ATTRIBUTE || name === 'operation')) continue;
        if (!SUPPORTED_ATTRS.has(name)) throw unsupportedAttribute(name, value);
        if (typeof value !== 'string') {
            const error = new TypeError(`Import attribute "${name}" must be a string`);
            setErrorCode(error, 'ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE');
            throw error;
        }
        result[name] = value;
    }
    return result;
}

function operationOf(operation: CModuleEngine.ModuleOperation | undefined): ModuleOperation {
    switch (operation) {
        case engine.ModuleOperation.DynamicImport: return ModuleOperation.DynamicImport;
        case engine.ModuleOperation.Require: return ModuleOperation.Require;
        default: return ModuleOperation.StaticImport;
    }
}

function conditionsOf(attr: Record<string, unknown> | undefined): readonly string[] | undefined {
    const value = attr?.[MODULE_CONDITIONS_ATTRIBUTE];
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
        throw new TypeError(`Import conditions must be an array of strings`);
    }
    return Object.freeze(value.slice() as string[]);
}

function optionsOf(
    attr: Record<string, unknown> | undefined,
    operation: CModuleEngine.ModuleOperation | undefined,
): SourceResolveOptions {
    const options: SourceResolveOptions = {
        operation: operationOf(operation),
        attributes: Object.freeze(stringAttributes(attr)),
    };
    const conditions = conditionsOf(attr);
    return conditions === undefined ? options : { ...options, conditions };
}

function dynamicOptionsOf(attr: Record<string, unknown> | undefined): SourceResolveOptions {
    return {
        operation: ModuleOperation.DynamicImport,
        attributes: Object.freeze(stringAttributes(attr, false)),
    };
}

function importUrlFor(specifier: string, parent: string, runtime: V4Runtime): string | undefined {
    if (specifier.includes('://') || schemeId(specifier) !== null) return specifier;
    if (isRelative(specifier)) {
        let location: SourceLocation | undefined;
        try { location = runtime.location(parent); } catch {}
        if (location !== undefined) parent = sourceLocationUrl(location);
        if (parent.includes('://') || schemeId(parent) !== null) {
            try { return new URL(specifier, parent).toString(); } catch { return undefined; }
        }
        if (!parent) return undefined;
        const query = specifier.indexOf('?');
        const hash = specifier.indexOf('#');
        const suffix = query === -1 ? hash : hash === -1 ? query : Math.min(query, hash);
        const path = suffix === -1 ? specifier : specifier.slice(0, suffix);
        return toFileUrl(normalizePath(joinPaths(dirname(parent), path))) +
            (suffix === -1 ? '' : specifier.slice(suffix));
    }
    if (isAbsolute(specifier) || /^[A-Za-z]:[/\\]/.test(specifier)) return toFileUrl(normalizePath(specifier));
    return undefined;
}

function resolveError(specifier: string, parent: string, cause: unknown, kind: ErrorKind, runtime: V4Runtime): Error {
    if (kind === ErrorKind.PermissionError && cause instanceof Error) return cause;
    const inner = cause instanceof Error ? Reflect.get(cause, 'code') : undefined;
    const specific = typeof inner === 'string' && inner.startsWith('ERR_') ? inner : undefined;
    const isMiss = kind === ErrorKind.ModuleNotFound || kind === ErrorKind.FileNotFound;
    const error = err(kind, `Cannot resolve "${specifier}" from "${parent}": ${errMsg(cause)}`, cause);
    if (specific) setErrorCode(error, specific);
    else if (isMiss) setErrorCode(error, 'ERR_MODULE_NOT_FOUND');
    if (isMiss && !specific) {
        const url = importUrlFor(specifier, parent, runtime);
        if (url !== undefined) Object.defineProperty(error, 'url', {
            value: url, writable: true, enumerable: true, configurable: true,
        });
    }
    return error;
}

/** Install engine hooks backed entirely by one V4Runtime location registry. */
export function installEngineHooksV4(
    runtime: V4Runtime,
    callbacks: EngineHookV4Callbacks = {},
    expectedReplacement = false,
): EngineHooksV4 {
    runtime.assertOpen();
    if (activeInstall && !expectedReplacement) {
        log.warn('runtime', () => 'engine.onModule re-installed — prior runtime hooks replaced');
    }
    activeInstall = true;

    const loadedModules = new Map<string, CModuleEngine.Module>();
    const lease = engine.onModule({
        init: null,

        resolve(specifier, parent, attr, operation) {
            runtime.assertOpen();
            try {
                return runtime.resolve(specifier, parent, optionsOf(attr, operation)).specPath;
            } catch (error) {
                const code = error instanceof Error ? Reflect.get(error, 'code') : undefined;
                if (code === 'ERR_IMPORT_ATTRIBUTE_UNSUPPORTED' ||
                    code === 'ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE' ||
                    code === 'ERR_CTS_RUNTIME_DISPOSED') throw error;
                const kind = error instanceof Error && isErrorKind(error.kind)
                    ? error.kind
                    : ErrorKind.Generic;
                throw resolveError(specifier, parent, error, kind, runtime);
            }
        },

        load(specPath) {
            const location = runtime.location(specPath);
            const cached = loadedModules.get(specPath);
            if (cached) return cached;
            try {
                const module = runtime.load(location);
                loadedModules.set(specPath, module);
                return module;
            } catch (error) {
                if (error instanceof SyntaxError && callbacks.onSyntaxError) callbacks.onSyntaxError(error);
                throw error;
            }
        },

        dynamicImport: async (specifier, parent, attributes) => {
            runtime.assertOpen();
            const referrer = parent ?? runtime.entry;
            if (!referrer || referrer.endsWith('/<entry>')) {
                const error = new Error(`Cannot resolve dynamic import "${specifier}" without a referrer`);
                setErrorCode(error, NO_REFERRER_CODE);
                throw error;
            }
            let location: SourceLocation;
            try {
                location = await runtime.resolveAsync(
                    specifier,
                    referrer,
                    dynamicOptionsOf(attributes),
                );
            } catch (error) {
                const code = error instanceof Error ? Reflect.get(error, 'code') : undefined;
                if (code === 'ERR_IMPORT_ATTRIBUTE_UNSUPPORTED' ||
                    code === 'ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE' ||
                    code === NO_REFERRER_CODE || code === 'ERR_CTS_RUNTIME_DISPOSED') throw error;
                const kind = error instanceof Error && isErrorKind(error.kind)
                    ? error.kind
                    : ErrorKind.Generic;
                throw resolveError(specifier, referrer, error, kind, runtime);
            }
            runtime.assertOpen();
            return runtime.evaluate(location);
        },

        attrchk(attr) {
            runtime.assertOpen();
            stringAttributes(attr);
        },
    });

    const stopObserving = runtime.observeLinked(location => {
        callbacks.onInitHook?.(location.specPath, location);
    });
    const disposeHooks = () => {
        stopObserving();
        loadedModules.clear();
        return lease.dispose();
    };
    runtime.attachHooks(disposeHooks);

    return {
        clearLoadedModules() {
            loadedModules.clear();
        },
        dispose() {
            return runtime.detachHooks(disposeHooks);
        },
    };
}
