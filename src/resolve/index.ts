import { MODULE_CONDITIONS_ATTRIBUTE, ModuleOperation, requestOperation, effectiveConditions, moduleRef, moduleViewRef, type RuntimeConfig, type ModuleInfo, type NodeBuiltinResolver, type LifecycleScriptEntry } from '../types';
import type { ProtocolHandler } from './protocols/base';
import type { Flow, ProgressCallback } from '../flow';
import { err, ErrorKind, isResolutionMiss } from '../errors';
import { FileHandler } from './protocols/file';
import { HttpHandler }  from './protocols/http';
import { JsrHandler }   from './protocols/jsr';
import { NpmHandler }   from './protocols/npm';
import { NodeHandler }  from './protocols/node';
import { BunHandler } from './protocols/bun';
import { bunPayloadViewName, isBunSpecifier } from './bun-specifier';
import { DataHandler }  from './protocols/data';
import { BlobHandler }  from './protocols/blob';
import { PackHandler } from './protocols/pack';
import { LockStore }    from '../lock';
import { isBuiltinSpecifier } from './builtins';
import { runAsync, runSync } from '../flow';
import { fileUrlToPath, normalizePath, joinPaths, isAbsolute, dirname, resolvePath, isRelative, canonicalizePath, FILE_EXTENSIONS, clearNegativeCache, assert, LRU, log, schemeId, toFileUrl } from '../utils';
import { getActiveFileStore, setActiveFileStore, type VirtualFileStore } from '../utils/memfs';
import { clearPkgCache, resolvePackagePath } from './pkg';
import { guessFileKind, applyAttrType, validateAttrType } from './protocols/base';

const engine = import.meta.use('engine');
const os = import.meta.use('os');
const fs = import.meta.use('fs');

export interface RequestProfile {
    readonly attributes: Readonly<Record<string, string>>;
    readonly conditions: readonly string[];
    readonly policyVersion: number;
}

// Protocol prefix without a regex: '' for relative/absolute paths, 'http' for
// 'http://...', etc.
function protoOf(s: string): string {
    return schemeId(s) ?? '';
}

function isBunInternalSpecifier(spec: string): boolean {
    return spec.startsWith('bun-internal:');
}

function resolveLocalFilePath(path: string): string {
    let resolutionError: unknown;
    try {
        return resolvePackagePath(path, FILE_EXTENSIONS);
    } catch (error) {
        if (!isResolutionMiss(error)) throw error;
        resolutionError = error;
    }

    // Keep resolveFile's negative-cache decision authoritative. This stat only
    // distinguishes an existing file/directory from a missing extensionless
    // candidate; it must never make a cached miss resolvable again.
    try {
        const stat = fs.stat(path);
        if (stat.isFile || stat.isDirectory) throw resolutionError;
    } catch (error) {
        if (error === resolutionError) throw error;
    }

    const basenameStart = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1;
    const extensionStart = path.lastIndexOf('.');
    if (extensionStart > basenameStart) {
        const extension = path.slice(extensionStart);
        const inNodeModules = /(?:^|[\\/])node_modules(?:[\\/]|$)/.test(path);
        const fallbacks = extension === '.js' || extension === '.jsx' ? ['.ts', '.tsx']
            : extension === '.mjs' && !inNodeModules ? ['.mts']
            : extension === '.cjs' && !inNodeModules ? ['.cts']
            : [];
        for (const fallback of fallbacks) {
            const alternate = path.slice(0, extensionStart) + fallback;
            try {
                return resolvePackagePath(alternate, FILE_EXTENSIONS);
            } catch (error) {
                if (!isResolutionMiss(error)) throw error;
            }
        }
    }
    throw resolutionError;
}

/**
 * Node resolves ESM specifiers as URLs, so `./with%20space.mjs` refers to
 * `with space.mjs`. Try the literal path first (a file may contain '%'), then
 * the percent-decoded form.
 */
function resolveLocalFile(path: string): string {
    // ESM specifiers are URLs: encoded separators are invalid even when a file
    // with the literal `%2F`/`%5C` spelling exists, and encoded dot segments would
    // become `..` after decoding below and escape the importer's directory.
    if (path.includes('%')) {
        if (/%(?:2f|5c)/i.test(path)) {
            throw err(ErrorKind.InvalidSpecifier,
                `Invalid module specifier: encoded path separator in "${path}"`);
        }
        for (const segment of path.split('/')) {
            // Only ENCODED dot segments are rejected; a literal `..` is legal here
            // (resolveRelative normalised it away). Testing segments without a '%'
            // would reject any path that merely contains '%' elsewhere.
            if (!segment.includes('%')) continue;
            if (!/(?:%2e|\.){1,2}$/i.test(segment)) continue;
            let decoded: string;
            try { decoded = decodeURIComponent(segment); }
            catch { continue; }
            if (decoded === '.' || decoded === '..') {
                throw err(ErrorKind.InvalidSpecifier,
                    `Invalid module specifier: encoded dot segment in "${path}"`);
            }
        }
    }
    try {
        return resolveLocalFilePath(path);
    } catch (e) {
        if (!isResolutionMiss(e)) throw e;
        if (path.indexOf('%') === -1) throw e;
        let decoded: string;
        try {
            decoded = normalizePath(decodeURIComponent(path));
        } catch {
            throw e;
        }
        if (decoded === path) throw e;
        try {
            return resolveLocalFilePath(decoded);
        } catch (error) {
            if (!isResolutionMiss(error)) throw error;
            throw e;
        }
    }
}

/** Skip empty-prefix aliases when spec is already a real absolute/drive path. */
function isRealAbsolutePath(spec: string): boolean {
    return isFilesystemLocalPath(spec) && (spec.charCodeAt(0) !== 47 /* / */ || fs.exists(spec));
}

function isFilesystemLocalPath(spec: string): boolean {
    if (!spec) return false;
    if (spec.charCodeAt(0) === 47 /* / */) return true;
    // Windows drive: C:\ or C:/
    if (spec.length >= 3) {
        const c0 = spec.charCodeAt(0);
        const alpha = (c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122);
        if (alpha && spec.charCodeAt(1) === 58 /* : */) {
            const sep = spec.charCodeAt(2);
            if (sep === 47 || sep === 92) return true;
        }
    }
    return false;
}

// Strip URL query/fragment only. Absolute filesystem paths may contain a
// real directory named "#" (es5-ext); never treat that as a fragment.
function splitLocalSpecifier(spec: string, splitAbsoluteSuffix = false): { path: string; suffix: string } {
    if (isFilesystemLocalPath(spec) && !splitAbsoluteSuffix) return { path: spec, suffix: '' };
    const query = spec.indexOf('?');
    const hash = spec.indexOf('#');
    const cut = query === -1 ? hash : hash === -1 ? query : Math.min(query, hash);
    return cut === -1
        ? { path: spec, suffix: '' }
        : { path: spec.slice(0, cut), suffix: spec.slice(cut) };
}

interface ImportMapMappingsIndex {
    exact:    Map<string, string>;
    prefixes: Array<[string, string]>; // [prefix/, target] longest-first
}

interface ImportMapIndex {
    imports: ImportMapMappingsIndex;
    scopes:  Array<[string, ImportMapMappingsIndex]>; // [scope prefix, mappings] longest-first
}

function buildImportMapMappingsIndex(map: Record<string, string> | undefined): ImportMapMappingsIndex {
    const exact    = new Map<string, string>();
    const prefixes: Array<[string, string]> = [];
    for (const [k, v] of Object.entries(map ?? {})) {
        if (k.endsWith('/')) prefixes.push([k, v]);
        else exact.set(k, v);
    }
    prefixes.sort((a, b) => b[0].length - a[0].length);
    return { exact, prefixes };
}

function normalizeImportMapScopeRef(ref: string): string {
    const fileUrl = schemeId(ref) === 'file';
    let normalized = fileUrl ? fileUrlToPath(ref) : ref;
    if (!isFilesystemLocalPath(normalized)) return normalized;
    const keepTrailingSlash = normalized.endsWith('/');
    normalized = canonicalizePath(normalizePath(normalized));
    if (keepTrailingSlash && !normalized.endsWith('/')) normalized += '/';
    return toFileUrl(normalized) + (fileUrl ? splitLocalSpecifier(ref, true).suffix : '');
}

