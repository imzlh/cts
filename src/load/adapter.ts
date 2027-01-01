import { MODULE_CONDITIONS_ATTRIBUTE, ModuleOperation, moduleRef, moduleViewRef, type FileKind, type ModuleInfo } from '../types';
import { PayloadKind, sameAttributes } from '../model/module';
import { ModuleResolver } from '../resolve/index';
import { readBytes } from '../utils/io';
import { getMemoryFile } from '../utils/memfs';
import { canonicalizePath, fileUrlToPath, isAbsolute, schemeId, toFileUrl } from '../utils/path';
import { URL } from '../utils/url';
import { LoaderExtensions, sourceRequest } from '../extensions/registry';
import { sourceLocationUrl as locationUrl } from './location';
import {
    hasModuleLoadHooks,
    hasModuleResolveHooks,
    runModuleLoadHooks,
    runModuleResolveHooks,
    type ModuleLoadContext,
    type ModuleResolveContext,
    type ModuleResolveResult,
} from '../module-hooks';
import {
    SourceCacheMode,
    type SourceLoader,
    type SourceLocation,
    type SourceRequest,
    type SourceResolveOptions,
    type SourceSnapshot,
    type TransformInput,
} from './providers';

const asyncfs = import.meta.use('asyncfs');
const crypto = import.meta.use('crypto');
const engine = import.meta.use('engine');
const RESOLVER_SCHEMES = new Set(['http', 'https', 'npm', 'jsr', 'node', 'data', 'blob', 'pack', 'ctsview', 'bun']);

interface SavedLoadContext {
    readonly conditions: readonly string[];
    readonly importAttributes: Readonly<Record<string, string>>;
}

function urlSuffix(url: string): string {
    const query = url.indexOf('?');
    const hash = url.indexOf('#');
    const start = query === -1 ? hash : hash === -1 ? query : Math.min(query, hash);
    return start === -1 ? '' : url.slice(start);
}

function payloadKind(fileKind: FileKind): PayloadKind {
    switch (fileKind) {
        case 'source': return PayloadKind.JavaScript;
        case 'json': return PayloadKind.Json;
        case 'wasm': return PayloadKind.Wasm;
        case 'text': return PayloadKind.Text;
        default: return PayloadKind.Bytes;
    }
}

function fileKind(kind: PayloadKind): FileKind {
    switch (kind) {
        case PayloadKind.JavaScript: return 'source';
        case PayloadKind.Json: return 'json';
        case PayloadKind.Wasm: return 'wasm';
        case PayloadKind.Text: return 'text';
        default: return 'binary';
    }
}

function digest(source: string | Uint8Array | ArrayBuffer): string {
    const bytes = typeof source === 'string'
        ? engine.encodeString(source)
        : source instanceof Uint8Array ? source : new Uint8Array(source);
    return crypto.hexEncode(crypto.sha256(bytes));
}

function requestAttributes(request: SourceRequest): Record<string, unknown> {
    return {
        ...request.attributes,
        operation: request.operation,
        ...(request.occurrence === undefined ? {} : { occurrence: request.occurrence }),
        [MODULE_CONDITIONS_ATTRIBUTE]: [...request.conditions],
    };
}

function requestConditions(options: SourceResolveOptions | undefined, extensions: LoaderExtensions): readonly string[] {
    const conditions = new Set(options?.conditions ?? []);
    for (const condition of extensions.activeConditions) conditions.add(condition);
    return [...conditions];
}

function requestOf(
    specifier: string,
    parent: string,
    options: SourceResolveOptions | undefined,
    resolver: ModuleResolver,
    extensions: LoaderExtensions,
): SourceRequest {
    const operation = options?.operation ?? ModuleOperation.StaticImport;
    const attributes = {
        ...(options?.attributes ?? {}),
        operation,
        [MODULE_CONDITIONS_ATTRIBUTE]: requestConditions(options, extensions),
    };
    const conditions = resolver.profileForRequest(attributes).conditions;
    return sourceRequest(specifier, parent, operation, options?.attributes ?? {}, conditions, options?.occurrence);
}

function locationOf(info: ModuleInfo): SourceLocation {
    const location: SourceLocation = {
        specPath: info.specPath,
        payloadKind: payloadKind(info.fileKind),
        localPath: info.localPath,
        ...(info.lang === undefined ? {} : { lang: info.lang }),
    };
    const specPath = moduleRef(info);
    return Object.freeze(specPath === location.specPath ? location : {
        ...location, specPath, url: locationUrl(location),
    });
}

