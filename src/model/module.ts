import { ModuleOperation, type ImportRequest } from '../types';

export type { ImportRequest, ModuleOperation } from '../types';

export enum PayloadKind {
    JavaScript = 0,
    Json = 1,
    Wasm = 2,
    Text = 3,
    Bytes = 4,
}

export interface ModuleIdentity {
    readonly specPath: string;
}

export interface ModuleDescriptor {
    readonly payloadKind: PayloadKind;
    readonly sourceDigest: string;
    readonly lang?: string;
}

export interface ModuleSource {
    readonly source: string | Uint8Array | ArrayBuffer;
    readonly descriptor: ModuleDescriptor;
}

/** A scanner occurrence; its ordinal is distinct from a native import slot. */
export type ModuleRequest = ImportRequest & {
    readonly ordinal: number;
    readonly attributes?: Readonly<Record<string, unknown>>;
};

export function isStaticRequest(request: ModuleRequest): boolean {
    return request.operation === ModuleOperation.StaticImport;
}

export interface ModuleEdge {
    readonly request: ModuleRequest;
    readonly target?: ModuleIdentity;
    readonly nativeIndex?: number;
    readonly deferred?: true;
}

export enum ModuleRecordState {
    Staged = 0,
    Prepared = 1,
    Linked = 2,
    Evaluating = 3,
    EvaluatingAsync = 4,
    Evaluated = 5,
    Failed = 6,
    Disposed = 7,
}

/** A live result slot. `undefined` is a valid value after replacement. */
export class ModuleResultSlot {
    private current: unknown;
    private initialized = false;
    private replaced = false;

    get hasValue(): boolean {
        return this.initialized;
    }

    get hasReplacement(): boolean {
        return this.replaced;
    }

    initialize(value: unknown): void {
        if (this.initialized) return;
        this.current = value;
        this.initialized = true;
    }

    replace(value: unknown): void {
        this.current = value;
        this.initialized = true;
        this.replaced = true;
    }

    read(): unknown {
        if (!this.hasValue) {
            throw new ModuleGraphError('ERR_MODULE_RESULT_UNAVAILABLE', 'Module result is not initialized');
        }
        return this.current;
    }
}

export function sameAttributes(
    left?: Readonly<Record<string, unknown>>,
    right?: Readonly<Record<string, unknown>>,
): boolean {
    const leftKeys = left ? Object.keys(left) : [];
    const rightKeys = right ? Object.keys(right) : [];
    return leftKeys.length === rightKeys.length && leftKeys.every(key =>
        right !== undefined && Object.hasOwn(right, key) && left?.[key] === right[key]);
}

export interface ModuleEvaluationResult {
    readonly namespace: Record<string, unknown>;
    readonly resultSlot: Pick<ModuleResultSlot, 'hasValue' | 'hasReplacement' | 'read'>;
}

export class ModuleGraphError extends Error {
    override readonly name = 'ModuleGraphError';

    constructor(readonly code: string, message: string, options?: { cause?: unknown }) {
        super(message, options);
    }
}

export function descriptorConflict(existing: ModuleDescriptor, incoming: ModuleDescriptor): string | null {
    if (existing.payloadKind !== incoming.payloadKind) {
        return `payload kind ${existing.payloadKind} differs from ${incoming.payloadKind}`;
    }
    if (existing.sourceDigest !== incoming.sourceDigest) {
        return `source digest ${existing.sourceDigest} differs from ${incoming.sourceDigest}`;
    }
    if (existing.lang !== incoming.lang) {
        return `source language ${existing.lang} differs from ${incoming.lang}`;
    }
    return null;
}