function buildImportMapIndex(
    imports: Record<string, string> | undefined,
    scopes: Record<string, Record<string, string>> | undefined,
): ImportMapIndex | null {
    if (!imports && !scopes) return null;
    const scopeIndex: Array<[string, ImportMapMappingsIndex]> = [];
    for (const [scope, mappings] of Object.entries(scopes ?? {})) {
        scopeIndex.push([normalizeImportMapScopeRef(scope), buildImportMapMappingsIndex(mappings)]);
    }
    scopeIndex.sort((a, b) => b[0].length - a[0].length);
    return { imports: buildImportMapMappingsIndex(imports), scopes: scopeIndex };
}

function matchImportMap(spec: string, idx: ImportMapMappingsIndex): string | undefined {
    const exact = idx.exact.get(spec);
    if (exact !== undefined) return exact;
    for (const [prefix, target] of idx.prefixes) {
        if (spec.startsWith(prefix)) return target + spec.slice(prefix.length);
    }
    // Preserve the legacy bare-specifier subpath fallback.
    let slash = spec.lastIndexOf('/');
    while (slash > 0) {
        const mapped = idx.exact.get(spec.slice(0, slash));
        if (mapped !== undefined) return `${mapped}/${spec.slice(slash + 1)}`;
        slash = spec.lastIndexOf('/', slash - 1);
    }
    return undefined;
}

interface PathAliasEntry {
    prefix:   string;
    wildcard: boolean;
    targets:  string[];
}

function normalizeAliasTarget(target: string, baseUrl?: string): string {
    if (!baseUrl || protoOf(target) !== '' || target.startsWith('//') || isAbsolute(target)) return target;
    return normalizePath(joinPaths(baseUrl, target));
}

function buildAliasIndex(aliases: Record<string, string[]>, baseUrl?: string): PathAliasEntry[] {
    const entries: PathAliasEntry[] = [];
    for (const alias in aliases) {
        // tsconfig `paths` values are an ordered fallback list — keep all of them.
        const normalized: string[] = [];
        for (const target of aliases[alias] ?? []) {
            if (!target) continue;
            normalized.push(normalizeAliasTarget(target.endsWith('/*') ? target.slice(0, -2) : target, baseUrl));
        }
        if (!normalized.length) continue;
        const wildcard = alias.endsWith('/*');
        entries.push({ prefix: wildcard ? alias.slice(0,-2) : alias, wildcard, targets: normalized });
    }
    return entries;
}

export class ModuleResolver {
    private readonly handlers    = new Map<string, ProtocolHandler>();
    private readonly disabled    = new Set<string>();
    private readonly lock:         LockStore;
    get lockStore(): LockStore { return this.lock; }
    private readonly importIndex:  ImportMapIndex | null;
    private readonly aliasIndex:   PathAliasEntry[];
    private readonly data: DataHandler;
    private readonly bun: BunHandler;
    private mainEntry = '';
    /** specPath → ModuleInfo — live resolution cache. */
    private readonly resolvedModules = new Map<string, ModuleInfo>();
    /** runtime module ref → ModuleInfo for non-canonical engine-facing module views. */
    private readonly runtimeModules = new Map<string, ModuleInfo>();
    /** In-memory (spec, parent) → ModuleInfo cache — skips SQLite on repeat resolves. */
    private readonly resolveCache = new LRU<string, ModuleInfo>(4096);
    /** Runtime module-resolution failures, matching the loader's failed-import cache. */
    private readonly resolutionMissCache = new LRU<string, Error>(4096);
    /** Request-aware source cache for execution in the current runtime. */
    private readonly sourceInfoCache = new LRU<string, ModuleInfo>(4096);
    private readonly pendingResolutions = new Map<string, Promise<ModuleInfo>>();
    /** Changes whenever the externally supplied Node resolver changes. */
    private nodeResolverEpoch = 0;
    private packFileStore: VirtualFileStore | null = null;

    constructor(
        private readonly cfg: RuntimeConfig,
        lockDir?: string,
        lockReadOnly = false,
    ) {
        this.lock        = new LockStore(lockDir ?? os.cwd, lockReadOnly, cfg.disableLock === true);
        cfg.lockStore = this.lock;
        this.importIndex = buildImportMapIndex(cfg.importMap, cfg.importMapScopes);
        this.aliasIndex  = cfg.pathAliases  ? buildAliasIndex(cfg.pathAliases, cfg.baseUrl) : [];
        this.lock.load();

        this.reg(new FileHandler(cfg, path => this.canonicalizeLocalNpmFile(path)));
        this.data = new DataHandler(cfg);
        this.reg(this.data);
        this.reg(new BlobHandler(cfg));
        this.reg(new NpmHandler(cfg, (spec, parent, attr, onProgress, sourceParentPath) =>
            this.resolvePackageImportTarget(spec, parent, attr, onProgress, sourceParentPath),
            parent => this.parentLocalPath(parent)));
        this.bun = new BunHandler(cfg);
        this.reg(this.bun);

        const flagged: Array<[ProtocolHandler, keyof RuntimeConfig]> = [
            [new HttpHandler(cfg), 'enableHttp'],
            [new JsrHandler(cfg),  'enableJsr'],
            [new NodeHandler(cfg), 'enableNode'],
        ];
        for (const [h, flag] of flagged) {
            this.reg(h);
            if (!cfg[flag]) for (const p of h.protocols) this.disabled.add(p);
        }
    }

    private internalNode(spec: string, parent: string): ModuleInfo | null {
        if (!this.bunInternalParent(parent) || !isBuiltinSpecifier(spec)) return null;
        const node = this.handlers.get('node');
        if (!(node instanceof NodeHandler)) return null;
        const info = runSync(node.resolve(spec.startsWith('node:') ? spec : `node:${spec}`, parent));
        this.bun.issueNodeSource(info, spec, parent);
        return info;
    }

    private async internalNodeAsync(spec: string, parent: string): Promise<ModuleInfo | null> {
        if (!this.bunInternalParent(parent) || !isBuiltinSpecifier(spec)) return null;
        const node = this.handlers.get('node');
        if (!(node instanceof NodeHandler)) return null;
        const info = await runAsync(node.resolve(spec.startsWith('node:') ? spec : `node:${spec}`, parent));
        this.bun.issueNodeSource(info, spec, parent);
        return info;
    }

    private nodeRelative(spec: string, parent: string, sourceParentPath?: string): ModuleInfo | null {
        if (!parent.startsWith('node:') || !isRelative(spec)) return null;
        const node = this.handlers.get('node');
        if (!(node instanceof NodeHandler)) return null;
        const info = runSync(node.resolveRelative(spec, parent, sourceParentPath));
        if (this.bun.isTrustedNodeParent(parent)) {
            this.bun.issueNodeSource(info, spec, parent);
        }
        return info;
    }

    private async nodeRelativeAsync(spec: string, parent: string, sourceParentPath?: string): Promise<ModuleInfo | null> {
        if (!parent.startsWith('node:') || !isRelative(spec)) return null;
        const node = this.handlers.get('node');
        if (!(node instanceof NodeHandler)) return null;
        const info = await runAsync(node.resolveRelative(spec, parent, sourceParentPath));
        if (this.bun.isTrustedNodeParent(parent)) {
            this.bun.issueNodeSource(info, spec, parent);
        }
        return info;
    }

    private reg(h: ProtocolHandler): void {
        for (const p of h.protocols) this.handlers.set(p, h);
    }

    /** Close the owned lock store: on Windows an open handle makes deleting the
     *  lock dir fail with EINVAL. */
    close(): void {
        try {
            this.lock.close();
        } finally {
            const store = this.packFileStore;
            this.packFileStore = null;
            if (store !== null && getActiveFileStore() === store) setActiveFileStore(null);
        }
    }

