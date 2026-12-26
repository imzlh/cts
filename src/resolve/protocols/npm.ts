import { NpmInstallPolicy, requestOperation, effectiveConditions, type RuntimeConfig, type ModuleInfo, type LifecycleScriptEntry, type PackageJson } from '../../types';
import type { ProtocolHandler } from './base';
import { guessFileKind } from './base';
import { expectFetch, expectTarFiles, expectText, StepType, type Flow, type TarFile, type ProgressCallback } from '../../flow';
import { fileUrlToPath, hasLeadingSlashDrive, joinPaths, dirname, basename, normalizePath, toPosixPath, pathRoot, cwd, schemeId, isPathWithin, relativePath, toFileUrl } from '../../utils/path';
import { readText, resolveFile, clearNegativeCache, ensureDir, FILE_EXTENSIONS, isMissingFileError } from '../../utils/io';
import { matchLatestVersion, latestVersion, latestRecordVersion, matchLatestRecordVersion, safeParse, fmtBytes, hashString, matchesIntegrity, hasSupportedIntegrity, isValidNpmPackageName, npmDepTarget, parseNpmAliasDep, errMsg, isDigitCode, hasSemverPrefix, isNpmUrlStoreVersion } from '../../utils/misc';
import {
    readPkg, createCtx, resolveMain, resolveSubpath, resolveImports, getBinMap, resolvePackagePath, resolvePackageBinPath,
    fileLookup, resolveLocalFilePath, isPackageSubpathBlockedByExports, isRootExportRuntimeless,
    packagePathNotExportedError, packageImportNotDefinedError, type ResolvedPath,
} from '../pkg';
import { loadNpmConfig, npmAuthHeaders, type NpmConfig } from '../npm-config';
import { collectDeclaredDeps, supportsOptionalPackage, type PackageSeed } from '../dependencies';
import { err, ErrorKind } from '../../errors';
import { log } from '../../utils/log';
import { isatty } from '../../utils/progress';
import { LRU, isWindows, getMemoryTier } from '../../utils/index';
import { findLocalBin } from '../../utils/bin';
import pkg from '../../../package.json' with { type: 'json' };

const os = import.meta.use('os');
const fs = import.meta.use('fs');
const engine = import.meta.use('engine');
const crypto = import.meta.use('crypto');

const version = String(pkg.version ?? '0.0.0');
/** Shared empty cycle path for top-level ensure/prepare entry points. */
const EMPTY_CYCLE: ReadonlySet<string> = new Set();

function chmodQuietly(path: string, mode: number): void {
    try {
        fs.chmod(path, mode);
    } catch {
        // Preserve install/link progress; execution will surface permissions.
    }
}

/** Directory package link (node_modules/pkg → store). Windows needs type=dir. */
function symlinkDir(target: string, linkPath: string): void {
    if (isWindows) fs.symlink(target, linkPath, 'dir');
    else fs.symlink(target, linkPath);
}

/** File bin link (node_modules/.bin/x → script). Windows needs type=file. */
function symlinkFile(target: string, linkPath: string): void {
    if (isWindows) fs.symlink(target, linkPath, 'file');
    else fs.symlink(target, linkPath);
}

interface ParsedNpmSpec { name: string; version: string; subpath: string }

interface StorePackageOptions {
    pinnedVersion?: string;
    optional?: boolean;
    onProgress?: ProgressCallback;
}

interface LocalPackageLookup {
    packageDir: string | null;
    manifestlessDirs?: string[];
    binsIndexed?: boolean;
    hasNodeModules?: boolean;
}

interface PackageRequest extends ParsedNpmSpec {
    spec: string;
    sourceParentPath?: string;
    bareName?: string;
    policy?: NpmInstallPolicy;
}

function assertNpmPackageName(name: string): void {
    if (!isValidNpmPackageName(name)) {
        throw err(ErrorKind.InvalidSpecifier, `Invalid npm package name: ${name}`);
    }
}

function assertSafeNpmSubpath(raw: string, subpath: string): void {
    if (!subpath) return;
    const normalized = toPosixPath(subpath);
    if (normalized.startsWith('/') || normalized.includes('\0') || /^[a-z]:\//i.test(normalized) ||
        normalized.split('/').some(segment => segment === '.' || segment === '..')) {
        throw err(ErrorKind.InvalidSpecifier, `Unsafe npm package subpath: ${raw}`);
    }
}

function isSafeStoreVersionSegment(version: string): boolean {
    return !!version && !version.includes('/') && !version.includes('\\') && !version.includes('\0') &&
        !version.includes(':') && !/[\u0000-\u0020\u007f]/.test(version);
}

function rejectVersionAfterSubpath(raw: string, name: string, subpath: string): void {
    const at = subpath.lastIndexOf('@');
    if (at <= 0) return;
    const version = subpath.slice(at + 1);
    if (!startsWithVersionish(version)) return;
    const fixedSubpath = subpath.slice(0, at);
    throw err(ErrorKind.InvalidSpecifier,
        `Invalid package specifier '${raw}'. Did you mean to write 'npm:${name}@${version}/${fixedSubpath}'? ` +
        `If not, add a version requirement to the specifier.`);
}

