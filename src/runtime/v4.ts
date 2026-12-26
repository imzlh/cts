import { UnifiedCompiler } from '../compile/unified';
import { EngineModuleDriver } from '../graph/native-driver';
import { ModuleGraph } from '../graph';
import { InlineSourceLoader } from '../load/inline';
import { sourceLocationUrl } from '../load/location';
import {
    PayloadKind,
} from '../model/module';
import type {
    ModuleHostOptions,
    ModuleRequire,
    SourceLoader,
    SourceLocation,
    SourceResolveOptions,
    SourceSnapshot,
    TransformInput,
} from '../load/providers';
import type { NativeModuleDriver } from '../model/native';
import type { Transformer } from '../source/transform';
import type { ImportScanner } from '../import-scanner';
import type { ArtifactCache } from '../source/artifact';
import { ModuleOperation } from '../types';
import { err, ErrorKind, setErrorCode } from '../errors';
import {
    dirname,
    schemeId,
    toHostPath,
} from '../utils';

const engine = import.meta.use('engine');
const crypto = import.meta.use('crypto');

export interface V4RuntimeOptions extends ModuleHostOptions {
    readonly loader: SourceLoader;
    readonly nativeModules?: boolean;
    readonly driver?: NativeModuleDriver;
    readonly transformer?: Transformer;
    readonly importScanner?: ImportScanner;
    readonly conditions?: readonly string[];
    readonly artifactCache?: ArtifactCache;
    readonly transformKey?: string;
    readonly hiddenNamespaceExports?: (location: SourceLocation) => readonly string[];
    readonly initializeImportMeta?: (location: SourceLocation, meta: Record<string, unknown>, require: ModuleRequire) => void;
}

type LocationRef = SourceLocation | string;

export interface InlineSourceOptions {
    readonly lang?: string;
    readonly payloadKind?: PayloadKind;
    readonly localPath?: string;
    readonly moduleId?: string;
    readonly sourceUrl?: string;
}

class LocationLoader implements SourceLoader {
    constructor(
        private readonly inner: SourceLoader,
        private readonly locations: Map<string, SourceLocation>,
        private readonly owner: V4Runtime,
    ) {}

    get cacheKey(): string | undefined { return this.inner.cacheKey; }

    resolve(specifier: string, parent: string, options?: SourceResolveOptions): SourceLocation {
        this.owner.assertOpen();
        return this.remember(this.inner.resolve(specifier, parent, this.parentOptions(parent, options)));
    }

    async resolveAsync(specifier: string, parent: string, options?: SourceResolveOptions): Promise<SourceLocation> {
        this.owner.assertOpen();
        return this.remember(await this.inner.resolveAsync(specifier, parent, this.parentOptions(parent, options)));
    }

    loadSync(location: SourceLocation): SourceSnapshot {
        this.remember(location);
        const snapshot = this.inner.loadSync(location);
        this.owner.assertOpen();
        return snapshot;
    }

    async load(location: SourceLocation): Promise<SourceSnapshot> {
        this.remember(location);
        const snapshot = await this.inner.load(location);
        this.owner.assertOpen();
        return snapshot;
    }

    transform(input: TransformInput, location: SourceLocation): TransformInput {
        this.remember(location);
        const transformed = this.inner.transform(input, location);
        this.owner.assertOpen();
        return transformed;
    }

    private parentOptions(parent: string, options?: SourceResolveOptions): SourceResolveOptions | undefined {
        const explicitLocation = options?.parentLocation;
        const location = explicitLocation?.specPath === parent ? explicitLocation : this.locations.get(parent);
        if (location === undefined) return options;
        const parentURL = options?.parentURL ?? sourceLocationUrl(location);
        return {
            ...options,
            parentURL,
            parentLocation: parentURL === sourceLocationUrl(location) ? location : undefined,
        };
    }

    private remember(location: SourceLocation): SourceLocation {
        this.owner.assertOpen();
        assertSupported(location);
        const existing = this.locations.get(location.specPath);
        if (existing && this.owner.graph.get(location.specPath)) return existing;
        const frozen = Object.isFrozen(location) ? location : Object.freeze({ ...location });
        this.locations.set(frozen.specPath, frozen);
        return frozen;
    }
}

function assertSupported(location: SourceLocation): void {
    if (!Number.isInteger(location.payloadKind) ||
        location.payloadKind < PayloadKind.JavaScript || location.payloadKind > PayloadKind.Bytes) {
        throw new TypeError(`Unknown CTS v4 payload kind for '${location.specPath}'`);
    }
}

export class V4Runtime {
    readonly loader: SourceLoader;
    readonly inline: InlineSourceLoader;
    readonly graph: ModuleGraph;
    readonly compiler: UnifiedCompiler;