function locationFromUrl(url: string): SourceLocation {
    const localPath = schemeId(url) === 'file' ? canonicalizePath(fileUrlToPath(url)) : undefined;
    return Object.freeze({
        specPath: localPath === undefined ? url : toFileUrl(localPath) + urlSuffix(url),
        payloadKind: PayloadKind.JavaScript,
        url,
        ...(localPath === undefined ? {} : { localPath }),
    });
}

function payloadHint(format: string | null | undefined): PayloadKind | undefined {
    switch (format) {
        case 'module':
        case 'commonjs':
        case 'javascript':
        case 'module-typescript':
        case 'commonjs-typescript': return PayloadKind.JavaScript;
        case 'json': return PayloadKind.Json;
        case 'wasm': return PayloadKind.Wasm;
        case 'text': return PayloadKind.Text;
        case 'binary':
        case 'bytes': return PayloadKind.Bytes;
        default: return undefined;
    }
}

function hookFormat(kind: PayloadKind, lang?: string): string {
    switch (kind) {
        case PayloadKind.Json: return 'json';
        case PayloadKind.Wasm: return 'wasm';
        case PayloadKind.Text: return 'text';
        case PayloadKind.Bytes: return 'bytes';
        default: return lang?.toLowerCase() === 'ts' ? 'module-typescript' : 'module';
    }
}

/** Bridges the legacy resolver/file cache to the v4 source-provider contract. */
export class ResolverSourceLoader implements SourceLoader {
    private readonly loadContexts = new WeakMap<SourceLocation, SavedLoadContext>();
    private readonly locations = new Map<string, SourceLocation>();
    private readonly views = new Map<string, SourceLocation>();

    constructor(
        private readonly resolver: ModuleResolver,
        readonly extensions: LoaderExtensions = new LoaderExtensions(),
    ) {}

    get cacheKey(): string | undefined {
        return this.extensions.cacheEpoch === 0 && !hasModuleResolveHooks() && !hasModuleLoadHooks()
            ? 'cts-resolver-v4'
            : undefined;
    }

    resolve(specifier: string, parent: string, options?: SourceResolveOptions): SourceLocation {
        const request = requestOf(specifier, parent, options, this.resolver, this.extensions);
        const parentLocation = this.parentLocation(parent, options);
        return hasModuleResolveHooks() && !this.isPacked(parent)
            ? this.resolveWithHooks(request, false, options?.parentURL, parentLocation, options?.mapDefaultLocation)
            : this.remember(this.resolveBase(request, false, parentLocation, options?.mapDefaultLocation), request);
    }

    resolveForInspection(specifier: string, parent: string, options?: SourceResolveOptions): SourceLocation {
        const request = requestOf(specifier, parent, options, this.resolver, this.extensions);
        const parentLocation = this.parentLocation(parent, options);
        return hasModuleResolveHooks() && !this.isPacked(parent)
            ? this.resolveWithHooks(request, true, options?.parentURL, parentLocation, options?.mapDefaultLocation)
            : this.resolveBase(request, true, parentLocation, options?.mapDefaultLocation);
    }

    resolveFinalTarget(specifier: string, parent: string, options?: SourceResolveOptions): SourceLocation {
        const request = requestOf(specifier, parent, options, this.resolver, this.extensions);
        const parentLocation = this.parentLocation(parent, options);
        if (this.isPacked(parent)) return this.remember(this.resolveBase(request), request);
        const known = this.locations.get(specifier);
        if (known) return this.remember(known, request);
        const scheme = schemeId(specifier);
        const location = scheme === 'file' || isAbsolute(specifier)
            ? locationOf(this.resolver.resolveFileTarget(specifier))
            : scheme !== null && !RESOLVER_SCHEMES.has(scheme) && URL.canParse(specifier)
                ? this.extensions.resolve(this.baseRequest(request), current => locationFromUrl(current.specifier))
                : this.resolveBase(request, false, parentLocation);
        return this.remember(location, request);
    }