    /** Register a `pack:` handler for an active .jspack container run (see pack/reader.ts). */
    registerPackHandler(h: ProtocolHandler, fileStore?: VirtualFileStore): void {
        const registered = this.handlers.get('pack');
        if (registered !== undefined) {
            const sameRegistration = fileStore === undefined
                ? this.packFileStore === null && registered === h
                : this.packFileStore === fileStore;
            if (sameRegistration) {
                if (fileStore !== undefined) setActiveFileStore(fileStore);
                return;
            }
            throw err(ErrorKind.Generic,
                'This resolver already has a pack container; create a new loader/resolver to load another container.');
        }
        this.reg(h);
        if (fileStore !== undefined) {
            this.packFileStore = fileStore;
            setActiveFileStore(fileStore);
        }
    }

    readPackSource(path: string): Uint8Array {
        const source = this.packFileStore?.get(path);
        if (source === undefined) {
            throw err(ErrorKind.ModuleNotFound, `Pack source is unavailable in this resolver: "${path}"`);
        }
        return source;
    }

    set entry(s: string) { this.mainEntry = s; }
    get entry(): string  { return this.mainEntry; }

    registerNodeResolver(r: NodeBuiltinResolver): void {
        const h = this.handlers.get('node');
        assert(h instanceof NodeHandler, 'node handler not registered');
        h.registerResolver(r);
        this.nodeResolverEpoch++;
    }

    moduleRef(info: Pick<ModuleInfo, 'specPath' | 'moduleId'>): string {
        return moduleRef(info);
    }

    resolveFileTarget(specifier: string): ModuleInfo {
        const fileUrl = protoOf(specifier) === 'file';
        if (!fileUrl && !isAbsolute(specifier)) {
            throw new TypeError('Final file target must be an absolute path or file URL');
        }
        const localPath = canonicalizePath(fileUrl ? fileUrlToPath(specifier) : normalizePath(specifier));
        const suffix = fileUrl ? splitLocalSpecifier(specifier, true).suffix : '';
        const specPath = toFileUrl(localPath) + suffix;
        const known = this.runtimeModules.get(specPath) ?? this.resolvedModules.get(specPath) ?? this.lock.getModule(specPath);
        if (known) return known;
        const target = (suffix === '' ? this.canonicalizeLocalNpmFile(localPath) : null) ?? {
            specPath, localPath, fileKind: guessFileKind(localPath),
        };
        return this.runtimeModules.get(target.specPath) ?? this.resolvedModules.get(target.specPath) ??
            this.lock.getModule(target.specPath) ?? target;
    }

    registerRuntimeModule(info: ModuleInfo): void {
        const source = this.runtimeModules.get(info.specPath);
        if (source) info = { ...info, specPath: source.specPath, moduleId: info.moduleId ?? source.moduleId };
        const canonical = this.toCanonicalInfo(info);
        const key = this.moduleMetadataKey(canonical.specPath);
        if (!this.resolvedModules.has(key)) this.resolvedModules.set(key, canonical);
        this.rememberRuntimeInfo(info);
    }

    private sourceParentPath(parent: string, sourceParentPath?: string): string | undefined {
        if (sourceParentPath === undefined) return undefined;
        const scheme = protoOf(parent);
        const sourceScheme = protoOf(sourceParentPath);
        if ((scheme && scheme !== 'file' && scheme !== 'node' && this.handlers.has(scheme)) ||
            !sourceParentPath ||
            (sourceScheme && sourceScheme !== 'file' && !isFilesystemLocalPath(sourceParentPath))) return undefined;
        const localPath = sourceScheme === 'file' ? fileUrlToPath(sourceParentPath) : sourceParentPath;
        const normalized = canonicalizePath(resolvePath(localPath));
        const effective = this.parentLocalPath(parent) ?? (scheme === 'file'
            ? fileUrlToPath(parent) : splitLocalSpecifier(parent).path);
        if (scheme === 'node') return normalized;
        return normalized === canonicalizePath(resolvePath(effective)) ? undefined : normalized;
    }

    profileForRequest(attr?: Record<string, unknown>): RequestProfile {
        const attributes: Record<string, string> = Object.create(null);
        if (attr) {
            for (const key of Object.keys(attr).sort()) {
                if (key === 'operation' || key === 'inspect' || key === 'bunConditions' ||
                    key === 'occurrence' || key === MODULE_CONDITIONS_ATTRIBUTE) continue;
                const value = attr[key];
                if (typeof value === 'string') attributes[key] = value;
            }
        }
        return {
            attributes: Object.freeze(attributes),
            conditions: effectiveConditions(this.cfg.conditions, attr),
            policyVersion: 1,
        };
    }

    // Async resolution — used by DepScanner during precache for parallel downloads
    // Falls back to sync resolve when no async handler available (file, data, node).

    async resolveAsync(
        spec: string,
        parent: string,
        attr?: Record<string, unknown>,
        onProgress?: ProgressCallback,
        sourceParentPath?: string,
    ): Promise<ModuleInfo> {
        sourceParentPath = this.sourceParentPath(parent, sourceParentPath);
        const nodeResolverEpoch = this.nodeResolverEpoch;
        const missKey = attr?.inspect === true ? null : this.resolutionMissKey(spec, parent, attr, sourceParentPath, nodeResolverEpoch);
        const cachedMiss = missKey === null ? undefined : this.resolutionMissCache.get(missKey);
        if (cachedMiss !== undefined) throw cachedMiss;
        const pendingKey = missKey;
        if (pendingKey !== null) {
            const pending = this.pendingResolutions.get(pendingKey);
            if (pending !== undefined) return pending;
        }
        const work = engine.runOutsideEvaluation(() => Promise.resolve()
            .then(() => this.resolveAsyncUncached(spec, parent, attr, onProgress, sourceParentPath, nodeResolverEpoch))
            .catch(error => {
                throw this.resolutionError(error, requestOperation(attr), missKey);
            })
            .finally(() => {
                if (pendingKey !== null && this.pendingResolutions.get(pendingKey) === work) {
                    this.pendingResolutions.delete(pendingKey);
                }
            }));
        if (pendingKey !== null) this.pendingResolutions.set(pendingKey, work);
        return work;
    }

    private async resolveAsyncUncached(
        spec: string,
        parent: string,
        attr?: Record<string, unknown>,
        onProgress?: ProgressCallback,
        sourceParentPath?: string,
        nodeResolverEpoch = this.nodeResolverEpoch,
    ): Promise<ModuleInfo> {
        log.debug('resolver', () => `resolveAsync "${spec}" from "${parent}"`);

        parent = this.normalizeParentRef(parent);
        const requestSpec = spec;
        if (protoOf(parent) === 'pack') {
            const info = await this.resolvePackTargetAsync(spec, parent, attr, onProgress);
            return this.publishResolved(requestSpec, info.specPath, parent, info, attr, undefined, sourceParentPath, nodeResolverEpoch);
        }

        const bunInternalParent = this.bunInternalParent(parent);
        const internalNode = await this.internalNodeAsync(spec, parent);
        const nodeRelative = await this.nodeRelativeAsync(spec, parent, sourceParentPath);
        if (spec.includes('\\') || spec[1] === ':') spec = canonicalizePath(spec);

        if (isBunInternalSpecifier(spec) && !this.bun.isIssuedInternal(spec)) {
            throw err(ErrorKind.ModuleNotFound, `Untrusted Bun internal module "${spec}"`);
        }

        if (internalNode) {
            return this.publishResolved(requestSpec, spec, parent, internalNode, attr, undefined, sourceParentPath, nodeResolverEpoch);
        }
        if (nodeRelative) {
            return this.publishResolved(requestSpec, spec, parent, nodeRelative, attr, undefined, sourceParentPath, nodeResolverEpoch);
        }

        if (bunInternalParent && isRelative(spec)) {
            const info = await runAsync(this.bun.resolve(spec, parent));
            return this.publishResolved(requestSpec, spec, parent, info, attr, undefined, sourceParentPath, nodeResolverEpoch);
        }

        // `bun` and `bun:*` are reserved builtin names. Resolve (or reject) them
        // before pack edges, import maps, lock/frozen checks, or any npm fallback.
        if (isBunSpecifier(spec)) {
            const info = await runAsync(this.bun.resolve(spec, parent));
            return this.publishResolved(requestSpec, spec, parent, info, attr, undefined, sourceParentPath, nodeResolverEpoch);
        }

        const frozenEdge = this.resolveFrozenEdge(requestSpec, parent, attr, nodeResolverEpoch);
        if (frozenEdge) return frozenEdge;
        const exactHit = this.getExactResolved(requestSpec, parent, attr, sourceParentPath, nodeResolverEpoch);
        if (exactHit) return exactHit;

        const mapped = (isRelative(spec) || isAbsolute(spec)) ? spec : this.applyImportMap(spec, parent);
        const splitAbsoluteSuffix = mapped !== spec && isAbsolute(mapped);
        const known = this.resolveKnown(requestSpec, mapped, parent, attr, splitAbsoluteSuffix, sourceParentPath, nodeResolverEpoch);
        if (known) return known;

        if (this.cfg.frozen) {
            throw err(ErrorKind.LockFrozen, `Module not in lock: "${mapped}"`);
        }

        // L3 — dispatch async if handler supports it, else sync
        const info = await this.dispatchAsync(
            mapped,
            parent,
            attr,
            onProgress,
            splitAbsoluteSuffix,
            sourceParentPath,
        );
        return this.publishResolved(requestSpec, mapped, parent, info, attr, {
            persistModule: true,
            persistSource: true,
        }, sourceParentPath, nodeResolverEpoch);
    }

