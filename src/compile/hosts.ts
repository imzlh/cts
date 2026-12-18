import type { ModuleRecord, ModuleResultCapability } from '../graph/record';
import type { ModuleHostFacade, ModuleHostOptions, ModuleRequire, SourceLocation } from '../load/providers';
import { ModuleRecordState } from '../model/module';
import { dirname, toHostPath } from '../utils/path';
import { parse } from '../../deps/sucrase/src/parser';
import { getIdentifierName } from '../../deps/sucrase/src/util/getLiteralName';
import { TokenType } from '../../deps/sucrase/src/parser/tokenizer/types';

const engine = import.meta.use('engine');

export interface ModuleHosts {
    readonly module: ModuleHostFacade;
    readonly exports: Record<string, unknown>;
    readonly complete: () => void;
}

export function moduleCompletionBindingName(...sources: readonly string[]): string {
    const names = new Set<string>();
    for (const source of sources) {
        try {
            const { tokens } = parse(source, true, true, false);
            for (const token of tokens) {
                if (token.type === TokenType.name) names.add(getIdentifierName(source, token));
            }
        } catch {
            // A failed parse cannot be compiled by the same source pipeline.
        }
    }
    const prefix = '__ctsModuleExportsComplete';
    for (let index = 0; ; index++) {
        const name = `${prefix}${index}`;
        if (!names.has(name)) return name;
    }
}

