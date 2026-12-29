import { ModuleGraph, type ModuleGraphTransaction } from '../graph';
import { ModuleRecord } from '../graph/record';
import type { ModuleEvaluationResult } from '../model/module';
import {
    ModuleOperation,
    type ImportRequest,
} from '../types';
import {
    PayloadKind,
    type ModuleRequest,
    type ModuleSource,
} from '../model/module';
import type {
    SourceLocation,
    SourceLoader,
    SourceSnapshot,
    ModuleHostOptions,
    ModuleRequire,
} from '../load/providers';
import { SourceCacheMode } from '../load/providers';
import { sourceLocationUrl } from '../load/location';
import { createModuleHosts, type ModuleHosts } from './hosts';
import { prepareWasmPayload } from './wasm-payload';
import { Transformer } from '../source/transform';
import type { SourceMapInput } from '../source/source-map';
import type { ArtifactCache, CompiledArtifact } from '../source/artifact';
import { ImportScanner, type SourceAnalysisHint } from '../import-scanner';
import { analyzeRuntimeExports, DEFAULT_RUNTIME_EXPORT_COMPLETION_BINDING } from '../scan';
import { tryLoadOxc } from '../oxc';

const engine = import.meta.use('engine');
const crypto = import.meta.use('crypto');
const algorithm = import.meta.use('algorithm');
const parseJson = JSON.parse;
const stringifyJson = JSON.stringify;

const HOST_NAMES = Object.freeze([
    'require',
    'module',
    'exports',
    '__filename',
    '__dirname',
]);
const JSON_HOST_NAMES = Object.freeze([...HOST_NAMES, '__cts_parse_json']);

function moduleHostNames(
    payloadKind: PayloadKind,
    bindings?: Readonly<Record<string, unknown>>,
    completionBinding?: string,
): readonly string[] {
    const names = payloadKind === PayloadKind.Json ? JSON_HOST_NAMES : HOST_NAMES;
    return [
        ...names,
        ...(bindings === undefined ? [] : Object.keys(bindings)),
        ...(completionBinding === undefined ? [] : [completionBinding]),
    ];
}

function sourceOccurrence(request: ImportRequest, ordinal: number): number | undefined {
    return request.sourceOccurrence === null ? undefined : request.sourceOccurrence ?? ordinal;
}

export interface UnifiedCompilerOptions extends ModuleHostOptions {
    readonly loader: SourceLoader;
    readonly graph: ModuleGraph;
    readonly transformer?: Transformer;
    readonly importScanner?: ImportScanner;
    readonly conditions?: readonly string[];
    readonly assertActive?: () => void;
    readonly initializeMeta: (location: SourceLocation, meta: Record<string, unknown>, require: ModuleRequire) => void;
    readonly onLinked?: (locations: readonly SourceLocation[]) => void;
    readonly artifactCache?: ArtifactCache;
    readonly transformKey?: string;
    readonly hiddenNamespaceExports?: (location: SourceLocation) => readonly string[];
}

export class UnifiedCompilerError extends Error {
    override readonly name = 'UnifiedCompilerError';

    constructor(readonly code: string, message: string, options?: { cause?: unknown }) {
        super(message, options);
    }
}

interface BuildContext {
    readonly transaction: ModuleGraphTransaction;
    readonly records: Map<string, ModuleRecord>;
    readonly locations: Map<string, SourceLocation>;
    readonly reserved: Set<string>;
    readonly prepared?: ReadonlyMap<string, PrefetchedModule>;
    readonly useArtifacts: boolean;
}

enum BuildStepKind {
    Load = 0,
    Resolve = 1,
}

type BuildStep =
    | { readonly kind: BuildStepKind.Load; readonly location: SourceLocation }
    | {
        readonly kind: BuildStepKind.Resolve;
        readonly parent: SourceLocation;
        readonly request: ImportRequest;
        readonly occurrence?: number;
    };

type BuildResponse = SourceSnapshot | SourceLocation;

interface StageChildStep {
    readonly stageChild: SourceLocation;
}

interface StageFrame {
    readonly steps: Generator<BuildStep | StageChildStep, ModuleRecord, BuildResponse | ModuleRecord | undefined>;
    response: BuildResponse | ModuleRecord | undefined;
}

interface PreparedSource {
    readonly source: string | Uint8Array;
    readonly openExports: boolean;
    readonly completionBinding?: string;
    readonly sourceMap?: SourceMapInput;
    readonly bindings?: Readonly<Record<string, unknown>>;
    readonly requests?: readonly ImportRequest[];
}

interface PrefetchedModule {
    readonly location: SourceLocation;
    readonly snapshot: SourceSnapshot;
    readonly source?: PreparedSource;
    readonly artifact?: CompiledArtifact;
    readonly cacheKey?: string;
    readonly requests: readonly ImportRequest[];
    readonly children: ReadonlyMap<number, SourceLocation>;
}