    async resolveAsync(specifier: string, parent: string, options?: SourceResolveOptions): Promise<SourceLocation> {
        const request = requestOf(specifier, parent, options, this.resolver, this.extensions);
        const parentLocation = this.parentLocation(parent, options);
        if (hasModuleResolveHooks() && !this.isPacked(parent)) {
            return this.resolveWithHooks(request, false, options?.parentURL, parentLocation, options?.mapDefaultLocation);
        }
        const baseRequest = this.baseRequest(request);
        const location = await this.extensions.resolveAsync(baseRequest, current => this.resolver.resolveAsync(
            current.specifier, current.parent, requestAttributes(current), undefined, parentLocation?.localPath,
        ).then(info => {
            const location = locationOf(info);
            return current.attributes.type === undefined ? options?.mapDefaultLocation?.(location) ?? location : location;
        }));
        return this.remember(location, request);
    }

    private parentLocation(parent: string, options?: SourceResolveOptions): SourceLocation | undefined {
        const explicitLocation = options?.parentLocation;
        const location = explicitLocation?.specPath === parent ? explicitLocation : this.locations.get(parent);
        return location?.specPath === parent &&
            (options?.parentURL === undefined || options.parentURL === locationUrl(location)) ? location : undefined;
    }

    loadSync(location: SourceLocation): SourceSnapshot {
        return hasModuleLoadHooks() && !this.isPacked(location.specPath)
            ? this.loadWithHooks(location) : this.loadBase(location);
    }

    async load(location: SourceLocation): Promise<SourceSnapshot> {
        if (hasModuleLoadHooks() && !this.isPacked(location.specPath)) return this.loadWithHooks(location);
        const sourceLocation = this.views.get(location.specPath) ?? location;
        const snapshot = await this.extensions.load(sourceLocation, () => this.readAsync(sourceLocation));
        return this.snapshotFor(location, snapshot);
    }

    transform(input: TransformInput, location: SourceLocation): TransformInput {
        const sourceLocation = this.views.get(location.specPath) ?? location;
        return this.extensions.transform(input, sourceLocation, current => current);
    }

    private resolveBase(
        request: SourceRequest,
        inspect = false,
        parentLocation?: SourceLocation,
        mapDefaultLocation?: SourceResolveOptions['mapDefaultLocation'],
    ): SourceLocation {
        return this.extensions.resolve(this.baseRequest(request), current => {
            const location = locationOf(inspect
                ? this.resolver.resolveForInspection(
                    current.specifier, current.parent, requestAttributes(current), parentLocation?.localPath,
                )
                : this.resolver.resolve(
                    current.specifier, current.parent, requestAttributes(current), parentLocation?.localPath,
                ));
            return current.attributes.type === undefined ? mapDefaultLocation?.(location) ?? location : location;
        });
    }

    private baseRequest(request: SourceRequest): SourceRequest {
        const parent = this.views.get(request.parent);
        return parent === undefined ? request : sourceRequest(
            request.specifier, parent.specPath, request.operation, request.attributes, request.conditions,
            request.occurrence,
        );
    }

    private isPacked(specPath: string): boolean {
        const location = this.views.get(specPath) ?? this.locations.get(specPath);
        const ref = location?.specPath ?? specPath;
        return ref.startsWith('pack:') || location?.localPath?.startsWith('pack:') === true;
    }

