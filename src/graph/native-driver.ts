import {
    NativeModuleState,
    type NativeModuleDriver,
    type NativeModuleHandle,
    type NativeModuleRequest,
    type NativeModuleTransaction,
} from '../model/native';

const engine = import.meta.use('engine');

type EngineModule = CModuleEngine.Module;

class EngineModuleHandle implements NativeModuleHandle {
    constructor(readonly value: EngineModule) {}

    get requests(): readonly NativeModuleRequest[] {
        return this.value.requests;
    }

    get state(): NativeModuleState {
        switch (this.value.state) {
            case engine.ModuleState.Unlinked: return NativeModuleState.Unlinked;
            case engine.ModuleState.Linking: return NativeModuleState.Linking;
            case engine.ModuleState.Linked: return NativeModuleState.Linked;
            case engine.ModuleState.Evaluating: return NativeModuleState.Evaluating;
            case engine.ModuleState.EvaluatingAsync: return NativeModuleState.EvaluatingAsync;
            case engine.ModuleState.Evaluated: return NativeModuleState.Evaluated;
            case engine.ModuleState.Failed: return NativeModuleState.Failed;
            case engine.ModuleState.Disposed: return NativeModuleState.Disposed;
            default: throw new Error(`Unknown native module state: ${this.value.state}`);
        }
    }

    get isAsync(): boolean { return this.value.isAsync; }
    get result(): unknown { return this.value.result; }
    get hasResult(): boolean { return this.value.hasResult; }

    dump(): Uint8Array {
        return new Uint8Array(this.value.dump(engine.DUMP_DEFAULT | engine.DUMP_RAW_DEBUG));
    }

    bind(name: string, value: unknown): void {
        this.value.bind(name, value);
    }

    enableOpenExports(): void {
        this.value.enableOpenExports();
    }

    hideNamespaceExport(name: string): void {
        this.value.hideNamespaceExport(name);
    }

    setDependency(index: number, target: NativeModuleHandle): void {
        this.value.setDependency(index, unwrap(target));
    }

    setResult(value: unknown): void {
        this.value.setResult(value);
    }

    setExport(name: string, value: unknown): boolean {
        return this.value.setExport(name, value);
    }

    setExportGetter(name: string, getter: () => unknown): boolean {
        return this.value.setExportGetter(name, getter);
    }

    evalSync(): void {
        this.value.evalSync();
    }
}

function unwrap(module: NativeModuleHandle): EngineModule {
    if (!(module instanceof EngineModuleHandle)) {
        throw new TypeError('Module handle belongs to another native driver');
    }
    return module.value;
}

class EngineModuleTransaction implements NativeModuleTransaction {
    private closed = false;

    constructor(private readonly transaction: CModuleEngine.ModuleTransaction) {}

    compile(
        source: string | Uint8Array | ArrayBuffer,
        id: string,
        hostNames?: string[],
    ): NativeModuleHandle {
        this.assertOpen();
        return new EngineModuleHandle(this.transaction.compile(source, id, hostNames));
    }

    restore(bytecode: Uint8Array, id: string, hostNames?: string[]): NativeModuleHandle {
        this.assertOpen();
        return new EngineModuleHandle(this.transaction.restore(bytecode, id, hostNames));
    }

    commit(): void {
        this.assertOpen();
        try {
            this.transaction.commit();
        } finally {
            this.closed = true;
        }
    }

    rollback(): void {
        if (this.closed) return;
        this.transaction.rollback();
        this.closed = true;
    }

    private assertOpen(): void {
        if (this.closed) throw new Error('Module transaction is closed');
    }
}

export class EngineModuleDriver implements NativeModuleDriver {
    private readonly evaluations = new WeakMap<EngineModuleHandle, Promise<void>>();
    private readonly failures = new WeakMap<EngineModuleHandle, unknown>();

    beginTransaction(): NativeModuleTransaction {
        return new EngineModuleTransaction(engine.createModuleTransaction());
    }

    initializeMeta(module: NativeModuleHandle, initialize: (meta: Record<string, unknown>) => void): void {
        const value = unwrap(module);
        initialize(value.meta as ImportMeta & Record<string, unknown>);
        value.markMetaInitialized();
    }

    module(module: NativeModuleHandle): CModuleEngine.Module {
        return unwrap(module);
    }

    namespace(module: NativeModuleHandle): Record<string, unknown> {
        return unwrap(module).namespace;
    }

    evaluate(module: NativeModuleHandle): Promise<void> {
        const handle = asHandle(module);
        const existing = this.evaluations.get(handle);
        if (existing) return existing;

        let resolveEvaluation!: () => void;
        let rejectEvaluation!: (error: unknown) => void;
        const evaluation = new Promise<void>((resolve, reject) => {
            resolveEvaluation = resolve;
            rejectEvaluation = reject;
        });
        this.evaluations.set(handle, evaluation);
        try {
            handle.value.eval().then(resolveEvaluation, error => {
                this.failures.set(handle, error);
                rejectEvaluation(error);
            });
        } catch (error) {
            this.failures.set(handle, error);
            rejectEvaluation(error);
        }
        return evaluation;
    }

    observeEvaluation(module: NativeModuleHandle): Promise<void> {
        const handle = asHandle(module);
        const evaluation = this.evaluations.get(handle);
        if (evaluation) return evaluation;
        if (handle.state === NativeModuleState.Evaluating) {
            return Promise.reject(new Error('Cannot observe synchronous evaluation started outside this driver'));
        }
        if (handle.state === NativeModuleState.EvaluatingAsync ||
            handle.state === NativeModuleState.Evaluated ||
            handle.state === NativeModuleState.Failed) {
            const completion = handle.value.observeEvaluation().catch(error => {
                this.failures.set(handle, error);
                throw error;
            });
            this.evaluations.set(handle, completion);
            return completion;
        }
        return Promise.reject(new Error('Module evaluation is not active'));
    }

    evaluationError(module: NativeModuleHandle): unknown {
        const handle = asHandle(module);
        if (this.failures.has(handle)) return this.failures.get(handle);
        if (handle.state === NativeModuleState.Failed) {
            try {
                handle.value.evalSync();
            } catch (error) {
                this.failures.set(handle, error);
                return error;
            }
            throw new Error('Failed module did not retain its evaluation error');
        }
        return undefined;
    }
}

function asHandle(module: NativeModuleHandle): EngineModuleHandle {
    if (!(module instanceof EngineModuleHandle)) {
        throw new TypeError('Module handle belongs to another native driver');
    }
    return module;
}