interface ArtifactFallbackContext {
    readonly prepared: Map<string, PrefetchedModule>;
    readonly parentsByChild: Map<string, Set<string>>;
    currentLocation: string;
}

class ArtifactRestoreError extends Error {}

/**
 * The v4 source compiler. Every JavaScript source is compiled as one native
 * module; `require` and the module result object are lexical host bindings.
 */
export class UnifiedCompiler {
    private readonly transformer: Transformer;
    private readonly importScanner: ImportScanner;
    private readonly conditions: readonly string[];
    private readonly asyncBuilds = new Map<string, Promise<ModuleRecord>>();
    private readonly preparing = new Set<string>();
    private readonly hosts = new WeakMap<ModuleRecord, ModuleHosts['module']>();

    constructor(private readonly options: UnifiedCompilerOptions) {
        const oxc = options.importScanner === undefined || options.transformer === undefined
            ? tryLoadOxc() : null;
        this.transformer = options.transformer ?? new Transformer({ sourceMaps: true });
        if (options.transformer === undefined && oxc) this.transformer.setOxc(oxc);
        this.importScanner = options.importScanner ?? new ImportScanner(oxc);
        this.conditions = Object.freeze([...(options.conditions ?? [])]);
    }

    load(location: SourceLocation): CModuleEngine.Module {
        this.assertActive();
        const record = this.build(location);
        return this.options.graph.module(record);
    }

    loadAsync(location: SourceLocation): Promise<CModuleEngine.Module> {
        this.assertActive();
        return engine.runOutsideEvaluation(() => this.buildAsync(location)
            .then(record => this.options.graph.module(record)));
    }

    prepare(location: SourceLocation, analysis?: SourceAnalysisHint): void {
        this.assertActive();
        if (this.options.graph.get(location.specPath)) return;
        const snapshot = this.options.loader.loadSync(location);
        this.prepareArtifact(location, snapshot, analysis);
    }

    async prepareAsync(location: SourceLocation, analysis?: SourceAnalysisHint): Promise<void> {
        this.assertActive();
        if (this.options.graph.get(location.specPath)) return;
        return engine.runOutsideEvaluation(async () => {
            const snapshot = await this.options.loader.load(location);
            this.prepareArtifact(location, snapshot, analysis);
        });
    }

    private prepareArtifact(location: SourceLocation, snapshot: SourceSnapshot, analysis?: SourceAnalysisHint): void {
        this.assertActive();
        this.assertSnapshot(location, snapshot);
        if (this.options.graph.get(location.specPath)) return;
        const cacheKey = this.artifactKey(location, snapshot);
        const artifact = cacheKey ? this.options.artifactCache?.load(cacheKey) : undefined;
        try {
            this.prepareArtifactOnce(location, snapshot, cacheKey, artifact, analysis);
        } catch (error) {
            if (!(error instanceof ArtifactRestoreError)) throw error;
            this.options.artifactCache?.invalidate(cacheKey!);
            this.prepareArtifactOnce(location, snapshot, cacheKey, undefined, analysis);
        }
    }

    private prepareArtifactOnce(
        location: SourceLocation,
        snapshot: SourceSnapshot,
        cacheKey: string | undefined,
        artifact?: CompiledArtifact,
        analysis?: SourceAnalysisHint,
    ): void {
        const source = artifact ? undefined : this.prepareSource(location, snapshot, analysis);
        const requests = artifact?.requests ?? this.scanRequests(location, source!);
        const completionBinding = artifact?.completionBinding ?? source?.completionBinding;
        const hostNames = moduleHostNames(location.payloadKind, source?.bindings, completionBinding);
        const transaction = this.options.graph.begin();
        try {
            this.transformer.restoreSourceMap(location.specPath, artifact?.sourceMap ?? source?.sourceMap);
            this.transformer.takeSourceMap(location.specPath);
            let record: ModuleRecord;
            try {
                record = transaction.prepare(
                    { specPath: location.specPath },
                    { source: source?.source ?? snapshot.source, descriptor: snapshot.descriptor },
                    { hostNames, bytecode: artifact?.bytecode },
                );
            } catch (error) {
                if (!artifact) throw error;
                throw new ArtifactRestoreError(`Cannot restore '${location.specPath}'`, { cause: error });
            }
            try {
                if (artifact) this.validateArtifactRequestMetadata(requests);
                this.validateNativeRequests(record, requests);
            } catch (error) {
                if (!artifact) throw error;
                throw new ArtifactRestoreError(`Cannot restore '${location.specPath}'`, { cause: error });
            }
            if (!artifact && cacheKey) {
                this.options.artifactCache?.store(cacheKey, {
                    bytecode: transaction.dump(record), requests,
                    openExports: source?.openExports ?? false,
                    completionBinding: source?.completionBinding,
                    sourceMap: source?.sourceMap,
                });
            }
        } finally {
            transaction.rollback();
        }
    }

    async evaluate(location: SourceLocation): Promise<Record<string, unknown>> {
        const result = await this.evaluateResult(location);
        return result.namespace;
    }

