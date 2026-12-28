import { NativeModuleState, type NativeModuleDriver, type NativeModuleHandle, type NativeModuleRequest } from '../model/native';
import {
    isStaticRequest,
    ModuleGraphError,
    ModuleRecordState,
    sameAttributes,
    type ModuleDescriptor,
    type ModuleEdge,
    type ModuleEvaluationResult,
    type ModuleIdentity,
    type ModuleRequest,
} from '../model/module';

interface ModuleBinding {
    readonly request: ModuleRequest;
    readonly target?: ModuleRecord;
    readonly targetIdentity?: ModuleIdentity;
    readonly nativeIndex?: number;
    readonly deferred?: true;
}

export interface ModuleResultCapability {
    initialize(value: unknown): void;
    replace(value: unknown, getter?: () => unknown): void;
    export(name: string, value: unknown): boolean;
    exportGetter(name: string, getter: () => unknown): boolean;
    enableOpenExports(): void;
}

export class ModuleRecord {
    readonly ownerEpoch: number;
    readonly nativeRequests: readonly NativeModuleRequest[];
    readonly identity: ModuleIdentity;
    readonly descriptor: ModuleDescriptor;

    #phase = ModuleRecordState.Staged;
    #namespaceValue: Record<string, unknown> | undefined;
    #evaluationPromise: Promise<ModuleEvaluationResult> | undefined;
    #evaluationError: unknown;
    #hasEvaluationError = false;
    #hasResultReplacement = false;
    #resultGetter: (() => unknown) | undefined;
    #occurrences = new Map<number, ModuleBinding>();
    #nativeTargets = new Map<number, ModuleRecord>();
    #nativeHandle: NativeModuleHandle;
    #driver: NativeModuleDriver;
    #authority: object;
    #published: () => boolean;
    #resultView: ModuleEvaluationResult['resultSlot'];

