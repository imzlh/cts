import {
    descriptorConflict,
    isStaticRequest,
    ModuleGraphError,
    ModuleRecordState,
    type ModuleDescriptor,
    type ModuleEvaluationResult,
    type ModuleIdentity,
    type ModuleRequest,
    type ModuleSource,
} from '../model/module';
import type { NativeModuleDriver, NativeModuleHandle, NativeModuleTransaction } from '../model/native';
import { ModuleRecord, type ModuleResultCapability } from './record';

export interface PrepareOptions {
    readonly hostNames?: readonly string[];
    readonly bytecode?: Uint8Array;
}
type GraphPublisher = (
    records: readonly ModuleRecord[],
    publishRecords: () => void,
    validate: () => void,
    commitNative: () => void,
    rollback: () => void,
) => readonly ModuleRecord[];

const graphPublishers = new WeakMap<ModuleGraph, GraphPublisher>();
const graphLookups = new WeakMap<ModuleGraph, (specPath: string) => ModuleRecord | undefined>();

export interface ModuleGraphTransaction {
    readonly epoch: number;
    prepare(identity: ModuleIdentity, source: ModuleSource, options?: PrepareOptions): ModuleRecord;
    connect(record: ModuleRecord, request: ModuleRequest, target: ModuleRecord, nativeIndex?: number): void;
    connectResolved(record: ModuleRecord, request: ModuleRequest, target: ModuleIdentity): void;
    connectUnknown(record: ModuleRecord, request: ModuleRequest): void;
    connectDeferred(record: ModuleRecord, request: ModuleRequest): void;
    dump(record: ModuleRecord): Uint8Array;
    hideNamespaceExport(record: ModuleRecord, name: string): void;
    bind(record: ModuleRecord, name: string, value: unknown): void;
    initializeMeta(record: ModuleRecord, initialize: (meta: Record<string, unknown>) => void): void;
    result(record: ModuleRecord): ModuleResultCapability;
    commit(): readonly ModuleRecord[];
    rollback(): void;
}

export class ModuleGraph {
    private readonly committed = new Map<string, ModuleRecord>();
    private readonly authority = Object.freeze({});
    private nextEpoch = 1;
    private publishing = false;

    constructor(private readonly driver: NativeModuleDriver) {
        graphLookups.set(this, specPath => {
            const record = this.committed.get(specPath);
            return record?.isPublished ? record : undefined;
        });
        graphPublishers.set(this, (records, publishRecords, validate, commitNative, rollback) =>
            this.publish(records, publishRecords, validate, commitNative, rollback));
    }

    begin(): ModuleGraphTransaction {
        return new GraphTransaction(this, this.nextEpoch++, this.authority, this.driver);
    }

    get(specPath: string): ModuleRecord | undefined {
        this.assertReadable();
        return graphLookups.get(this)?.(specPath);
    }

    records(): readonly ModuleRecord[] {
        this.assertReadable();
        return [...this.committed.values()].filter(record => record.isPublished);
    }

    module(record: ModuleRecord): CModuleEngine.Module {
        this.assertPublished(record);
        return record.module(this.authority);
    }

    evaluate(record: ModuleRecord): Promise<ModuleEvaluationResult> {
        this.assertPublished(record);
        return record.evaluate(this.authority);
    }

    requireSync(record: ModuleRecord): unknown {
        this.assertPublished(record);
        return record.requireSync(this.authority);
    }

    private assertPublished(record: ModuleRecord): void {
        this.assertReadable();
        const state = record.state;
        if (this.committed.get(record.id) !== record || state < ModuleRecordState.Linked || state === ModuleRecordState.Disposed) {
            throw new ModuleGraphError('ERR_MODULE_NOT_LINKED', `Module '${record.id}' is not linked`);
        }
    }

    private assertReadable(): void {
        if (this.publishing) {
            throw new ModuleGraphError('ERR_MODULE_GRAPH_BUSY', 'Module graph publication is in progress');
        }
    }

