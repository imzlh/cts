import { ModuleOperation, freezeImportRequest, type ImportRequest, type ModuleInfo, type FileKind, type ResolvedImportEdge, type ResolvedImportEdgeKey, type ResolvedImportEdgeQuery } from './types';
import { joinPaths, dirname, resolvePath, toPosixPath, ensureDir, errMsg, isRecord, log, getMemoryTier } from './utils';

const sqlite3 = import.meta.use('sqlite3');
const fs = import.meta.use('fs');

const DB_FILENAME = 'cts.lock';
const LOCK_SCHEMA_VERSION = 6;
type LockRow = CModuleSQLite3.SqliteRow;

function freezeResolvedImportEdge(edge: ResolvedImportEdge): ResolvedImportEdge {
    if (typeof edge.parentSpecPath !== 'string' || !edge.parentSpecPath ||
        typeof edge.specifier !== 'string' ||
        (edge.operation !== ModuleOperation.StaticImport &&
         edge.operation !== ModuleOperation.DynamicImport &&
         edge.operation !== ModuleOperation.Require) ||
        !Number.isSafeInteger(edge.occurrence) || edge.occurrence < 0 ||
        !Number.isSafeInteger(edge.policyVersion) || edge.policyVersion < 0 ||
        typeof edge.childSpecPath !== 'string' || !edge.childSpecPath) {
        throw new TypeError('Invalid resolved import edge');
    }
    const hasStart = edge.specifierStart !== undefined;
    const hasEnd = edge.specifierEnd !== undefined;
    if (hasStart !== hasEnd || (hasStart && (!Number.isSafeInteger(edge.specifierStart) ||
        !Number.isSafeInteger(edge.specifierEnd) || edge.specifierStart! < 0 ||
        edge.specifierEnd! <= edge.specifierStart!))) {
        throw new TypeError('Invalid resolved import edge source range');
    }
    if (!Array.isArray(edge.conditions) || !edge.conditions.every(condition => typeof condition === 'string')) {
        throw new TypeError('Invalid resolved import edge conditions');
    }
    const conditions = [...new Set(edge.conditions)].sort();
    if (conditions.length !== edge.conditions.length) throw new TypeError('Resolved import edge conditions must be unique');
    if (edge.attributes === null || typeof edge.attributes !== 'object' || Array.isArray(edge.attributes)) {
        throw new TypeError('Invalid resolved import edge attributes');
    }
    const attributes: Record<string, string> = Object.create(null);
    for (const key of Object.keys(edge.attributes).sort()) {
        const value = edge.attributes[key];
        if (typeof value !== 'string') throw new TypeError(`Invalid resolved import edge attribute "${key}"`);
        attributes[key] = value;
    }
    return Object.freeze({
        parentSpecPath: edge.parentSpecPath,
        occurrence: edge.occurrence,
        operation: edge.operation,
        specifier: edge.specifier,
        conditions: Object.freeze(conditions),
        attributes: Object.freeze(attributes),
        policyVersion: edge.policyVersion,
        childSpecPath: edge.childSpecPath,
        ...(hasStart ? { specifierStart: edge.specifierStart, specifierEnd: edge.specifierEnd } : {}),
    });
}

function isResolvedImportEdge(value: unknown): value is ResolvedImportEdge {
    if (value === null || typeof value !== 'object') return false;
    const edge = value as Record<string, unknown>;
    if (!Array.isArray(edge.conditions) || !edge.conditions.every(condition => typeof condition === 'string') ||
        edge.attributes === null || typeof edge.attributes !== 'object' || Array.isArray(edge.attributes)) return false;
    try {
        freezeResolvedImportEdge(value as ResolvedImportEdge);
        return true;
    } catch {
        return false;
    }
}

function resolvedEdgeKey(edge: ResolvedImportEdgeKey): string {
    return JSON.stringify([
        edge.parentSpecPath,
        edge.occurrence,
        edge.operation,
        edge.specifier,
        edge.conditions,
        edge.attributes,
        edge.policyVersion,
    ]);
}

function resolvedEdgeQueryKey(edge: ResolvedImportEdgeQuery): string {
    return JSON.stringify([
        edge.parentSpecPath,
        edge.operation,
        edge.specifier,
        edge.conditions,
        edge.attributes,
        edge.policyVersion,
    ]);
}