    private async dispatchAsync(
        spec: string,
        parent: string,
        attr?: Record<string, unknown>,
        onProgress?: ProgressCallback,
        splitAbsoluteSuffix = false,
        sourceParentPath?: string,
    ): Promise<ModuleInfo> {
        if (isBunSpecifier(spec)) return await runAsync(this.bun.resolve(spec, parent));
        const proto = protoOf(spec);
        if (proto) {
            if (this.disabled.has(proto)) throw err(ErrorKind.ProtocolDisabled, `Protocol "${proto}:" is disabled`);
            const h = this.handlers.get(proto);
            if (!h) throw err(ErrorKind.ProtocolDisabled, `No handler for protocol "${proto}:"`);
            if (h instanceof BlobHandler) return await h.resolveAsync(spec);
            if (h instanceof NpmHandler && sourceParentPath !== undefined) {
                return await runAsync(h.resolve(spec, parent, attr, onProgress, sourceParentPath));
            }
            // `await` rather than bare `return`: these paths have no local catch, and
            // awaiting marks an already-rejected promise handled before host
            // rejection tracking runs.
            return await runAsync(h.resolve(spec, parent, attr, onProgress));
        }
        if (isRelative(spec)) return await this.resolveRelativeAsync(spec, parent, attr, onProgress, sourceParentPath);
        if (isAbsolute(spec)) return this.resolveAbsolute(spec, splitAbsoluteSuffix);
        return await this.resolveBareAsync(spec, parent, attr, onProgress, sourceParentPath);
    }

    private async resolveBareAsync(
        spec: string,
        parent: string,
        attr?: Record<string, unknown>,
        onProgress?: ProgressCallback,
        sourceParentPath?: string,
    ): Promise<ModuleInfo> {
        if (spec.startsWith('@std/')) return await this.dispatchAsync(`jsr:${spec}`, parent, attr, onProgress);
        if (isBuiltinSpecifier(spec)) return await this.dispatchAsync(`node:${spec}`, parent, attr, onProgress);
        // pack: bare imports are offline edges only (no project dir at run).
        if (protoOf(parent) === 'pack') {
            const handler = this.handlers.get('pack');
            if (handler) return await runAsync(handler.resolve(spec, parent, attr, onProgress));
        }
        const alias = this.resolveAliasCandidates(spec);
        if (alias) {
            const { localPath } = alias;
            return { specPath: toFileUrl(localPath), localPath, fileKind: guessFileKind(localPath) };
        }
        const localNpm = this.tryResolveLocalNpm(spec, parent, attr, sourceParentPath);
        if (localNpm) return localNpm;
        const npm = this.handlers.get('npm');
        if (npm) {
            return await runAsync(sourceParentPath && npm instanceof NpmHandler
                ? npm.resolve(spec, parent, attr, onProgress, sourceParentPath)
                : npm.resolve(spec, parent, attr, onProgress));
        }
        throw err(ErrorKind.ModuleNotFound, `Cannot resolve bare specifier: "${spec}"`);
    }

    /**
     * Resolve for inspection only, from project/lock/store data already on disk:
     * never fetch or install (`require.resolve()` must not do network I/O).
     * Toggles handler-level `cachedOnly` instead of threading another flag.
     * DO NOT COLLAPSE IT BACK INTO resolve(): only this toggle keeps
     * require.resolve() fetch-free, and the defect it prevents is silent.
     */
    resolveForInspection(
        spec: string,
        parent: string,
        attr?: Record<string, unknown>,
        sourceParentPath?: string,
    ): ModuleInfo {
        const prevCachedOnly = this.cfg.cachedOnly;
        this.cfg.cachedOnly = true;
        try {
            return this.resolve(spec, parent, { ...attr, inspect: true }, sourceParentPath);
        } finally {
            this.cfg.cachedOnly = prevCachedOnly;
        }
    }

    // Main resolution — three-level cache

    resolve(
        spec: string,
        parent: string,
        attr?: Record<string, unknown>,
        sourceParentPath?: string,
    ): ModuleInfo {
        sourceParentPath = this.sourceParentPath(parent, sourceParentPath);
        const nodeResolverEpoch = this.nodeResolverEpoch;
        const missKey = attr?.inspect === true ? null : this.resolutionMissKey(spec, parent, attr, sourceParentPath, nodeResolverEpoch);
        const cachedMiss = missKey === null ? undefined : this.resolutionMissCache.get(missKey);
        if (cachedMiss !== undefined) throw cachedMiss;
        try {
            return this.resolveUncached(spec, parent, attr, sourceParentPath, nodeResolverEpoch);
        } catch (error) {
            throw this.resolutionError(error, requestOperation(attr), missKey);
        }
    }