    private readonly locations = new Map<string, SourceLocation>();
    private readonly inlineModuleIds = new Map<string, string>();
    private readonly inlineModuleNamespace = crypto.randomUUID();
    private inlineModuleSequence = 0;
    private readonly conditions: readonly string[];
    private readonly nativeModules: boolean;
    private entryRef: string | undefined;
    private linkedObserver: ((location: SourceLocation) => void) | undefined;
    private hookDisposer: (() => boolean) | undefined;
    private closed = false;

    constructor(options: V4RuntimeOptions) {
        this.conditions = Object.freeze([...(options.conditions ?? [])]);
        this.nativeModules = options.nativeModules !== false;
        this.inline = new InlineSourceLoader(options.loader);
        this.loader = new LocationLoader(this.inline, this.locations, this);
        this.graph = new ModuleGraph(options.driver ?? new EngineModuleDriver());
        this.compiler = new UnifiedCompiler({
            loader: this.loader,
            graph: this.graph,
            transformer: options.transformer,
            importScanner: options.importScanner,
            conditions: options.conditions,
            moduleId: location => this.inlineModuleIds.has(location.specPath)
                ? this.inlineModuleIds.get(location.specPath)
                : options.moduleId?.(location),
            createRequire: options.createRequire,
            artifactCache: options.artifactCache,
            transformKey: options.transformKey,
            hiddenNamespaceExports: options.hiddenNamespaceExports,
            assertActive: () => this.assertOpen(),
            initializeMeta: (location, meta, require) => {
                this.initializeMeta(location, meta);
                options.initializeImportMeta?.(location, meta, require);
            },
            onLinked: locations => {
                for (const location of locations) this.locations.set(location.specPath, location);
                for (const location of locations) {
                    try { this.linkedObserver?.(location); } catch {}
                }
            },
        });
    }

    get entry(): string | undefined {
        return this.entryRef;
    }

    resolve(specifier: string, parent: string, options?: SourceResolveOptions): SourceLocation {
        this.assertOpen();
        return this.loader.resolve(specifier, parent, this.resolveOptions(options));
    }

    async resolveAsync(specifier: string, parent: string, options?: SourceResolveOptions): Promise<SourceLocation> {
        this.assertOpen();
        return this.loader.resolveAsync(specifier, parent, this.resolveOptions(options));
    }

    load(location: LocationRef): CModuleEngine.Module {
        const resolved = this.location(location);
        assertSupported(resolved);
        return this.compiler.load(resolved);
    }

    async evaluate(location: LocationRef): Promise<Record<string, unknown>> {
        const resolved = this.location(location);
        assertSupported(resolved);
        return this.compiler.evaluate(resolved);
    }

    async evaluateEntry(specifier: string, parent: string, options?: SourceResolveOptions): Promise<Record<string, unknown>> {
        const location = await this.resolveAsync(specifier, parent, options);
        this.setEntry(location);
        return this.evaluate(location);
    }

    async evaluateSource(
        source: string | Uint8Array | ArrayBuffer,
        specifier: string,
        options: InlineSourceOptions = {},
    ): Promise<Record<string, unknown>> {
        return this.evaluateInlineSource(source, specifier, options);
    }

    async evaluateSourceEntry(
        source: string | Uint8Array | ArrayBuffer,
        specifier: string,
        options: InlineSourceOptions = {},
    ): Promise<Record<string, unknown>> {
        return this.evaluateInlineSource(source, specifier, options, true);
    }

    require(specifier: string, parent: string): unknown {
        this.assertOpen();
        const location = this.resolve(specifier, parent, { operation: ModuleOperation.Require });
        assertSupported(location);
        return this.compiler.requireLocation(location);
    }

    requireLocation(location: SourceLocation): unknown {
        this.assertOpen();
        assertSupported(location);
        return this.compiler.requireLocation(this.remember(location));
    }

    getModule(specPath: string) {
        return this.compiler.getModule(specPath);
    }

    requireSource(
        source: string | Uint8Array | ArrayBuffer,
        specifier: string,
        options: InlineSourceOptions = {},
    ): unknown {
        const { location, unregister } = this.registerInlineSource(
            source,
            specifier,
            options,
            options.moduleId !== undefined,
        );
        const hadModuleId = this.inlineModuleIds.has(location.specPath);
        const previousModuleId = this.inlineModuleIds.get(location.specPath);
        if (options.moduleId !== undefined) this.inlineModuleIds.set(location.specPath, options.moduleId);
        try {
            return this.compiler.requireLocation(location);
        } finally {
            unregister();
            if (options.moduleId !== undefined) {
                if (hadModuleId) this.inlineModuleIds.set(location.specPath, previousModuleId!);
                else this.inlineModuleIds.delete(location.specPath);
            }
        }
    }

    async import(specifier: string, parent: string): Promise<Record<string, unknown>> {
        this.assertOpen();
        const location = await this.resolveAsync(specifier, parent, { operation: ModuleOperation.DynamicImport });
        return this.evaluate(location);
    }

    setEntry(location: LocationRef): void {
        const resolved = this.location(location);
        this.entryRef = resolved.specPath;
    }