function freezeResolvedImportEdgeQuery(query: ResolvedImportEdgeQuery): ResolvedImportEdgeQuery {
    const normalized = freezeResolvedImportEdge({
        ...query,
        occurrence: 0,
        childSpecPath: '<query>',
    });
    const { parentSpecPath, specifier, operation, conditions, attributes, policyVersion } = normalized;
    return Object.freeze({ parentSpecPath, specifier, operation, conditions, attributes, policyVersion });
}

function isImportRequest(value: unknown): value is ImportRequest {
    if (value === null || typeof value !== 'object') return false;
    const request = value as Record<string, unknown>;
    const runtimeUnknown = request.runtimeUnknown === true && request.specifier === null;
    if ((!runtimeUnknown && (typeof request.specifier !== 'string' || request.runtimeUnknown === true)) ||
        (request.operation !== ModuleOperation.StaticImport &&
         request.operation !== ModuleOperation.DynamicImport &&
         request.operation !== ModuleOperation.Require)) return false;
    if (runtimeUnknown && (request.specifierStart === undefined || request.specifierEnd === undefined)) return false;
    if (request.specifierStart === undefined && request.specifierEnd === undefined) return true;
    return Number.isSafeInteger(request.specifierStart) && Number.isSafeInteger(request.specifierEnd) &&
        typeof request.specifierStart === 'number' && typeof request.specifierEnd === 'number' &&
        request.specifierStart >= 0 && request.specifierEnd > request.specifierStart;
}

function unlinkIfExists(path: string): void {
    try {
        if (fs.exists(path)) fs.unlink(path);
    } catch {}
}

function closeDbQuietly(db: CModuleSQLite3.Sqlite3Handle): void {
    try {
        db.close();
    } catch {}
}