    private resolveUncached(
        spec: string,
        parent: string,
        attr?: Record<string, unknown>,
        sourceParentPath?: string,
        nodeResolverEpoch = this.nodeResolverEpoch,
    ): ModuleInfo {
        log.debug('resolver', () => `resolve "${spec}" from "${parent}"`);

        parent = this.normalizeParentRef(parent);
        const requestSpec = spec;
        if (protoOf(parent) === 'pack') {
            const info = this.resolvePackTarget(spec, parent, attr);
            return this.publishResolved(requestSpec, info.specPath, parent, info, attr, undefined, sourceParentPath, nodeResolverEpoch);
        }

        const bunInternalParent = this.bunInternalParent(parent);
        const internalNode = this.internalNode(spec, parent);
        const nodeRelative = this.nodeRelative(spec, parent, sourceParentPath);
        // Canonical path before maps/dispatch (drive case + backslashes).
        spec = canonicalizePath(spec);

        if (isBunInternalSpecifier(spec) && !this.bun.isIssuedInternal(spec)) {
            throw err(ErrorKind.ModuleNotFound, `Untrusted Bun internal module "${spec}"`);
        }

        if (internalNode) {
            return this.publishResolved(requestSpec, spec, parent, internalNode, attr, undefined, sourceParentPath, nodeResolverEpoch);
        }
        if (nodeRelative) {
            return this.publishResolved(requestSpec, spec, parent, nodeRelative, attr, undefined, sourceParentPath, nodeResolverEpoch);
        }

        if (bunInternalParent && isRelative(spec)) {
            const info = runSync(this.bun.resolve(spec, parent));
            return this.publishResolved(requestSpec, spec, parent, info, attr, undefined, sourceParentPath, nodeResolverEpoch);
        }

        // Do not let a project import map or --frozen turn a Bun builtin into a
        // package/cache lookup. Unknown bun:* names fail here with
        // ERR_UNKNOWN_BUILTIN_MODULE.
        if (isBunSpecifier(spec)) {
            const info = runSync(this.bun.resolve(spec, parent));
            return this.publishResolved(requestSpec, spec, parent, info, attr, undefined, sourceParentPath, nodeResolverEpoch);
        }

        const frozenEdge = this.resolveFrozenEdge(requestSpec, parent, attr, nodeResolverEpoch);
        if (frozenEdge) return frozenEdge;
        const exactHit = this.getExactResolved(requestSpec, parent, attr, sourceParentPath, nodeResolverEpoch);
        if (exactHit) return exactHit;

        // Import map: skip for relative and absolute paths (they don't need remapping).
        // Uses isAbsolute/isRelative from utils/path to handle Windows drive letters.
        const mapped = (isRelative(spec) || isAbsolute(spec)) ? spec : this.applyImportMap(spec, parent);
        if (mapped !== spec) log.debug('resolver', () => `importmap: "${spec}" → "${mapped}"`);
        const splitAbsoluteSuffix = mapped !== spec && isAbsolute(mapped);
        const known = this.resolveKnown(requestSpec, mapped, parent, attr, splitAbsoluteSuffix, sourceParentPath, nodeResolverEpoch);
        if (known) return known;

        // L3 — full dispatch (downloads, package.json reads, etc.)
        // --frozen: refuse to resolve anything not already in the lock
        if (this.cfg.frozen) {
            throw err(ErrorKind.LockFrozen,
                `Module not in lock: "${mapped}"\n` +
                `  Run \x1b[36mcts cache <entry>\x1b[0m to update the lock, then retry with --frozen.`
            );
        }
        const info = this.dispatch(mapped, parent, attr, splitAbsoluteSuffix, sourceParentPath);
        return this.publishResolved(requestSpec, mapped, parent, info, attr, {
            persistModule: true,
            persistSource: true,
        }, sourceParentPath, nodeResolverEpoch);
    }

    private resolveKnown(
        requestSpec: string,
        mapped: string,
        parent: string,
        attr?: Record<string, unknown>,
        splitAbsoluteSuffix = false,
        sourceParentPath?: string,
        nodeResolverEpoch = this.nodeResolverEpoch,
    ): ModuleInfo | undefined {
        const sourceKey = this.sourceCacheKey(requestSpec, parent, attr, sourceParentPath);
        const requestKey = this.requestCacheKey(requestSpec, parent, attr, sourceParentPath, nodeResolverEpoch);
        const sourceHit = this.sourceInfoCache.get(requestKey);
        if (sourceHit) {
            this.rememberExact(requestSpec, parent, attr, sourceHit, sourceParentPath, nodeResolverEpoch);
            return sourceHit;
        }

        // L1 — source index: (mapped, parent) → specPath we've seen before
        const srcKey = this.canReadSourceIndex(attr) ? this.lock.getSourceByKey(sourceKey) : undefined;
        if (srcKey) {
            const cached = this.lock.getModule(srcKey);
            if (cached && this.canUseCachedInfo(cached)) {
                log.debug('resolver', () => `L1 hit: "${mapped}" → "${srcKey}"`);
                return this.publishResolved(requestSpec, mapped, parent, cached, attr, undefined, sourceParentPath, nodeResolverEpoch);
            }
        }

        const localPreferred = this.cfg.frozen && attr?.inspect !== true
            ? null : this.tryResolveLocalNpm(mapped, parent, attr, sourceParentPath);
        if (localPreferred) {
            return this.publishResolved(requestSpec, mapped, parent, localPreferred, attr, {
                persistModule: true,
                persistSource: true,
            }, sourceParentPath, nodeResolverEpoch);
        }

        // L2 — module index: for canonical specifiers, check without dispatching
        const proto = protoOf(mapped);
        if (this.canReadSourceIndex(attr) && (isAbsolute(mapped) || proto)) {
            let key = mapped;
            if (proto === 'file') {
                key = toFileUrl(canonicalizePath(fileUrlToPath(mapped))) + splitLocalSpecifier(mapped, true).suffix;
            } else if (isAbsolute(mapped)) {
                const { path, suffix } = splitLocalSpecifier(mapped, splitAbsoluteSuffix);
                key = toFileUrl(normalizePath(path)) + suffix;
            }
            const lockHit = this.lock.getModule(key);
            if (lockHit && this.canUseCachedInfo(lockHit)) {
                log.debug('resolver', () => `L2 hit: "${mapped}"`);
                return this.publishResolved(requestSpec, mapped, parent, lockHit, attr, {
                    persistSource: true,
                }, sourceParentPath, nodeResolverEpoch);
            }
        }

        return undefined;
    }

    private resolveFrozenEdge(
        spec: string,
        parent: string,
        attr?: Record<string, unknown>,
        nodeResolverEpoch = this.nodeResolverEpoch,
    ): ModuleInfo | undefined {
        if (!this.cfg.frozen || attr?.inspect === true || parent.endsWith('/<cache>') ||
            parent.endsWith('/<entry>') || parent.endsWith('/<pack>') || parent.startsWith('node:') ||
            this.bunInternalParent(parent)) return undefined;
        const profile = this.profileForRequest(attr);
        const query = {
            parentSpecPath: parent,
            specifier: spec,
            operation: requestOperation(attr),
            conditions: profile.conditions,
            attributes: profile.attributes,
            policyVersion: profile.policyVersion,
        };
        const occurrence = attr?.occurrence;
        const target = typeof occurrence === 'number' && Number.isSafeInteger(occurrence)
            ? this.lock.getResolvedImportEdge({ ...query, occurrence })?.childSpecPath
            : this.lock.getUniqueResolvedImportTarget(query);
        if (target === undefined) {
            throw err(ErrorKind.LockFrozen, `Resolved edge not in lock: "${spec}" from "${parent}"; regenerate it with cno cache`);
        }
        if (target === null) throw err(ErrorKind.LockFrozen, `Resolved edge is ambiguous in lock: "${spec}" from "${parent}"`);
        const info = this.lock.getModule(target) ?? this.readLockedView(target);
        if (info) return this.publishResolved(spec, target, parent, info, attr, undefined, undefined, nodeResolverEpoch);
        if (target.startsWith('node:') || isBunSpecifier(target)) {
            return this.publishResolved(spec, target, parent, this.dispatch(target, parent, attr), attr, undefined, undefined, nodeResolverEpoch);
        }
        throw err(ErrorKind.LockFrozen, `Resolved target not in lock: "${target}"`);
    }

    getInfo(specPath: string): ModuleInfo {
        if (isBunSpecifier(specPath)) {
            return this.resolvedModules.get(specPath) ?? runSync(this.bun.resolve(specPath, ''));
        }
        // Hidden Bun implementation module: same source as the canonical module, own identity.
        const payloadOf = bunPayloadViewName(specPath);
        if (payloadOf) {
            const base = this.getInfo(payloadOf);
            const view = { ...base, moduleId: specPath };
            this.rememberRuntimeInfo(view);
            return view;
        }
        if (isBunInternalSpecifier(specPath) && !this.bun.isIssuedInternal(specPath)) {
            throw err(ErrorKind.ModuleNotFound, `Untrusted Bun internal module "${specPath}"`);
        }
        const key = this.moduleMetadataKey(specPath);
        const runtime = this.runtimeModules.get(specPath);
        if (runtime) return runtime;
        const cached = this.resolvedModules.get(key);
        if (cached) return cached;
        const hit = this.lock.getModule(specPath);
        if (hit) {
            const info = this.materializeDataSource(hit);
            this.resolvedModules.set(this.moduleMetadataKey(info.specPath), info);
            return info;
        }
        const proto = protoOf(specPath);
        const h = this.handlers.get(proto);
        if (h === this.data) return runSync(this.data.resolve(specPath, ''));
        if (h instanceof NodeHandler) {
            const nodeResolverEpoch = this.nodeResolverEpoch;
            const info = runSync(h.resolve(specPath, ''));
            this.resolvedModules.set(this.moduleMetadataKey(info.specPath, nodeResolverEpoch), info);
            return info;
        }
        if (h) {
            // Pack/ctsview (and future handlers) may carry payload-view metadata
            // that cannot be recovered from the materialized path alone.
            const fromHandler = h.getModuleInfo?.(specPath);
            if (fromHandler) {
                this.rememberRuntimeInfo(fromHandler);
                return fromHandler;
            }
            const lp = h.localPath(specPath);
            return {
                specPath,
                localPath: lp,
                fileKind: proto === 'node' ? 'source' : guessFileKind(lp),
            };
        }
        return { specPath, localPath: specPath, fileKind: 'source' };
    }