    private resolveWithHooks(
        request: SourceRequest,
        inspect = false,
        publishedParentURL?: string,
        parentLocation?: SourceLocation,
        mapDefaultLocation?: SourceResolveOptions['mapDefaultLocation'],
    ): SourceLocation {
        const resolvedParent = this.locations.get(request.parent) ?? this.views.get(request.parent) ??
            locationOf(this.resolver.getInfo(request.parent));
        const effectiveParentLocation = parentLocation?.specPath === request.parent ? parentLocation : undefined;
        const defaultParentURL = locationUrl(effectiveParentLocation ?? resolvedParent);
        const parentURL = publishedParentURL ?? defaultParentURL;
        const context: ModuleResolveContext = {
            parentURL,
            conditions: [...request.conditions],
            importAttributes: { ...request.attributes },
        };
        const terminals: Array<{ result: ModuleResolveResult; url: string; location: SourceLocation; request: SourceRequest }> = [];
        const result = runModuleResolveHooks(request.specifier, context, (specifier, nextContext) => {
            const attributes = this.resolver.profileForRequest(nextContext.importAttributes ?? request.attributes).attributes;
            const current = sourceRequest(
                specifier,
                nextContext.parentURL === parentURL && parentURL === defaultParentURL
                    ? request.parent : nextContext.parentURL ?? request.parent,
                request.operation,
                attributes,
                nextContext.conditions ?? request.conditions,
                request.occurrence,
            );
            const currentParentLocation = current.parent === request.parent ? parentLocation : undefined;
            const location = this.resolveBase(current, inspect, currentParentLocation, mapDefaultLocation);
            const terminal: ModuleResolveResult = {
                url: locationUrl(location),
                format: hookFormat(location.payloadKind, location.lang),
                shortCircuit: true,
            };
            terminals.push({ result: terminal, url: terminal.url, location, request: current });
            return terminal;
        });
        if (result === null || typeof result !== 'object' || typeof Reflect.get(result, 'then') === 'function' ||
            typeof result.url !== 'string') {
            throw new TypeError('Module resolve hook must return a URL');
        }
        let terminal = terminals.find(entry => entry.result === result && entry.url === result.url);
        if (!terminal) {
            const matching = terminals.filter(entry => entry.url === result.url);
            const first = matching[0];
            if (first) {
                if (!matching.every(entry => entry.location.specPath === first.location.specPath &&
                    entry.location.payloadKind === first.location.payloadKind &&
                    sameAttributes(entry.request.attributes, first.request.attributes) &&
                    entry.request.conditions.length === first.request.conditions.length &&
                    entry.request.conditions.every((condition, index) => condition === first.request.conditions[index]))) {
                    throw new TypeError(`Module resolve hook returned an ambiguous URL: '${result.url}'`);
                }
                terminal = first;
            }
        }
        if (terminal) {
            const location = this.withPayloadHint(terminal.location, result.format, !inspect);
            return inspect ? location : this.remember(location, terminal.request);
        }
        const scheme = schemeId(result.url);
        if (result.shortCircuit === true && scheme !== null && !RESOLVER_SCHEMES.has(scheme) && URL.canParse(result.url)) {
            const location = this.withPayloadHint(locationFromUrl(result.url), result.format, !inspect);
            return inspect ? location : this.remember(location, request);
        }
        const location = this.resolveBase(sourceRequest(
            result.url, request.parent, request.operation, request.attributes, request.conditions,
            request.occurrence,
        ), inspect, undefined, mapDefaultLocation);
        const resolved = this.withPayloadHint(location, result.format, !inspect);
        return inspect ? resolved : this.remember(resolved, request);
    }

    private withPayloadHint(location: SourceLocation, format: string | null | undefined, remember: boolean): SourceLocation {
        const kind = payloadHint(format);
        if (kind === undefined) return location;
        const lang = format === 'module-typescript' || format === 'commonjs-typescript' ? 'ts'
            : kind === PayloadKind.JavaScript && kind !== location.payloadKind ? 'js' : location.lang;
        if (kind === location.payloadKind) {
            return lang === location.lang ? location : Object.freeze({ ...location, lang });
        }
        const specPath = moduleViewRef(location.specPath, fileKind(kind));
        if (remember && !this.views.has(specPath)) this.views.set(specPath, location);
        return Object.freeze({ ...location, specPath, payloadKind: kind, url: locationUrl(location),
            ...(lang === undefined ? {} : { lang }) });
    }

    private remember(location: SourceLocation, request: SourceRequest): SourceLocation {
        const source = this.views.get(location.specPath) ?? location;
        if (source.localPath !== undefined) {
            const info: ModuleInfo = {
                specPath: source.specPath, localPath: source.localPath,
                fileKind: fileKind(source.payloadKind),
                ...(source.lang === undefined ? {} : { lang: source.lang }),
            };
            this.resolver.registerRuntimeModule(info);
            if (location.specPath !== source.specPath) this.resolver.registerRuntimeModule({
                ...info, moduleId: location.specPath, fileKind: fileKind(location.payloadKind),
                ...(location.lang === undefined ? {} : { lang: location.lang }),
            });
        }
        const resolved = Object.freeze({ ...location });
        this.locations.set(resolved.specPath, resolved);
        this.loadContexts.set(resolved, {
            conditions: request.conditions,
            importAttributes: request.attributes,
        });
        return resolved;
    }

    private loadBase(location: SourceLocation, missingSourceUrl?: string): SourceSnapshot {
        const sourceLocation = this.views.get(location.specPath) ?? location;
        const snapshot = this.extensions.loadSync(sourceLocation, () => {
            const scheme = schemeId(sourceLocation.specPath);
            if (missingSourceUrl !== undefined && sourceLocation.localPath === undefined &&
                scheme !== null && !RESOLVER_SCHEMES.has(scheme)) {
                throw new TypeError(`Module load hook must return source for '${missingSourceUrl}'`);
            }
            return this.readSync(sourceLocation);
        });
        return this.snapshotFor(location, snapshot);
    }