    async evaluateResult(location: SourceLocation): Promise<ModuleEvaluationResult> {
        this.assertActive();
        const record = await this.buildAsync(location);
        this.assertActive();
        return this.options.graph.evaluate(record);
    }

    require(specifier: string, parent: string, parentURL?: string, parentLocation?: SourceLocation): unknown {
        const location = this.options.loader.resolve(specifier, parent, {
            parentURL,
            parentLocation,
            operation: ModuleOperation.Require,
            conditions: this.conditions,
        });
        return this.requireLocation(location);
    }

    requireLocation(location: SourceLocation): unknown {
        this.assertActive();
        const record = this.ensure(location);
        return this.options.graph.requireSync(record);
    }

    getModule(specPath: string): ModuleHosts['module'] | undefined {
        this.assertActive();
        const record = this.options.graph.get(specPath);
        return record ? this.hosts.get(record) : undefined;
    }

    import(specifier: string, parent: string): Promise<Record<string, unknown>> {
        this.assertActive();
        return this.options.loader.resolveAsync(specifier, parent, {
            operation: ModuleOperation.DynamicImport,
            conditions: this.conditions,
        }).then(location => this.importLocation(location));
    }

    importLocation(location: SourceLocation): Promise<Record<string, unknown>> {
        return this.evaluate(location);
    }

    private build(location: SourceLocation): ModuleRecord {
        try {
            return this.buildOnce(location, true);
        } catch (error) {
            if (!(error instanceof ArtifactRestoreError)) throw error;
            return this.buildOnce(location, false);
        }
    }

    private buildOnce(location: SourceLocation, useArtifacts: boolean): ModuleRecord {
        this.assertActive();
        const existing = this.options.graph.get(location.specPath);
        if (existing) return existing;
        if (this.asyncBuilds.has(location.specPath)) throw this.modulePreparingError(location);

        const context = this.newBuildContext(undefined, useArtifacts);
        let root: ModuleRecord;
        let published: readonly ModuleRecord[];
        try {
            root = this.driveSync(this.stage(location, context));
            this.assertActive();
            published = context.transaction.commit();
        } catch (error) {
            context.transaction.rollback();
            throw error;
        } finally {
            this.releaseReservations(context);
        }
        this.notifyLinked(context, published);
        return root;
    }

    private buildAsync(location: SourceLocation): Promise<ModuleRecord> {
        this.assertActive();
        const existing = this.options.graph.get(location.specPath);
        if (existing) return Promise.resolve(existing);
        const pending = this.asyncBuilds.get(location.specPath);
        if (pending) return pending;

        const build = engine.runOutsideEvaluation(() => Promise.resolve().then(async () => {
            const prepared = await this.prefetchArtifactsAsync(location);
            if (prepared) {
                try {
                    return this.commitPreparedAsync(location, prepared, true);
                } catch (error) {
                    if (!(error instanceof ArtifactRestoreError)) throw error;
                }
            }
            const sourcePrepared = await this.prefetchAsync(location, false);
            return this.commitPreparedAsync(location, sourcePrepared, false);
        }).finally(() => {
            if (this.asyncBuilds.get(location.specPath) === build) this.asyncBuilds.delete(location.specPath);
        }));
        this.asyncBuilds.set(location.specPath, build);
        return build;
    }

    private commitPreparedAsync(
        location: SourceLocation,
        prepared: ReadonlyMap<string, PrefetchedModule>,
        useArtifacts: boolean,
    ): ModuleRecord {
        this.assertActive();
        const committed = this.options.graph.get(location.specPath);
        if (committed) return committed;
        const context = this.newBuildContext(prepared, useArtifacts);
        let root: ModuleRecord;
        let published: readonly ModuleRecord[];
        try {
            root = this.driveSync(this.stage(location, context));
            this.assertActive();
            published = context.transaction.commit();
        } catch (error) {
            context.transaction.rollback();
            throw error;
        } finally {
            this.releaseReservations(context);
        }
        this.notifyLinked(context, published);
        return root;
    }

    private modulePreparingError(location: SourceLocation): UnifiedCompilerError {
        return new UnifiedCompilerError(
            'ERR_MODULE_PREPARING',
            `Module '${location.specPath}' is already being prepared`,
        );
    }

    private newBuildContext(
        prepared: ReadonlyMap<string, PrefetchedModule> | undefined,
        useArtifacts: boolean,
    ): BuildContext {
        return {
            transaction: this.options.graph.begin(),
            records: new Map(),
            locations: new Map(),
            reserved: new Set(),
            useArtifacts,
            ...(prepared === undefined ? {} : { prepared }),
        };
    }

    private async prefetchArtifactsAsync(root: SourceLocation): Promise<ReadonlyMap<string, PrefetchedModule> | undefined> {
        const fallback: ArtifactFallbackContext = {
            prepared: new Map(),
            parentsByChild: new Map(),
            currentLocation: root.specPath,
        };
        try {
            return await this.prefetchAsync(root, true, fallback);
        } catch (error) {
            try {
                if (this.validateArtifactAncestors(fallback)) return undefined;
            } catch (validationError) {
                if (validationError instanceof ArtifactRestoreError) return undefined;
            }
            throw error;
        }
    }