    flushLock(): void { this.lock.flush(); }
    get lockSize(): number { return this.lock.size; }
    get lockDirty(): number { return this.lock.dirtyCount; }
    get lockPath(): string { return this.lock.path; }

    /** Clear handler caches (for memory cleanup) */
    clearHandlerCaches(): void {
        for (const h of this.handlers.values()) {
            h.clearCache?.();
        }
    }

    /** Clear filesystem-derived misses after lifecycle scripts create local files or packages. */
    clearFileResolutionCaches(): void {
        this.resolutionMissCache.clear();
        clearNegativeCache();
        clearPkgCache();
        const npm = this.handlers.get('npm');
        if (npm instanceof NpmHandler) npm.clearLocalResolutionCache();
    }

    /** Clear runtime-only resolution caches while keeping persistent handler state intact. */
    clearRuntimeCaches(): void {
        this.runtimeModules.clear();
        this.packParentsByLocalPath.clear();
        this.resolvedModules.clear();
        this.resolveCache.clear();
        this.resolutionMissCache.clear();
        this.sourceInfoCache.clear();
        clearNegativeCache();
    }

    /** Drain deferred npm lifecycle scripts from the npm handler. */
    drainLifecycleScripts(): LifecycleScriptEntry[] {
        const npm = this.handlers.get('npm');
        if (npm instanceof NpmHandler) return npm.drainLifecycleScripts();
        return [];
    }

    /** Put required install-graph packages in the flat store before materialize
     *  (scan may never resolve pure package.json edges). */
    async ensureInstallGraph(
        seeds: Array<{ name: string; version: string }>,
        onProgress?: ProgressCallback,
    ): Promise<void> {
        const npm = this.handlers.get('npm');
        if (!(npm instanceof NpmHandler) || seeds.length === 0) return;
        await runAsync(npm.ensureInstallGraph(seeds, onProgress));
    }

    resolveBin(name: string, cwd: string): string | null {
        const npm = this.handlers.get('npm');
        if (npm instanceof NpmHandler) return npm.resolveBin(name, cwd);
        return null;
    }

    private dispatch(
        spec: string,
        parent: string,
        attr?: Record<string, unknown>,
        splitAbsoluteSuffix = false,
        sourceParentPath?: string,
    ): ModuleInfo {
        if (isBunSpecifier(spec)) return runSync(this.bun.resolve(spec, parent));
        const proto = protoOf(spec);
        if (proto) {
            if (this.disabled.has(proto)) throw err(ErrorKind.ProtocolDisabled, `Protocol "${proto}:" is disabled`);
            const h = this.handlers.get(proto);
            if (!h) throw err(ErrorKind.ProtocolDisabled, `No handler for protocol "${proto}:"`);
            if (h instanceof NpmHandler && sourceParentPath !== undefined) {
                return runSync(h.resolve(spec, parent, attr, undefined, sourceParentPath));
            }
            return runSync(h.resolve(spec, parent, attr));
        }
        if (isRelative(spec)) return this.resolveRelative(spec, parent, attr, sourceParentPath);
        if (isAbsolute(spec)) return this.resolveAbsolute(spec, splitAbsoluteSuffix);
        return this.resolveBare(spec, parent, attr, sourceParentPath);
    }

    private *resolvePackageImportTarget(
        spec: string,
        parent: string,
        attr?: Record<string, unknown>,
        onProgress?: ProgressCallback,
        sourceParentPath?: string,
    ): Flow<ModuleInfo> {
        const target = spec.startsWith('@std/') ? `jsr:${spec}`
            : isBunSpecifier(spec) ? spec
            : isBuiltinSpecifier(spec) ? `node:${spec}`
            : spec;
        if (isBunSpecifier(target)) return yield* this.bun.resolve(target, parent);
        const proto = protoOf(target);
        const handler = this.handlers.get(proto || 'npm');
        if (proto && this.disabled.has(proto)) {
            throw err(ErrorKind.ProtocolDisabled, `Protocol "${proto}:" is disabled`);
        }
        if (!handler) {
            throw err(ErrorKind.ProtocolDisabled,
                proto ? `No handler for protocol "${proto}:"` : `Cannot resolve bare specifier: "${target}"`);
        }
        if (handler instanceof NpmHandler && sourceParentPath !== undefined) {
            return yield* handler.resolve(target, parent, attr, onProgress, sourceParentPath);
        }
        return yield* handler.resolve(target, parent, attr, onProgress);
    }

    private resolvePackTarget(spec: string, parent: string, attr?: Record<string, unknown>): ModuleInfo {
        const handler = this.packHandler();
        const target = handler.resolveEdge(spec, parent, attr).target;
        const info = handler.getModuleInfo(target);
        if (info) return info;
        if ((target.startsWith('node:') && isBuiltinSpecifier(target)) || isBunSpecifier(target)) {
            return this.dispatch(target, parent, attr);
        }
        throw err(ErrorKind.ModuleNotFound,
            `Pack manifest is missing recorded target "${target}" for "${spec}" from "${parent}"`);
    }

    private async resolvePackTargetAsync(
        spec: string,
        parent: string,
        attr?: Record<string, unknown>,
        onProgress?: ProgressCallback,
    ): Promise<ModuleInfo> {
        const handler = this.packHandler();
        const target = handler.resolveEdge(spec, parent, attr).target;
        const info = handler.getModuleInfo(target);
        if (info) return info;
        if ((target.startsWith('node:') && isBuiltinSpecifier(target)) || isBunSpecifier(target)) {
            return await this.dispatchAsync(target, parent, attr, onProgress);
        }
        throw err(ErrorKind.ModuleNotFound,
            `Pack manifest is missing recorded target "${target}" for "${spec}" from "${parent}"`);
    }

    private packHandler(): PackHandler {
        const handler = this.handlers.get('pack');
        if (handler instanceof PackHandler) return handler;
        throw err(ErrorKind.ProtocolDisabled, 'No handler for protocol "pack:"');
    }

    private resolveRelative(
        spec: string,
        parent: string,
        attr?: Record<string, unknown>,
        sourceParentPath?: string,
    ): ModuleInfo {
        const pp = protoOf(parent);
        // Delegate to protocol handler for non-file protocols (npm:, jsr:, http:, etc.)
        if (pp && pp !== 'file') {
            const handler = this.handlers.get(pp);
            if (handler) return runSync(handler.resolve(spec, parent, attr));
        }
        let base = sourceParentPath ?? this.parentLocalPath(parent) ?? (pp === 'file'
            ? fileUrlToPath(parent) : splitLocalSpecifier(parent).path);
        // Ensure base is an absolute path for correct relative resolution
        if (!isAbsolute(base)) base = resolvePath(base);
        base = dirname(base);
        const specParts = splitLocalSpecifier(spec);
        const joined = joinPaths(base, specParts.path);
        let localPath: string;
        try {
            localPath = resolveLocalFile(normalizePath(joined));
        } catch (error) {
            if (error instanceof Error && error.kind === ErrorKind.FileNotFound) {
                error.message = `Cannot resolve "${spec}" from "${parent}": ${error.message}`;
            }
            throw error;
        }
        const specPath = toFileUrl(localPath) + specParts.suffix;
        const localNpm = this.canonicalizeLocalNpmFile(localPath);
        if (localNpm && !specParts.suffix) return localNpm;
        return { specPath, localPath, fileKind: guessFileKind(localPath) };
    }