    private publish(
        records: readonly ModuleRecord[],
        publishRecords: () => void,
        validate: () => void,
        commitNative: () => void,
        rollback: () => void,
    ): readonly ModuleRecord[] {
        if (this.publishing) {
            rollback();
            throw new ModuleGraphError('ERR_MODULE_GRAPH_BUSY', 'Module graph publication is already in progress');
        }
        this.publishing = true;
        let inserted = 0;
        try {
            validate();
            for (const record of records) {
                if (this.committed.has(record.id)) {
                    throw new ModuleGraphError('ERR_MODULE_ALREADY_PUBLISHED', `Module '${record.id}' already exists in the graph`);
                }
                this.committed.set(record.id, record);
                inserted++;
            }
            commitNative();
            publishRecords();
            return records;
        } catch (error) {
            for (let index = 0; index < inserted; index++) {
                const record = records[index];
                if (this.committed.get(record.id) === record) this.committed.delete(record.id);
            }
            rollback();
            throw error;
        } finally {
            this.publishing = false;
        }
    }
}

class GraphTransaction implements ModuleGraphTransaction {
    private readonly nativeTransaction: NativeModuleTransaction;
    private readonly staged = new Map<string, ModuleRecord>();
    private readonly handles = new Map<ModuleRecord, NativeModuleHandle>();
    private readonly capabilities = new Map<ModuleRecord, ModuleResultCapability>();
    private closed = false;
    private readonly publication = { published: false };

    constructor(
        private readonly graph: ModuleGraph,
        readonly epoch: number,
        private readonly authority: object,
        private readonly driver: NativeModuleDriver,
    ) {
        this.nativeTransaction = driver.beginTransaction();
    }

    prepare(identity: ModuleIdentity, source: ModuleSource, options: PrepareOptions = {}): ModuleRecord {
        this.assertOpen();
        const canonicalIdentity = Object.freeze({ ...identity });
        const descriptor = Object.freeze({ ...source.descriptor });
        const existing = this.graph.get(canonicalIdentity.specPath) ?? this.staged.get(canonicalIdentity.specPath);
        if (existing) {
            const conflict = descriptorConflict(existing.descriptor, descriptor);
            if (conflict) throw new ModuleGraphError('ERR_MODULE_IDENTITY_CONFLICT', `Module '${canonicalIdentity.specPath}' conflicts: ${conflict}`);
            return existing;
        }
        const hostNames = options.hostNames ? [...options.hostNames] : undefined;
        const native = options.bytecode === undefined
            ? this.nativeTransaction.compile(source.source, canonicalIdentity.specPath, hostNames)
            : this.nativeTransaction.restore(options.bytecode, canonicalIdentity.specPath, hostNames);
        const record = new ModuleRecord(canonicalIdentity, descriptor, native, this.driver, this.epoch,
            this.authority, () => this.publication.published);
        record.markPrepared(this.authority);
        this.staged.set(canonicalIdentity.specPath, record);
        this.handles.set(record, native);
        return record;
    }

    connect(record: ModuleRecord, request: ModuleRequest, target: ModuleRecord, nativeIndex?: number): void {
        this.assertOpen();
        this.assertOwned(record);
        const stagedTarget = this.staged.get(target.id);
        const committedTarget = this.graph.get(target.id);
        if (stagedTarget !== target && committedTarget !== target) {
            throw new ModuleGraphError('ERR_MODULE_TARGET_OWNER', `Dependency '${target.id}' belongs to another module graph`);
        }
        if (target.state < ModuleRecordState.Linked && stagedTarget !== target) {
            throw new ModuleGraphError('ERR_MODULE_TARGET_UNLINKED', `Dependency '${target.id}' is not linked`);
        }
        if (target.state === ModuleRecordState.Disposed) {
            throw new ModuleGraphError('ERR_MODULE_TARGET_INVALID', `Dependency '${target.id}' is not usable`);
        }
        record.attach(this.authority, request, target, nativeIndex);
    }

    connectUnknown(record: ModuleRecord, request: ModuleRequest): void {
        this.assertOpen();
        this.assertOwned(record);
        record.attachUnknown(this.authority, request);
    }

    connectDeferred(record: ModuleRecord, request: ModuleRequest): void {
        this.assertOpen();
        this.assertOwned(record);
        record.attachDeferred(this.authority, request);
    }

    connectResolved(record: ModuleRecord, request: ModuleRequest, target: ModuleIdentity): void {
        this.assertOpen();
        this.assertOwned(record);
        if (isStaticRequest(request)) {
            throw new ModuleGraphError('ERR_MODULE_NATIVE_SLOT_REQUIRED', `Static import '${request.specifier}' must connect to a prepared module`);
        }
        record.attachResolved(this.authority, request, target);
    }

    bind(record: ModuleRecord, name: string, value: unknown): void {
        this.assertOpen();
        this.assertOwned(record);
        record.bindHost(this.authority, name, value);
    }