    private async prefetchAsync(
        root: SourceLocation,
        useArtifacts: boolean,
        fallback?: ArtifactFallbackContext,
    ): Promise<ReadonlyMap<string, PrefetchedModule>> {
        const prepared = fallback?.prepared ?? new Map<string, PrefetchedModule>();
        const queued = new Set([root.specPath]);
        const queue: Array<SourceLocation | undefined> = [root];

        for (let head = 0; head < queue.length; head++) {
            this.assertActive();
            const location = queue[head];
            queue[head] = undefined;
            if (!location) continue;
            if (this.options.graph.get(location.specPath)) continue;

            if (fallback) fallback.currentLocation = location.specPath;
            const snapshot = await this.options.loader.load(location);
            this.assertActive();
            if (this.options.graph.get(location.specPath)) continue;
            this.assertSnapshot(location, snapshot);
            const cacheKey = this.artifactKey(location, snapshot);
            const artifact = useArtifacts && cacheKey ? this.options.artifactCache?.load(cacheKey) : undefined;
            const source = artifact ? undefined : this.prepareSource(location, snapshot);
            const requests = artifact?.requests ?? this.scanRequests(location, source!);
            this.assertActive();
            const children = new Map<number, SourceLocation>();
            prepared.set(location.specPath, {
                location, snapshot, source, artifact, cacheKey, requests, children,
            });
            const resolutions = await Promise.allSettled(requests.map((request, ordinal) =>
                request.operation !== ModuleOperation.StaticImport
                    ? Promise.resolve(null)
                    : this.resolveStaticRequestAsync(location, request, ordinal)));
            this.assertActive();

            for (let ordinal = 0; ordinal < resolutions.length; ordinal++) {
                const resolution = resolutions[ordinal]!;
                if (resolution.status === 'rejected') throw resolution.reason;
                const child = resolution.value;
                if (!child) continue;
                children.set(ordinal, child);
                if (fallback) {
                    let parents = fallback.parentsByChild.get(child.specPath);
                    if (!parents) fallback.parentsByChild.set(child.specPath, parents = new Set());
                    parents.add(location.specPath);
                }
                if (!queued.has(child.specPath) && !this.options.graph.get(child.specPath)) {
                    queued.add(child.specPath);
                    queue.push(child);
                }
            }
        }
        return prepared;
    }

    private resolveStaticRequestAsync(
        parent: SourceLocation,
        request: ImportRequest,
        ordinal: number,
    ): Promise<SourceLocation> {
        try {
            return this.options.loader.resolveAsync(
                this.requestSpecifier(parent, request),
                parent.specPath,
                {
                    parentURL: sourceLocationUrl(parent),
                    parentLocation: parent,
                    operation: request.operation,
                    occurrence: sourceOccurrence(request, ordinal),
                    attributes: request.attributes,
                    conditions: this.conditions,
                },
            );
        } catch (error) {
            return Promise.reject(error);
        }
    }

    private validateArtifactAncestors(fallback: ArtifactFallbackContext): boolean {
        this.assertActive();
        const pending = [fallback.currentLocation];
        const visited = new Set<string>();
        let published = false;
        while (pending.length > 0) {
            const specPath = pending.pop()!;
            if (visited.has(specPath)) continue;
            visited.add(specPath);
            if (this.options.graph.get(specPath)) published = true;
            const module = fallback.prepared.get(specPath);
            if (module?.artifact) {
                if (!this.options.graph.get(specPath)) this.validateArtifactRequests(
                    module.location, module.snapshot, module.artifact, module.requests, module.cacheKey!,
                );
            }
            for (const parent of fallback.parentsByChild.get(specPath) ?? []) pending.push(parent);
        }
        return published;
    }

    private releaseReservations(context: BuildContext): void {
        for (const specPath of context.reserved) this.preparing.delete(specPath);
        context.reserved.clear();
    }

    private notifyLinked(context: BuildContext, records: readonly ModuleRecord[]): void {
        if (!this.options.onLinked) return;
        const locations = Object.freeze(records.map(record => context.locations.get(record.id)!));
        try { this.options.onLinked(locations); } catch { /* Observers cannot undo publication. */ }
        this.assertActive();
    }

    private ensure(location: SourceLocation): ModuleRecord {
        const existing = this.options.graph.get(location.specPath);
        return existing ?? this.build(location);
    }