    private async resolveRelativeAsync(
        spec: string,
        parent: string,
        attr?: Record<string, unknown>,
        onProgress?: ProgressCallback,
        sourceParentPath?: string,
    ): Promise<ModuleInfo> {
        const pp = protoOf(parent);
        if (pp && pp !== 'file') {
            const h = this.handlers.get(pp);
            // `return await`: see dispatchAsync. A flow that throws before its
            // first yield hands back an already-rejected promise, and a bare
            // return would let the tracker report it before adoption.
            if (h) return await runAsync(h.resolve(spec, parent, attr, onProgress));
        }
        return this.resolveRelative(spec, parent, attr, sourceParentPath);
    }

    private resolveAbsolute(
        spec: string,
        splitAbsoluteSuffix = false,
    ): ModuleInfo {
        const specParts = splitLocalSpecifier(spec, splitAbsoluteSuffix);
        const alias     = this.resolveAliasCandidates(specParts.path);
        const localPath = alias ? alias.localPath : resolveLocalFile(normalizePath(specParts.path));
        const specPath  = toFileUrl(localPath) + specParts.suffix;
        const localNpm = this.canonicalizeLocalNpmFile(localPath);
        if (localNpm && !specParts.suffix) return localNpm;
        return { specPath, localPath, fileKind: guessFileKind(localPath) };
    }

    private resolveBare(spec: string, parent: string, attr?: Record<string, unknown>, sourceParentPath?: string): ModuleInfo {
        if (spec.startsWith('@std/')) return this.dispatch(`jsr:${spec}`, parent, attr, false, sourceParentPath);
        if (isBuiltinSpecifier(spec)) return this.dispatch(`node:${spec}`, parent, attr, false, sourceParentPath);
        if (protoOf(parent) === 'pack') {
            const handler = this.handlers.get('pack');
            if (handler) return runSync(handler.resolve(spec, parent, attr));
        }
        const alias = this.resolveAliasCandidates(spec);
        if (alias) {
            const { localPath } = alias;
            return { specPath: toFileUrl(localPath), localPath, fileKind: guessFileKind(localPath) };
        }
        const npm = this.handlers.get('npm');
        if (npm instanceof NpmHandler && sourceParentPath) {
            return runSync(npm.resolve(spec, parent, attr, undefined, sourceParentPath));
        }
        if (npm) return runSync(npm.resolve(spec, parent, attr));
        throw err(ErrorKind.ModuleNotFound, `Cannot resolve bare specifier: "${spec}"`);
    }

    // Import map — precomputed O(1) exact + O(k) prefix

    private applyImportMap(spec: string, parent: string): string {
        const idx = this.importIndex;
        if (!idx) return spec;
        // No scopes: skip the per-resolve parent normalization entirely.
        if (idx.scopes.length === 0) return matchImportMap(spec, idx.imports) ?? spec;
        const scopeParent = normalizeImportMapScopeRef(parent);
        for (const [scope, mappings] of idx.scopes) {
            if (!scopeParent.startsWith(scope)) continue;
            const scoped = matchImportMap(spec, mappings);
            if (scoped !== undefined) return scoped;
        }
        return matchImportMap(spec, idx.imports) ?? spec;
    }

    /** Alias candidates in tsconfig order; [spec] when no alias matches. */
    private aliasCandidates(spec: string): string[] {
        for (const e of this.aliasIndex) {
            if (e.wildcard) {
                if (spec === e.prefix || spec.startsWith(e.prefix + '/')) {
                    // Empty prefix ("/*" → "./public/*") also matches real OS
                    // paths. Keep on-disk absolutes; remap short /asset imports.
                    if (e.prefix === '' && isRealAbsolutePath(spec)) return [spec];
                    const rest = spec.slice(e.prefix.length);
                    return e.targets.map(t => t + rest);
                }
            } else if (spec === e.prefix) {
                return [...e.targets];
            }
        }
        return [spec];
    }

    /** First alias candidate that exists on disk, or null when none match. */
    private resolveAliasCandidates(spec: string): { aliased: string; localPath: string } | null {
        const candidates = this.aliasCandidates(spec);
        if (candidates.length === 1 && candidates[0] === spec) return null;
        let lastError: unknown;
        for (const aliased of candidates) {
            try {
                return { aliased, localPath: resolveLocalFilePath(normalizePath(aliased)) };
            } catch (e) {
                if (!isResolutionMiss(e)) throw e;
                lastError = e;
            }
        }
        throw err(ErrorKind.ModuleNotFound,
            `Path alias "${spec}" → ${candidates.map(c => `"${c}"`).join(', ')} does not resolve to an existing file: ${lastError instanceof Error ? lastError.message : lastError}`,
            lastError);
    }

    private tryResolveLocalNpm(
        spec: string,
        parent: string,
        attr?: Record<string, unknown>,
        sourceParentPath?: string,
    ): ModuleInfo | null {
        if (!spec || spec[0] === '.' || spec[0] === '/' || spec.startsWith('#')) return null;
        const proto = protoOf(spec);
        if (proto && proto !== 'npm') return null;
        if (spec.startsWith('@std/') || isBuiltinSpecifier(spec) || isBunSpecifier(spec)) return null;
        const npm = this.handlers.get('npm');
        if (!(npm instanceof NpmHandler)) return null;
        return npm.tryResolveLocal(spec, parent, attr, sourceParentPath);
    }

    private canonicalizeLocalNpmFile(localPath: string): ModuleInfo | null {
        const npm = this.handlers.get('npm');
        if (!(npm instanceof NpmHandler)) return null;
        return npm.tryResolveLocalFile(localPath);
    }

    private publishResolved(
        requestSpec: string,
        mapped: string,
        parent: string,
        info: ModuleInfo,
        attr?: Record<string, unknown>,
        opts?: {
            persistModule?: boolean;
            persistSource?: boolean;
        },
        sourceParentPath?: string,
        nodeResolverEpoch = this.nodeResolverEpoch,
    ): ModuleInfo {
        const transient = this.isTransientResolve(attr);
        const sourceKey = this.sourceCacheKey(requestSpec, parent, attr, sourceParentPath);
        const requestKey = this.requestCacheKey(requestSpec, parent, attr, sourceParentPath, nodeResolverEpoch);
        // A frozen edge may resolve to an explicit runtime view (for example a
        // persisted ctsview:text target) whose payload kind already matches the
        // request attributes. Keep that identity through canonicalization;
        // otherwise the view silently collapses back to its base module.
        const explicitModuleId = info.moduleId;
        const canonical = this.materializeDataSource(this.toCanonicalInfo(info));
        // A persisted view already carries its authoritative payload kind and
        // identity. Re-applying request attributes here could manufacture a
        // second view id (or overwrite the frozen target), so only materialize
        // views for ordinary canonical resolutions.
        let resolved: ModuleInfo;
        if (explicitModuleId !== undefined) {
            validateAttrType(info.fileKind, attr, canonical.specPath);
            resolved = { ...canonical, fileKind: info.fileKind, moduleId: explicitModuleId };
        } else {
            resolved = this.materializeRuntimeInfo(canonical, attr);
        }

        // Keep request conditions in the cache key; module identity is canonical.
        if (!transient) {
            if (this.cfg.frozen) {
                const npm = this.handlers.get('npm');
                if (npm instanceof NpmHandler) npm.captureLockedLifecycle(canonical);
            }
            this.sourceInfoCache.set(requestKey, resolved);
            this.rememberRuntimeInfo(resolved);
        }

        // Node and Bun builtins are setup-managed sources, not lock entries.
        const cacheLockEntry = !isBunSpecifier(canonical.specPath)
            && !isBunInternalSpecifier(canonical.specPath)
            && protoOf(canonical.specPath) !== 'node';
        // Inspection-only conditions must not become a later execution's answer.
        if (attr?.inspect !== true) {
            const key = this.moduleMetadataKey(canonical.specPath, nodeResolverEpoch);
            if (!this.resolvedModules.has(key)) {
                this.resolvedModules.set(key, canonical);
            }
        }
        if (!transient) {
            if (cacheLockEntry && opts?.persistModule) {
                this.lock.setModule(canonical);
                const npm = this.handlers.get('npm');
                if (npm instanceof NpmHandler) npm.onLockModulePersisted(canonical.specPath);
            }
            if (cacheLockEntry && opts?.persistSource) this.lock.setSourceByKey(sourceKey, canonical.specPath);
            // mainEntry is set only by loadEntry / loadSourceEntry(main), not first
            // resolve — so `cno test` modules keep import.meta.main === false.
        }

        this.rememberExact(requestSpec, parent, attr, resolved, sourceParentPath, nodeResolverEpoch);
        return resolved;
    }