export function createModuleHosts(
    location: SourceLocation,
    record: ModuleRecord,
    result: ModuleResultCapability,
    rawRequire: (specifier: string) => unknown,
    resolve: (specifier: string) => string,
    exposeInitialExports: boolean,
    options?: ModuleHostOptions,
): ModuleHosts {
    // Resolver paths use CTS's canonical slash spelling. Node's CommonJS
    // metadata is a host-facing API, however, and Windows callers expect the
    // native separator in __filename/__dirname (the same contract as
    // import.meta.filename). Keep protocol identities untouched.
    const localPath = location.localPath ?? location.specPath;
    const filename = toHostPath(localPath);
    const initialExports: Record<string, unknown> = {};
    const publishedNames = new Set<string>();
    const pendingPublications = new Map<string, object>();
    let revision = 0;
    let publishingInitial = true;
    let hasInitialExports = false;
    let hasReplacement = false;
    let currentReplacement: unknown;
    let currentReplacementGetter: (() => unknown) | undefined;
    let finalizing = false;
    let finalized = false;

    const publishProperty = (key: string, descriptor: PropertyDescriptor | undefined, receiver: object): void => {
        if (descriptor?.enumerable !== true) {
            if (publishedNames.delete(key)) result.export(key, undefined);
            return;
        }
        const getter = descriptor.get;
        const published = getter === undefined
            ? result.export(key, descriptor.value)
            : result.exportGetter(key, () => Reflect.apply(getter, receiver, []));
        if (published) publishedNames.add(key);
    };
    const publishInitial = (key: string | symbol): void => {
        if (!publishingInitial) return;
        hasInitialExports = true;
        if (typeof key !== 'string' || key === 'default') return;
        const currentRevision = revision;
        const publication = {};
        pendingPublications.set(key, publication);
        try {
            const descriptor = Reflect.getOwnPropertyDescriptor(initialExports, key);
            if (revision !== currentRevision || pendingPublications.get(key) !== publication) return;
            publishProperty(key, descriptor, exportsObject);
        } finally {
            if (pendingPublications.get(key) === publication) pendingPublications.delete(key);
        }
    };
    const exportsObject = new Proxy(initialExports, {
        defineProperty: (target, key, descriptor) => {
            const changed = Reflect.defineProperty(target, key, descriptor);
            if (changed) publishInitial(key);
            return changed;
        },
        deleteProperty: (target, key) => {
            const changed = Reflect.deleteProperty(target, key);
            if (changed) publishInitial(key);
            return changed;
        },
    });
    currentReplacement = exportsObject;
    result.initialize(exportsObject);
    if (exposeInitialExports) result.export('default', exportsObject);

    function replace(value: unknown, getter?: () => unknown): void {
        const currentRevision = ++revision;
        publishingInitial = value === exportsObject;
        hasReplacement = true;
        currentReplacement = value;
        currentReplacementGetter = getter;
        result.replace(value, getter);
        if (finalizing) return;
        if (getter) {
            result.exportGetter('default', getter);
            for (const key of publishedNames) result.export(key, undefined);
            publishedNames.clear();
            return;
        }
        const namespace = engine.isModuleNamespaceObject(value);
        if (!namespace) result.export('default', value);
        const properties = value !== null && (typeof value === 'object' || typeof value === 'function')
            ? value as Record<string, unknown> : undefined;
        const keys = properties ? Object.keys(properties) : [];
        if (revision !== currentRevision) return;
        const descriptors = namespace ? keys.map(key => [key,
            engine.getModuleNamespaceExportDescriptor(properties!, key),
        ] as const) : undefined;
        if (namespace) result.export('default', value);
        const nextNames = new Set(keys);
        for (const key of publishedNames) {
            if (nextNames.has(key)) continue;
            result.export(key, undefined);
            publishedNames.delete(key);
        }
        if (descriptors) {
            for (const [key, descriptor] of descriptors) {
                if (key !== 'default') publishProperty(key, descriptor, properties!);
            }
            return;
        }
        for (const key of keys) {
            if (key === 'default') continue;
            if (value === exportsObject) {
                publishInitial(key);
            } else {
                const descriptor = Reflect.getOwnPropertyDescriptor(properties!, key);
                if (revision !== currentRevision) return;
                publishProperty(key, descriptor, properties!);
            }
            if (revision !== currentRevision) return;
        }
    }

    const complete = (): void => {
        if (finalizing || finalized) return;
        finalizing = true;
        try {
            const replacement = currentReplacementGetter
                ? currentReplacementGetter()
                : currentReplacement;
            const properties = replacement !== null &&
                (typeof replacement === 'object' || typeof replacement === 'function')
                ? replacement as Record<string, unknown>
                : undefined;
            const namespace = properties !== undefined && engine.isModuleNamespaceObject(replacement);
            const exports = new Map<string, PropertyDescriptor>();
            if (properties) {
                for (const key of Object.keys(properties)) {
                    if (key === 'default') continue;
                    const descriptor = namespace
                        ? engine.getModuleNamespaceExportDescriptor(properties, key)
                        : Reflect.getOwnPropertyDescriptor(properties, key);
                    if (descriptor?.enumerable === true) {
                        if (namespace) {
                            exports.set(key, descriptor);
                        } else {
                            let value: unknown;
                            try {
                                value = Reflect.get(properties, key);
                            } catch {
                                value = undefined;
                            }
                            exports.set(key, { value, enumerable: true });
                        }
                    }
                }
            }

            for (const key of publishedNames) {
                if (exports.has(key)) continue;
                result.export(key, undefined);
                publishedNames.delete(key);
            }
            for (const [key, descriptor] of exports) {
                if (namespace) {
                    publishProperty(key, descriptor, properties!);
                } else if (result.export(key, descriptor.value)) {
                    publishedNames.add(key);
                }
            }
            finalized = true;
        } finally {
            finalizing = false;
        }
    };

    const require = Object.assign(rawRequire, { resolve });
    const module: ModuleHostFacade = new Proxy<ModuleHostFacade>({
        id: options?.moduleId?.(location) ?? location.specPath,
        filename,
        dirname: toHostPath(dirname(localPath)),
        get loaded() { return record.state === ModuleRecordState.Evaluated; },
        get hasExports() { return hasInitialExports; },
        get hasReplacement() { return hasReplacement; },
        require,
        exports: exportsObject,
    }, {
        defineProperty: (target, key, descriptor) => {
            if (!Reflect.defineProperty(target, key, descriptor)) return false;
            if (key !== 'exports') return true;
            if ('value' in descriptor) {
                replace(descriptor.value);
            } else if ('get' in descriptor || 'set' in descriptor) {
                const getter = Reflect.getOwnPropertyDescriptor(target, key)!.get;
                replace(undefined, getter && (() => Reflect.apply(getter, module, [])));
            } else if ('writable' in descriptor && target.exports === undefined) {
                replace(undefined);
            }
            return true;
        },
        deleteProperty: (target, key) => {
            if (!Reflect.deleteProperty(target, key)) return false;
            if (key === 'exports') replace(undefined);
            return true;
        },
    });
    module.require = options?.createRequire ? options.createRequire(location, require, module) : require;
    return {
        module,
        exports: exportsObject,
        complete,
    };
}