    private *stage(location: SourceLocation, context: BuildContext): Generator<BuildStep, ModuleRecord, BuildResponse> {
        const frames: StageFrame[] = [{ steps: this.stageModule(location, context), response: undefined }];
        for (;;) {
            const frame = frames[frames.length - 1]!;
            const state = frame.steps.next(frame.response);
            frame.response = undefined;
            if (state.done === true) {
                frames.pop();
                if (frames.length === 0) return state.value;
                frames[frames.length - 1]!.response = state.value;
                continue;
            }
            const step = state.value;
            if ('stageChild' in step) {
                frames.push({ steps: this.stageModule(step.stageChild, context), response: undefined });
                continue;
            }
            frame.response = yield step;
        }
    }

    private *stageModule(
        location: SourceLocation,
        context: BuildContext,
    ): Generator<BuildStep | StageChildStep, ModuleRecord, BuildResponse | ModuleRecord | undefined> {
        const staged = context.records.get(location.specPath);
        if (staged) return staged;

        const committed = this.options.graph.get(location.specPath);
        if (committed) return committed;
        if (this.preparing.has(location.specPath)) {
            throw new UnifiedCompilerError(
                'ERR_MODULE_PREPARING',
                `Module '${location.specPath}' is already being prepared`,
            );
        }
        this.preparing.add(location.specPath);
        context.reserved.add(location.specPath);

        const prefetched = context.prepared?.get(location.specPath);
        const snapshot = prefetched?.snapshot ?? (yield { kind: BuildStepKind.Load, location }) as SourceSnapshot;
        if (!prefetched) this.assertSnapshot(location, snapshot);
        const cacheKey = prefetched?.cacheKey ?? this.artifactKey(location, snapshot);
        const artifact = prefetched?.artifact ?? (!prefetched && context.useArtifacts && cacheKey
            ? this.options.artifactCache?.load(cacheKey) : undefined);
        const prepared = prefetched?.source ?? (artifact ? undefined : this.prepareSource(location, snapshot));
        const completionBinding = artifact?.completionBinding ?? prepared?.completionBinding;
        const hostNames = moduleHostNames(location.payloadKind, prepared?.bindings, completionBinding);
        const source: ModuleSource = {
            source: prepared?.source ?? snapshot.source,
            descriptor: snapshot.descriptor,
        };
        const requests = prefetched?.requests ?? artifact?.requests ?? this.scanRequests(location, prepared!);
        this.transformer.restoreSourceMap(location.specPath, artifact?.sourceMap ?? prepared?.sourceMap);
        this.transformer.takeSourceMap(location.specPath);
        let record: ModuleRecord;
        try {
            record = context.transaction.prepare(
                { specPath: location.specPath }, source,
                { hostNames, bytecode: artifact?.bytecode },
            );
        } catch (error) {
            if (!artifact) throw error;
            this.options.artifactCache?.invalidate(cacheKey!);
            throw new ArtifactRestoreError(`Cannot restore '${location.specPath}'`, { cause: error });
        }
        try {
            if (artifact) this.validateArtifactRequestMetadata(requests);
            this.validateNativeRequests(record, requests);
        } catch (error) {
            if (!artifact) throw error;
            this.options.artifactCache?.invalidate(cacheKey!);
            throw new ArtifactRestoreError(`Cannot restore '${location.specPath}'`, { cause: error });
        }
        context.records.set(location.specPath, record);

        if (!artifact && cacheKey) {
            this.options.artifactCache?.store(cacheKey, {
                bytecode: context.transaction.dump(record), requests,
                openExports: prepared?.openExports ?? false,
                completionBinding: prepared?.completionBinding,
                sourceMap: prepared?.sourceMap,
            });
        }
        for (const name of this.options.hiddenNamespaceExports?.(location) ?? []) {
            context.transaction.hideNamespaceExport(record, name);
        }

        const result = context.transaction.result(record);
        const openExports = artifact?.openExports ?? prepared?.openExports ?? false;
        if (openExports) result.enableOpenExports();
        const hosts = createModuleHosts(location, record, result,
            specifier => this.require(specifier, location.specPath, sourceLocationUrl(location), location),
            specifier => this.options.loader.resolve(specifier, location.specPath, {
                parentURL: sourceLocationUrl(location),
                parentLocation: location,
                operation: ModuleOperation.Require,
                conditions: this.conditions,
            }).specPath,
            openExports,
            this.options);
        this.hosts.set(record, hosts.module);
        context.transaction.bind(record, 'require', hosts.module.require);
        context.transaction.bind(record, 'module', hosts.module);
        context.transaction.bind(record, 'exports', hosts.exports);
        context.transaction.bind(record, '__filename', hosts.module.filename);
        context.transaction.bind(record, '__dirname', hosts.module.dirname);
        if (completionBinding !== undefined) {
            context.transaction.bind(record, completionBinding, hosts.complete);
        }
        if (location.payloadKind === PayloadKind.Json) context.transaction.bind(record, '__cts_parse_json', parseJson);
        for (const [name, value] of Object.entries(prepared?.bindings ?? {})) {
            context.transaction.bind(record, name, value);
        }
        const frozenLocation = Object.freeze({ ...location });
        context.locations.set(record.id, frozenLocation);
        context.transaction.initializeMeta(record, meta => this.options.initializeMeta(frozenLocation, meta, hosts.module.require));

        let nativeIndex = 0;
        for (let ordinal = 0; ordinal < requests.length; ordinal++) {
            const request = requests[ordinal]!;
            const moduleRequest = this.moduleRequest(request, ordinal);
            if (this.isUnknownRequest(request)) {
                context.transaction.connectUnknown(record, moduleRequest);
                continue;
            }

            if (request.operation !== ModuleOperation.StaticImport) {
                context.transaction.connectDeferred(record, moduleRequest);
                continue;
            }

            const childLocation = prefetched?.children.get(ordinal) ??
                (yield {
                    kind: BuildStepKind.Resolve,
                    parent: location,
                    request,
                    occurrence: sourceOccurrence(request, ordinal),
                }) as SourceLocation;
            if (!childLocation) {
                throw new UnifiedCompilerError(
                    'ERR_PREFETCHED_MODULE_MISSING',
                    `Request '${request.specifier}' was not resolved during prefetch`,
                );
            }
            const child = (yield { stageChild: childLocation }) as ModuleRecord;
            context.transaction.connect(record, moduleRequest, child, nativeIndex++);
        }
        return record;
    }