    /** Populate the execution request cache. */
    private rememberExact(
        requestSpec: string,
        parent: string,
        attr: Record<string, unknown> | undefined,
        info: ModuleInfo,
        sourceParentPath?: string,
        nodeResolverEpoch = this.nodeResolverEpoch,
    ): void {
        if (attr?.inspect === true) return;
        this.resolveCache.set(this.exactResolveKey(requestSpec, parent, attr, sourceParentPath, nodeResolverEpoch), info);
    }

    /** Keep inspection requests outside the execution cache. */
    private getExactResolved(
        requestSpec: string,
        parent: string,
        attr?: Record<string, unknown>,
        sourceParentPath?: string,
        nodeResolverEpoch = this.nodeResolverEpoch,
    ): ModuleInfo | undefined {
        return attr?.inspect === true
            ? undefined : this.resolveCache.get(this.exactResolveKey(requestSpec, parent, attr, sourceParentPath, nodeResolverEpoch));
    }

    /** Use the original specifier and complete request profile. */
    private exactResolveKey(
        spec: string,
        parent: string,
        attr?: Record<string, unknown>,
        sourceParentPath?: string,
        nodeResolverEpoch = this.nodeResolverEpoch,
    ): string {
        return this.requestCacheKey(spec, parent, attr, sourceParentPath, nodeResolverEpoch);
    }

    private resolutionMissKey(
        spec: string,
        parent: string,
        attr?: Record<string, unknown>,
        sourceParentPath?: string,
        nodeResolverEpoch = this.nodeResolverEpoch,
    ): string {
        return this.requestCacheKey(spec, this.normalizeParentRef(parent), attr, sourceParentPath, nodeResolverEpoch);
    }

    private resolutionError(error: unknown, operation: ModuleOperation, key: string | null): unknown {
        if (error instanceof Error && error.kind === ErrorKind.FileNotFound &&
            operation === ModuleOperation.Require && Reflect.get(error, 'code') === 'ENOENT') {
            error = err(ErrorKind.ModuleNotFound, error.message, error);
        }
        if (key !== null && error instanceof Error
            && (error.kind === ErrorKind.FileNotFound || error.kind === ErrorKind.ModuleNotFound)) {
            this.resolutionMissCache.set(key, error);
        }
        return error;
    }

    private canUseCachedInfo(info: ModuleInfo): boolean {
        return !(this.cfg.persistLock && !this.cfg.frozen && !this.cfg.ignoreScripts && protoOf(info.specPath) === 'npm');
    }

    private sourceCacheKey(
        spec: string,
        parent: string,
        attr?: Record<string, unknown>,
        sourceParentPath?: string,
    ): string {
        const profile = this.profileForRequest(attr);
        const base = `1\0${requestOperation(attr)}\0${spec}\0${parent}\0${attr?.occurrence ?? ''}\0${profile.policyVersion}\0` +
            `${JSON.stringify(profile.conditions)}\0${JSON.stringify(profile.attributes)}`;
        return sourceParentPath === undefined ? base : JSON.stringify([base, sourceParentPath]);
    }

    private requestCacheKey(
        spec: string,
        parent: string,
        attr?: Record<string, unknown>,
        sourceParentPath?: string,
        nodeResolverEpoch = this.nodeResolverEpoch,
    ): string {
        const key = this.sourceCacheKey(spec, parent, attr, sourceParentPath);
        return `resolver-epoch\0${nodeResolverEpoch}\0${key}`;
    }

    private canReadSourceIndex(attr?: Record<string, unknown>): boolean {
        return !this.isTransientResolve(attr);
    }

    private isTransientResolve(attr?: Record<string, unknown>): boolean {
        return attr?.inspect === true;
    }

    private normalizeParentRef(parent: string): string {
        const runtime = this.runtimeModules.get(parent);
        // Hidden Bun implementation refs must reach BunHandler intact so its
        // relative imports use the setup source path, not the public `bun` id.
        if (runtime) {
            if (isBunSpecifier(runtime.specPath)) return parent;
            if (protoOf(runtime.specPath) === 'node') return runtime.specPath;
            return this.moduleMetadataKey(runtime.specPath);
        }
        return canonicalizePath(parent);
    }

    private moduleMetadataKey(ref: string, nodeResolverEpoch = this.nodeResolverEpoch): string {
        const normalized = isFilesystemLocalPath(ref) ? canonicalizePath(ref) : ref;
        return protoOf(normalized) === 'node' ? `${normalized}\0${nodeResolverEpoch}` : normalized;
    }

    private parentLocalPath(parent: string): string | undefined {
        const key = this.moduleMetadataKey(parent);
        return (this.runtimeModules.get(parent) ?? this.resolvedModules.get(key) ?? this.lock.getModule(parent))?.localPath;
    }

    private bunInternalParent(parent: string): boolean {
        if (this.bun.isTrustedParent(parent)) return true;
        const runtime = this.runtimeModules.get(parent);
        return runtime !== undefined && isBunSpecifier(runtime.specPath) && this.bun.isTrustedParent(runtime.specPath);
    }

    private rememberRuntimeInfo(info: ModuleInfo): void {
        const ref = moduleRef(info);
        if (ref !== info.specPath && !this.runtimeModules.has(ref)) this.runtimeModules.set(ref, info);
        if (protoOf(info.specPath) === 'pack') {
            this.packParentsByLocalPath.set(normalizePath(info.localPath), info.specPath);
        }
    }

    private readonly packParentsByLocalPath = new Map<string, string>();

    /** Recover the synthetic parent id for a materialized file inside a pack. */
    packParentRef(localPath: string): string | null {
        return this.packParentsByLocalPath.get(normalizePath(localPath)) ?? null;
    }

    private toCanonicalInfo(info: ModuleInfo): ModuleInfo {
        if (!info.moduleId) return info;
        const { moduleId: _moduleId, ...canonical } = info;
        return canonical;
    }

    private materializeDataSource(info: ModuleInfo): ModuleInfo {
        if (protoOf(info.specPath) !== 'data') return info;
        // Data URL cache locations are regenerable from the already selected identity.
        const source = runSync(this.data.resolve(info.specPath, ''));
        if (source === info) return info;
        return {
            ...info,
            localPath: source.localPath,
            fileKind: info.moduleId === undefined ? source.fileKind : info.fileKind,
        };
    }

    private materializeRuntimeInfo(info: ModuleInfo, attr?: Record<string, unknown>): ModuleInfo {
        validateAttrType(info.fileKind, attr, info.specPath);
        const fileKind = applyAttrType(info.fileKind, attr);
        if (fileKind === info.fileKind) return info;
        return {
            ...info,
            fileKind,
            moduleId: moduleViewRef(info.specPath, fileKind),
        };
    }

    private readLockedView(specPath: string): ModuleInfo | null {
        if (!specPath.startsWith('ctsview:')) return null;
        const slash = specPath.indexOf('/', 'ctsview:'.length);
        if (slash === -1) return null;
        const fileKind = specPath.slice('ctsview:'.length, slash);
        let base: string;
        try {
            base = decodeURIComponent(specPath.slice(slash + 1));
        } catch {
            return null;
        }
        if (fileKind !== 'json' && fileKind !== 'text' && fileKind !== 'binary') return null;
        const info = this.lock.getModule(base);
        if (!info) return null;
        return { ...info, fileKind, moduleId: specPath };
    }

}