function isCorruptLock(error: unknown): boolean {
    if (!isRecord(error) || typeof error.errno !== 'number') return false;
    const code = error.errno & 0xff;
    return code === 11 || code === 26; // SQLITE_CORRUPT / SQLITE_NOTADB
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS modules (
    spec  TEXT PRIMARY KEY,
    local TEXT NOT NULL,
    kind  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sources (
    key  TEXT PRIMARY KEY,
    spec TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS imports (
    spec TEXT PRIMARY KEY,
    deps TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS import_requests (
    spec TEXT PRIMARY KEY,
    requests TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS resolved_edges (
    parent TEXT NOT NULL,
    occurrence INTEGER NOT NULL CHECK (occurrence >= 0),
    operation INTEGER NOT NULL CHECK (operation IN (0, 1, 2)),
    specifier TEXT NOT NULL,
    conditions TEXT NOT NULL,
    attributes TEXT NOT NULL,
    policy_version INTEGER NOT NULL CHECK (policy_version >= 0),
    target TEXT NOT NULL,
    specifier_start INTEGER,
    specifier_end INTEGER,
    PRIMARY KEY (parent, occurrence, operation, specifier, conditions, attributes, policy_version),
    CHECK ((specifier_start IS NULL AND specifier_end IS NULL) OR
           (specifier_start >= 0 AND specifier_end > specifier_start))
);
CREATE INDEX IF NOT EXISTS resolved_edges_request_idx
    ON resolved_edges (parent, operation, specifier, conditions, attributes, policy_version);
CREATE TABLE IF NOT EXISTS bins (
    name TEXT PRIMARY KEY,
    path TEXT NOT NULL,
    pkg  TEXT NOT NULL
);
`;

export class LockStore {
    private static readonly openStores = new Set<LockStore>();

    /** Does a persisted lock file exist in `dir`? Used to decide read-only reuse. */
    static existsAt(dir: string): boolean {
        return fs.exists(joinPaths(toPosixPath(dir), DB_FILENAME));
    }

    /** On-disk path of the lock (may not exist yet when in-memory/read-only). */
    get path(): string { return this.dbPath; }
    /** True when this store persists writes to disk. */
    get writable(): boolean { return !this.readOnly && !this.disabled; }
    /** False for --no-lock / packed runtimes: no SQLite handle is opened. */
    get enabled(): boolean { return !this.disabled; }

    private db: CModuleSQLite3.Sqlite3Handle | null = null;
    private readonly statements = new Map<string, CModuleSQLite3.Sqlite3Stmt>();
    private loadError: Error | null = null;
    private recoveredInvalidLock = false;
    private readonly dbPath: string;
    private readonly readOnly: boolean;
    private readonly disabled: boolean;

    private readonly pendingModules = new Map<string, ModuleInfo>();
    private readonly pendingSources = new Map<string, string>();
    private readonly pendingImports = new Map<string, string[]>();
    private readonly pendingImportRequests = new Map<string, readonly ImportRequest[]>();
    private readonly pendingResolvedImportEdges = new Map<string, ResolvedImportEdge>();
    private readonly pendingResolvedImportEdgeParents = new Set<string>();
    private readonly resolvedImportEdgeCache = new Map<string, ResolvedImportEdge | null>();
    private readonly resolvedImportEdgeQueryCache = new Map<string, readonly ResolvedImportEdge[] | null>();
    private readonly pendingBins = new Map<string, { path: string; pkg: string }>();
    private readonly pendingRemovedBinPkgs = new Set<string>();
    private readonly moduleCache = new Map<string, ModuleInfo | null>();
    private readonly sourceCache = new Map<string, string | null>();
    private readonly importCache = new Map<string, string[] | null>();
    private readonly importRequestCache = new Map<string, readonly ImportRequest[] | null>();
    private readonly binCache = new Map<string, { path: string; pkg: string } | null>();

    constructor(lockDir: string, readOnly: boolean, disabled = false) {
        this.readOnly = readOnly;
        this.disabled = disabled;
        const dir = toPosixPath(lockDir);
        this.dbPath = joinPaths(dir, DB_FILENAME);
    }

    static closeAll(): void {
        for (const store of [...LockStore.openStores]) {
            try {
                store.close();
            } catch (e) {
                log.warn('lock', `close failed: ${errMsg(e)}`);
            }
        }
    }

    static closeAllFast(): void {
        for (const store of [...LockStore.openStores]) {
            try {
                store.closeFast();
            } catch (e) {
                log.debug('lock', () => `fast close failed: ${errMsg(e)}`);
            }
        }
    }

    private markOpen(): void {
        LockStore.openStores.add(this);
    }

    private cleanupSidecars(): void {
        for (const suffix of ['-wal', '-shm']) {
            unlinkIfExists(this.dbPath + suffix);
        }
    }

    load(): void {
        if (this.disabled) return;
        if (this.db || this.loadError) return;

        if (!this.readOnly) {
            try {
                ensureDir(dirname(this.dbPath));
            } catch {}
        }

        try {
            const existed = fs.exists(this.dbPath);
            if (this.readOnly) {
                if (existed) {
                    this.db = sqlite3.open(this.dbPath, sqlite3.O_READONLY);
                    this.db.busyTimeout(3000);
                    const schemaVersion = this.readSchemaVersion(this.db);
                    if (schemaVersion !== LOCK_SCHEMA_VERSION) {
                        this.loadError = this.schemaError(schemaVersion);
                        log.warn('lock', this.loadError.message);
                        closeDbQuietly(this.db);
                        this.db = null;
                        return;
                    }
                    this.markOpen();
                    log.debug('lock', () => `opened ${this.dbPath}`);
                    return;
                }
                this.db = sqlite3.open('', sqlite3.O_CREATE | sqlite3.O_READWRITE | sqlite3.O_MEMORY);
            } else {
                this.db = sqlite3.open(this.dbPath, sqlite3.O_CREATE | sqlite3.O_READWRITE);
                this.db.busyTimeout(3000);
                const schemaVersion = existed ? this.readSchemaVersion(this.db) : LOCK_SCHEMA_VERSION;
                if (schemaVersion !== LOCK_SCHEMA_VERSION) {
                    closeDbQuietly(this.db);
                    this.db = null;
                    if (schemaVersion > LOCK_SCHEMA_VERSION) {
                        this.loadError = this.schemaError(schemaVersion);
                        log.warn('lock', this.loadError.message);
                        return;
                    }
                    if (!this.recoveredInvalidLock) {
                        this.recoveredInvalidLock = true;
                        if (!this.backupInvalidLock()) return;
                        this.load();
                        return;
                    }
                    this.loadError = this.schemaError(schemaVersion);
                    return;
                }
            }

            const db = this.db;
            db.exec('PRAGMA journal_mode = DELETE');
            db.exec('PRAGMA synchronous = NORMAL');
            db.exec(`PRAGMA cache_size = ${{ low: -256, normal: -2000, high: -8000 }[getMemoryTier()] ?? -2000}`);
            db.exec('PRAGMA temp_store = MEMORY');
            db.exec(SCHEMA);
            if (!existed) db.exec(`PRAGMA user_version = ${LOCK_SCHEMA_VERSION}`);
        } catch (e) {
            log.warn('lock', `open failed: ${errMsg(e)}`);
            if (this.db) closeDbQuietly(this.db);
            this.db = null;
            if (!this.readOnly && !this.recoveredInvalidLock && isCorruptLock(e)) {
                this.recoveredInvalidLock = true;
                if (!this.backupInvalidLock()) return;
                this.load();
                return;
            }
            this.loadError = new Error(`Cannot open lock at ${this.dbPath}: ${errMsg(e)}`, { cause: e });
            return;
        }

        this.markOpen();
        log.debug('lock', () => `opened ${this.dbPath}`);
    }

    private schemaError(version: number): Error {
        const message = `unsupported lock schema at ${this.dbPath} (found ${version}, expected ${LOCK_SCHEMA_VERSION})`;
        if (version > LOCK_SCHEMA_VERSION) {
            return new Error(`${message}; use a newer cno; original lock preserved`);
        }
        const lockDir = resolvePath(dirname(this.dbPath));
        return new Error(`${message}; run cno cache with --lock-dir pointing to ${JSON.stringify(lockDir)} and pass the project entry explicitly`);
    }

    private backupInvalidLock(): boolean {
        const bak = `${this.dbPath}.bak`;
        try {
            fs.rename(this.dbPath, bak);
        } catch (error) {
            this.loadError = new Error(`Cannot back up lock at ${this.dbPath} to ${bak}: ${errMsg(error)}`, { cause: error });
            log.warn('lock', this.loadError.message);
            return false;
        }
        this.cleanupSidecars();
        return true;
    }

    private readSchemaVersion(db: CModuleSQLite3.Sqlite3Handle): number {
        const statement = db.prepare('PRAGMA user_version');
        try {
            const rows = statement.all();
            return Number(rows[0]?.user_version ?? -1);
        } finally {
            statement.finalize();
        }
    }

    private getDb(): CModuleSQLite3.Sqlite3Handle | null {
        if (this.disabled) return null;
        if (!this.db) this.load();
        return this.db;
    }

    private query(sql: string, params: CModuleSQLite3.SqliteValue[] = []): LockRow[] {
        const db = this.getDb(); if (!db) return [];
        try {
            let stmt = this.statements.get(sql);
            if (!stmt) {
                stmt = db.prepare(sql);
                this.statements.set(sql, stmt);
            }
            return stmt.all(params);
        } catch (e) {
            const stmt = this.statements.get(sql);
            if (stmt) {
                try { stmt.finalize(); } catch {}
                this.statements.delete(sql);
            }
            log.debug('lock', () => `query failed: ${e}`);
            return [];
        }
    }

    private exec(sql: string, params: CModuleSQLite3.SqliteValue[]): void {
        const db = this.getDb(); if (!db) return;
        let stmt = this.statements.get(sql);
        if (!stmt) {
            stmt = db.prepare(sql);
            this.statements.set(sql, stmt);
        }
        stmt.run(params);
    }

    private finalizeStatements(): void {
        for (const stmt of this.statements.values()) {
            try { stmt.finalize(); } catch {}
        }
        this.statements.clear();
    }

    private clearReadCaches(): void {
        this.moduleCache.clear();
        this.sourceCache.clear();
        this.importCache.clear();
        this.importRequestCache.clear();
        this.resolvedImportEdgeCache.clear();
        this.resolvedImportEdgeQueryCache.clear();
        this.binCache.clear();
    }

    private hasPendingWrites(): boolean {
        return this.pendingModules.size > 0
            || this.pendingSources.size > 0
            || this.pendingImports.size > 0
            || this.pendingImportRequests.size > 0
            || this.pendingResolvedImportEdges.size > 0
            || this.pendingResolvedImportEdgeParents.size > 0
            || this.pendingBins.size > 0
            || this.pendingRemovedBinPkgs.size > 0;
    }

    private clearPendingWrites(): void {
        this.pendingModules.clear();
        this.pendingSources.clear();
        this.pendingImports.clear();
        this.pendingImportRequests.clear();
        this.pendingResolvedImportEdges.clear();
        this.pendingResolvedImportEdgeParents.clear();
        this.pendingBins.clear();
        this.pendingRemovedBinPkgs.clear();
    }

    private rollbackQuietly(db: CModuleSQLite3.Sqlite3Handle): void {
        // Rollback is best-effort; it must not mask the original flush failure.
        try {
            db.exec('ROLLBACK');
        } catch {}
    }

    private applyPendingWrites(): void {
        if (!this.writable) return;
        if (this.loadError) throw this.loadError;
        if (!this.hasPendingWrites()) return;
        const db = this.getDb();
        if (!db) throw this.loadError ?? new Error(`Cannot open lock at ${this.dbPath}`);
        try {
            db.exec('BEGIN IMMEDIATE');
            for (const pkg of this.pendingRemovedBinPkgs)
                this.exec('DELETE FROM bins WHERE pkg = ?', [pkg]);
            for (const info of this.pendingModules.values())
                this.exec('INSERT OR REPLACE INTO modules (spec, local, kind) VALUES (?, ?, ?)',
                    [info.specPath, info.localPath, info.fileKind]);
            for (const [key, spec] of this.pendingSources)
                this.exec('INSERT OR REPLACE INTO sources (key, spec) VALUES (?, ?)', [key, spec]);
            for (const [spec, deps] of this.pendingImports)
                this.exec('INSERT OR REPLACE INTO imports (spec, deps) VALUES (?, ?)', [spec, JSON.stringify(deps)]);
            for (const [spec, requests] of this.pendingImportRequests)
                this.exec('INSERT OR REPLACE INTO import_requests (spec, requests) VALUES (?, ?)', [spec, JSON.stringify(requests)]);
            for (const parent of this.pendingResolvedImportEdgeParents)
                this.exec('DELETE FROM resolved_edges WHERE parent = ?', [parent]);
            for (const edge of this.pendingResolvedImportEdges.values())
                if (this.pendingResolvedImportEdgeParents.has(edge.parentSpecPath))
                    this.writeResolvedImportEdge(edge);
            for (const edge of this.pendingResolvedImportEdges.values())
                if (!this.pendingResolvedImportEdgeParents.has(edge.parentSpecPath))
                    this.writeResolvedImportEdge(edge);
            for (const [name, bin] of this.pendingBins)
                this.exec('INSERT OR REPLACE INTO bins (name, path, pkg) VALUES (?, ?, ?)',
                    [name, bin.path, bin.pkg]);
            db.exec('COMMIT');
            this.clearPendingWrites();
        } catch (e) {
            this.rollbackQuietly(db);
            this.finalizeStatements();
            throw e;
        }
    }

    private writeResolvedImportEdge(edge: ResolvedImportEdge): void {
        this.exec('INSERT OR REPLACE INTO resolved_edges '
            + '(parent, occurrence, operation, specifier, conditions, attributes, policy_version, target, specifier_start, specifier_end) '
            + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
            edge.parentSpecPath,
            edge.occurrence,
            edge.operation,
            edge.specifier,
            JSON.stringify(edge.conditions),
            JSON.stringify(edge.attributes),
            edge.policyVersion,
            edge.childSpecPath,
            edge.specifierStart ?? null,
            edge.specifierEnd ?? null,
        ]);
    }

    getModule(sp: string): ModuleInfo | undefined {
        const pending = this.pendingModules.get(sp);
        if (pending !== undefined) return pending;
        const cached = this.moduleCache.get(sp);
        if (cached !== undefined) return cached ?? undefined;
        const rows = this.query('SELECT local, kind FROM modules WHERE spec = ?', [sp]);
        if (!rows.length) {
            this.moduleCache.set(sp, null);
            return undefined;
        }
        const r = rows[0];
        const info = { specPath: sp, localPath: String(r.local), fileKind: r.kind as FileKind };
        this.moduleCache.set(sp, info);
        return info;
    }

    findModuleSpecsByPrefix(prefix: string): string[] {
        const specs = new Set<string>();
        for (const spec of this.pendingModules.keys()) {
            if (spec.startsWith(prefix)) specs.add(spec);
        }
        const rows = this.query('SELECT spec FROM modules WHERE spec LIKE ?', [`${prefix}%`]);
        for (const row of rows) {
            if (typeof row.spec === 'string') specs.add(row.spec);
        }
        return [...specs];
    }

    getSource(spec: string, parent: string): string | undefined {
        return this.getSourceByKey(`${spec}\0${parent}`);
    }

    getSourceByKey(key: string): string | undefined {
        const pending = this.pendingSources.get(key);
        if (pending !== undefined) return pending;
        const cached = this.sourceCache.get(key);
        if (cached !== undefined) return cached ?? undefined;
        const rows = this.query('SELECT spec FROM sources WHERE key = ?', [key]);
        const spec = rows.length ? String(rows[0].spec) : null;
        this.sourceCache.set(key, spec);
        return spec ?? undefined;
    }

    getBin(name: string): { path: string; pkg: string } | undefined {
        const pending = this.pendingBins.get(name);
        if (pending !== undefined) return pending;
        const cached = this.binCache.get(name);
        if (cached !== undefined) return cached ?? undefined;
        const rows = this.query('SELECT path, pkg FROM bins WHERE name = ?', [name]);
        if (!rows.length) {
            this.binCache.set(name, null);
            return undefined;
        }
        const bin = { path: String(rows[0].path), pkg: String(rows[0].pkg) };
        if (this.pendingRemovedBinPkgs.has(bin.pkg)) {
            this.binCache.set(name, null);
            return undefined;
        }
        this.binCache.set(name, bin);
        return bin;
    }

    getImports(spec: string): string[] | undefined {
        const pending = this.pendingImports.get(spec);
        // [] is a valid warm hit (no static imports), not a miss.
        if (pending !== undefined) return pending;
        const cached = this.importCache.get(spec);
        if (cached !== undefined) return cached === null ? undefined : cached;
        const rows = this.query('SELECT deps FROM imports WHERE spec = ?', [spec]);
        if (!rows.length || typeof rows[0].deps !== 'string') {
            this.importCache.set(spec, null);
            return undefined;
        }
        try {
            const deps = JSON.parse(rows[0].deps);
            if (!Array.isArray(deps) || !deps.every(dep => typeof dep === 'string')) {
                this.importCache.set(spec, null);
                return undefined;
            }
            const frozen = Object.freeze(deps) as string[];
            this.importCache.set(spec, frozen);
            return frozen;
        } catch {
            this.importCache.set(spec, null);
            return undefined;
        }
    }

    setModule(info: ModuleInfo): void {
        if (this.readOnly) return;
        this.pendingModules.set(info.specPath, info);
        this.moduleCache.set(info.specPath, info);
    }

    setSource(spec: string, parent: string, sp: string): void {
        this.setSourceByKey(`${spec}\0${parent}`, sp);
    }

    setSourceByKey(key: string, sp: string): void {
        if (this.readOnly) return;
        this.pendingSources.set(key, sp);
        this.sourceCache.set(key, sp);
    }

    setImports(spec: string, deps: string[]): void {
        if (this.readOnly) return;
        // Frozen so getImports can hand out the array without cloning.
        const copy = Object.freeze(deps.slice()) as string[];
        this.pendingImports.set(spec, copy);
        this.importCache.set(spec, copy);
    }

    getImportRequests(spec: string): readonly ImportRequest[] | undefined {
        const pending = this.pendingImportRequests.get(spec);
        if (pending !== undefined) return pending;
        const cached = this.importRequestCache.get(spec);
        if (cached !== undefined) return cached === null ? undefined : cached;
        const rows = this.query('SELECT requests FROM import_requests WHERE spec = ?', [spec]);
        if (!rows.length || typeof rows[0].requests !== 'string') {
            this.importRequestCache.set(spec, null);
            return undefined;
        }
        try {
            const requests = JSON.parse(rows[0].requests);
            if (!Array.isArray(requests) || !requests.every(isImportRequest)) {
                this.importRequestCache.set(spec, null);
                return undefined;
            }
            const frozen = Object.freeze(requests.map(request => freezeImportRequest(request))) as readonly ImportRequest[];
            this.importRequestCache.set(spec, frozen);
            return frozen;
        } catch {
            this.importRequestCache.set(spec, null);
            return undefined;
        }
    }

    setImportRequests(spec: string, requests: readonly ImportRequest[]): void {
        if (this.readOnly) return;
        const copy = Object.freeze(requests.map(request => freezeImportRequest(request))) as readonly ImportRequest[];
        this.pendingImportRequests.set(spec, copy);
        this.importRequestCache.set(spec, copy);
    }

    getResolvedImportEdge(key: ResolvedImportEdgeKey): ResolvedImportEdge | undefined {
        const normalizedKey = freezeResolvedImportEdge({ ...key, childSpecPath: '<query>' });
        const keyString = resolvedEdgeKey(normalizedKey);
        const pending = this.pendingResolvedImportEdges.get(keyString);
        if (pending !== undefined) return pending;
        if (this.pendingResolvedImportEdgeParents.has(normalizedKey.parentSpecPath)) {
            this.resolvedImportEdgeCache.set(keyString, null);
            return undefined;
        }
        const cached = this.resolvedImportEdgeCache.get(keyString);
        if (cached !== undefined) return cached ?? undefined;
        const rows = this.query(
            'SELECT parent, occurrence, operation, specifier, conditions, attributes, policy_version, target, specifier_start, specifier_end '
                + 'FROM resolved_edges WHERE parent = ? AND occurrence = ? AND operation = ? AND specifier = ? '
                + 'AND conditions = ? AND attributes = ? AND policy_version = ?',
            [normalizedKey.parentSpecPath, normalizedKey.occurrence, normalizedKey.operation,
                normalizedKey.specifier, JSON.stringify(normalizedKey.conditions), JSON.stringify(normalizedKey.attributes),
                normalizedKey.policyVersion],
        );
        const edge = rows.length === 1 ? this.parseResolvedImportEdge(rows[0]) : null;
        this.resolvedImportEdgeCache.set(keyString, edge);
        return edge ?? undefined;
    }

    getUniqueResolvedImportTarget(query: ResolvedImportEdgeQuery): string | null | undefined {
        const normalized = freezeResolvedImportEdgeQuery(query);
        const queryKey = resolvedEdgeQueryKey(normalized);
        let committed: readonly ResolvedImportEdge[] | null | undefined =
            this.pendingResolvedImportEdgeParents.has(normalized.parentSpecPath)
                ? Object.freeze([])
                : this.resolvedImportEdgeQueryCache.get(queryKey);
        if (committed === undefined) {
            const rows = this.query(
                'SELECT parent, occurrence, operation, specifier, conditions, attributes, policy_version, target, specifier_start, specifier_end '
                    + 'FROM resolved_edges WHERE parent = ? AND operation = ? AND specifier = ? '
                    + 'AND conditions = ? AND attributes = ? AND policy_version = ?',
                [normalized.parentSpecPath, normalized.operation, normalized.specifier,
                    JSON.stringify(normalized.conditions), JSON.stringify(normalized.attributes), normalized.policyVersion],
            );
            const parsed = rows.map(row => this.parseResolvedImportEdge(row));
            committed = parsed.some(edge => edge === null) ? null : Object.freeze(parsed as ResolvedImportEdge[]);
            this.resolvedImportEdgeQueryCache.set(queryKey, committed);
        }
        if (committed === null && !this.pendingResolvedImportEdgeParents.has(normalized.parentSpecPath)) {
            return undefined;
        }
        const edgesByKey = new Map<string, ResolvedImportEdge>();
        if (committed !== null) {
            for (const edge of committed) edgesByKey.set(resolvedEdgeKey(edge), edge);
        }
        for (const edge of this.pendingResolvedImportEdges.values()) {
            if (resolvedEdgeQueryKey(edge) === queryKey) edgesByKey.set(resolvedEdgeKey(edge), edge);
        }
        const edges = [...edgesByKey.values()];
        if (!edges.length) return undefined;
        const target = edges[0]!.childSpecPath;
        return edges.every(edge => edge.childSpecPath === target) ? target : null;
    }

    setResolvedImportEdge(edge: ResolvedImportEdge): void {
        if (this.readOnly) return;
        const frozen = freezeResolvedImportEdge(edge);
        const key = resolvedEdgeKey(frozen);
        this.pendingResolvedImportEdges.set(key, frozen);
        this.resolvedImportEdgeCache.set(key, frozen);
        const queryKey = resolvedEdgeQueryKey(frozen);
        this.resolvedImportEdgeQueryCache.delete(queryKey);
    }

    replaceResolvedImportEdges(parentSpecPath: string, edges: readonly ResolvedImportEdge[]): void {
        if (typeof parentSpecPath !== 'string' || !parentSpecPath) throw new TypeError('Invalid resolved import edge parent');
        const normalized = edges.map(edge => freezeResolvedImportEdge(edge));
        const seen = new Set<string>();
        for (const edge of normalized) {
            if (edge.parentSpecPath !== parentSpecPath) {
                throw new TypeError('Resolved import edge parent does not match replacement bucket');
            }
            const key = resolvedEdgeKey(edge);
            if (seen.has(key)) throw new TypeError('Duplicate resolved import edge');
            seen.add(key);
        }
        if (this.readOnly) return;
        for (const key of [...this.pendingResolvedImportEdges.keys()]) {
            const edge = this.pendingResolvedImportEdges.get(key);
            if (edge?.parentSpecPath === parentSpecPath) this.pendingResolvedImportEdges.delete(key);
        }
        for (const edge of normalized) this.pendingResolvedImportEdges.set(resolvedEdgeKey(edge), edge);
        this.pendingResolvedImportEdgeParents.add(parentSpecPath);
        for (const key of [...this.resolvedImportEdgeCache.keys()]) {
            if (key.startsWith(`[${JSON.stringify(parentSpecPath)},`)) this.resolvedImportEdgeCache.delete(key);
        }
        for (const key of [...this.resolvedImportEdgeQueryCache.keys()]) {
            if (key.startsWith(`[${JSON.stringify(parentSpecPath)},`)) this.resolvedImportEdgeQueryCache.delete(key);
        }
    }

    private parseResolvedImportEdge(row: LockRow): ResolvedImportEdge | null {
        if (typeof row.parent !== 'string' || typeof row.specifier !== 'string' ||
            typeof row.conditions !== 'string' || typeof row.attributes !== 'string' ||
            typeof row.target !== 'string') return null;
        try {
            const edge = {
                parentSpecPath: row.parent,
                occurrence: Number(row.occurrence),
                operation: Number(row.operation) as ModuleOperation,
                specifier: row.specifier,
                conditions: JSON.parse(row.conditions) as unknown,
                attributes: JSON.parse(row.attributes) as unknown,
                policyVersion: Number(row.policy_version),
                childSpecPath: row.target,
                ...(row.specifier_start === null || row.specifier_start === undefined ? {} : {
                    specifierStart: Number(row.specifier_start),
                    specifierEnd: Number(row.specifier_end),
                }),
            };
            if (!isResolvedImportEdge(edge)) return null;
            const frozen = freezeResolvedImportEdge(edge);
            if (JSON.stringify(frozen.conditions) !== row.conditions || JSON.stringify(frozen.attributes) !== row.attributes) return null;
            return frozen;
        } catch {
            return null;
        }
    }

    addBin(name: string, path: string, pkg: string): void {
        if (this.readOnly) return;
        const bin = { path, pkg };
        this.pendingBins.set(name, bin);
        this.binCache.set(name, bin);
    }

    removeBinsForPackage(pkg: string): void {
        if (this.readOnly) return;
        this.pendingRemovedBinPkgs.add(pkg);
        for (const [name, bin] of this.pendingBins) {
            if (bin.pkg === pkg) this.pendingBins.delete(name);
        }
        for (const [name, bin] of this.binCache) {
            if (bin?.pkg === pkg) this.binCache.set(name, null);
        }
    }

    /** Persist pending writes, reporting failures to the caller. */
    flush(): void {
        this.applyPendingWrites();
    }

    close(): void {
        try {
            this.applyPendingWrites();
        } finally {
            this.closeFast();
        }
    }

    closeFast(): void {
        const db = this.db;
        try {
            this.finalizeStatements();
            db?.close();
        }
        finally {
            this.db = null;
            this.clearPendingWrites();
            this.clearReadCaches();
            LockStore.openStores.delete(this);
        }
    }

    get size(): number {
        const rows = this.query('SELECT COUNT(*) AS n FROM modules');
        let total = Number(rows[0]?.n ?? 0);
        if (this.pendingModules.size > 0) {
            const existing = new Set<string>();
            const specs = [...this.pendingModules.keys()];
            for (let i = 0; i < specs.length; i += 100) {
                const batch = specs.slice(i, i + 100);
                const placeholders = batch.map(() => '?').join(',');
                const hits = this.query(
                    `SELECT spec FROM modules WHERE spec IN (${placeholders})`, batch
                );
                for (const h of hits) existing.add(String(h.spec));
            }
            for (const key of this.pendingModules.keys()) {
                if (!existing.has(key)) total++;
            }
        }
        return total;
    }

    get dirtyCount(): number {
        return this.pendingModules.size
            + this.pendingSources.size
            + this.pendingImports.size
            + this.pendingImportRequests.size
            + this.pendingResolvedImportEdges.size
            + this.pendingBins.size
            + this.pendingRemovedBinPkgs.size;
    }
}