function parseNpmSpec(raw: string): ParsedNpmSpec {
    let rest = raw.startsWith('npm:') ? raw.slice(4) : raw;
    while (rest.startsWith('/')) rest = rest.slice(1);
    let name = '', ver = '', sub = '';
    let packageOffset = 0;
    if (rest.startsWith('@')) {
        const sl = rest.indexOf('/');
        if (sl === -1 || sl === 1) throw err(ErrorKind.InvalidSpecifier, `Invalid scoped package: ${raw}`);
        packageOffset = sl + 1;
    } else if (!rest) {
        throw err(ErrorKind.InvalidSpecifier, `Invalid npm specifier (empty): ${raw}`);
    }
    const at = rest.indexOf('@', packageOffset), sl = rest.indexOf('/', packageOffset);
    if (at !== -1 && (sl === -1 || at < sl)) {
        name = rest.slice(0, at);
        const after = rest.slice(at + 1);
        if (!after) throw err(ErrorKind.InvalidSpecifier, `Invalid npm specifier (empty version): ${raw}`);
        if (isOpaqueVersionRange(after)) {
            ver = after;
        } else {
            const versionEnd = after.indexOf('/');
            ver = versionEnd === -1 ? after : after.slice(0, versionEnd);
            sub = versionEnd === -1 ? '' : after.slice(versionEnd + 1);
        }
    } else if (sl !== -1) {
        name = rest.slice(0, sl);
        sub = rest.slice(sl + 1);
    } else {
        name = rest;
    }
    if (!name) throw err(ErrorKind.InvalidSpecifier, `Invalid npm specifier (no package name): ${raw}`);
    assertNpmPackageName(name);
    rejectVersionAfterSubpath(raw, name, sub);
    const suffixIndex = sub.search(/[?#]/);
    if (suffixIndex !== -1) sub = sub.slice(0, suffixIndex);
    assertSafeNpmSubpath(raw, sub);
    return { name, version: ver || 'latest', subpath: sub };
}

interface NpmDist {
    tarball: string;
    integrity?: string;
    shasum?: string;
}

interface NpmMeta {
    versions: Record<string, PackageJson & { version: string; dist: NpmDist }>;
    'dist-tags': Record<string, string>;
}

function verifyRegistryTarball(data: Uint8Array | ArrayBuffer, dist: NpmDist, name: string, ver: string): void {
    const integrity = typeof dist.integrity === 'string' ? dist.integrity.trim() : '';
    let valid = false;
    // Only trust the SRI path when it carries a supported (sha256+) token —
    // a sha1-only SRI must fall through to the shasum check, not fail outright.
    if (integrity && hasSupportedIntegrity(integrity)) {
        valid = matchesIntegrity(data, integrity);
    } else if (typeof dist.shasum === 'string' && dist.shasum.trim()) {
        const expected = dist.shasum.trim().toLowerCase();
        valid = /^[0-9a-f]{40}$/.test(expected) &&
            crypto.hexEncode(crypto.sha1(data)).toLowerCase() === expected;
    }
    if (!valid) {
        throw err(ErrorKind.NetworkError,
            `Integrity check failed for npm:${name}@${ver} from ${dist.tarball}`);
    }
}

function isAsciiAlpha(c: number): boolean {
    return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isSemverSuffixCode(c: number): boolean {
    return isDigitCode(c) || isAsciiAlpha(c) || c === 45 || c === 46;
}

/** Strip a single leading `v`/`V` when the rest looks like a semver (v0.2.1). */
function stripLeadingV(value: string): string {
    if (value.length < 2) return value;
    const c0 = value.charCodeAt(0);
    if (c0 !== 118 && c0 !== 86) return value; // v / V
    const c1 = value.charCodeAt(1);
    if (!isDigitCode(c1)) return value;
    return value.slice(1);
}

function isExactSemver(value: string): boolean {
    value = stripLeadingV(value);
    let dots = 0, partDigits = 0, suffix = false;
    for (let i = 0; i < value.length; i++) {
        const c = value.charCodeAt(i);
        if (!suffix) {
            if (isDigitCode(c)) {
                partDigits++;
                continue;
            }
            if (c === 46 && dots < 2 && partDigits > 0) {
                dots++;
                partDigits = 0;
                continue;
            }
            if ((c === 45 || c === 43) && dots === 2 && partDigits > 0 && i + 1 < value.length) {
                suffix = true;
                continue;
            }
            return false;
        }
        if (!isSemverSuffixCode(c)) return false;
    }
    return dots === 2 && partDigits > 0;
}

function canUseLocalPackageForRange(range: string): boolean {
    return !range || range === 'latest' || range === '*';
}

/** package.json dep values like https://cdn…/pkg-1.0.0.tgz (npm/yarn/pnpm). */
function isTarballUrl(range: string): boolean {
    if (!(range.startsWith('https://') || range.startsWith('http://'))) return false;
    const path = range.split(/[?#]/, 1)[0]!.toLowerCase();
    return path.endsWith('.tgz')
        || path.endsWith('.tar.gz')
        || path.endsWith('.tar')
        || path.endsWith('.tar.bz2');
}

/**
 * github:owner/repo[#ref] and git+https://github.com/… — used by packages such
 * as @marktext/file-icons (`file-icons: "github:file-icons/atom"`).
 * Map to codeload tar.gz so the existing tarball install path can extract them.
 */
function githubRangeToTarballUrl(range: string): string | null {
    const raw = range.trim();
    if (!raw) return null;

    let owner = '';
    let repo = '';
    let ref = 'HEAD';

    if (raw.startsWith('github:')) {
        let rest = raw.slice(7);
        const hash = rest.indexOf('#');
        if (hash !== -1) {
            ref = rest.slice(hash + 1) || 'HEAD';
            rest = rest.slice(0, hash);
        }
        const parts = rest.split('/').filter(Boolean);
        if (parts.length < 2) return null;
        owner = parts[0]!;
        repo = parts[1]!;
    } else {
        // git+https://github.com/owner/repo.git#ref
        // https://github.com/owner/repo(.git)?#ref
        const m = raw.match(
            /^(?:git\+)?https:\/\/github\.com\/([^/]+)\/([^/#]+?)(?:\.git)?(?:#(.*))?$/i,
        );
        if (!m) return null;
        owner = m[1]!;
        repo = m[2]!;
        if (m[3]) ref = m[3];
    }

    if (repo.endsWith('.git')) repo = repo.slice(0, -4);
    if (!owner || !repo) return null;
    // codeload accepts branch / tag / commit; HEAD resolves to default branch.
    return `https://codeload.github.com/${owner}/${repo}/tar.gz/${encodeURIComponent(ref)}`;
}

/** Version field that must not be split on '/' (tarball URL or github:…). */
function isOpaqueVersionRange(range: string): boolean {
    return isTarballUrl(range) || githubRangeToTarballUrl(range) !== null;
}

/** Best-effort version from URL filename: …/xlsx-0.20.3.tgz → 0.20.3 */
function versionHintFromTarballUrl(url: string): string | null {
    const path = url.split(/[?#]/, 1)[0]!;
    const slash = path.lastIndexOf('/');
    const base = slash === -1 ? path : path.slice(slash + 1);
    // name-1.2.3.tgz / name-1.2.3-beta.1.tar.gz
    const m = base.match(/-(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?)\.(?:tgz|tar\.gz|tar|tar\.bz2)$/i);
    return m?.[1] ?? null;
}

/**
 * Store identity for URL/github installs. package.json version alone collides
 * when two different dist pins claim the same semver (or both lack one).
 */
function urlStoreVersion(url: string, baseVer: string): string {
    const normalized = stripLeadingV(baseVer);
    const base = isExactSemver(normalized) ? normalized : '0.0.0';
    return `${base}+u${hashString(url).slice(0, 8)}`;
}

function localPackageMatchesRange(version: string | undefined, range: string): boolean {
    if (!version) return canUseLocalPackageForRange(range);
    if (canUseLocalPackageForRange(range)) return true;
    // URL / github ranges pin a dist, not a semver — never treat a local copy as a match.
    if (isOpaqueVersionRange(range)) return false;
    return version === range || matchLatestVersion([version], range) === version;
}

function packageJsonVersionFromTar(files: TarFile[]): string | null {
    let fallback: string | null = null;
    for (const f of files) {
        if (f.type !== 'file') continue;
        const p = f.path.replace(/\\/g, '/');
        if (!p.endsWith('package.json')) continue;
        try {
            const text = engine.decodeString(f.content);
            const pkg = safeParse<{ version?: string }>(text);
            const version = pkg?.version;
            if (typeof version !== 'string' || !version) continue;
            // Prefer a shallow package.json (npm pack root), even if a nested
            // package.json appeared earlier in the archive.
            const shallow = p === 'package.json'
                || (p.endsWith('/package.json') && p.indexOf('/') === p.lastIndexOf('/'));
            if (shallow) return version;
            fallback ??= version;
        } catch {}
    }
    return fallback;
}

function startsWithVersionish(value: string): boolean {
    let i = 0;
    while (i < value.length && isDigitCode(value.charCodeAt(i))) i++;
    return i > 0 && (i === value.length || value.charCodeAt(i) === 46);
}

function packageScope(name: string): string | undefined {
    if (!name.startsWith('@')) return undefined;
    const slash = name.indexOf('/');
    return slash === -1 ? name : name.slice(0, slash);
}

function isVirtualProjectNodeModules(norm: string): boolean {
    if (norm.includes('/.pnpm/')) return false;
    let index = -1;
    while ((index = norm.indexOf('/node_modules/.', index + 1)) !== -1) {
        const next = norm.charCodeAt(index + 15);
        if (next !== 47 && !Number.isNaN(next)) return true;
    }
    return false;
}

/** A dotted store slot (`node_modules/.deno/…`), not a package body. Only the
 *  *last* node_modules hop decides; see cts/docs/resolver.md. */
function isDotNodeModulesSlot(norm: string): boolean {
    const index = norm.lastIndexOf('/node_modules/');
    if (index === -1) return false;
    return norm.charCodeAt(index + 14) === 46;
}

type PackageImportResolver = (
    spec: string,
    parent: string,
    attr?: Record<string, unknown>,
    onProgress?: ProgressCallback,
    sourceParentPath?: string,
) => Flow<ModuleInfo>;

export class NpmHandler implements ProtocolHandler {
    readonly protocols = ['npm'];
    private readonly cacheDir: string;
    private readonly npmConfigDir: string;
    private npmCfg: NpmConfig | null = null;
    private readonly verCache = new Map<string, string>();
    /** Cache findLocal results per package name + lookup origin. */
    private readonly localCache = new Map<string, LocalPackageLookup>();
    /** Cache findOwningPackageDir results per parent — same parent is looked up
     *  more than once per resolve() call (self-reference check, then local lookup). */
    private readonly ownerDirCache = new Map<string, string | null>();
    private readonly specLocalPath = new Map<string, string>();
    private readonly dependenciesChecked = new Set<string>();
    /** name@version already had bins/optional/lifecycle prepared this process. */
    private readonly packagesPrepared = new Set<string>();
    /** Process-local registry meta (avoids re-parse + coalesces concurrent fetches).
     *  Bounded LRU: each entry is a full versions table, and eviction only costs
     *  a re-read of the on-disk meta copy. */
    private readonly metaMem = new LRU<string, NpmMeta>(64);
    /** Results of the most recent successful meta loads, held outside the
     *  evicting cache until every coalesced waiter has read them: with the
     *  cache full, concurrent fetches can evict an entry between
     *  fetchMetaBody's set and fetchMeta's re-get and turn a successful fetch
     *  into a loud failure. FIFO-bounded and overwritten on the next load of
     *  the same name, so entries never outlive their usefulness. */
    private readonly pendingMeta = new Map<string, NpmMeta>();

    private notePendingMeta(name: string, meta: NpmMeta): void {
        this.pendingMeta.set(name, meta);
        if (this.pendingMeta.size > 64) {
            const oldest = this.pendingMeta.keys().next();
            if (!oldest.done) this.pendingMeta.delete(oldest.value);
        }
    }
    /** lockedVersionForRange results per `name\0range` — the lock LIKE-scan is
     *  O(all cached modules); entries are dropped when a module is persisted
     *  into the lock (onLockModulePersisted), so mid-run installs stay fresh. */
    private readonly lockedRangeCache = new Map<string, string | null>();
    /** parentOrigin results per parent string — parents repeat across a graph
     *  and the classification is run-stable (same assumption as ownerDirCache). */
    private readonly parentOriginCache = new Map<string, 'cache' | 'node_modules' | 'project'>();
    /** Run-scoped realpath per input dir; inputs are existing owner/search dirs. */
    private readonly realPathCache = new Map<string, string | null>();
    private readonly pendingLifecycle: LifecycleScriptEntry[] = [];
    private readonly queuedLifecycle = new Set<string>();
    /** Flat-store version lists per package name (avoids readdir thrash). */
    private readonly storeVersionsCache = new Map<string, string[]>();
    /** Packages already warned about an unattested/stale store fallback (once each). */
    private readonly warnedStoreFallback = new Set<string>();
    /** One readdir of cacheDir / scope dirs for listStoreVersions. */
    private readonly storeListings = new Map<string, string[]>();

    constructor(
        private readonly cfg: RuntimeConfig,
        private readonly packageImportResolver?: PackageImportResolver,
        private readonly parentLocalPath?: (parent: string) => string | undefined,
    ) {
        this.cacheDir = joinPaths(cfg.cacheDir, 'npm');
        this.npmConfigDir = cfg.npmConfigDir;
    }

    clearCache(): void {
        this.verCache.clear();
        this.localCache.clear();
        this.ownerDirCache.clear();
        this.specLocalPath.clear();
        this.dependenciesChecked.clear();
        this.packagesPrepared.clear();
        this.metaMem.clear();
        this.pendingMeta.clear();
        this.lockedRangeCache.clear();
        this.parentOriginCache.clear();
        this.realPathCache.clear();
        this.storeVersionsCache.clear();
        this.warnedStoreFallback.clear();
        this.storeListings.clear();
        this.npmCfg = null;
    }

    clearLocalResolutionCache(): void {
        this.localCache.clear();
        this.ownerDirCache.clear();
        this.realPathCache.clear();
    }

    /** Drain deferred npm lifecycle scripts (called by runtime after scan). */
    drainLifecycleScripts(): LifecycleScriptEntry[] {
        return this.pendingLifecycle.splice(0);
    }

    captureLockedLifecycle(info: ModuleInfo): void {
        if (!this.cfg.persistLock || this.cfg.ignoreScripts || !info.specPath.startsWith('npm:')) return;
        const suffixStart = info.specPath.search(/[?#]/);
        const { name, version, subpath } = parseNpmSpec(suffixStart === -1
            ? info.specPath : info.specPath.slice(0, suffixStart));
        const localPath = normalizePath(info.localPath);
        let dir: string | null = null;
        if (subpath) {
            const suffix = `/${subpath}`;
            if (localPath.endsWith(suffix)) dir = localPath.slice(0, -suffix.length);
        } else {
            let candidate = dirname(localPath);
            for (;;) {
                const manifest = readPkg(candidate);
                if (candidate.endsWith(`/${name}@${version}`) ||
                    (manifest?.name === name && manifest.version === version)) {
                    dir = candidate;
                    break;
                }
                const parent = dirname(candidate);
                if (parent === candidate) break;
                candidate = parent;
            }
        }
        if (dir) this.queueLifecycleScripts(name, version, dir);
    }

    /**
     * Populate the flat store with required package.json deps/peers for the
     * install-view graph (scan seeds + BFS). Soft/hard materialize needs these
     * packages even when import scan never resolved them. Optional deps skipped.
     */
    *ensureInstallGraph(
        seeds: Array<{ name: string; version: string }>,
        onProgress?: ProgressCallback,
    ): Flow<void> {
        const seen = new Set<string>();
        const queue: Array<{ name: string; version: string }> = [];
        for (const s of seeds) {
            if (!s.name || !s.version) continue;
            const key = `${s.name}@${s.version}`;
            if (seen.has(key)) continue;
            seen.add(key);
            queue.push(s);
        }
        while (queue.length > 0) {
            // Batch one BFS layer so FLOW_ALL can parallelize ensureInstalled.
            const layer = queue.splice(0, queue.length);
            const flows: Flow<void>[] = [];
            for (const seed of layer) {
                flows.push(this.ensureInstallGraphNode(seed.name, seed.version, seen, queue, onProgress));
            }
            yield { type: StepType.FLOW_ALL, flows, concurrency: this.packageInstallConcurrency() };
        }
    }

    private *ensureInstallGraphNode(
        name: string,
        version: string,
        seen: Set<string>,
        queue: Array<{ name: string; version: string }>,
        onProgress?: ProgressCallback,
    ): Flow<void> {
        // Body-only ensure: never prepareInstalledPackage here — a missing
        // required child would throw and abort the whole BFS; materialize
        // fail-closes those. We fill each required edge one hop at a time.
        let dir: string;
        let ver: string;
        try {
            const body = yield* this.ensurePackageInStore(name, version, { onProgress });
            if (!body) return;
            dir = body.dir;
            ver = body.resolvedVer;
        } catch (e) {
            log.debug('npm', () =>
                `install-graph seed ensure failed: ${name}@${version}: ${errMsg(e)}`);
            return;
        }
        const manifest = readPkg(dir);
        if (!manifest) return;
        this.linkCacheAlias(name, dir);
        const declared = collectDeclaredDeps(manifest, true);
        for (const dep of declared) {
            if (dep.optional) {
                if (!manifest.optionalDependencies || !Object.hasOwn(manifest.optionalDependencies, dep.linkName)) continue;
                const local = this.findCachedPackageMatching(dep.name, dep.range);
                if (local && supportsOptionalPackage(dep.name, readPkg(local))) this.linkDependency(dir, dep.linkName, local);
                continue;
            }
            let child: { dir: string; resolvedVer: string } | null = null;
            try {
                child = yield* this.ensurePackageInStore(dep.name, dep.range, { onProgress });
            } catch (e) {
                log.debug('npm', () =>
                    `install-graph ensure failed: ${dep.name}@${dep.range} from ${name}@${ver}: ${errMsg(e)}`);
                continue;
            }
            if (!child) continue;
            this.linkDependency(dir, dep.linkName, child.dir);
            const childKey = `${dep.name}@${child.resolvedVer}`;
            if (!seen.has(childKey)) {
                seen.add(childKey);
                queue.push({ name: dep.name, version: child.resolvedVer });
            }
        }
    }

    private *selectStorePackage(
        name: string,
        range: string,
        { onProgress, pinnedVersion }: StorePackageOptions,
    ): Flow<{ dir: string; resolvedVer: string; cached: boolean } | null> {
        if (!isValidNpmPackageName(name)) return null;
        if (pinnedVersion !== undefined) {
            if (!isSafeStoreVersionSegment(pinnedVersion)) throw err(ErrorKind.InvalidSpecifier, `Invalid pinned version for ${name}`);
            const dir = joinPaths(this.cacheDir, `${name}@${pinnedVersion}`);
            const cached = fs.exists(joinPaths(dir, 'package.json'));
            if (cached || !isOpaqueVersionRange(range)) return { dir, resolvedVer: pinnedVersion, cached };
            if (this.cfg.cachedOnly) return null;
        }
        if (isOpaqueVersionRange(range)) {
            const url = githubRangeToTarballUrl(range) ?? range;
            const body = yield* this.ensureTarballBody(name, url, onProgress);
            return { ...body, cached: true };
        }
        const hit = this.findCachedPackageMatching(name, range, false);
        if (hit) {
            const pkg = readPkg(hit);
            const ver = pkg?.version ?? stripLeadingV(range);
            return { dir: hit, resolvedVer: ver, cached: true };
        }
        const exactRange = stripLeadingV(range);
        let exactVer: string;
        if (canUseLocalPackageForRange(range)) {
            // Deliberately ahead of the cachedOnly bail below: tiers 2/3 of the
            // unconstrained policy are local-only (store listing + on-disk
            // meta, no network), so under --cached-only this can still answer
            // from attested store contents instead of the graph node being
            // silently skipped.
            try {
                exactVer = yield* this.resolveUnconstrainedVersion(name, range, onProgress);
            } catch (e) {
                // This function's contract is null-on-miss, not throw.
                if (!this.cfg.cachedOnly) throw e;
                log.debug('npm', () => `unconstrained resolve failed under cached-only: ${name}: ${errMsg(e)}`);
                return null;
            }
        } else if (isExactSemver(exactRange)) {
            exactVer = exactRange;
        } else {
            exactVer = yield* this.resolveVersion(name, range, onProgress);
        }
        const dir = joinPaths(this.cacheDir, `${name}@${exactVer}`);
        return { dir, resolvedVer: exactVer, cached: fs.exists(joinPaths(dir, 'package.json')) };
    }

    *resolvePackageManifest(
        name: string,
        range: string,
        options: StorePackageOptions & { metadataOnly?: boolean } = {},
    ): Flow<{ dir: string; resolvedVer: string; manifest: PackageJson } | null> {
        const selected = options.metadataOnly === false
            ? yield* this.ensurePackageInStore(name, range, options)
            : yield* this.selectStorePackage(name, range, options);
        if (!selected) return null;
        const { dir, resolvedVer } = selected;
        let manifest: PackageJson | null | undefined;
        if ('cached' in selected && !selected.cached) {
            const meta = yield* this.fetchMeta(name, options.onProgress);
            manifest = meta.versions[resolvedVer];
            if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
                if (options.optional) return null;
                throw err(ErrorKind.VersionNotFound, `Version ${resolvedVer} not found for ${name}`);
            }
        } else {
            manifest = readPkg(dir);
            if (!manifest) return null;
        }
        if (options.optional && !supportsOptionalPackage(name, manifest)) return null;
        return { dir, resolvedVer, manifest };
    }

    /**
     * Ensure name@range is extracted under the flat store (package.json present).
     * Does not walk dependencies — install-graph BFS owns that. Returns null when
     * the package cannot be obtained (cachedOnly miss, etc.) without throwing for
     * pure store misses after a failed fetch attempt path that throws.
     */
    *ensurePackageInStore(
        name: string,
        range: string,
        options: StorePackageOptions = {},
    ): Flow<{ dir: string; resolvedVer: string } | null> {
        const selected = yield* this.selectStorePackage(name, range, options);
        if (!selected) return null;
        const { dir: pkgDir, resolvedVer: exactVer } = selected;
        if (!selected.cached) {
            if (this.cfg.cachedOnly) return null;
            const { optional, onProgress } = options;
            if (optional) {
                const meta = yield* this.fetchMeta(name, onProgress);
                if (!supportsOptionalPackage(name, meta.versions[exactVer])) return null;
            }
            if (!this.cfg.silent && !isatty) log.download(`${name}@${exactVer}`);
            // Body-only FLOW (same key as installOnce) — no dep walk under the key.
            yield {
                type: StepType.FLOW,
                key: `npm-install:${name}@${exactVer}`,
                flow: this.installPackageBody(name, exactVer, pkgDir, onProgress),
            };
        }
        return { dir: pkgDir, resolvedVer: exactVer };
    }

    private ctxOptions(dir: string, attr?: Record<string, unknown>) {
        return {
            bun: this.cfg.bun,
            packageSource: this.cfg.bun && isPathWithin(this.cacheDir, dir),
            operation: requestOperation(attr),
            resolvedConditions: effectiveConditions(this.cfg.conditions, attr, this.cfg.bun),
        };
    }

    private packageRequest(spec: string, sourceParentPath?: string): PackageRequest {
        const { name, version, subpath } = parseNpmSpec(spec);
        const bareName = spec === name || spec.startsWith(`${name}/`) ? name : undefined;
        const policy = spec.startsWith('npm:') && this.cfg.npmInstallPolicy !== NpmInstallPolicy.Force
            ? undefined : this.cfg.npmInstallPolicy;
        return { spec, name, version, subpath, sourceParentPath, bareName, policy };
    }

    private *prepareStorePackage(
        name: string, range: string, optional: boolean, onProgress?: ProgressCallback, cyclePath?: ReadonlySet<string>,
    ): Flow<{ dir: string; resolvedVer: string } | null> {
        const pkg = yield* this.resolvePackageManifest(name, range, { optional, metadataOnly: false, onProgress });
        if (!pkg) return null;
        yield* this.prepareInstalledPackage(name, pkg.resolvedVer, pkg.dir, onProgress, cyclePath);
        return pkg;
    }

    *preparePackageRoot(spec: string, parent: string, seed: PackageSeed, onProgress?: ProgressCallback): Flow<ModuleInfo | null> {
        const { name, version, subpath } = parseNpmSpec(spec);
        if (subpath) throw err(ErrorKind.InvalidSpecifier, 'Expected an npm package root: ' + spec);
        let selected = null;
        if (this.cfg.npmInstallPolicy !== NpmInstallPolicy.Force) {
            for (const linkName of seed.names) {
                const lookup = this.findLocal(linkName, parent, undefined, this.cfg.npmInstallPolicy);
                if (!lookup.packageDir) continue;
                const pkg = readPkg(lookup.packageDir);
                if (!pkg || (pkg.name ?? linkName) !== name) continue;
                if (seed.optional && !supportsOptionalPackage(name, pkg)) continue;
                selected = this.selectLocalPackage(lookup, name, version);
                if (selected) break;
            }
        }
        if (!selected) {
            selected = yield* this.prepareStorePackage(name, version, seed.optional, onProgress);
            if (!selected) {
                if (seed.optional) return null;
                throw err(ErrorKind.ModuleNotFound, 'Package not cached: ' + spec);
            }
        }
        const { dir, resolvedVer } = selected;
        const context = createCtx(dir, this.ctxOptions(dir));
        if (!context) throw err(ErrorKind.ModuleNotFound, 'package.json not found in ' + dir);
        const main = resolveMain(context);
        if (main) return this.toPackageModuleInfo(name, resolvedVer, dir, main);
        const localPath = joinPaths(dir, 'package.json');
        return { specPath: toFileUrl(localPath), localPath, fileKind: 'json' };
    }

    *resolve(
        spec: string,
        parent: string,
        attr?: Record<string, unknown>,
        onProgress?: ProgressCallback,
        sourceParentPath?: string,
    ): Flow<ModuleInfo> {
        sourceParentPath = parent.startsWith('npm:') ? undefined : sourceParentPath;
        if ((spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../')) && parent.startsWith('npm:')) {
            return yield* this.resolveRelative(spec, parent, attr, onProgress);
        }
        if (spec.startsWith('#') && parent.startsWith('npm:')) {
            return yield* this.resolveSubpathImport(spec, parent, attr, onProgress);
        }
        // # imports from local node_modules files — resolve via owning package's "imports"
        if (spec.startsWith('#')) {
            const pkgDir = this.findOwningPackageDir(parent, sourceParentPath);
            const ctx = pkgDir ? createCtx(pkgDir, this.ctxOptions(pkgDir, attr)) : null;
            const resolved = ctx ? resolveImports(ctx, spec) : null;
            if (resolved && pkgDir) {
                const pkg = readPkg(pkgDir);
                return yield* this.resolvePackageImportResult(
                    pkg?.name ?? 'unknown', pkg?.version ?? '0.0.0', pkgDir, resolved, parent, attr,
                    onProgress, sourceParentPath);
            }
            throw packageImportNotDefinedError(spec, pkgDir ?? '', parent);
        }
        const request = this.packageRequest(spec, sourceParentPath);
        const { name: specName, version: parsedRange, subpath } = request;
        const selfRef = this.resolveSelfReference(parent, specName, subpath, attr, sourceParentPath);
        if (selfRef) return selfRef;
        if (request.policy !== undefined && this.parentOrigin(parent, sourceParentPath) !== 'cache') {
            const local = this.resolveLocalPackage(request, parent, attr);
            if (local) return local;
        }
        // A `latest` request defers to the parent's declared range. When that
        // declaration is npm alias syntax the real package name comes from it too,
        // so `name` must be re-bound — the store dir and specPath follow the target.
        const declared = parsedRange === 'latest'
            ? yield* this.resolveParentRange(specName, parent, onProgress, sourceParentPath)
            : null;
        const name = declared?.name ?? specName;
        const range = declared?.range ?? parsedRange;
        if (request.bareName && declared?.optional) {
            const pkg = yield* this.prepareStorePackage(name, range, true, onProgress);
            if (!pkg) throw err(ErrorKind.ModuleNotFound, `Cannot find package "${spec}" from "${parent}"`);
            return this.resolvePkg(pkg.dir, pkg.resolvedVer, name, subpath, attr);
        }
        const pkg = yield* this.ensureInstalled(name, range, parent, onProgress, EMPTY_CYCLE, request);
        return this.resolvePkg(pkg.dir, pkg.resolvedVer, name, subpath, attr);
    }

    tryResolveLocal(
        spec: string,
        parent: string,
        attr?: Record<string, unknown>,
        sourceParentPath?: string,
    ): ModuleInfo | null {
        sourceParentPath = parent.startsWith('npm:') ? undefined : sourceParentPath;
        if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('#')) return null;
        let parsed: PackageRequest;
        try {
            parsed = this.packageRequest(spec, sourceParentPath);
        } catch {
            return null;
        }
        if (!canUseLocalPackageForRange(parsed.version) && !(this.cfg.bun && parsed.policy === undefined)) return null;

        const selfRef = this.resolveSelfReference(parent, parsed.name, parsed.subpath, attr, sourceParentPath);
        if (selfRef) return selfRef;

        const origin = this.parentOrigin(parent, sourceParentPath);
        if (origin === 'cache') return null;

        return this.resolveLocalPackage(parsed, parent, attr);
    }

    private resolveLocalPackage(
        parsed: PackageRequest,
        parent: string,
        attr?: Record<string, unknown>,
    ): ModuleInfo | null {
        const { policy, bareName, sourceParentPath } = parsed;
        if (policy === NpmInstallPolicy.Force || (!bareName && policy === NpmInstallPolicy.Fallback)) return null;
        const lookup = this.findLocal(parsed.name, parent, sourceParentPath, policy);
        const { manifestlessDirs } = lookup;
        if (manifestlessDirs && bareName) {
            for (const pkgDir of manifestlessDirs) {
                const resolved = resolveSubpath({ pkgDir, pkg: {}, ...this.ctxOptions(pkgDir, attr) }, parsed.subpath);
                if (!resolved) continue;
                const localPath = resolved.path;
                return this.tryResolveLocalFile(localPath) ?? {
                    specPath: toFileUrl(localPath), localPath, fileKind: resolved.fileKind ?? guessFileKind(localPath),
                };
            }
        }
        if (bareName || policy === undefined) {
            const local = this.selectLocalPackage(lookup, parsed.name, parsed.version);
            if (local) return this.resolvePkg(local.dir, local.resolvedVer, parsed.name, parsed.subpath, attr);
        }
        if (policy === NpmInstallPolicy.Disable || (policy === NpmInstallPolicy.Auto && lookup.hasNodeModules)) {
            throw err(ErrorKind.ModuleNotFound, `Cannot find package "${parsed.spec}" from "${parent}"`);
        }
        return null;
    }

    tryResolveLocalFile(localPath: string): ModuleInfo | null {
        const normalized = normalizePath(localPath);
        const owner = this.storeOwnerOf(normalized);
        if (owner) {
            return this.toPackageModuleInfo(owner.name, owner.version, owner.dir, { path: normalized });
        }
        if (!normalized.includes('/node_modules/')) return null;
        const pkgDir = this.findOwningPackageDir(normalized);
        if (!pkgDir) return null;
        const pkg = readPkg(pkgDir);
        if (!pkg?.name) return null;
        return this.toPackageModuleInfo(pkg.name, pkg.version ?? '0.0.0', pkgDir, {
            path: normalized,
        });
    }

    /** Bin path: node_modules/.bin then lock index. */
    resolveBin(name: string, cwd: string): string | null {
        if (!name || name.startsWith('.') || /[\/\\\0:]/.test(name)) return null;

        // 1. Local node_modules/.bin (highest priority)
        const local = findLocalBin(name, cwd);
        if (local) return local;

        // 2. Lock bin index
        const lockBin = this.cfg.lockStore?.getBin(name);
        if (lockBin) return lockBin.path;

        return null;
    }

    localPath(specPath: string): string {
        const { name, version, subpath } = parseNpmSpec(specPath);
        if (!isSafeStoreVersionSegment(version)) {
            throw err(ErrorKind.InvalidSpecifier, `Unsafe npm package version: ${version}`);
        }
        const pkgDir = joinPaths(this.cacheDir, `${name}@${version}`);
        if (!fs.exists(pkgDir)) throw err(ErrorKind.ModuleNotFound, `Package not in cache: ${specPath}`);
        // Resolved package targets use their physical package-relative path as
        // the canonical module ID. getInfo() must be able to restore that ID
        // without applying package exports a second time.
        if (subpath) {
            const root = normalizePath(pkgDir);
            const candidate = normalizePath(joinPaths(root, subpath));
            if (isPathWithin(root, candidate)) {
                const direct = resolveFile(candidate);
                if (direct) return direct;
            }
        }
        const ctx = createCtx(pkgDir, this.ctxOptions(pkgDir));
        if (!ctx) throw err(ErrorKind.ModuleNotFound, `package.json not found in ${pkgDir}`);
        const blockedByExports = isPackageSubpathBlockedByExports(ctx, subpath);
        if (blockedByExports && (subpath || !isRootExportRuntimeless(ctx))) {
            throw packagePathNotExportedError(NpmHandler.specPath(name, version, subpath));
        }
        const resolved = blockedByExports ? null : resolveSubpath(ctx, subpath || '.');
        if (!resolved) {
            // Mirrors resolvePkg()'s types-only-exports marker: keep in sync.
            if (!subpath) return joinPaths(pkgDir, 'package.json');
            throw err(ErrorKind.ModuleNotFound, `Cannot resolve path for ${specPath}`);
        }
        return resolved.path;
    }

    private static specPath(name: string, version: string, subpath: string): string {
        return `npm:${name}@${version}` + (subpath ? `/${subpath}` : '');
    }

    /** Package-relative subpath, or null when localPath escapes pkgDir. */
    private static canonicalSubpath(pkgDir: string, localPath: string): string | null {
        const root = normalizePath(pkgDir);
        const norm = normalizePath(localPath);
        const rel = relativePath(root, norm);
        if (rel === null) return null;
        return rel === 'package.json' ? '' : rel;
    }

    /** Walk up from a store file to the `<cache>/<name>@<ver>` dir that owns it. */
    private storeOwnerOf(localPath: string): { dir: string; name: string; version: string } | null {
        const root = normalizePath(this.cacheDir);
        let dir = normalizePath(localPath);
        let rel = relativePath(root, dir);
        if (rel === null) return null;
        while (rel !== '') {
            const id = this.storePackageId(dir);
            if (id) return { dir, name: id.name, version: id.version };
            const up = dirname(dir);
            if (up === dir) break;
            dir = normalizePath(up);
            rel = relativePath(root, dir);
            if (rel === null) break;
        }
        return null;
    }

    private *resolveRelative(spec: string, parent: string, attr?: Record<string, unknown>, onProgress?: ProgressCallback): Flow<ModuleInfo> {
        const { name, version, subpath } = parseNpmSpec(parent);
        const pkg = yield* this.ensureInstalled(name, version, parent, onProgress);
        const ctx = createCtx(pkg.dir, this.ctxOptions(pkg.dir, attr));
        if (!ctx) throw err(ErrorKind.ModuleNotFound, `package.json not found in ${pkg.dir}`);

        /* Root parent: resolve relative from pkg.dir, not main entry dir. */
        let baseDir: string;
        let parentLocal: string | null = null;
        if (!subpath || subpath === '.' || subpath === './') {
            baseDir = pkg.dir;
        } else {
            // Node never applies "exports" to a package's own internal relative imports,
            // so the parent's path is just its subpath. Trust it when it is a real file.
            const direct = normalizePath(joinPaths(pkg.dir, subpath));
            try {
                if (fs.stat(direct).isFile) parentLocal = direct;
            } catch { /* not a plain file; fall through */ }
            if (!parentLocal) parentLocal = resolveSubpath(ctx, subpath)?.path ?? null;
            if (!parentLocal) {
                const targetName = subpath.slice(subpath.lastIndexOf('/') + 1);
                if (!targetName) throw err(ErrorKind.ModuleNotFound, `Cannot resolve parent "${subpath}" in ${name}@${pkg.resolvedVer}`);
                parentLocal = this.findFileByBasename(pkg.dir, targetName, subpath);
            }
            if (!parentLocal) throw err(ErrorKind.ModuleNotFound, `Cannot resolve parent "${subpath}" in ${name}@${pkg.resolvedVer}`);
            baseDir = dirname(parentLocal);
        }

        const targetLocal = joinPaths(baseDir, spec);
        let resolvedLocal: string;
        try {
            resolvedLocal = ctx.bun ? resolveLocalFilePath(targetLocal, fileLookup(true, ctx.operation), ctx.packageSource)
                : resolvePackagePath(normalizePath(targetLocal), FILE_EXTENSIONS);
        } catch (error) {
            if (error instanceof Error && error.kind === ErrorKind.FileNotFound) {
                error.message = `Cannot resolve "${spec}" from "${parent}"${parentLocal ? ` (${parentLocal})` : ''}: ${error.message}`;
            }
            throw error;
        }
        return this.toPackageModuleInfo(name, pkg.resolvedVer, pkg.dir, {
            path: resolvedLocal,
        });
    }

    private *resolveSubpathImport(
        spec: string,
        parent: string,
        attr?: Record<string, unknown>,
        onProgress?: ProgressCallback,
    ): Flow<ModuleInfo> {
        const { name, version } = parseNpmSpec(parent);
        const pkg = yield* this.ensureInstalled(name, version, parent, onProgress);
        const scope = parent.includes('/node_modules/') ? this.findOwningPackageDir(parent) ?? pkg.dir : pkg.dir;
        const ctx = createCtx(scope, this.ctxOptions(scope, attr));
        if (!ctx) throw err(ErrorKind.ModuleNotFound, `package.json not found in ${scope}`);
        const resolved = resolveImports(ctx, spec);
        if (!resolved) throw packageImportNotDefinedError(spec, scope, parent);
        return yield* this.resolvePackageImportResult(
            name, pkg.resolvedVer, pkg.dir, resolved, parent, attr, onProgress);
    }

    private resolvePkg(dir: string, ver: string, name: string, subpath: string, attr?: Record<string, unknown>): ModuleInfo {
        const ctx = createCtx(dir, this.ctxOptions(dir, attr));
        if (!ctx) throw err(ErrorKind.ModuleNotFound, `package.json not found in ${dir}`);
        // Types-only "." exports (e.g. @types/react 19.x) fall through to the marker below.
        const blockedByExports = isPackageSubpathBlockedByExports(ctx, subpath);
        if (blockedByExports && (subpath || !isRootExportRuntimeless(ctx))) {
            throw packagePathNotExportedError(NpmHandler.specPath(name, ver, subpath));
        }
        const resolved = blockedByExports ? null : resolveSubpath(ctx, subpath);
        if (!resolved) {
            // No main/exports: leaf package.json so precache records @types/* without fail.
            if (!subpath) {
                const pkgJson = joinPaths(dir, 'package.json');
                log.debug('npm', () => `${name}@${ver}: no entry point, using package.json as install marker`);
                return this.toPackageModuleInfo(name, ver, dir, { path: pkgJson, fileKind: 'json' });
            }
            const pkg = ctx.pkg;
            const hint = pkg.exports
                ? `(exports: ${JSON.stringify(pkg.exports)})`
                : pkg.main ? `(main: "${pkg.main}")` : '(no main field)';
            throw err(ErrorKind.ModuleNotFound,
                `Cannot resolve "${subpath}" in ${name}@${ver} - ${hint}\n` +
                `  The package may not expose a default entry point. Try importing a specific subpath like npm:${name}@${ver}/<file>`);
        }
        return this.toPackageModuleInfo(name, ver, dir, resolved);
    }

    private findFileByBasename(dir: string, basename: string, subpath: string): string | null {
        const subSuffix = subpath.includes('/') ? subpath.slice(0, subpath.lastIndexOf('/')) : '';
        const results: string[] = [];
        const walk = (d: string) => {
            let entries: string[];
            try {
                entries = fs.readdir(d);
            } catch {
                return;
            }
            // Test files at this level before descending, so a shallower match wins
            // over a same-named file in a subdirectory that sorts earlier.
            const dirs: string[] = [];
            for (const e of entries) {
                const p = joinPaths(d, e);
                try {
                    if (fs.stat(p).isDirectory) {
                        if (e !== 'node_modules') dirs.push(p);
                    } else if (e === basename) {
                        results.push(p);
                    }
                } catch {}
            }
            for (const p of dirs) walk(p);
        };
        walk(dir);
        if (!results.length) return null;
        if (subSuffix) {
            for (const r of results) {
                const rel = relativePath(dir, r);
                if (rel !== null && rel.endsWith(subSuffix + '/' + basename)) return r;
            }
        }
        return results[0] ?? null;
    }

    private resolveSelfReference(
        parent: string,
        name: string,
        subpath: string,
        attr?: Record<string, unknown>,
        sourceParentPath?: string,
    ): ModuleInfo | null {
        if (!parent) return null;
        // Node allows self-reference from any package that declares "exports";
        // store parents keep the pre-exports behaviour (legacy main/index too).
        const fromStore = parent.startsWith('npm:') || isPathWithin(this.cacheDir, this.parentFsPath(parent, sourceParentPath));
        const parentPkgDir = this.findOwningPackageDir(parent, sourceParentPath);
        if (!parentPkgDir) return null;
        const parentPkg = readPkg(parentPkgDir);
        if (!parentPkg?.name || parentPkg.name !== name || !parentPkg.version) return null;
        if (!fromStore && parentPkg.exports === undefined) return null;
        return this.resolvePkg(parentPkgDir, parentPkg.version, name, subpath, attr);
    }

    private toPackageModuleInfo(name: string, version: string, pkgDir: string, resolved: ResolvedPath): ModuleInfo {
        if (pkgDir.includes('/node_modules/') && isPathWithin(this.cacheDir, pkgDir)) {
            const owner = this.storeOwnerOf(pkgDir);
            const real = owner && this.realPath(pkgDir);
            const root = owner && this.realPath(owner.dir);
            if (owner && real && root && isPathWithin(root, real)) {
                name = owner.name;
                version = owner.version;
                pkgDir = owner.dir;
            }
        }
        const subpath = NpmHandler.canonicalSubpath(pkgDir, resolved.path);
        // Escaped pkgDir (e.g. `../../bar/index.js`): slicing by pkgDir.length
        // would mint a subpath under the wrong package and poison the lock.
        if (subpath === null) {
            const real = this.storeOwnerOf(resolved.path);
            if (real) {
                const rel = NpmHandler.canonicalSubpath(real.dir, resolved.path);
                if (rel !== null) return this.finishModuleInfo(real.name, real.version, rel, resolved);
            }
            // Outside the store (project/monorepo sibling): attribute to the
            // package.json that actually owns the file, not the importer.
            const ownerDir = this.findOwningPackageDir(resolved.path);
            const ownerPkg = ownerDir ? readPkg(ownerDir) : null;
            const rel = ownerDir ? NpmHandler.canonicalSubpath(ownerDir, resolved.path) : null;
            if (!ownerDir || !ownerPkg?.name || rel === null) {
                throw err(ErrorKind.ModuleNotFound,
                    `Resolved path escapes package ${name}@${version}: ${resolved.path}`);
            }
            return this.finishModuleInfo(ownerPkg.name, ownerPkg.version ?? '0.0.0', rel, resolved);
        }
        return this.finishModuleInfo(name, version, subpath, resolved);
    }

    private finishModuleInfo(name: string, version: string, subpath: string, resolved: ResolvedPath): ModuleInfo {
        if (this.cfg.bun && !isPathWithin(this.cacheDir, resolved.path)) {
            return {
                specPath: toFileUrl(resolved.path) + (resolved.specifierSuffix ?? ''),
                localPath: resolved.path,
                fileKind: resolved.fileKind ?? guessFileKind(resolved.path),
            };
        }
        const specPath = NpmHandler.specPath(name, version, subpath) + (resolved.specifierSuffix ?? '');
        this.specLocalPath.set(specPath, resolved.path);
        return {
            specPath,
            localPath: resolved.path,
            fileKind: resolved.fileKind ?? guessFileKind(resolved.path),
        };
    }

    private *resolvePackageImportResult(
        name: string,
        version: string,
        pkgDir: string,
        resolved: ResolvedPath,
        parent: string,
        attr?: Record<string, unknown>,
        onProgress?: ProgressCallback,
        sourceParentPath?: string,
    ): Flow<ModuleInfo> {
        if (resolved.externalSpecifier) {
            if (!this.packageImportResolver) {
                throw err(ErrorKind.Generic, `No resolver is available for package import target "${resolved.path}"`);
            }
            return yield* this.packageImportResolver(resolved.path, parent, attr, onProgress, sourceParentPath);
        }
        return this.toPackageModuleInfo(name, version, pkgDir, resolved);
    }

    private realPath(path: string): string | null {
        const hit = this.realPathCache.get(path);
        if (hit !== undefined) return hit;
        let real: string | null = null;
        try {
            real = normalizePath(fs.realpath(path));
        } catch {
            real = null;
        }
        this.realPathCache.set(path, real);
        return real;
    }

    private parentFsPath(parent: string, sourceParentPath?: string): string {
        if (sourceParentPath !== undefined) return normalizePath(sourceParentPath);
        const scheme = schemeId(parent);
        const localPath = scheme === null || scheme === 'file' ? this.parentLocalPath?.(parent) : undefined;
        return normalizePath(localPath ?? (scheme === 'file' ? fileUrlToPath(parent) : parent));
    }

    private resolvedParentLocalPath(parent?: string): string | null {
        if (!parent?.startsWith('npm:')) return null;
        const tracked = this.specLocalPath.get(parent);
        if (tracked) {
            const localPath = normalizePath(tracked);
            const cacheRoot = normalizePath(this.cacheDir);
            return isPathWithin(cacheRoot, localPath) ? null : localPath;
        }
        const info = this.cfg.lockStore?.getModule(parent);
        if (!info?.localPath) return null;
        const localPath = normalizePath(info.localPath);
        const cacheRoot = normalizePath(this.cacheDir);
        if (isPathWithin(cacheRoot, localPath)) return null;
        try {
            if (fs.exists(localPath) && (isVirtualProjectNodeModules(localPath) || localPath.includes('/node_modules/'))) {
                return localPath;
            }
        } catch {}
        return null;
    }

    private findBundledPackage(parent: string, linkName: string, name: string, range: string, sourceParentPath?: string) {
        let root: string;
        let dir: string;
        if (parent.startsWith('npm:')) {
            const entry = parseNpmSpec(parent);
            if (!isExactSemver(entry.version)) return null;
            root = joinPaths(this.cacheDir, `${entry.name}@${entry.version}`);
            const importer = this.specLocalPath.get(parent) ?? this.parentLocalPath?.(parent);
            dir = importer && isPathWithin(root, importer) ? dirname(importer)
                : entry.subpath ? dirname(joinPaths(root, entry.subpath)) : root;
        } else {
            const importer = this.parentFsPath(parent, sourceParentPath);
            const owner = this.storeOwnerOf(importer);
            if (!owner) return null;
            root = owner.dir;
            dir = dirname(importer);
        }
        while (isPathWithin(root, dir)) {
            if (basename(dir) !== 'node_modules') {
                const modules = joinPaths(dir, 'node_modules');
                if (this.realPath(modules)) {
                    const candidate = joinPaths(modules, linkName);
                    const real = this.realPath(candidate);
                    const realRoot = real && this.realPath(root);
                    if (real) {
                        const relative = relativePath(this.realPath(this.cacheDir) ?? this.cacheDir, real);
                        const id = relative ? this.storePackageId(joinPaths(this.cacheDir, relative)) : null;
                        const pkg = readPkg(candidate);
                        if (id?.name === name && pkg?.name === name && pkg.version === id.version
                            && isExactSemver(id.version) && !isNpmUrlStoreVersion(id.version)) {
                            if (canUseLocalPackageForRange(range)) return null;
                            if (localPackageMatchesRange(id.version, range)) {
                                return { dir: real, resolvedVer: id.version, flat: true };
                            }
                        }
                    }
                    if (real && realRoot && isPathWithin(realRoot, real)) {
                        const pkg = readPkg(candidate);
                        if (pkg?.name === name && pkg.version && localPackageMatchesRange(pkg.version, range)) {
                            return { dir: candidate, resolvedVer: pkg.version, flat: false };
                        }
                    }
                }
            }
            if (dir === root) break;
            dir = dirname(dir);
        }
        return null;
    }

    private pushNodeModulesSearchDirs(startDir: string, out: string[], seen: Set<string>): void {
        let dir = normalizePath(startDir);
        const root = pathRoot(dir);
        while (dir) {
            const candidate = basename(dir) === 'node_modules' ? dir : joinPaths(dir, 'node_modules');
            if (!seen.has(candidate)) {
                seen.add(candidate);
                out.push(candidate);
            }
            if (dir === root) break;
            const up = dirname(dir);
            if (up === dir) break;
            dir = up;
        }
    }

    private lockedVersionForRange(name: string, range: string): string | null {
        const key = `${name}\0${range}`;
        const hit = this.lockedRangeCache.get(key);
        if (hit !== undefined) return hit;
        const lock = this.cfg.lockStore;
        if (!lock) return null;
        const prefix = `npm:${name}@`;
        const specs = lock.findModuleSpecsByPrefix(prefix);
        const versions = new Set<string>();
        // Semver ranges must not pin a URL/github store key from lock.
        const allowUrlTag = isOpaqueVersionRange(range);
        for (const spec of specs) {
            try {
                const parsed = parseNpmSpec(spec);
                if (parsed.name !== name || !parsed.version) continue;
                if (!allowUrlTag && isNpmUrlStoreVersion(parsed.version)) continue;
                versions.add(parsed.version);
            } catch {}
        }
        let result: string | null;
        if (!versions.size) {
            result = null;
        } else {
            const list = [...versions];
            result = !range || range === 'latest' || range === '*'
                ? latestVersion(list)
                : matchLatestVersion(list, range) ?? (list.includes(range) ? range : null);
        }
        this.lockedRangeCache.set(key, result);
        return result;
    }

    /** Lock gained a module — locked-range memos for its package may now have an
     *  answer and must not keep serving a stale miss. */
    onLockModulePersisted(specPath: string): void {
        if (!specPath.startsWith('npm:')) return;
        let name: string;
        try {
            name = parseNpmSpec(specPath).name;
        } catch {
            return;
        }
        const prefix = `${name}\0`;
        for (const key of this.lockedRangeCache.keys()) {
            if (key.startsWith(prefix)) this.lockedRangeCache.delete(key);
        }
    }

    private parentOrigin(parent?: string, sourceParentPath?: string): 'cache' | 'node_modules' | 'project' | 'none' {
        if (!parent) return 'none';
        const cacheKey = sourceParentPath === undefined ? parent : JSON.stringify([parent, sourceParentPath]);
        const hit = this.parentOriginCache.get(cacheKey);
        if (hit !== undefined) return hit;
        const resolvedLocal = sourceParentPath === undefined ? this.resolvedParentLocalPath(parent) : null;
        const norm = normalizePath(resolvedLocal ?? (parent.startsWith('npm:') ? parent : this.parentFsPath(parent, sourceParentPath)));
        const cacheRoot = normalizePath(this.cacheDir);
        let origin: 'cache' | 'node_modules' | 'project';
        if ((parent.startsWith('npm:') && !resolvedLocal) || isPathWithin(cacheRoot, norm)) {
            origin = 'cache';
        } else if (isVirtualProjectNodeModules(norm)) {
            origin = 'project';
        } else if (norm.includes('/node_modules/')) {
            origin = 'node_modules';
        } else {
            origin = 'project';
        }
        this.parentOriginCache.set(cacheKey, origin);
        return origin;
    }

    private findLocal(name: string, parent?: string, sourceParentPath?: string, policy?: NpmInstallPolicy): LocalPackageLookup {
        const importer = parent?.startsWith('npm:') ? this.resolvedParentLocalPath(parent)
            : parent ? this.parentFsPath(parent, sourceParentPath) : null;
        const base = importer ? dirname(importer) : parent ? this.findOwningPackageDir(parent) ?? this.cacheDir : cwd();
        const key = policy === undefined ? `${name}\0${base}` : `${name}\0${base}\0${policy}`;
        const cached = this.localCache.get(key);
        if (cached) return cached;

        const search: string[] = [];
        const seen = new Set<string>();
        const addSearchBase = (base?: string | null) => {
            if (!base) return;
            const normBase = normalizePath(base);
            const real = this.realPath(base);
            // Prefer real package dir over hoisted .pnpm/node_modules.
            if (real && real !== normBase) {
                this.pushNodeModulesSearchDirs(real, search, seen);
            }
            this.pushNodeModulesSearchDirs(normBase, search, seen);
        };
        addSearchBase(base);
        if (parent && importer) addSearchBase(this.findOwningPackageDir(parent, sourceParentPath));
        if (policy === undefined) addSearchBase(cwd());
        const lookup: LocalPackageLookup = { packageDir: null };
        for (const searchDir of search) {
            const dir = joinPaths(searchDir, name);
            try {
                if (policy === NpmInstallPolicy.Auto && !lookup.hasNodeModules) {
                    if (!fs.stat(searchDir).isDirectory) continue;
                    lookup.hasNodeModules = true;
                }
                if (!fs.stat(dir).isDirectory) continue;
            } catch (error) {
                if (!isMissingFileError(error)) throw error;
                continue;
            }
            if (fs.exists(joinPaths(dir, 'package.json'))) {
                lookup.packageDir = dir;
                break;
            }
            (lookup.manifestlessDirs ??= []).push(dir);
        }
        this.localCache.set(key, lookup);
        return lookup;
    }

    private selectLocalPackage(lookup: LocalPackageLookup, name: string, range: string) {
        const dir = lookup.packageDir;
        if (!dir) return null;
        const version = readPkg(dir)?.version;
        if (!localPackageMatchesRange(version, range)) return null;
        if (!lookup.binsIndexed) {
            this.indexBins(dir, `${name}@local`);
            lookup.binsIndexed = true;
        }
        return { dir, resolvedVer: version ?? range };
    }

    private findOwningPackageDir(parent: string, sourceParentPath?: string): string | null {
        const cacheKey = sourceParentPath === undefined ? parent : JSON.stringify([parent, sourceParentPath]);
        const cached = this.ownerDirCache.get(cacheKey);
        if (cached !== undefined) return cached;
        const result = this._findOwningPackageDir(parent, sourceParentPath);
        this.ownerDirCache.set(cacheKey, result);
        return result;
    }

    private _findOwningPackageDir(parent: string, sourceParentPath?: string): string | null {
        if (!parent) return null;
        if (parent.startsWith('npm:')) {
            const resolvedLocal = this.resolvedParentLocalPath(parent);
            if (resolvedLocal) return this.findOwningPackageDir(resolvedLocal);
            const { name, version, subpath } = parseNpmSpec(parent);
            if (isExactSemver(version)) {
                const pkgDir = joinPaths(this.cacheDir, `${name}@${version}`);
                if (subpath.startsWith('node_modules/') || subpath.includes('/node_modules/')) {
                    return this.findOwningPackageDir(joinPaths(pkgDir, subpath));
                }
                if (fs.exists(joinPaths(pkgDir, 'package.json'))) return pkgDir;
            }
            return null;
        }
        let dir = dirname(this.parentFsPath(parent, sourceParentPath));
        const root = pathRoot(dir);
        while (dir && dir !== root) {
            const up = dirname(dir);
            if (!isDotNodeModulesSlot(dir) && !dir.endsWith('/node_modules')) {
                const packageRoot = up.endsWith('/node_modules');
                if (packageRoot && basename(dir).startsWith('@')) return null;
                if (fs.exists(joinPaths(dir, 'package.json'))) return dir;
                if (packageRoot) return null;
            }
            if (up === dir) break;
            dir = up;
        }
        const pkgPath = joinPaths(dir, 'package.json');
        return fs.exists(pkgPath) ? dir : null;
    }

    private *resolveParentRange(
        name: string,
        parent: string,
        onProgress?: ProgressCallback,
        sourceParentPath?: string,
    ): Flow<{ name: string; range: string; optional?: boolean } | null> {
        let pkgDir = this.findOwningPackageDir(parent, sourceParentPath);
        if (!pkgDir && parent.startsWith('npm:')) {
            const parsed = parseNpmSpec(parent);
            const installed = yield* this.ensureInstalled(parsed.name, parsed.version, parent, onProgress);
            pkgDir = installed.dir;
        }
        if (!pkgDir) return null;
        const pkg = readPkg(pkgDir);
        if (!pkg) return null;
        const dev = this.parentOrigin(parent, sourceParentPath) === 'project' ? pkg.devDependencies?.[name] : undefined;
        const optional = this.cfg.bun && dev === undefined && pkg.optionalDependencies?.[name] !== undefined;
        const declared = this.cfg.bun
            ? dev ?? pkg.optionalDependencies?.[name] ?? pkg.dependencies?.[name] ?? pkg.peerDependencies?.[name]
            : pkg.dependencies?.[name] ?? dev ?? pkg.optionalDependencies?.[name] ?? pkg.peerDependencies?.[name];
        if (declared === undefined) return null;
        // `"<name>": "npm:<real>@<range>"` — the declared value is an alias, so the
        // registry name comes from the value and only its version half is a range.
        // Returning the raw value as a range asked the registry for
        // `<name>@npm:<real>@<range>`, which can never match.
        const alias = parseNpmAliasDep(declared);
        return { name: alias?.name ?? name, range: alias?.range ?? declared, optional };
    }

    private getNpmCfg(): NpmConfig {
        return (this.npmCfg ??= loadNpmConfig(this.npmConfigDir, this.cfg.npmRegistry));
    }

    /**
     * Ensure package body + dep graph. `cyclePath` is the call-stack of packages
     * currently being prepared on this chain (not a process-global set): cycle
     * edges return partial without awaiting self.
     */
    private *ensureInstalled(
        name: string,
        version: string,
        parent?: string,
        onProgress?: ProgressCallback,
        cyclePath: ReadonlySet<string> = EMPTY_CYCLE,
        request?: PackageRequest,
    ): Flow<{ dir: string; resolvedVer: string }> {
        assertNpmPackageName(name);
        const sourceParentPath = request?.sourceParentPath;
        const bareName = request?.bareName;
        // Direct tarball URL (e.g. sheetjs CDN) — skip registry meta entirely.
        if (isTarballUrl(version)) {
            return yield* this.ensureInstalledFromTarballUrl(name, version, onProgress, cyclePath);
        }
        // github:owner/repo[#ref] → codeload tar.gz (same extract path as tarball URLs).
        const githubUrl = githubRangeToTarballUrl(version);
        if (githubUrl) {
            return yield* this.ensureInstalledFromTarballUrl(name, githubUrl, onProgress, cyclePath);
        }
        const origin = this.parentOrigin(parent, sourceParentPath);
        const locked = this.lockedVersionForRange(name, version);
        if (locked) {
            const lockedDir = joinPaths(this.cacheDir, `${name}@${locked}`);
            // Need package.json; bare dir may be a partial extract (never re-installed).
            const lockedExists = yield { type: StepType.FS_EXISTS, path: joinPaths(lockedDir, 'package.json') };
            if (lockedExists) {
                yield* this.prepareInstalledPackage(name, locked, lockedDir, onProgress, cyclePath);
                return { dir: lockedDir, resolvedVer: locked };
            }
        }
        const exactRange = stripLeadingV(version);
        if (origin === 'cache' && parent && bareName) {
            const bundled = this.findBundledPackage(parent, bareName, name, exactRange, sourceParentPath);
            if (bundled?.flat) {
                yield* this.prepareInstalledPackage(name, bundled.resolvedVer, bundled.dir, onProgress, cyclePath);
                return bundled;
            }
            if (bundled) return bundled;
        } else if (origin !== 'cache' && request?.policy === undefined) {
            const lookup = this.findLocal(name, parent, sourceParentPath);
            const local = this.selectLocalPackage(lookup, name, exactRange);
            if (local) return local;
        }
        // Warm store hit for constrained ranges, without registry meta. `false`
        // excludes unconstrained ranges; see resolveUnconstrainedVersion().
        const storeHit = this.findCachedPackageMatching(name, version, false);
        if (storeHit) {
            const hitPkg = readPkg(storeHit);
            const hitVer = hitPkg?.version ?? exactRange;
            yield* this.prepareInstalledPackage(name, hitVer, storeHit, onProgress, cyclePath);
            this.verCache.set(`${name}@${exactRange}`, hitVer);
            return { dir: storeHit, resolvedVer: hitVer };
        }
        const exactVer = canUseLocalPackageForRange(version)
            ? yield* this.resolveUnconstrainedVersion(name, version, onProgress)
            : yield* this.resolveVersion(name, version, onProgress);
        const pkgDir = joinPaths(this.cacheDir, `${name}@${exactVer}`);
        const exists = yield { type: StepType.FS_EXISTS, path: joinPaths(pkgDir, 'package.json') };
        if (!exists) {
            if (this.cfg.cachedOnly) {
                throw err(ErrorKind.ModuleNotFound, `npm package not found in cache: "${name}", --cached-only is specified.`);
            }
            if (!this.cfg.silent && !isatty) log.download(`${name}@${exactVer}`);
            yield* this.installOnce(name, exactVer, pkgDir, onProgress, cyclePath);
        } else {
            yield* this.prepareInstalledPackage(name, exactVer, pkgDir, onProgress, cyclePath);
        }
        return { dir: pkgDir, resolvedVer: exactVer };
    }

    /** Disk pin: opaque URL/github range → resolved store version (warm re-cache). */
    private urlRangePinPath(name: string, url: string): string {
        return joinPaths(this.cacheDir, '.url-pins', `${hashString(`${name}\0${url}`)}.txt`);
    }

    private readUrlRangePin(name: string, url: string): string | null {
        try {
            const text = readText(this.urlRangePinPath(name, url)).trim();
            return text || null;
        } catch {
            return null;
        }
    }

    private writeUrlRangePin(name: string, url: string, ver: string): void {
        try {
            const path = this.urlRangePinPath(name, url);
            ensureDir(dirname(path));
            fs.writeFile(path, engine.encodeString(ver));
        } catch {
            // Pin is a warm-path optimisation; install already succeeded.
        }
    }

    /** Install/resolve a package pinned to an http(s) .tgz URL in package.json. */
    private *ensureInstalledFromTarballUrl(
        name: string,
        url: string,
        onProgress?: ProgressCallback,
        cyclePath: ReadonlySet<string> = EMPTY_CYCLE,
    ): Flow<{ dir: string; resolvedVer: string }> {
        const body = yield* this.ensureTarballBody(name, url, onProgress);
        yield* this.prepareInstalledPackage(name, body.resolvedVer, body.dir, onProgress, cyclePath);
        return body;
    }

    private *ensureTarballBody(
        name: string,
        url: string,
        onProgress?: ProgressCallback,
    ): Flow<{ dir: string; resolvedVer: string }> {
        const cacheKey = `${name}@${url}`;
        const candidates = [this.verCache.get(cacheKey), this.readUrlRangePin(name, url)];
        // Cross-process pin for github:/opaque URLs (stores url-tagged version).
        // Warm path: URL embeds a version — prefer url-tagged store key, then
        // legacy plain name@version from older caches.
        const hinted = versionHintFromTarballUrl(url);
        if (hinted) {
            candidates.push(urlStoreVersion(url, hinted), hinted);
        }
        for (const ver of candidates) {
            if (!ver) continue;
            const dir = joinPaths(this.cacheDir, `${name}@${ver}`);
            const exists = yield { type: StepType.FS_EXISTS, path: joinPaths(dir, 'package.json') };
            if (!exists) continue;
            this.verCache.set(cacheKey, ver);
            return { dir, resolvedVer: ver };
        }
        if (this.cfg.cachedOnly) {
            throw err(ErrorKind.ModuleNotFound, `npm package not found in cache: "${name}" (${url}), --cached-only is specified.`);
        }
        if (!this.cfg.silent && !isatty) log.download(`${name} <- ${url}`);
        // Body-only FLOW: waiters must not join a prepare that can re-enter this key.
        yield {
            type: StepType.FLOW,
            key: `npm-tarball:${cacheKey}`,
            flow: this.extractFromTarballUrl(name, url, cacheKey, onProgress),
        };
        const ver = this.verCache.get(cacheKey);
        if (!ver) throw err(ErrorKind.Generic, `Failed to install ${name} from ${url}`);
        const pkgDir = joinPaths(this.cacheDir, `${name}@${ver}`);
        this.writeUrlRangePin(name, url, ver);
        return { dir: pkgDir, resolvedVer: ver };
    }

    /** Fetch+extract URL tarball; sets verCache. Dep walk stays outside the FLOW key. */
    private *extractFromTarballUrl(
        name: string,
        url: string,
        cacheKey: string,
        onProgress?: ProgressCallback,
    ): Flow<void> {
        const cachedVer = this.verCache.get(cacheKey);
        if (cachedVer) {
            const dir = joinPaths(this.cacheDir, `${name}@${cachedVer}`);
            if (fs.exists(joinPaths(dir, 'package.json'))) return;
        }
        const body = yield* this.fetchTarball(`URL ${name}`, url, onProgress);
        const files = expectTarFiles(yield { type: StepType.ARCHIVE_UNTAR_GZ, data: body });
        // Tag with URL hash so two dist pins with the same package.json version
        // never share a store directory (wrong content / silent reuse).
        const baseVer = packageJsonVersionFromTar(files)
            ?? versionHintFromTarballUrl(url)
            ?? '0.0.0';
        const ver = urlStoreVersion(url, baseVer);
        this.verCache.set(cacheKey, ver);
        const pkgDir = joinPaths(this.cacheDir, `${name}@${ver}`);
        if (fs.exists(joinPaths(pkgDir, 'package.json'))) return;
        yield { type: StepType.FS_ENSURE_DIR, path: pkgDir };
        log.debug('npm', () => `write ${name}@${ver} (url) -> ${pkgDir}`);
        yield* this.writeArchive(pkgDir, files);
        this.invalidateStoreListing(name);
        clearNegativeCache();
        this.indexBins(pkgDir, `${name}@${ver}`, true);
        this.linkCacheAlias(name, pkgDir);
    }

    /**
     * Once per installed package: alias, bins, deps, optionals, lifecycle.
     * cyclePath is call-stack only (A→B→A → partial). Do NOT coalesce prepare
     * under a FLOW key: FLOW_ALL of mutual deps would cross-await and hang.
     * Body extract still uses npm-install / npm-tarball keys.
     */
    private *prepareInstalledPackage(
        name: string,
        ver: string,
        dir: string,
        onProgress?: ProgressCallback,
        cyclePath: ReadonlySet<string> = EMPTY_CYCLE,
    ): Flow<void> {
        const key = `${name}@${ver}`;
        if (this.packagesPrepared.has(key)) return;
        // Same prepare chain re-entered via a cycle edge — partial link only.
        if (cyclePath.has(key)) {
            log.debug('npm', () => `prepare cycle ${key} — partial`);
            return;
        }
        // Hollow/partial extract (no package.json): never mark prepared.
        if (!fs.exists(joinPaths(dir, 'package.json'))) return;
        this.linkCacheAlias(name, dir);
        this.indexBins(dir, `${name}@${ver}`, true);
        // Warm re-cache: complete package-local views skip recursive dep walks.
        const nextPath = new Set(cyclePath);
        nextPath.add(key);
        if (this.isPackageViewComplete(dir)) {
            this.dependenciesChecked.add(key);
        } else {
            yield* this.installDependencies(name, ver, dir, onProgress, nextPath);
            yield* this.installPeerDeps(dir, name, ver, onProgress, nextPath);
        }
        // Optional dependencies do not make a package view incomplete, but a
        // complete view can still be a freshly extracted package whose
        // supported platform binary has not been linked yet.
        yield* this.installOptionalDeps(dir, onProgress, nextPath);
        this.queueLifecycleScripts(name, ver, dir);
        // Mark prepared only after deps succeed so a failed github: child can
        // retry on the next resolve instead of leaving a hollow package.
        this.packagesPrepared.add(key);
    }

    /**
     * True when every required dependency and required peer is already linked
     * under dir/node_modules and still satisfies its declared range. Optional
     * peers/deps may be absent. Used to skip same-day re-walks of complete
     * store packages — wrong-version leftovers must return false so install
     * can retarget soft links.
     */
    private isPackageViewComplete(dir: string): boolean {
        const pkg = readPkg(dir);
        if (!pkg) return false;
        const nm = joinPaths(dir, 'node_modules');
        const hasSatisfying = (depName: string, range: string): boolean => {
            if (!isValidNpmPackageName(depName)) return false;
            try {
                const linked = joinPaths(nm, depName);
                if (!fs.exists(joinPaths(linked, 'package.json'))) return false;
                // github:/tarball pins land in URL-tagged store dirs (+u…).
                // A plain registry copy must not count as "complete".
                if (isOpaqueVersionRange(range)) {
                    const id = this.storePackageId(fs.realpath(linked));
                    return !!id && isNpmUrlStoreVersion(id.version);
                }
                const child = readPkg(linked);
                return !!child && localPackageMatchesRange(child.version, range);
            } catch {
                return false;
            }
        };
        // optionalDependencies overrides dependencies (npm): those names are optional.
        const optional = pkg.optionalDependencies;
        const deps = pkg.dependencies;
        if (deps) {
            for (const depName in deps) {
                if (optional && Object.prototype.hasOwnProperty.call(optional, depName)) continue;
                // Aliases live at node_modules/<key> but must satisfy the target's range.
                const target = npmDepTarget(depName, deps[depName] ?? '*');
                if (!hasSatisfying(target.linkName, target.range)) return false;
            }
        }
        const peers = pkg.peerDependencies;
        if (peers) {
            const meta = (pkg as { peerDependenciesMeta?: Record<string, { optional?: boolean }> })
                .peerDependenciesMeta;
            for (const peerName in peers) {
                if (meta?.[peerName]?.optional === true) continue;
                const target = npmDepTarget(peerName, peers[peerName] ?? '*');
                if (!hasSatisfying(target.linkName, target.range)) return false;
            }
        }
        return true;
    }

    private *resolveVersion(name: string, range: string, onProgress?: ProgressCallback): Flow<string> {
        // npm/git often write `v0.2.1`; registry keys are unprefixed.
        const norm = stripLeadingV(range);
        const key = `${name}@${norm}`;
        const cached = this.verCache.get(key);
        if (cached !== undefined) return cached;
        const meta = yield* this.fetchMeta(name, onProgress);
        const tags = meta['dist-tags'] ?? {};
        let resolved: string;
        if (!norm || norm === 'latest') {
            resolved = tags.latest ?? latestRecordVersion(meta.versions);
            if (!resolved) throw err(ErrorKind.VersionNotFound, 'No versions found in npm metadata');
        } else if (tags[norm]) resolved = tags[norm];
        else if (hasSemverPrefix(norm) && meta.versions[norm]) resolved = norm;
        else {
            const matched = matchLatestRecordVersion(meta.versions, norm);
            if (!matched) throw err(ErrorKind.VersionNotFound, `Could not find npm package '${name}' matching '${range}'.`);
            resolved = matched;
        }
        if (!isExactSemver(resolved)) {
            throw err(ErrorKind.VersionNotFound, `Registry returned invalid version '${resolved}' for npm package '${name}'.`);
        }
        this.verCache.set(key, resolved);
        // Also cache under the original range so locked lookups with `v` hit.
        if (norm !== range) this.verCache.set(`${name}@${range}`, resolved);
        return resolved;
    }

    /** Version policy for an unconstrained range (`''` / `latest` / `*`): the
     *  registry decides; the store is only a documented offline fallback. See
     *  resolveUnconstrainedVersion in cts/docs/resolver.md. */
    private *resolveUnconstrainedVersion(
        name: string,
        range: string,
        onProgress?: ProgressCallback,
    ): Flow<string> {
        try {
            return yield* this.resolveVersion(name, range, onProgress);
        } catch (e) {
            // Offline / cachedOnly / unpublished-from-registry: fall back only
            // as far as the evidence on disk actually supports.
            const fallback = yield* this.attestedStoreVersion(name, e);
            if (fallback) return fallback;
            throw e;
        }
    }

    /**
     * Tiers 2 and 3 of the unconstrained policy — see resolveUnconstrainedVersion().
     * Purely local: reads only the store listing and any on-disk metadata, never
     * the network, so it is safe under `--cached-only`.
     */
    private *attestedStoreVersion(name: string, cause: unknown): Flow<string | null> {
        const store = this.listStoreVersions(name).filter(v => !isNpmUrlStoreVersion(v));
        if (store.length === 0) return null;
        const meta = yield* this.readMetaFromDiskAnyAge(name);
        if (meta) {
            // tier 2 — attested by metadata of any age.
            const attested = store.filter(v => !!meta.versions[v]);
            if (attested.length > 0) {
                const tagged = (meta['dist-tags'] ?? {}).latest;
                const pick = tagged && attested.includes(tagged) ? tagged : latestVersion(attested);
                if (pick) {
                    const rejected = store.length - attested.length;
                    log.debug('npm', () =>
                        `${name}: registry meta unavailable (${errMsg(cause)}); using stale-attested ` +
                        `${pick}${rejected > 0 ? ` (${rejected} store version(s) absent from metadata ignored)` : ''}`);
                    // A version the metadata does not know about losing to one it
                    // does is the whole point of the fix — say so, once, because
                    // the user asked for "latest" and did not get the registry's.
                    if (rejected > 0) this.warnStoreFallback(name, () =>
                        `${name}: "latest" resolved offline to ${pick} from cached metadata; ` +
                        `${rejected} store version(s) not present in that metadata were ignored`);
                    return pick;
                }
            }
        }
        // tier 3 — nothing attests anything; the store is all we have.
        const pick = latestVersion(store);
        if (!pick) return null;
        this.warnStoreFallback(name, () =>
            `${name}: no registry metadata available (${errMsg(cause)}); resolved "latest" to ${pick} ` +
            `from cache contents alone — version NOT confirmed against a registry`);
        return pick;
    }

    /** Correctness advisory: emitted even under `silent`, once per package. */
    private warnStoreFallback(name: string, msg: () => string): void {
        if (this.warnedStoreFallback.has(name)) return;
        this.warnedStoreFallback.add(name);
        log.warn('npm', msg);
    }

    /**
     * Registry meta from disk at ANY age, without network. Deliberately does
     * NOT populate metaMem: that cache feeds tier 1, and seeding it with stale
     * bytes would let a later resolve treat an expired `dist-tags.latest` as
     * authoritative.
     */
    private *readMetaFromDiskAnyAge(name: string): Flow<NpmMeta | null> {
        const mem = this.metaMem.get(name);
        if (mem) return mem;
        const { cacheFile } = this.metaCachePaths(name);
        const has = yield { type: StepType.FS_EXISTS, path: cacheFile };
        if (!has) return null;
        try {
            const meta = safeParse<NpmMeta>(expectText(yield { type: StepType.FS_READ_TEXT, path: cacheFile }));
            return meta && meta.versions ? meta : null;
        } catch {
            return null;
        }
    }

    private *fetchMeta(name: string, onProgress?: ProgressCallback): Flow<NpmMeta> {
        const mem = this.metaMem.get(name);
        if (mem) return mem;
        const { cacheFile } = this.metaCachePaths(name);
        yield {
            type: StepType.FLOW,
            key: `npm-meta:${cacheFile}`,
            flow: this.fetchMetaBody(name, onProgress),
        };
        if (!this.metaMem.has(name) && !this.pendingMeta.has(name)) {
            yield* this.fetchMetaBody(name, onProgress);
        }
        const after = this.metaMem.get(name) ?? this.pendingMeta.get(name);
        if (!after) throw err(ErrorKind.Generic, `Failed to fetch npm metadata for ${name}`);
        return after;
    }

    /**
     * On-disk registry meta location. Under `.meta/` because `<cacheDir>/<name>`
     * is the alias symlink target — writing meta there lands inside a store
     * package body (or blocks the alias).
     */
    private metaCachePaths(name: string): { registry: string; cacheFile: string; cacheTs: string } {
        const cfg = this.getNpmCfg();
        const scope = packageScope(name);
        const registry = scope ? cfg.scopeRegistries[scope] ?? cfg.registry : cfg.registry;
        const registryKey = crypto.hexEncode(crypto.sha256(engine.encodeString(registry)));
        const cacheFile = joinPaths(this.cacheDir, '.meta', registryKey, name, 'meta.json');
        return { registry, cacheFile, cacheTs: cacheFile + '.ts' };
    }

    private *fetchMetaBody(name: string, onProgress?: ProgressCallback): Flow<void> {
        if (this.metaMem.has(name)) return;
        const cfg = this.getNpmCfg();
        const { registry, cacheFile, cacheTs } = this.metaCachePaths(name);
        const hasMeta = yield { type: StepType.FS_EXISTS, path: cacheFile };
        const hasTs = yield { type: StepType.FS_EXISTS, path: cacheTs };
        if (hasMeta && hasTs) {
            try {
                const tsText = expectText(yield { type: StepType.FS_READ_TEXT, path: cacheTs });
                const age = Date.now() - +(tsText || '0');
                if (age < 24 * 60 * 60 * 1000) {
                    const meta = safeParse<NpmMeta>(expectText(yield { type: StepType.FS_READ_TEXT, path: cacheFile }));
                    this.metaMem.set(name, meta);
                    this.notePendingMeta(name, meta);
                    return;
                }
            } catch {}
        }
        if (this.cfg.cachedOnly) {
            throw err(ErrorKind.ModuleNotFound, `npm package not found in cache: "${name}", --cached-only is specified.`);
        }
        const url = `${registry}/${name}`;
        log.debug('npm', () => `fetch meta ${name} <- ${url}`);
        const started = Date.now();
        const metaRes = expectFetch(yield {
            type: StepType.NET_FETCH,
            url,
            headers: { 'User-Agent': 'cts/' + version, Accept: 'application/json', ...npmAuthHeaders(url, cfg) },
            timeout: this.cfg.requestTimeout,
            onProgress,
        });
        if (metaRes.status < 200 || metaRes.status >= 300) {
            // A registry 404/410 is a resolution miss, not a transport failure.
            if (metaRes.status === 404 || metaRes.status === 410) {
                throw err(ErrorKind.ModuleNotFound, `npm package not found: "${name}" (HTTP ${metaRes.status} ${url})`);
            }
            throw err(ErrorKind.NetworkError, `HTTP ${metaRes.status} fetching npm meta ${url}`);
        }
        const body = metaRes.body;
        log.debug('npm', () => `fetched meta ${name} ${fmtBytes(body.byteLength)} in ${Date.now() - started}ms`);
        const meta = safeParse<NpmMeta>(engine.decodeString(body));
        this.metaMem.set(name, meta);
        this.notePendingMeta(name, meta);
        yield { type: StepType.FS_ENSURE_DIR, path: dirname(cacheFile) };
        // Cache the raw response bytes verbatim — avoids re-serializing the
        // whole (often multi-MB) metadata object just to persist it.
        yield { type: StepType.FS_WRITE_BYTES, path: cacheFile, data: body };
        yield { type: StepType.FS_WRITE_TEXT, path: cacheTs, text: String(Date.now()) };
    }

    private *fetchTarball(label: string, url: string, onProgress?: ProgressCallback): Flow<Uint8Array> {
        if (this.cfg.cachedOnly) throw err(ErrorKind.ModuleNotFound, `Tarball not found in cache: ${label}`);
        log.debug('npm', () => `fetch tarball ${label} <- ${url}`);
        const started = Date.now();
        const response = expectFetch(yield {
            type: StepType.NET_FETCH,
            url,
            headers: npmAuthHeaders(url, this.getNpmCfg()),
            timeout: this.cfg.requestTimeout,
            onProgress,
        });
        if (response.status < 200 || response.status >= 300) {
            throw err(ErrorKind.NetworkError, `HTTP ${response.status} fetching tarball ${url}`);
        }
        log.debug('npm', () => `fetched tarball ${label} ${fmtBytes(response.body.byteLength)} in ${Date.now() - started}ms`);
        return response.body;
    }

    /** Fetch+extract registry tarball only — dep walks stay outside the FLOW key. */
    private *installPackageBody(name: string, ver: string, dir: string, onProgress?: ProgressCallback): Flow<void> {
        if (fs.exists(joinPaths(dir, 'package.json'))) return;
        const meta = yield* this.fetchMeta(name, onProgress);
        if (fs.exists(joinPaths(dir, 'package.json'))) return;
        const dist = meta.versions[ver]?.dist;
        const tarball = dist?.tarball;
        if (!tarball) throw err(ErrorKind.VersionNotFound, `Version ${ver} not found for ${name}`);
        const body = yield* this.fetchTarball(`${name}@${ver}`, tarball, onProgress);
        verifyRegistryTarball(body, dist, name, ver);
        if (fs.exists(joinPaths(dir, 'package.json'))) return;
        log.debug('npm', () => `extract ${name}@${ver} ${fmtBytes(body.byteLength)}`);
        const extractStarted = Date.now();
        const files = expectTarFiles(yield { type: StepType.ARCHIVE_UNTAR_GZ, data: body });
        let fileBytes = 0;
        for (let i = 0; i < files.length; i++) {
            const f = files[i];
            if (f?.type === 'file') fileBytes += f.size;
        }
        log.debug('npm', () => `extracted ${name}@${ver}: ${files.length} entries, ${fmtBytes(fileBytes)} in ${Date.now() - extractStarted}ms`);
        if (fs.exists(joinPaths(dir, 'package.json'))) return;
        yield { type: StepType.FS_ENSURE_DIR, path: dir };
        log.debug('npm', () => `write ${name}@${ver} -> ${dir}`);
        const writeStarted = Date.now();
        yield* this.writeArchive(dir, files);
        log.debug('npm', () => `wrote ${name}@${ver} in ${Date.now() - writeStarted}ms`);
        this.invalidateStoreListing(name);
        this.linkCacheAlias(name, dir);
        // Clear negative exists cache poisoned by mid-extract sibling resolves.
        clearNegativeCache();
        this.indexBins(dir, `${name}@${ver}`, true);
    }

    /** Coalesce concurrent body extracts; prepare (deps) runs after the key settles. */
    private *installOnce(
        name: string,
        ver: string,
        dir: string,
        onProgress?: ProgressCallback,
        cyclePath: ReadonlySet<string> = EMPTY_CYCLE,
    ): Flow<void> {
        yield {
            type: StepType.FLOW,
            key: `npm-install:${name}@${ver}`,
            flow: this.installPackageBody(name, ver, dir, onProgress),
        };
        yield* this.prepareInstalledPackage(name, ver, dir, onProgress, cyclePath);
    }

    private queueLifecycleScripts(name: string, ver: string, dir: string): void {
        if (!this.cfg.persistLock || this.cfg.ignoreScripts) return;
        const pkg = readPkg(dir);
        for (const lifecycle of ['install', 'postinstall'] as const) {
            const script = pkg?.scripts?.[lifecycle];
            if (!script || typeof script !== 'string' || !script.trim()) continue;
            const key = `${name}@${ver}\0${lifecycle}`;
            if (this.queuedLifecycle.has(key)) continue;
            this.queuedLifecycle.add(key);
            this.pendingLifecycle.push({ name, version: ver, dir, lifecycle, script });
            log.debug('npm', () => `${lifecycle} queued: ${name}@${ver}`);
        }
    }

    private *installDependencies(
        name: string,
        ver: string,
        dir: string,
        onProgress?: ProgressCallback,
        cyclePath: ReadonlySet<string> = EMPTY_CYCLE,
    ): Flow<void> {
        // Always link deps into the store package. Flat store + realpath require a
        // complete package-local node_modules; gating on persistLock left packages
        // extracted by `cno run` permanently incomplete.
        const key = `${name}@${ver}`;
        if (this.dependenciesChecked.has(key)) return;

        const pkg = readPkg(dir);
        const deps = pkg?.dependencies;
        // Names also listed in optionalDependencies are installed as optional only.
        const optional = pkg?.optionalDependencies;
        const required: Record<string, string> = Object.create(null);
        for (const depName in deps) {
            if (optional && Object.prototype.hasOwnProperty.call(optional, depName)) continue;
            required[depName] = deps[depName]!;
        }
        const depNames = Object.keys(required).join(', ');
        if (depNames) {
            log.debug('npm', () => `deps for ${key}: ${depNames}`);
            const flows: Flow<void>[] = [];
            for (const depName in required) {
                // `"key": "npm:real@range"` installs `real`, but links under `key`.
                const target = npmDepTarget(depName, required[depName]!);
                flows.push(this.installDependency(
                    dir, name, ver, target.name, target.range, onProgress, cyclePath, target.linkName,
                ));
            }
            yield { type: StepType.FLOW_ALL, flows, concurrency: this.packageInstallConcurrency() };
        }
        // Only after a full successful walk — a mid-flight github: failure must retry.
        this.dependenciesChecked.add(key);
    }

    private *installDependency(
        parentDir: string,
        parentName: string,
        parentVer: string,
        name: string,
        range: string,
        onProgress?: ProgressCallback,
        cyclePath: ReadonlySet<string> = EMPTY_CYCLE,
        linkName: string = name,
    ): Flow<void> {
        assertNpmPackageName(name);
        // Fast path: parent already has a satisfying link (prior install).
        const existing = this.readLinkedDepDir(parentDir, linkName);
        if (existing) {
            const pkg = readPkg(existing);
            if (pkg && localPackageMatchesRange(pkg.version, range)) {
                const ver = pkg.version ?? range;
                yield* this.prepareInstalledPackage(name, ver, existing, onProgress, cyclePath);
                this.linkDependency(parentDir, linkName, existing);
                return;
            }
        }
        const dep = yield* this.ensureInstalled(name, range, `npm:${parentName}@${parentVer}`, onProgress, cyclePath);
        this.linkDependency(parentDir, linkName, dep.dir);
    }

    /**
     * peerDependencies are not on the static import graph. Flat store packages
     * resolve via realpath, so peers must be linked under the package that
     * declared them (same as dependencies). Optional peers never fail install.
     */
    private *installPeerDeps(
        dir: string,
        parentName: string,
        parentVer: string,
        onProgress?: ProgressCallback,
        cyclePath: ReadonlySet<string> = EMPTY_CYCLE,
    ): Flow<void> {
        const pkg = readPkg(dir);
        const peers = pkg?.peerDependencies;
        if (!peers) return;
        const meta = (pkg as { peerDependenciesMeta?: Record<string, { optional?: boolean }> })
            ?.peerDependenciesMeta;
        const peerNames = Object.keys(peers).join(', ');
        if (!peerNames) return;
        log.debug('npm', () => `peers for ${parentName}@${parentVer}: ${peerNames}`);
        const flows: Flow<void>[] = [];
        for (const peerName in peers) {
            const target = npmDepTarget(peerName, peers[peerName]!);
            const optional = meta?.[peerName]?.optional === true;
            flows.push(this.installPeerDependency(
                dir, parentName, parentVer, target.name, target.range, optional, onProgress, cyclePath,
                target.linkName,
            ));
        }
        yield { type: StepType.FLOW_ALL, flows, concurrency: this.packageInstallConcurrency() };
    }

    private *installPeerDependency(
        parentDir: string,
        parentName: string,
        parentVer: string,
        name: string,
        range: string,
        optional: boolean,
        onProgress?: ProgressCallback,
        cyclePath: ReadonlySet<string> = EMPTY_CYCLE,
        linkName: string = name,
    ): Flow<void> {
        if (!isValidNpmPackageName(name)) return;
        // Optional peers: only link if already in the store — never fetch new trees.
        if (optional) {
            // Store-scoped only: findLocal() would search cwd() and link a
            // project's node_modules into the shared store. Range must match.
            const linked = this.readLinkedDepDir(parentDir, linkName);
            const pkg = linked ? readPkg(linked) : null;
            const local = (linked && localPackageMatchesRange(pkg?.version, range) ? linked : null)
                ?? this.findCachedPackageMatching(name, range);
            if (local) this.linkDependency(parentDir, linkName, local);
            return;
        }
        try {
            const dep = yield* this.ensureInstalled(name, range, `npm:${parentName}@${parentVer}`, onProgress, cyclePath);
            this.linkDependency(parentDir, linkName, dep.dir);
        } catch (e) {
            // Unmet required peers are warnings in npm; do not fail the install tree.
            log.debug('npm', () => `peer skipped: ${name} (${errMsg(e)})`);
            const local = this.findCachedPackageMatching(name, range);
            if (local) this.linkDependency(parentDir, linkName, local);
        }
    }

    /** Prefer an already-extracted store package that satisfies `range`.
     *  `allowUnconstrainedStoreHit` governs only the `''`/`latest`/`*` case; it is
     *  false at the version-resolution entry points and inert elsewhere. */
    private findCachedPackageMatching(name: string, range: string, allowUnconstrainedStoreHit = true): string | null {
        if (!isValidNpmPackageName(name)) return null;
        // URL/github ranges pin a dist; only ensureInstalledFromTarballUrl may hit them.
        if (isOpaqueVersionRange(range)) return null;
        const unconstrained = canUseLocalPackageForRange(range);
        // A lock entry is a prior *resolved* decision, i.e. the user's pinned
        // intent — it outranks dist-tags and is not gated here.
        const locked = this.lockedVersionForRange(name, range);
        if (locked && !isNpmUrlStoreVersion(locked)) {
            const dir = joinPaths(this.cacheDir, `${name}@${locked}`);
            if (fs.exists(joinPaths(dir, 'package.json'))) return dir;
        }
        const norm = stripLeadingV(range);
        if (isExactSemver(norm)) {
            const dir = joinPaths(this.cacheDir, `${name}@${norm}`);
            if (fs.exists(joinPaths(dir, 'package.json'))) return dir;
        }
        // Match among flat-store versions without registry meta (warm re-cache).
        // Skip URL-tagged dirs so a github pin cannot satisfy ^1.0.0 by accident.
        const versions = this.listStoreVersions(name).filter(v => !isNpmUrlStoreVersion(v));
        if (versions.length > 0) {
            const matched = unconstrained
                ? (allowUnconstrainedStoreHit ? latestVersion(versions) : null)
                : (matchLatestVersion(versions, norm) ?? (versions.includes(norm) ? norm : null));
            if (matched) {
                const dir = joinPaths(this.cacheDir, `${name}@${matched}`);
                if (fs.exists(joinPaths(dir, 'package.json'))) return dir;
            }
        }
        // The bare `<cacheDir>/<name>` alias is also store contents, and
        // localPackageMatchesRange() accepts ANY version for an unconstrained
        // range — so it needs the same gate or it reopens the same hole.
        if (unconstrained && !allowUnconstrainedStoreHit) return null;
        const alias = joinPaths(this.cacheDir, name);
        try {
            if (fs.exists(joinPaths(alias, 'package.json'))) {
                const pkg = readPkg(alias);
                if (localPackageMatchesRange(pkg?.version, range)) return fs.realpath(alias);
            }
        } catch {}
        return null;
    }

    /** Absolute dir linked at parent/node_modules/name, if any. */
    private readLinkedDepDir(parentDir: string, depName: string): string | null {
        if (!isValidNpmPackageName(depName)) return null;
        const target = joinPaths(parentDir, 'node_modules', depName);
        if (!fs.exists(joinPaths(target, 'package.json')) && !fs.exists(target)) return null;
        try {
            return fs.realpath(target);
        } catch {
            return target; // broken symlink still names the intended slot
        }
    }

    /** Versions present as `<cache>/npm/<name>@<ver>` (scoped under scope dir). */
    private listStoreVersions(name: string): string[] {
        if (!isValidNpmPackageName(name)) return [];
        const hit = this.storeVersionsCache.get(name);
        // [] is a valid negative listing — do not re-readdir every miss.
        if (hit !== undefined) return hit;
        const versions: string[] = [];
        const slash = name.indexOf('/');
        const prefix = `${name.slice(slash + 1)}@`;
        const entries = this.listStoreEntries(slash === -1 ? '' : name.slice(0, slash));
        for (const entry of entries) {
            if (entry.startsWith(prefix)) {
                const ver = entry.slice(prefix.length);
                if (ver && (slash !== -1 || !ver.includes('/'))) versions.push(ver);
            }
        }
        this.storeVersionsCache.set(name, versions);
        return versions;
    }

    private listStoreEntries(scope: string): string[] {
        const hit = this.storeListings.get(scope);
        if (hit !== undefined) return hit;
        let listing: string[] = [];
        try {
            listing = fs.readdir(scope ? joinPaths(this.cacheDir, scope) : this.cacheDir);
        } catch {
            listing = [];
        }
        this.storeListings.set(scope, listing);
        return listing;
    }

    /** Drop cached readdir after a package is written into the store. */
    private invalidateStoreListing(name?: string): void {
        this.storeListings.clear();
        if (name) this.storeVersionsCache.delete(name);
        else this.storeVersionsCache.clear();
    }

    /** Try to install each optionalDependency. Failures are non-fatal (platform mismatch, etc). */
    private *installOptionalDeps(
        dir: string,
        onProgress?: ProgressCallback,
        cyclePath: ReadonlySet<string> = EMPTY_CYCLE,
    ): Flow<void> {
        const pkg = readPkg(dir);
        const opts = pkg?.optionalDependencies;
        if (!opts) return;
        const optionalDepNames = Object.keys(opts).join(', ');
        if (!optionalDepNames) return;
        log.debug('npm', () => `optional deps for ${pkg.name}: ${optionalDepNames}`);
        const flows: Flow<void>[] = [];
        for (const depName in opts) {
            const target = npmDepTarget(depName, opts[depName]!);
            flows.push(this.installOptionalDependency(
                dir, target.name, target.range, onProgress, cyclePath,
                target.linkName,
            ));
        }
        yield { type: StepType.FLOW_ALL, flows, concurrency: this.packageInstallConcurrency() };
    }

    private *installOptionalDependency(
        parentDir: string,
        name: string,
        range: string,
        onProgress?: ProgressCallback,
        cyclePath: ReadonlySet<string> = EMPTY_CYCLE,
        linkName: string = name,
    ): Flow<void> {
        if (!isValidNpmPackageName(name)) return;
        try {
            const pkg = yield* this.prepareStorePackage(name, range, true, onProgress, cyclePath);
            if (pkg) this.linkDependency(parentDir, linkName, pkg.dir);
        } catch (e) {
            log.debug('npm', () => `optional dep skipped: ${name} (${errMsg(e)})`);
        }
    }

    packageInstallConcurrency(): number {
        return { low: 2, normal: 4, high: 8 }[getMemoryTier()] ?? 4;
    }

    private linkDependency(parentDir: string, depName: string, depDir: string): void {
        if (!isValidNpmPackageName(depName)) return;
        const target = joinPaths(parentDir, 'node_modules', depName);
        try {
            if (!fs.exists(joinPaths(depDir, 'package.json'))) return;
            // Keep only when the occupant already is the intended package.
            // Wrong-version soft links used to stick forever (package.json present).
            if (!this.isLinkedDepTarget(target, depDir)) {
                try {
                    const st = fs.lstat(target);
                    // Soft install links only: never recursively wipe hard-materialized dirs.
                    if (st.isSymbolicLink || !st.isDirectory) fs.unlink(target);
                } catch {}
                if (!fs.exists(joinPaths(target, 'package.json'))) {
                    ensureDir(dirname(target));
                    symlinkDir(depDir, target);
                }
            }
            this.linkDependencyBins(parentDir, depDir);
        } catch (e) {
            log.debug('npm', () => `dependency link skipped: ${depName} -> ${target} (${errMsg(e)})`);
        }
    }

    /** True when target already resolves to depDir (or same name@version identity). */
    private isLinkedDepTarget(target: string, depDir: string): boolean {
        try {
            if (!fs.exists(joinPaths(target, 'package.json'))) return false;
            try {
                if (normalizePath(fs.realpath(target)) === normalizePath(depDir)) return true;
            } catch {
                return false;
            }
            // Prefer store path identity — URL-tagged dirs differ by +u… even when
            // package.json.version is the same base semver.
            const wantId = this.storePackageId(depDir);
            const haveId = this.storePackageId(target);
            if (wantId && haveId) {
                return wantId.name === haveId.name && wantId.version === haveId.version;
            }
            // Hard-materialized real dirs outside the store: package.json identity.
            const want = readPkg(depDir);
            const have = readPkg(target);
            if (want?.version && have?.version && want.version === have.version) {
                const wantName = want.name ?? '';
                const haveName = have.name ?? '';
                return !wantName || !haveName || wantName === haveName;
            }
            return false;
        } catch {
            return false;
        }
    }

    /** name@version from store path when under cacheDir; else null. */
    private storePackageId(dir: string): { name: string; version: string } | null {
        const root = normalizePath(this.cacheDir);
        const norm = normalizePath(dir);
        const rel = relativePath(root, norm);
        if (rel === null || rel === '') return null;
        const at = rel.startsWith('@') ? rel.indexOf('@', 1) : rel.indexOf('@');
        if (at <= 0) return null;
        const name = rel.slice(0, at);
        const version = rel.slice(at + 1);
        if (!isValidNpmPackageName(name) || !isSafeStoreVersionSegment(version)) return null;
        return { name, version };
    }

    private linkCacheAlias(name: string, dir: string): void {
        if (!isValidNpmPackageName(name)) return;
        const target = joinPaths(this.cacheDir, name);
        try {
            if (target === dir) return;
            // Soft alias to the latest-written store package. Replace when the
            // occupant already points elsewhere (stale version) or is broken.
            try {
                const st = fs.lstat(target);
                if (st.isSymbolicLink) {
                    try {
                        if (normalizePath(fs.realpath(target)) === normalizePath(dir)) return;
                    } catch {}
                    fs.unlink(target);
                } else if (st.isDirectory && fs.exists(joinPaths(target, 'package.json'))) {
                    // Real dir alias (legacy merge layout) — leave alone.
                    return;
                } else if (!st.isDirectory) {
                    fs.unlink(target);
                }
            } catch {
                // target missing
            }
            if (fs.exists(target)) return;
            ensureDir(dirname(target));
            symlinkDir(dir, target);
        } catch (e) {
            log.debug('npm', () => `cache alias skipped: ${name} -> ${target} (${errMsg(e)})`);
        }
    }

    private linkDependencyBins(parentDir: string, depDir: string): void {
        const pkg = readPkg(depDir);
        if (!pkg) return;
        const binMap = getBinMap(pkg);
        const binDir = joinPaths(parentDir, 'node_modules', '.bin');
        for (const [binName, relPath] of Object.entries(binMap)) {
            const source = resolvePackageBinPath(depDir, relPath);
            if (!source) continue;
            const target = joinPaths(binDir, binName);
            try {
                let same = false;
                try {
                    same = normalizePath(fs.realpath(target)) === normalizePath(fs.realpath(source));
                } catch {
                    same = false;
                }
                if (same) continue;
                // Stale/wrong bin link from a prior package version — replace.
                try {
                    const st = fs.lstat(target);
                    if (st.isSymbolicLink || !st.isDirectory) fs.unlink(target);
                } catch {}
                if (fs.exists(target)) continue;
                ensureDir(binDir);
                symlinkFile(source, target);
                chmodQuietly(source, 0o755);
            } catch (e) {
                log.debug('bin', () => `bin link skipped: ${binName} -> ${target} (${errMsg(e)})`);
            }
        }
    }

    private indexBins(dir: string, spec: string, logIndexed = false): void {
        const pkg = readPkg(dir);
        if (!pkg) return;
        const binMap = getBinMap(pkg);
        for (const [binName, relPath] of Object.entries(binMap)) {
            const absPath = resolvePackageBinPath(dir, relPath);
            if (absPath) {
                this.cfg.lockStore?.addBin(binName, absPath, spec);
                if (logIndexed) log.debug('bin', () => `indexed: ${binName} → ${absPath} (${spec})`);
            }
        }
    }

    // package.json last: earlier = false "installed" + poisoned negative cache.
    private *writeArchive(dir: string, files: TarFile[]): Flow<void> {
        const archiveRoot = this.detectArchiveRoot(files);
        const seen = new Set<string>();
        let pkgJsonFile: TarFile | null = null;
        let pkgJsonTarget = '';
        for (const f of files) {
            let p = this.normalizeArchivePath(f.path, f.type, archiveRoot);
            if (!p) continue;
            const target = joinPaths(dir, p);
            if (f.type === 'dir') {
                if (!seen.has(target)) {
                    yield { type: StepType.FS_ENSURE_DIR, path: target };
                    seen.add(target);
                }
                continue;
            }
            const d = dirname(target);
            if (!seen.has(d)) {
                yield { type: StepType.FS_ENSURE_DIR, path: d };
                seen.add(d);
            }
            if (p === 'package.json') {
                pkgJsonFile = f;
                pkgJsonTarget = target;
                continue;
            }
            yield { type: StepType.FS_WRITE_BYTES, path: target, data: f.content };
            if (f.type === 'file' && (f.mode & 0o111)) {
                chmodQuietly(target, f.mode & 0o777);
            }
        }
        if (pkgJsonFile) {
            yield { type: StepType.FS_WRITE_BYTES, path: pkgJsonTarget, data: pkgJsonFile.content, atomic: true };
            if (pkgJsonFile.mode & 0o111) {
                chmodQuietly(pkgJsonTarget, pkgJsonFile.mode & 0o777);
            }
        }
    }

    private detectArchiveRoot(files: TarFile[]): string | null {
        let root: string | null = null;
        for (const f of files) {
            const p = this.cleanArchivePath(f.path);
            if (!p || p === 'pax_global_header' || p.startsWith('pax_global_header/')) continue;
            if (p === 'package' || p.startsWith('package/')) return 'package';
            const slash = p.indexOf('/');
            const seg = slash === -1 ? p : p.slice(0, slash);
            if (!root) root = seg;
            else if (root !== seg) return null;
            if (slash === -1 && f.type !== 'dir') return null;
        }
        return root;
    }

    private normalizeArchivePath(path: string, type: TarFile['type'], archiveRoot: string | null): string | null {
        let p = this.cleanArchivePath(path);
        if (!p || p === 'pax_global_header' || p.startsWith('pax_global_header/')) return null;
        if (archiveRoot) {
            if (p === archiveRoot) return type === 'dir' ? null : '';
            if (p.startsWith(archiveRoot + '/')) p = p.slice(archiveRoot.length + 1);
        }
        return p || null;
    }

    private cleanArchivePath(path: string): string {
        let p = path;
        while (p.startsWith('./')) p = p.slice(2);
        p = normalizePath(p);
        if (
            p.startsWith('/') ||
            hasLeadingSlashDrive(p) ||
            /^[a-z]:\//i.test(p) ||
            p === '..' ||
            p.startsWith('../') ||
            p.includes('/../')
        ) {
            throw err(ErrorKind.InvalidSpecifier, `Unsafe npm tarball path: ${path}`);
        }
        return p;
    }
}