    private snapshotFor(location: SourceLocation, snapshot: SourceSnapshot): SourceSnapshot {
        const lang = snapshot.descriptor.lang ?? location.lang;
        return snapshot.descriptor.payloadKind === location.payloadKind && snapshot.descriptor.lang === lang ? snapshot : {
            ...snapshot,
            descriptor: { ...snapshot.descriptor, payloadKind: location.payloadKind,
                ...(lang === undefined ? {} : { lang }) },
        };
    }

    private loadWithHooks(location: SourceLocation): SourceSnapshot {
        const url = locationUrl(location);
        const savedContext = this.loadContexts.get(location);
        const context: ModuleLoadContext = {
            ...(savedContext?.conditions === undefined ? {} : { conditions: [...savedContext.conditions] }),
            ...(savedContext?.importAttributes === undefined ? {} : { importAttributes: { ...savedContext.importAttributes } }),
            format: hookFormat(location.payloadKind, location.lang),
        };
        let terminalSnapshot: SourceSnapshot | undefined;
        const result = runModuleLoadHooks(url, context, (nextUrl, nextContext) => {
            const target = nextUrl === url ? location : this.resolveBase(sourceRequest(
                nextUrl, location.specPath, ModuleOperation.StaticImport,
                this.resolver.profileForRequest(nextContext.importAttributes).attributes,
                nextContext.conditions,
            ));
            const snapshot = nextUrl === url
                ? terminalSnapshot ??= this.loadBase(target, url)
                : this.loadBase(target);
            const format = nextContext.format ?? hookFormat(target.payloadKind, snapshot.descriptor.lang ?? target.lang);
            const kind = payloadHint(format);
            if (kind !== undefined && kind !== target.payloadKind) {
                throw new TypeError(`Module load hook cannot change the resolved payload kind for '${nextUrl}'`);
            }
            return { format, source: snapshot.source, shortCircuit: true };
        });
        if (result === null || typeof result !== 'object' || typeof Reflect.get(result, 'then') === 'function') {
            throw new TypeError(`Module load hook must return source for '${url}'`);
        }
        const kind = payloadHint(result.format);
        if (kind !== undefined && kind !== location.payloadKind) {
            throw new TypeError(`Module load hook cannot change the resolved payload kind for '${url}'`);
        }
        const fallback = result.source === null || result.source === undefined
            ? terminalSnapshot ?? this.loadBase(location, url) : undefined;
        const source = result.source ?? fallback!.source;
        if (!(typeof source === 'string' || source instanceof Uint8Array || source instanceof ArrayBuffer)) {
            throw new TypeError(`Module load hook must return source for '${url}'`);
        }
        const lang = result.format === 'module-typescript' || result.format === 'commonjs-typescript'
            ? 'ts' : fallback?.descriptor.lang ?? terminalSnapshot?.descriptor.lang ?? location.lang;
        return {
            source,
            descriptor: { payloadKind: location.payloadKind, sourceDigest: digest(source),
                ...(lang === undefined ? {} : { lang }) },
            cacheMode: SourceCacheMode.Runtime,
        };
    }

    private readSync(location: SourceLocation): SourceSnapshot {
        const localPath = location.localPath ?? location.specPath;
        const memorySource = localPath.startsWith('pack:')
            ? this.resolver.readPackSource(localPath) : getMemoryFile(localPath);
        const source = memorySource ?? readBytes(localPath);
        return {
            source,
            descriptor: { payloadKind: location.payloadKind, sourceDigest: digest(source) },
            cacheMode: memorySource === undefined ? SourceCacheMode.Persistent : SourceCacheMode.Runtime,
        };
    }

    private async readAsync(location: SourceLocation): Promise<SourceSnapshot> {
        const localPath = location.localPath ?? location.specPath;
        const memorySource = localPath.startsWith('pack:')
            ? this.resolver.readPackSource(localPath) : getMemoryFile(localPath);
        const source = memorySource ?? new Uint8Array(await asyncfs.readFile(localPath));
        return {
            source,
            descriptor: { payloadKind: location.payloadKind, sourceDigest: digest(source) },
            cacheMode: memorySource === undefined ? SourceCacheMode.Persistent : SourceCacheMode.Runtime,
        };
    }
}