    private validateArtifactRequests(
        location: SourceLocation,
        snapshot: SourceSnapshot,
        artifact: CompiledArtifact,
        requests: readonly ImportRequest[],
        cacheKey: string,
    ): void {
        const transaction = this.options.graph.begin();
        try {
            let record: ModuleRecord;
            try {
                record = transaction.prepare(
                    { specPath: location.specPath },
                    { source: snapshot.source, descriptor: snapshot.descriptor },
                    {
                        hostNames: moduleHostNames(location.payloadKind, undefined, artifact.completionBinding),
                        bytecode: artifact.bytecode,
                    },
                );
            } catch (error) {
                this.options.artifactCache?.invalidate(cacheKey);
                throw new ArtifactRestoreError(`Cannot restore '${location.specPath}'`, { cause: error });
            }
            try {
                this.validateArtifactRequestMetadata(requests);
                this.validateNativeRequests(record, requests);
            } catch (error) {
                this.options.artifactCache?.invalidate(cacheKey);
                throw new ArtifactRestoreError(`Cannot restore '${location.specPath}'`, { cause: error });
            }
        } finally {
            transaction.rollback();
        }
    }

    private validateArtifactRequestMetadata(requests: readonly ImportRequest[]): void {
        for (const request of requests) {
            if (request.operation === ModuleOperation.StaticImport &&
                (request.runtimeUnknown === true || request.attributesKnown === false)) {
                throw new UnifiedCompilerError(
                    'ERR_ARTIFACT_REQUEST_METADATA',
                    'Cached static import metadata is not a valid source request',
                );
            }
        }
    }

    private resolveRequest(parent: SourceLocation, request: ImportRequest, occurrence?: number): SourceLocation {
        return this.options.loader.resolve(this.requestSpecifier(parent, request), parent.specPath, {
            parentURL: sourceLocationUrl(parent),
            parentLocation: parent,
            operation: request.operation,
            occurrence,
            attributes: request.attributes,
            conditions: this.conditions,
        });
    }

    private driveSync<T>(steps: Generator<BuildStep, T, BuildResponse>): T {
        let response: BuildResponse | undefined;
        for (;;) {
            const current = response === undefined ? steps.next() : steps.next(response);
            if (current.done === true) return current.value;
            this.assertActive();
            const step = current.value;
            if (step.kind === BuildStepKind.Load) {
                response = this.options.loader.loadSync(step.location);
            } else {
                response = this.resolveRequest(step.parent, step.request, step.occurrence);
            }
            this.assertActive();
        }
    }

    private requestSpecifier(parent: SourceLocation, request: ImportRequest): string {
        if (request.runtimeUnknown === true || request.specifier === null) {
            throw new UnifiedCompilerError(
                'ERR_RUNTIME_MODULE_REQUEST_UNKNOWN',
                `Cannot load a non-literal runtime module request from '${parent.specPath}'`,
            );
        }
        if (request.attributesKnown === false) {
            throw new UnifiedCompilerError(
                'ERR_IMPORT_ATTRIBUTE_UNKNOWN',
                `Cannot resolve '${request.specifier}' with unknown import attributes from '${parent.specPath}'`,
            );
        }
        return request.specifier;
    }

    private isUnknownRequest(request: ImportRequest): boolean {
        return request.operation !== ModuleOperation.StaticImport &&
            (request.runtimeUnknown === true || request.specifier === null || request.attributesKnown === false);
    }

    private moduleRequest(request: ImportRequest, ordinal: number): ModuleRequest {
        const { sourceOccurrence: _sourceOccurrence, ...nativeRequest } = request;
        return Object.freeze({
            ...nativeRequest,
            ordinal,
            ...(request.attributes === undefined
                ? {}
                : { attributes: Object.freeze({ ...request.attributes }) }),
        });
    }