    constructor(
        identity: ModuleIdentity,
        descriptor: ModuleDescriptor,
        nativeHandle: NativeModuleHandle,
        driver: NativeModuleDriver,
        ownerEpoch: number,
        authority: object,
        published: () => boolean,
    ) {
        this.#nativeHandle = nativeHandle;
        this.#driver = driver;
        this.#authority = authority;
        this.#published = published;
        this.identity = Object.freeze({ ...identity });
        this.descriptor = Object.freeze({ ...descriptor });
        this.nativeRequests = Object.freeze(nativeHandle.requests.map(request => Object.freeze({
            ...request,
            ...(request.attributes === undefined ? {} : { attributes: Object.freeze({ ...request.attributes }) }),
        })));
        this.ownerEpoch = ownerEpoch;
        const thisRecord = this;
        this.#resultView = Object.freeze({
            get hasValue() { return thisRecord.hasResult; },
            get hasReplacement() { return thisRecord.#hasResultReplacement; },
            read() { return thisRecord.readResult(); },
        });
    }

    get state(): ModuleRecordState {
        if (this.#phase !== ModuleRecordState.Linked &&
            !(this.#phase === ModuleRecordState.Prepared && this.#published())) return this.#phase;
        switch (this.#nativeHandle.state) {
            case NativeModuleState.Evaluating: return ModuleRecordState.Evaluating;
            case NativeModuleState.EvaluatingAsync: return ModuleRecordState.EvaluatingAsync;
            case NativeModuleState.Evaluated: return ModuleRecordState.Evaluated;
            case NativeModuleState.Failed: return ModuleRecordState.Failed;
            case NativeModuleState.Disposed: return ModuleRecordState.Disposed;
            default: return ModuleRecordState.Linked;
        }
    }

    get asyncGraph(): boolean {
        return this.#nativeHandle.isAsync;
    }

    get isPublished(): boolean {
        return this.#phase !== ModuleRecordState.Disposed && this.#published();
    }

    get namespace(): Record<string, unknown> | undefined {
        return this.#namespaceValue;
    }

    get resultSlot(): ModuleEvaluationResult['resultSlot'] {
        return this.#resultView;
    }

    module(authority: object): CModuleEngine.Module {
        this.assertAuthority(authority);
        if (!this.isPublished || this.state < ModuleRecordState.Linked) {
            throw new ModuleGraphError('ERR_MODULE_NOT_LINKED', `Module '${this.id}' is not linked`);
        }
        return this.#driver.module(this.#nativeHandle);
    }

    get edges(): readonly ModuleEdge[] {
        return Object.freeze([...this.#occurrences.values()].map(binding => Object.freeze({
            request: binding.request,
            ...(binding.targetIdentity === undefined ? {} : { target: binding.targetIdentity }),
            ...(binding.nativeIndex === undefined ? {} : { nativeIndex: binding.nativeIndex }),
            ...(binding.deferred === undefined ? {} : { deferred: binding.deferred }),
        })));
    }

    get id(): string {
        return this.identity.specPath;
    }

    get dependencyRecords(): readonly ModuleRecord[] {
        const targets = new Set<ModuleRecord>();
        for (const binding of this.#occurrences.values()) {
            if (binding.target) targets.add(binding.target);
        }
        return [...targets];
    }

    attach(authority: object, request: ModuleRequest, target: ModuleRecord, nativeIndex?: number): void {
        this.bindOccurrence(authority, request, { target, targetIdentity: target.identity, nativeIndex });
    }

    attachUnknown(authority: object, request: ModuleRequest): void {
        if (isStaticRequest(request) || !(request.runtimeUnknown && request.specifier === null || request.attributesKnown === false)) {
            throw new ModuleGraphError('ERR_MODULE_REQUEST_UNKNOWN', `Module request ${request.ordinal} is not an unknown runtime request`);
        }
        this.bindOccurrence(authority, request);
    }

    attachDeferred(authority: object, request: ModuleRequest): void {
        if (isStaticRequest(request) || request.runtimeUnknown === true ||
            typeof request.specifier !== 'string' || request.attributesKnown === false) {
            throw new ModuleGraphError('ERR_MODULE_REQUEST_DEFERRED', `Module request ${request.ordinal} cannot be deferred`);
        }
        this.bindOccurrence(authority, request, { deferred: true });
    }

    attachResolved(authority: object, request: ModuleRequest, target: ModuleIdentity): void {
        this.bindOccurrence(authority, request, { targetIdentity: Object.freeze({ ...target }) });
    }

    private bindOccurrence(
        authority: object,
        request: ModuleRequest,
        binding: Omit<ModuleBinding, 'request'> = {},
    ): void {
        this.assertAuthority(authority);
        this.assertState(ModuleRecordState.Prepared);
        const { target, targetIdentity, nativeIndex, deferred } = binding;
        request = Object.freeze({
            ...request,
            ...(request.attributes === undefined ? {} : { attributes: Object.freeze({ ...request.attributes }) }),
        });
        if (isStaticRequest(request) && nativeIndex === undefined) {
            throw new ModuleGraphError('ERR_MODULE_NATIVE_SLOT_REQUIRED', `Static import '${request.specifier}' has no native slot index`);
        }
        if (!isStaticRequest(request) && nativeIndex !== undefined) {
            throw new ModuleGraphError('ERR_MODULE_NATIVE_SLOT_INVALID', `Non-static request '${request.specifier}' cannot use a native slot`);
        }
        if (nativeIndex !== undefined) {
            const nativeRequest = this.nativeRequests[nativeIndex];
            if (!nativeRequest || nativeRequest.specifier !== request.specifier) {
                throw new ModuleGraphError('ERR_MODULE_REQUEST_MISMATCH', `Native request ${nativeIndex} does not match '${request.specifier}' in ${this.id}`);
            }
            if (!sameAttributes(nativeRequest.attributes, request.attributes)) {
                throw new ModuleGraphError('ERR_MODULE_ATTRIBUTES_MISMATCH', `Native request ${nativeIndex} attributes do not match '${request.specifier}' in ${this.id}`);
            }
        }
        const previous = this.#occurrences.get(request.ordinal);
        if (previous && (previous.target !== target || previous.targetIdentity?.specPath !== targetIdentity?.specPath || previous.nativeIndex !== nativeIndex || previous.deferred !== deferred ||
            previous.request.operation !== request.operation || previous.request.specifier !== request.specifier ||
            previous.request.attributesKnown !== request.attributesKnown || previous.request.runtimeUnknown !== request.runtimeUnknown ||
            previous.request.specifierStart !== request.specifierStart || previous.request.specifierEnd !== request.specifierEnd ||
            !sameAttributes(previous.request.attributes, request.attributes))) {
            throw new ModuleGraphError('ERR_MODULE_DEPENDENCY_REBOUND', `Module request ${request.ordinal} is already bound in ${this.id}`);
        }
        if (nativeIndex !== undefined) {
            if (!target) {
                throw new ModuleGraphError('ERR_MODULE_NATIVE_SLOT_REQUIRED', `Static import '${request.specifier}' has no native slot`);
            }
            const nativePrevious = this.#nativeTargets.get(nativeIndex);
            if (nativePrevious && nativePrevious !== target) {
                throw new ModuleGraphError('ERR_MODULE_DEPENDENCY_REBOUND', `Native request ${nativeIndex} is already bound in ${this.id}`);
            }
            this.#nativeTargets.set(nativeIndex, target);
        }
        if (!previous) this.#occurrences.set(request.ordinal, { request, target, targetIdentity, nativeIndex, deferred });
    }

    targetAt(authority: object, ordinal: number): ModuleRecord | undefined {
        this.assertAuthority(authority);
        return this.#occurrences.get(ordinal)?.target;
    }

    nativeTargetAt(authority: object, index: number): ModuleRecord | undefined {
        this.assertAuthority(authority);
        return this.#nativeTargets.get(index);
    }

    markPrepared(authority: object): void {
        this.assertAuthority(authority);
        this.assertState(ModuleRecordState.Staged);
        this.#phase = ModuleRecordState.Prepared;
    }

    bindHost(authority: object, name: string, value: unknown): void {
        this.assertAuthority(authority);
        this.assertUsable(authority);
        this.#nativeHandle.bind(name, value);
    }

    initializeMeta(authority: object, initialize: (meta: Record<string, unknown>) => void): void {
        this.assertAuthority(authority);
        this.assertState(ModuleRecordState.Prepared);
        this.assertUsable(authority);
        this.#driver.initializeMeta(this.#nativeHandle, initialize);
    }

    bindDependency(authority: object, index: number, target: ModuleRecord): void {
        this.assertAuthority(authority);
        this.assertUsable(authority);
        target.assertUsable(authority);
        this.#nativeHandle.setDependency(index, target.#nativeHandle);
    }

    createResultCapability(authority: object): ModuleResultCapability {
        this.assertAuthority(authority);
        this.assertUsable(authority);
        return Object.freeze({
            initialize: (value: unknown) => this.initializeResult(authority, value),
            replace: (value: unknown, getter?: () => unknown) => this.replaceResult(authority, value, getter),
            export: (name: string, value: unknown) => this.publishExport(authority, name, value),
            exportGetter: (name: string, getter: () => unknown) => this.publishExportGetter(authority, name, getter),
            enableOpenExports: () => this.#nativeHandle.enableOpenExports(),
        });
    }

    hydrateNamespace(authority: object): void {
        this.assertAuthority(authority);
        this.assertUsable(authority);
        this.#namespaceValue ??= this.#driver.namespace(this.#nativeHandle);
    }

    evaluationResult(authority: object): ModuleEvaluationResult {
        this.hydrateNamespace(authority);
        if (this.state === ModuleRecordState.Evaluated && !this.#hasResultReplacement) {
            this.#nativeHandle.setResult(this.#namespaceValue!);
        }
        return { namespace: this.#namespaceValue!, resultSlot: this.#resultView };
    }

    evaluate(authority: object): Promise<ModuleEvaluationResult> {
        this.assertAuthority(authority);
        if (this.#evaluationPromise) return this.#evaluationPromise;
        const state = this.state;
        if (state === ModuleRecordState.Failed) return Promise.reject(this.getEvaluationError(authority));
        if (state === ModuleRecordState.Evaluated) return Promise.resolve(this.evaluationResult(authority));
        this.assertUsable(authority);
        this.hydrateNamespace(authority);
        let resolveEvaluation!: (value: ModuleEvaluationResult) => void;
        let rejectEvaluation!: (error: unknown) => void;
        this.#evaluationPromise = this.#driver.runOutsideEvaluation(() => new Promise((resolve, reject) => {
            resolveEvaluation = resolve;
            rejectEvaluation = reject;
        }));
        try {
            const completion = state === ModuleRecordState.Evaluating || state === ModuleRecordState.EvaluatingAsync
                ? this.#driver.runOutsideEvaluation(() => this.#driver.observeEvaluation(this.#nativeHandle))
                : this.#driver.evaluate(this.#nativeHandle);
            this.#driver.runOutsideEvaluation(() => completion.then(() => {
                try {
                    resolveEvaluation(this.evaluationResult(authority));
                } catch (error) {
                    this.markFailed(authority, error);
                    rejectEvaluation(error);
                }
            }, error => {
                this.markFailed(authority, error);
                rejectEvaluation(error);
            }));
        } catch (error) {
            this.markFailed(authority, error);
            rejectEvaluation(error);
        }
        return this.#evaluationPromise;
    }

    requireSync(authority: object): unknown {
        this.assertAuthority(authority);
        this.assertUsable(authority);
        const state = this.state;
        if (state === ModuleRecordState.Failed) throw this.getEvaluationError(authority);
        if (state === ModuleRecordState.Evaluated) {
            this.evaluationResult(authority);
            return this.readResult();
        }
        if (state === ModuleRecordState.Evaluating || state === ModuleRecordState.EvaluatingAsync) {
            if (this.asyncGraph) throw new ModuleGraphError('ERR_REQUIRE_ASYNC_MODULE', `Cannot require async module '${this.id}' synchronously`);
            this.hydrateNamespace(authority);
            if (this.hasResult) return this.readResult();
            throw new ModuleGraphError('ERR_REQUIRE_CYCLE_MODULE', `Cannot require evaluating module '${this.id}' synchronously`);
        }
        if (this.asyncGraph) throw new ModuleGraphError('ERR_REQUIRE_ASYNC_MODULE', `Cannot require async module '${this.id}' synchronously`);
        this.hydrateNamespace(authority);
        try {
            this.#nativeHandle.evalSync();
            this.evaluationResult(authority);
        } catch (error) {
            this.markFailed(authority, error);
            throw error;
        }
        return this.readResult();
    }

    evaluationErrorValue(authority: object): unknown {
        return this.getEvaluationError(authority);
    }

    dispose(authority: object): void {
        this.assertAuthority(authority);
        if (this.isPublished) {
            throw new ModuleGraphError('ERR_MODULE_DISPOSE_PUBLISHED', `Published module '${this.id}' cannot be disposed`);
        }
        this.#phase = ModuleRecordState.Disposed;
        this.#evaluationPromise = undefined;
        this.#namespaceValue = undefined;
        this.#occurrences.clear();
        this.#nativeTargets.clear();
    }

    assertUsable(authority: object): void {
        this.assertAuthority(authority);
        if (this.state === ModuleRecordState.Disposed) {
            throw new ModuleGraphError('ERR_MODULE_DISPOSED', `Module '${this.id}' belongs to a rolled-back transaction`);
        }
    }

    private get hasResult(): boolean {
        return this.#nativeHandle.hasResult;
    }

    private readResult(): unknown {
        if (this.#resultGetter) return this.#resultGetter();
        if (this.#hasResultReplacement || this.state === ModuleRecordState.Evaluating ||
            this.state === ModuleRecordState.EvaluatingAsync) {
            if (this.#nativeHandle.hasResult) return this.#nativeHandle.result;
        }
        if (this.#namespaceValue !== undefined) return this.#namespaceValue;
        if (this.#nativeHandle.hasResult) return this.#nativeHandle.result;
        throw new ModuleGraphError('ERR_MODULE_RESULT_UNAVAILABLE', `Module result is not initialized for '${this.id}'`);
    }

    private initializeResult(authority: object, value: unknown): void {
        this.assertAuthority(authority);
        this.assertUsable(authority);
        if (this.#nativeHandle.hasResult) return;
        this.#nativeHandle.setResult(value);
    }

    private replaceResult(authority: object, value: unknown, getter?: () => unknown): void {
        this.assertAuthority(authority);
        this.assertUsable(authority);
        this.#nativeHandle.setResult(value);
        this.#resultGetter = getter;
        this.#hasResultReplacement = true;
    }

    private publishExport(authority: object, name: string, value: unknown): boolean {
        this.assertAuthority(authority);
        this.assertUsable(authority);
        return this.#nativeHandle.setExport(name, value);
    }

    private publishExportGetter(authority: object, name: string, getter: () => unknown): boolean {
        this.assertAuthority(authority);
        this.assertUsable(authority);
        return this.#nativeHandle.setExportGetter(name, getter);
    }

    private markFailed(authority: object, error: unknown): void {
        this.assertAuthority(authority);
        if (this.state === ModuleRecordState.Disposed) return;
        this.#evaluationError = error;
        this.#hasEvaluationError = true;
        this.#phase = ModuleRecordState.Failed;
    }

    private getEvaluationError(authority: object): unknown {
        this.assertAuthority(authority);
        return this.#hasEvaluationError ? this.#evaluationError : this.#driver.evaluationError(this.#nativeHandle);
    }

    private assertAuthority(authority: object): void {
        if (authority !== this.#authority) throw new ModuleGraphError('ERR_MODULE_RECORD_ACCESS', `Module '${this.id}' is managed by its graph`);
    }

    private assertState(expected: ModuleRecordState): void {
        this.assertUsable(this.#authority);
        if (this.state !== expected) {
            throw new ModuleGraphError('ERR_MODULE_STATE', `Module '${this.id}' is ${ModuleRecordState[this.state]}, expected ${ModuleRecordState[expected]}`);
        }
    }
}