    private initializeMeta(resolved: SourceLocation, meta: Record<string, unknown>): void {
        const url = sourceLocationUrl(resolved);
        const localPath = resolved.localPath ?? resolved.specPath;
        meta.url = url;
        meta.filename = toHostPath(localPath);
        meta.dirname = toHostPath(dirname(localPath));
        meta.main = resolved.specPath === this.entryRef;
        if (this.nativeModules) {
            meta.use = import.meta.use;
            meta.register = import.meta.register;
            meta.module = import.meta.module;
        }
        if (resolved.lang !== undefined && meta.lang === undefined) meta.lang = resolved.lang;
        const self = resolved.specPath;
        meta.resolve = (specifier: string, parent?: string, attributes?: Record<string, string>) => {
            const child = this.resolve(specifier, parent ?? self, {
                attributes,
                operation: ModuleOperation.StaticImport,
            });
            return sourceLocationUrl(child);
        };
    }

    location(ref: LocationRef): SourceLocation {
        this.assertOpen();
        if (typeof ref !== 'string') return this.remember(ref);
        const location = this.locations.get(ref);
        if (!location) {
            throw new Error(`CTS v4 module location is not registered: ${ref}`);
        }
        return location;
    }

    dispose(): void {
        if (this.closed) return;
        this.closed = true;
        this.linkedObserver = undefined;
        const disposeHooks = this.hookDisposer;
        this.hookDisposer = undefined;
        disposeHooks?.();
    }

    attachHooks(dispose: () => boolean): void {
        this.assertOpen();
        this.hookDisposer = dispose;
    }

    detachHooks(dispose: () => boolean): boolean {
        if (this.hookDisposer === dispose) this.hookDisposer = undefined;
        return dispose();
    }

    observeLinked(observer: (location: SourceLocation) => void): () => void {
        this.assertOpen();
        this.linkedObserver = observer;
        return () => {
            if (this.linkedObserver === observer) this.linkedObserver = undefined;
        };
    }

    assertOpen(): void {
        if (!this.closed) return;
        const error = err(ErrorKind.Generic, 'CTS v4 runtime is disposed');
        setErrorCode(error, 'ERR_CTS_RUNTIME_DISPOSED');
        throw error;
    }

    private resolveOptions(options?: SourceResolveOptions): SourceResolveOptions {
        return {
            ...options,
            conditions: [...this.conditions, ...(options?.conditions ?? [])],
        };
    }

    private evaluateInlineSource(
        source: string | Uint8Array | ArrayBuffer,
        specifier: string,
        options: InlineSourceOptions,
        entry = false,
    ): Promise<Record<string, unknown>> {
        const { location, unregister } = this.registerInlineSource(source, specifier, options);
        try {
            if (entry) this.entryRef = location.specPath;
            const preparation = this.compiler.loadAsync(location);
            const evaluation = preparation.then(() => this.evaluate(location));
            engine.runOutsideEvaluation(() => Promise.allSettled([preparation, evaluation]).then(unregister));
            return evaluation;
        } catch (error) {
            unregister();
            throw error;
        }
    }

    private inlineLocation(
        specifier: string,
        options: InlineSourceOptions,
        uniqueModuleCompile: boolean,
    ): SourceLocation {
        const localPath = options.localPath ?? specifier;
        return {
            specPath: uniqueModuleCompile
                ? 'cno:module-compile:' + this.inlineModuleNamespace + ':' + ++this.inlineModuleSequence
                : specifier,
            localPath,
            payloadKind: options.payloadKind ?? PayloadKind.JavaScript,
            ...(uniqueModuleCompile ? { url: options.sourceUrl ?? sourceLocationUrl({
                specPath: specifier,
                localPath,
                payloadKind: options.payloadKind ?? PayloadKind.JavaScript,
            }) } : {}),
            ...(options.lang === undefined ? {} : { lang: options.lang }),
        };
    }

    private registerInlineSource(
        source: string | Uint8Array | ArrayBuffer,
        specifier: string,
        options: InlineSourceOptions,
        uniqueModuleCompile = false,
    ): { location: SourceLocation; unregister: () => void } {
        this.assertOpen();
        const location = this.inlineLocation(specifier, options, uniqueModuleCompile);
        assertSupported(location);
        const unregister = this.inline.register(location, source);
        try {
            return { location: this.remember(location), unregister };
        } catch (error) {
            unregister();
            throw error;
        }
    }

    private remember(location: SourceLocation): SourceLocation {
        this.assertOpen();
        assertSupported(location);
        const existing = this.locations.get(location.specPath);
        if (existing && this.graph.get(location.specPath)) return existing;
        const frozen = Object.isFrozen(location) ? location : Object.freeze({ ...location });
        this.locations.set(frozen.specPath, frozen);
        return frozen;
    }
}

export function createV4Runtime(options: V4RuntimeOptions): V4Runtime {
    return new V4Runtime(options);
}