    private validateNativeRequests(record: ModuleRecord, requests: readonly ImportRequest[]): void {
        let nativeIndex = 0;
        for (const request of requests) {
            if (request.operation !== ModuleOperation.StaticImport) continue;
            const native = record.nativeRequests[nativeIndex];
            const attributes = request.attributes ?? {};
            const keys = Object.keys(attributes);
            if (!native || native.specifier !== request.specifier ||
                keys.length !== Object.keys(native.attributes ?? {}).length ||
                keys.some(key => attributes[key] !== native.attributes?.[key])) {
                throw new UnifiedCompilerError(
                    'ERR_NATIVE_REQUEST_MISSING',
                    `Static request '${request.specifier}' does not match dependency ${nativeIndex} in ${record.id}`,
                );
            }
            nativeIndex++;
        }
        if (nativeIndex !== record.nativeRequests.length) {
            throw new UnifiedCompilerError(
                'ERR_MODULE_EDGE_MISSING',
                `Missing dependency ${nativeIndex} in ${record.id}`,
            );
        }
    }

    private scanRequests(location: SourceLocation, prepared: PreparedSource): readonly ImportRequest[] {
        if (prepared.requests !== undefined) return prepared.requests;
        const filename = location.localPath ?? location.specPath;
        return typeof prepared.source === 'string'
            ? this.importScanner.scanRequests(prepared.source, filename, 'js', true)
            : this.importScanner.scanRequestsBytes(prepared.source, filename, 'js', true);
    }

    private prepareSource(location: SourceLocation, snapshot: SourceSnapshot, analysis?: SourceAnalysisHint): PreparedSource {
        this.transformer.takeSourceMap(location.specPath);
        const rawInput = sourceInput(snapshot.source);
        const transformed = this.options.loader.transform({ source: rawInput }, location);
        const filename = location.localPath ?? location.specPath;
        const lang = snapshot.descriptor.lang ?? location.lang;
        if (transformed.sourceMap !== undefined && location.payloadKind !== PayloadKind.JavaScript) {
            throw new UnifiedCompilerError('ERR_SOURCE_MAP_PAYLOAD', 'Source maps require JavaScript payloads.');
        }

        switch (location.payloadKind) {
            case PayloadKind.JavaScript: {
                const sourceAnalysis = analysis?.featureFlags === 0 && analysis.lang === lang &&
                    analysis.sourceDigest === snapshot.descriptor.sourceDigest &&
                    crypto.hexEncode(crypto.sha256(typeof transformed.source === 'string'
                        ? engine.encodeString(transformed.source) : transformed.source)) === analysis.sourceDigest
                    ? analysis : undefined;
                const capture = typeof transformed.source === 'string'
                    ? this.transformer.transformCapture(
                        transformed.source, filename, lang, location.specPath, transformed.sourceMap, sourceAnalysis,
                    )
                    : this.transformer.transformCaptureBytes(
                        transformed.source, filename, lang, location.specPath, transformed.sourceMap, sourceAnalysis,
                    ) ?? { code: this.transformer.transformBytes(
                        transformed.source, filename, lang, location.specPath, transformed.sourceMap,
                    ) };
                let { code } = capture;
                const fallbackMap = this.transformer.takeSourceMap(location.specPath);
                const sourceUnchanged = sameSource(rawInput, transformed.source);
                const codeUnchanged = sameSource(code, transformed.source);
                const unchanged = sourceUnchanged && codeUnchanged;
                let generated = codeUnchanged ? capture.requests : undefined;
                let runtimeExports = capture.runtimeExports;
                if (!generated) {
                    const scanned = typeof code === 'string'
                        ? this.importScanner.analyzeRequests(code, filename, 'js', true, true)
                        : this.importScanner.analyzeRequestsBytes(code, filename, 'js', true, true);
                    generated = scanned.requests;
                    runtimeExports = scanned.runtimeExports;
                }
                const requests = !sourceUnchanged
                    ? generated.map(request => Object.freeze({ ...request, sourceOccurrence: null }))
                    : codeUnchanged
                    ? generated.map((request, sourceOccurrence) => Object.freeze({ ...request, sourceOccurrence }))
                    : this.withSourceOccurrences(
                        typeof rawInput === 'string'
                            ? this.importScanner.scanRequests(rawInput, filename, lang, true, capture.originalRequests)
                            : this.importScanner.scanRequestsBytes(rawInput, filename, lang, true, capture.originalRequests),
                        generated,
                    );
                if (!runtimeExports || (!unchanged && runtimeExports.openExports)) {
                    const codeText = typeof code === 'string' ? code : engine.decodeString(code);
                    runtimeExports = unchanged ? analyzeRuntimeExports(codeText)
                        : analyzeRuntimeExports(codeText, typeof rawInput === 'string' ? rawInput : engine.decodeString(rawInput));
                }
                const { openExports, completionBinding } = runtimeExports;
                if (completionBinding !== undefined) {
                    const completion = `\n${completionBinding}();\n`;
                    if (typeof code === 'string') code += completion;
                    else {
                        const suffix = engine.encodeString(completion);
                        const output = new Uint8Array(code.byteLength + suffix.byteLength);
                        output.set(code);
                        output.set(suffix, code.byteLength);
                        code = output;
                    }
                }
                return {
                    source: code,
                    sourceMap: capture.sourceMap ?? fallbackMap,
                    requests,
                    openExports,
                    completionBinding,
                };
            }
            case PayloadKind.Json: {
                const text = typeof transformed.source === 'string'
                    ? transformed.source
                    : engine.decodeString(transformed.source);
                const json = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
                parseJson(json);
                const code = `export default (module.exports = __cts_parse_json(${stringifyJson(json)}));`;
                const completionBinding = DEFAULT_RUNTIME_EXPORT_COMPLETION_BINDING;
                return {
                    source: `${code}\n${completionBinding}();\n`,
                    openExports: true,
                    completionBinding,
                };
            }
            case PayloadKind.Text: {
                const text = typeof transformed.source === 'string'
                    ? transformed.source
                    : engine.decodeString(transformed.source);
                const code = `export default ${JSON.stringify(text)};`;
                return { source: code, openExports: false };
            }
            case PayloadKind.Bytes: {
                const bytes = typeof transformed.source === 'string'
                    ? engine.encodeString(transformed.source)
                    : sourceInput(transformed.source);
                const code = 'export default __cts_payload;';
                return { source: code, openExports: false, bindings: { __cts_payload: bytes.slice() } };
            }
            case PayloadKind.Wasm:
                return { ...prepareWasmPayload(transformed.source, filename), openExports: false };
            default:
                throw new UnifiedCompilerError('ERR_UNIFIED_PAYLOAD', `Unsupported payload for '${location.specPath}'`);
        }
    }

