export enum NativeModuleState {
    Unlinked = 0,
    Linking = 1,
    Linked = 2,
    Evaluating = 3,
    EvaluatingAsync = 4,
    Evaluated = 5,
    Failed = 6,
    Disposed = 7,
}

export interface NativeModuleRequest {
    readonly specifier: string;
    readonly attributes?: Readonly<Record<string, string>>;
}

export interface NativeModuleHandle {
    readonly requests: readonly NativeModuleRequest[];
    readonly state: NativeModuleState;
    readonly isAsync: boolean;
    readonly result: unknown;
    readonly hasResult: boolean;
    dump(): Uint8Array;
    bind(name: string, value: unknown): void;
    enableOpenExports(): void;
    hideNamespaceExport(name: string): void;
    setDependency(index: number, target: NativeModuleHandle): void;
    setResult(value: unknown): void;
    setExport(name: string, value: unknown): boolean;
    setExportGetter(name: string, getter: () => unknown): boolean;
    evalSync(): void;
}

export interface NativeModuleTransaction {
    compile(source: string | Uint8Array | ArrayBuffer, id: string, hostNames?: string[]): NativeModuleHandle;
    restore(bytecode: Uint8Array, id: string, hostNames?: string[]): NativeModuleHandle;
    /** A thrown commit leaves the transaction unpublished and rollback-safe. */
    commit(): void;
    rollback(): void;
}

export interface NativeModuleDriver {
    runOutsideEvaluation<T>(callback: () => T): T;
    beginTransaction(): NativeModuleTransaction;
    initializeMeta(module: NativeModuleHandle, initialize: (meta: Record<string, unknown>) => void): void;
    module(module: NativeModuleHandle): CModuleEngine.Module;
    namespace(module: NativeModuleHandle): Record<string, unknown>;
    evaluate(module: NativeModuleHandle): Promise<unknown>;
    /** Observe a module already evaluating without starting or re-entering it. */
    observeEvaluation(module: NativeModuleHandle): Promise<void>;
    /** Return the original evaluation reason for a native Failed module. */
    evaluationError(module: NativeModuleHandle): unknown;
}
