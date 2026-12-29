import type { ModuleResolver } from '../resolve/index';
import { PackHandler } from '../resolve/protocols/pack';
import {
    decodePack,
    readBlob,
    readSourceBlob,
    type PackContainer,
    type PackModuleEntry,
    type ValidatedPackManifest,
} from './format';
import { log } from '../utils';
import type { VirtualFileStore } from '../utils/memfs';

const fs = import.meta.use('fs');
const engine = import.meta.use('engine');

export interface PackLoadStats {
    modules: number;
    bytes: number;
    readMs: number;
    decodeMs: number;
    totalMs: number;
}

/** Lazy 0-copy subarrays of one mapped .jspack blob. */
export class PackBlobStore implements VirtualFileStore {
    private readonly container: PackContainer;

    constructor(container: PackContainer) {
        this.container = container;
    }

    has(path: string): boolean {
        return this.entry(path) !== undefined;
    }

    /** Source fallback or non-source asset (0-copy). */
    get(path: string): Uint8Array | undefined {
        const entry = this.entry(path);
        if (!entry) return undefined;
        return readSourceBlob(this.container, entry, path);
    }

    /** 0-copy compiler artifact when its fingerprint matches; otherwise recompile. */
    bytecode(path: string): Uint8Array | undefined {
        const entry = this.entry(path);
        if (!entry || !entry.artifact || entry.artifact.fingerprint !== engine.versions.quickjs) {
            return undefined;
        }
        return readBlob(this.container, entry, path);
    }

    private entry(path: string): PackModuleEntry | undefined {
        const modules = this.container.manifest.modules;
        // hasOwnProperty: JSON manifest must not inherit Object.prototype traps.
        return Object.prototype.hasOwnProperty.call(modules, path) ? modules[path] : undefined;
    }
}

/** open: map+decode; install: PackBlobStore + pack: handler. Load: jsc → blob → source. */
export class PackSession {
    readonly manifest: ValidatedPackManifest;
    readonly store: PackBlobStore;
    readonly stats: PackLoadStats;
    private installed = false;

    private constructor(
        manifest: ValidatedPackManifest,
        store: PackBlobStore,
        stats: PackLoadStats,
    ) {
        this.manifest = manifest;
        this.store = store;
        this.stats = stats;
    }

    static open(jspackPath: string): PackSession {
        const started = Date.now();
        // One map: Uint8Array over fs.readFile ArrayBuffer; decodePack views into it.
        const mapped = new Uint8Array(fs.readFile(jspackPath));
        const readAt = Date.now();
        const container = decodePack(mapped);
        const decodeAt = Date.now();
        return new PackSession(container.manifest, new PackBlobStore(container), {
            modules: Object.keys(container.manifest.modules).length,
            bytes: mapped.byteLength,
            readMs: readAt - started,
            decodeMs: decodeAt - readAt,
            totalMs: decodeAt - started,
        });
    }

    /** Activate lazy store + pack: resolve. Re-install is safe (same store). */
    install(resolver: ModuleResolver): void {
        resolver.registerPackHandler(
            new PackHandler(this.manifest, attr => resolver.profileForRequest(attr, true)),
            this.store,
        );
        if (this.installed) return;
        this.installed = true;
        log.debug('pack', () =>
            `map ${this.stats.modules} modules (${this.stats.bytes}B): ` +
            `read=${this.stats.readMs}ms decode=${this.stats.decodeMs}ms ` +
            `total=${this.stats.totalMs}ms`);
    }
}