    private withSourceOccurrences(
        original: readonly ImportRequest[],
        generated: readonly ImportRequest[],
    ): ImportRequest[] {
        const signatures = (request: ImportRequest): string => JSON.stringify([
            request.specifier, request.operation, request.runtimeUnknown === true,
            request.attributesKnown !== false,
            Object.keys(request.attributes ?? {}).sort().map(key => [key, request.attributes![key]]),
        ]);
        const rawIndices = new Map<string, number[]>();
        original.forEach((request, index) => {
            const signature = signatures(request);
            const indices = rawIndices.get(signature);
            if (indices) indices.push(index);
            else rawIndices.set(signature, [index]);
        });
        const generatedSignatures = generated.map(signatures);
        const generatedCounts = new Map<string, number>();
        for (const signature of generatedSignatures) {
            generatedCounts.set(signature, (generatedCounts.get(signature) ?? 0) + 1);
        }
        const consumed = new Map<string, number>();
        return generated.map((request, index) => {
            const signature = generatedSignatures[index]!;
            const indices = rawIndices.get(signature);
            const position = consumed.get(signature) ?? 0;
            consumed.set(signature, position + 1);
            return Object.freeze({
                ...request,
                sourceOccurrence: indices && indices.length === generatedCounts.get(signature)
                    ? indices[position]!
                    : null,
            });
        });
    }

    private artifactKey(location: SourceLocation, snapshot: SourceSnapshot): string | undefined {
        const loaderKey = this.options.loader.cacheKey;
        if (!this.options.artifactCache || !this.options.transformKey || !loaderKey ||
            snapshot.cacheMode !== SourceCacheMode.Persistent ||
            location.payloadKind === PayloadKind.Wasm || location.payloadKind === PayloadKind.Bytes) return undefined;
        const key = stringifyJson([
            'cts-module-v4-4', this.options.transformKey, loaderKey, moduleHostNames(location.payloadKind),
            location.specPath, location.localPath, location.payloadKind, location.lang,
            snapshot.descriptor.lang, snapshot.descriptor.sourceDigest,
        ]);
        return crypto.hexEncode(crypto.sha256(engine.encodeString(key)));
    }

    private assertSnapshot(location: SourceLocation, snapshot: SourceSnapshot): void {
        if (snapshot.descriptor.payloadKind !== location.payloadKind) {
            throw new UnifiedCompilerError(
                'ERR_SOURCE_PAYLOAD_MISMATCH',
                `Source provider returned payload ${snapshot.descriptor.payloadKind} for '${location.specPath}', expected ${location.payloadKind}`,
            );
        }
    }

    private assertActive(): void {
        this.options.assertActive?.();
    }
}

function sourceInput(source: string | Uint8Array | ArrayBuffer): string | Uint8Array {
    if (typeof source === 'string' || source instanceof Uint8Array) return source;
    return new Uint8Array(source);
}

function sameSource(left: string | Uint8Array, right: string | Uint8Array): boolean {
    return left === right || (typeof left !== 'string' && typeof right !== 'string' &&
        left.byteLength === right.byteLength && algorithm.bytesCompare(left, right) === 0);
}