    dump(record: ModuleRecord): Uint8Array {
        this.assertOpen();
        this.assertOwned(record);
        return this.handles.get(record)!.dump();
    }

    hideNamespaceExport(record: ModuleRecord, name: string): void {
        this.assertOpen();
        this.assertOwned(record);
        this.handles.get(record)!.hideNamespaceExport(name);
    }

    initializeMeta(record: ModuleRecord, initialize: (meta: Record<string, unknown>) => void): void {
        this.assertOpen();
        this.assertOwned(record);
        record.initializeMeta(this.authority, initialize);
    }

    result(record: ModuleRecord): ModuleResultCapability {
        this.assertOpen();
        this.assertOwned(record);
        let capability = this.capabilities.get(record);
        if (!capability) {
            capability = record.createResultCapability(this.authority);
            this.capabilities.set(record, capability);
        }
        return capability;
    }

    commit(): readonly ModuleRecord[] {
        this.assertOpen();
        const records = [...this.staged.values()];
        const publish = graphPublishers.get(this.graph);
        if (!publish) throw new ModuleGraphError('ERR_MODULE_GRAPH_INVALID', 'Module graph is not initialized');
        this.closed = true;
        return publish(records, () => {
            this.publication.published = true;
        }, () => this.validateRecords(records), () => {
            for (const record of records) {
                for (const edge of record.edges) {
                    if (edge.nativeIndex === undefined) continue;
                    const target = record.nativeTargetAt(this.authority, edge.nativeIndex);
                    if (!target) throw new ModuleGraphError('ERR_MODULE_EDGE_MISSING', `Missing dependency ${edge.nativeIndex} in ${record.id}`);
                    record.bindDependency(this.authority, edge.nativeIndex, target);
                }
            }
            this.nativeTransaction.commit();
        }, () => {
            this.rollbackStaged(records);
        });
    }

    rollback(): void {
        if (this.closed) return;
        try {
            this.nativeTransaction.rollback();
        } finally {
            for (const record of this.staged.values()) record.dispose(this.authority);
            this.closed = true;
        }
    }

    private validateRecords(records: readonly ModuleRecord[]): void {
        const getCommitted = graphLookups.get(this.graph);
        if (!getCommitted) throw new ModuleGraphError('ERR_MODULE_GRAPH_INVALID', 'Module graph is not initialized');
        for (const record of records) {
            if (record.state !== ModuleRecordState.Prepared) throw new ModuleGraphError('ERR_MODULE_STATE', `Module '${record.id}' is not prepared`);
            const existing = getCommitted(record.id);
            if (existing && existing !== record) throw new ModuleGraphError('ERR_MODULE_ALREADY_PUBLISHED', `Module '${record.id}' was published by another transaction`);
            for (const target of record.dependencyRecords) {
                const stagedTarget = this.staged.get(target.id);
                const committedTarget = getCommitted(target.id);
                if (stagedTarget !== target && committedTarget !== target) {
                    throw new ModuleGraphError('ERR_MODULE_TARGET_OWNER', `Dependency '${target.id}' belongs to another module graph`);
                }
                if (target.state === ModuleRecordState.Disposed ||
                    (stagedTarget !== target && target.state < ModuleRecordState.Linked)) {
                    throw new ModuleGraphError('ERR_MODULE_TARGET_INVALID', `Dependency '${target.id}' is not usable`);
                }
                if (stagedTarget === target && target.state !== ModuleRecordState.Prepared) {
                    throw new ModuleGraphError('ERR_MODULE_TARGET_INVALID', `Dependency '${target.id}' is not prepared`);
                }
            }
            for (let index = 0; index < record.nativeRequests.length; index++) {
                if (!record.nativeTargetAt(this.authority, index)) throw new ModuleGraphError('ERR_MODULE_EDGE_MISSING', `Missing dependency ${index} in ${record.id}`);
            }
        }
    }

    private rollbackStaged(records: readonly ModuleRecord[]): void {
        try { this.nativeTransaction.rollback(); } catch { /* preserve the original link error */ }
        for (const record of records) record.dispose(this.authority);
    }

    private assertOwned(record: ModuleRecord): void {
        if (this.staged.get(record.id) !== record) throw new ModuleGraphError('ERR_MODULE_TRANSACTION_OWNER', `Module '${record.id}' belongs to another transaction`);
    }

    private assertOpen(): void {
        if (this.closed) throw new ModuleGraphError('ERR_MODULE_TRANSACTION_CLOSED', 'Module transaction is closed');
    }
}
