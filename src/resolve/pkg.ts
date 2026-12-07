import { ModuleOperation, type FileKind, type PackageJson } from '../types';
import { dirname, extname, joinPaths, normalizePath, isPathWithin, toPosixPath, safeParse, LRU, isValidNpmPackageName } from '../utils';
import { err, ErrorKind, isResolutionMiss, setErrorCode } from '../errors';

const fs = import.meta.use('fs');
const engine = import.meta.use('engine');

const pkgCache      = new LRU<string, { pkg: PackageJson | null; at: number }>(512);
const exportsCache = new LRU<string, ResolvedPath | null>(1024);

const PKG_TTL = 5 * 60 * 1000;
const PACKAGE_SUBPATH_EXTS = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json', '.node', '.wasm'];

function invalidPackageConfig(packagePath: string, message: string): Error {
    return setErrorCode(err(ErrorKind.InvalidSpecifier,
        `Invalid package config ${packagePath}: ${message}`), 'ERR_INVALID_PACKAGE_CONFIG');
}

function isMissingPackageError(error: unknown): boolean {
    if (error === null || (typeof error !== 'object' && typeof error !== 'function')) return false;
    const code = Reflect.get(error, 'code');
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === -2 || code === -20) return true;
    const errno = Reflect.get(error, 'errno');
    return errno === -2 || errno === -20;
}

function packageFromText(text: string, packagePath: string): PackageJson {
    try {
        return validatePackage(safeParse<unknown>(text), packagePath);
    } catch (error) {
        if (error instanceof Error && error.kind === ErrorKind.SyntaxError) {
            throw invalidPackageConfig(packagePath, error.message);
        }
        throw error;
    }
}

function validatePackage(pkg: unknown, packagePath: string): PackageJson {
    if (pkg === null || typeof pkg !== 'object' || Array.isArray(pkg)) {
        throw invalidPackageConfig(packagePath, 'must be a JSON object');
    }
    const type = (pkg as { type?: unknown }).type;
    if (Object.prototype.hasOwnProperty.call(pkg, 'type') && typeof type !== 'string') {
        throw invalidPackageConfig(packagePath, '"type" must be a string');
    }
    return pkg as PackageJson;
}

export function readPkg(dir: string): PackageJson | null {
    const hit = pkgCache.get(dir);
    if (hit && Date.now() - hit.at < PKG_TTL) return hit.pkg;
    const pkg = readPkgFresh(dir);
    pkgCache.set(dir, { pkg, at: Date.now() });
    return pkg;
}

export function readPkgFresh(dir: string): PackageJson | null {
    const pkgPath = joinPaths(dir, 'package.json');
    try {
        return packageFromText(engine.decodeString(fs.readFile(pkgPath)), pkgPath);
    } catch (error) {
        if (isMissingPackageError(error)) return null;
        throw error;
    }
}

export function clearPkgCache(): void {
    pkgCache.clear();
    exportsCache.clear();
}

/** npm: string `bin` → command is unscoped leaf (`@babel/parser` → `parser`). */
export function normalizeBinField(pkgName: string, bin: string | Record<string, string>): Record<string, string> {
    if (typeof bin !== 'string') return bin;
    if (!isValidNpmPackageName(pkgName)) return {};
    const slash = pkgName.lastIndexOf('/');
    const cmd = slash === -1 ? pkgName : pkgName.slice(slash + 1);
    return { [cmd || pkgName]: bin };
}

/**
 * Bin map for sites that turn the bin KEY into a filesystem path (`.bin` symlink
 * writer, lock bin index). Load-bearing there: `joinPaths` normalises `..\\..\\evil`
 * into an escape and that call site has no containment check. Use
 * getLookupBinMap() for read-only lookups instead of loosening this.
 */
export function getBinMap(pkg: PackageJson): Record<string, string> {
    return buildBinMap(pkg, isSafeBinName);
}

/**
 * Bin map for read-only lookups (`npm:pkg@ver/<bin>`, `explain`). Keys may be
 * arbitrary strings such as `\foo"`; containment is enforced on the target by
 * resolvePackageBinPath(). '/' stays rejected: in a specifier it means a subpath.
 */
export function getLookupBinMap(pkg: PackageJson): Record<string, string> {
    return buildBinMap(pkg, isLookupBinName);
}

function buildBinMap(pkg: PackageJson, nameOk: (name: string) => boolean): Record<string, string> {
    const raw = pkg.bin ? normalizeBinField(pkg.name || '', pkg.bin) : {};
    const out: Record<string, string> = Object.create(null);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [name, target] of Object.entries(raw)) {
        if (nameOk(name) && typeof target === 'string' && normalizeBinTarget(target) !== null) out[name] = target;
    }
    return out;
}

function isSafeBinName(name: string): boolean {
    return isLookupBinName(name) && !name.includes('\\') && !name.includes(':');
}

function isLookupBinName(name: string): boolean {
    return !!name && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\0');
}

function normalizeBinTarget(target: string): string | null {
    const normalized = toPosixPath(target);
    if (!normalized || normalized.startsWith('/') || normalized.includes('\0') || /^[a-z]:[\\/]/i.test(normalized)) {
        return null;
    }
    const path = normalizePath(normalized);
    if (path === '.' || path === '..' || path.startsWith('../') || /^[a-z]:[\\/]/i.test(path)) return null;
    return path;
}

export function resolvePackageBinPath(pkgDir: string, relPath: string): string | null {
    const relative = normalizeBinTarget(relPath);
    if (!relative) return null;
    const root = normalizePath(toPosixPath(pkgDir));
    const candidate = normalizePath(joinPaths(root, relative));
    if (!isPathWithin(root, candidate)) return null;
    try {
        if (!fs.stat(candidate).isFile) return null;
        const realRoot = normalizePath(toPosixPath(fs.realpath(root)));
        const realCandidate = normalizePath(toPosixPath(fs.realpath(candidate)));
        return isPathWithin(realRoot, realCandidate) ? candidate : null;
    } catch {
        return null;
    }
}

export interface ResolveCtx {
    pkgDir: string;
    pkg: PackageJson;
    operation?: ModuleOperation;
    conditions?: readonly string[];
}

export interface ResolvedPath {
    path: string;
    fileKind?: FileKind;
    externalSpecifier?: boolean;
    specifierSuffix?: string;
}

type TargetMode = 'legacy' | 'exports' | 'imports';
type TargetOutcome =
    | { status: 'resolved'; value: ResolvedPath }
    | { status: 'blocked' }
    | { status: 'unmatched' };

const UNMATCHED: TargetOutcome = { status: 'unmatched' };
const BLOCKED: TargetOutcome = { status: 'blocked' };

export function createCtx(dir: string, opts: { operation?: ModuleOperation; conditions?: readonly string[] } = {}): ResolveCtx | null {
    const pkg = readPkg(dir);
    return pkg ? { pkgDir: dir, pkg, ...opts } : null;
}

// Exports resolution — bounded cache

function exportsKey(ctx: ResolveCtx, sub: string): string {
    return `${ctx.pkgDir}\0${sub}\0${ctx.operation ?? ModuleOperation.StaticImport}\0${ctx.conditions?.join('\0') ?? ''}`;
}

export function resolveExports(ctx: ResolveCtx, sub = '.'): ResolvedPath | null {
    const normalizedSub = sub === './' ? '.' : sub;
    const key = exportsKey(ctx, normalizedSub);
    const cached = exportsCache.get(key);
    if (cached !== undefined) return cached;
    const result = _resolveExports(ctx, normalizedSub);
    exportsCache.set(key, result);
    return result;
}

export function isPackageSubpathBlockedByExports(ctx: ResolveCtx, sub: string): boolean {
    if (ctx.pkg.exports === undefined) return false;
    if (!sub || sub === '.' || sub === './') return resolveExports(ctx, '.') === null;
    const norm = sub.startsWith('./') ? sub : `./${sub}`;
    return resolveExports(ctx, norm) === null;
}

// "." unresolvable under import/require → declaration-only package (e.g. @types/*).
export function isRootExportRuntimeless(ctx: ResolveCtx): boolean {
    const exports = ctx.pkg.exports;
    if (!exports || typeof exports !== 'object' || Array.isArray(exports)) return false;
    const root = Object.prototype.hasOwnProperty.call(exports, '.') ? Reflect.get(exports, '.') : exports;
    if (!root || typeof root !== 'object' || Array.isArray(root)) return false;
    const keys = Object.keys(root);
    return keys.length > 0 && keys.every(key => key === 'types' || key.startsWith('types@'));
}

export function packagePathNotExportedError(spec: string): Error {
    return codedError(ErrorKind.ModuleNotFound, 'ERR_PACKAGE_PATH_NOT_EXPORTED', `Package subpath is not exported: ${spec}`);
}

export function packageImportNotDefinedError(spec: string, pkgDir: string, parent: string): Error {
    return codedError(ErrorKind.ModuleNotFound, 'ERR_PACKAGE_IMPORT_NOT_DEFINED',
        `Package import specifier "${spec}" is not defined in package ${joinPaths(pkgDir, 'package.json')} imported from "${parent}"`);
}

function codedError(kind: ErrorKind, code: string, message: string): Error {
    return setErrorCode(err(kind, message), code);
}

function invalidPackageTargetError(ctx: ResolveCtx, target: unknown): Error {
    return codedError(ErrorKind.InvalidSpecifier, 'ERR_INVALID_PACKAGE_TARGET',
        `Invalid package target ${JSON.stringify(target)} in ${joinPaths(ctx.pkgDir, 'package.json')}`);
}

function invalidPackageConfigError(ctx: ResolveCtx, message: string): Error {
    return invalidPackageConfig(joinPaths(ctx.pkgDir, 'package.json'), message);
}

function invalidModuleSpecifierError(spec: string): Error {
    return codedError(ErrorKind.InvalidSpecifier, 'ERR_INVALID_MODULE_SPECIFIER',
        `Invalid module specifier "${spec}"`);
}

function conditionSet(ctx: ResolveCtx): Set<string> {
    // Condition object order is authoritative. This set only answers whether
    // a key is active; iteration happens over the package's own key order.
    return new Set([
        ctx.operation === ModuleOperation.Require ? 'require' : 'import',
        ...(ctx.conditions ?? []),
        'node',
        'node-addons',
        'module-sync',
        'default',
    ]);
}

function packageLocalPath(ctx: ResolveCtx, path: string): string | null {
    const relative = path.startsWith('./') ? path.slice(2) : path;
    if (relative.startsWith('/') || relative.includes('\0') || /^[a-z]:[\\/]/i.test(relative)) return null;
    const root = normalizePath(ctx.pkgDir);
    const candidate = normalizePath(joinPaths(root, relative));
    return isPathWithin(root, candidate) ? candidate : null;
}

function resolveLegacyPath(ctx: ResolveCtx, p: string): string | null {
    if (!p) return null;
    if (p.includes('://') || p.startsWith('npm:') || p.startsWith('jsr:')) return p;
    const base = packageLocalPath(ctx, p);
    if (!base) return null;
    try {
        return resolvePackagePath(base);
    } catch (error) {
        if (!isResolutionMiss(error)) throw error;
        return null;
    }
}

function packageTargetPath(ctx: ResolveCtx, target: string): { path: string; suffix: string } {
    if (!target.startsWith('./') || target.includes('\\') || target.includes('\0')) {
        throw invalidPackageTargetError(ctx, target);
    }
    const query = target.indexOf('?');
    const hash = target.indexOf('#');
    const cut = query === -1 ? hash : hash === -1 ? query : Math.min(query, hash);
    const pathTarget = cut === -1 ? target : target.slice(0, cut);
    const suffix = cut === -1 ? '' : target.slice(cut);
    if (/%2f|%5c/i.test(pathTarget)) throw invalidModuleSpecifierError(target);
    const segments = pathTarget.slice(2).split('/');
    for (const segment of segments) {
        let decoded: string;
        try {
            decoded = decodeURIComponent(segment);
        } catch {
            throw invalidModuleSpecifierError(target);
        }
        const lower = decoded.toLowerCase();
        if (decoded === '.' || decoded === '..' || lower === 'node_modules') {
            throw invalidPackageTargetError(ctx, target);
        }
    }
    return { path: normalizePath(joinPaths(ctx.pkgDir, pathTarget.slice(2))), suffix };
}

function externalImportTarget(ctx: ResolveCtx, target: string): ResolvedPath {
    if (!target || target.startsWith('.') || target.startsWith('/') || target.includes('\\') ||
        /^[a-z][a-z0-9+.-]*:/i.test(target)) {
        throw invalidPackageTargetError(ctx, target);
    }
    return { path: target, externalSpecifier: true };
}

function tryPackageFile(base: string, exts: readonly string[]): string | null {
    if (isRegularFile(base)) return base;
    for (const ext of exts) {
        const path = base + ext;
        if (isRegularFile(path)) return path;
    }
    return null;
}

function tryPackageIndex(dir: string, exts: readonly string[]): string | null {
    const base = joinPaths(dir, 'index');
    for (const ext of exts) {
        const path = base + ext;
        if (isRegularFile(path)) return path;
    }
    return null;
}

function isRegularFile(path: string): boolean {
    try {
        return fs.stat(path).isFile;
    } catch (error) {
        if (!isMissingPackageError(error)) throw error;
        return false;
    }
}

export function resolvePackagePath(base: string, exts: readonly string[] = PACKAGE_SUBPATH_EXTS): string {
    const file = tryPackageFile(base, exts);
    if (file) return file;
    const pkg = readPkg(base);
    if (typeof pkg?.main === 'string' && pkg.main) {
        const main = packageLocalPath({ pkgDir: base, pkg }, pkg.main);
        if (main) {
            // A main target probes files and its index, never another manifest.
            const target = tryPackageFile(main, exts) ?? tryPackageIndex(main, exts);
            if (target) return target;
        }
    }
    const index = tryPackageIndex(base, exts);
    if (index) return index;
    for (const ext of exts) {
        const index = tryPackageIndex(base + ext, exts);
        if (index) return index;
    }
    throw err(ErrorKind.FileNotFound, `Cannot resolve: ${base}`);
}

function resolveTargetOutcome(
    ctx: ResolveCtx,
    t: unknown,
    rep?: string,
    mode: TargetMode = 'legacy',
): TargetOutcome {
    if (t === null) return BLOCKED;
    if (typeof t === 'string') {
        const target = rep !== undefined ? t.replaceAll('*', rep) : t;
        if (mode === 'imports' && !target.startsWith('./')) {
            return { status: 'resolved', value: externalImportTarget(ctx, target) };
        }
        let path: string | null;
        let suffix = '';
        if (mode === 'legacy') path = resolveLegacyPath(ctx, target);
        else ({ path, suffix } = packageTargetPath(ctx, target));
        if (!path) return UNMATCHED;
        return {
            status: 'resolved',
            value: {
                path,
                fileKind: extname(path) ? undefined : 'source',
                specifierSuffix: suffix || undefined,
            },
        };
    }
    if (Array.isArray(t)) {
        let lastInvalid: Error | null = null;
        for (const e of t) {
            let r: TargetOutcome;
            try {
                r = resolveTargetOutcome(ctx, e, rep, mode);
            } catch (error) {
                if (!(error instanceof Error) || Reflect.get(error, 'code') !== 'ERR_INVALID_PACKAGE_TARGET') throw error;
                lastInvalid = error;
                continue;
            }
            if (r.status === 'resolved') return r;
            if (r.status === 'blocked') lastInvalid = null;
        }
        if (lastInvalid) throw lastInvalid;
        return UNMATCHED;
    }
    if (t && typeof t === 'object') {
        for (const key of Object.keys(t)) {
            if (/^(?:0|[1-9]\d*)$/.test(key) && Number(key) < 0xffff_ffff) {
                throw invalidPackageConfigError(ctx, `numeric condition key "${key}" is not allowed`);
            }
        }
        const active = conditionSet(ctx);
        for (const [c, value] of Object.entries(t)) {
            if (!active.has(c)) continue;
            const r = resolveTargetOutcome(ctx, value, rep, mode);
            if (r.status !== 'unmatched') return r;
        }
        return UNMATCHED;
    }
    if (t === undefined) return UNMATCHED;
    throw invalidPackageTargetError(ctx, t);
}

function resolveTarget(
    ctx: ResolveCtx,
    t: unknown,
    rep?: string,
    mode: TargetMode = 'legacy',
): ResolvedPath | null {
    const outcome = resolveTargetOutcome(ctx, t, rep, mode);
    return outcome.status === 'resolved' ? outcome.value : null;
}

// Longest-prefix-first, matching Node's exports/imports pattern specificity rule.
function matchWildcard(ctx: ResolveCtx, entries: [string, unknown][], sub: string, mode: TargetMode): ResolvedPath | null {
    let best: { pre: string; suf: string; v: unknown; keyLength: number } | null = null;
    for (const [k, v] of entries) {
        if (!k.includes('*')) continue;
        const pre = k.slice(0, k.indexOf('*')), suf = k.slice(k.indexOf('*') + 1);
        if (k.lastIndexOf('*') !== k.indexOf('*') || sub.length < k.length) continue;
        if (sub.startsWith(pre) && sub.endsWith(suf) &&
            (!best || pre.length > best.pre.length || (pre.length === best.pre.length && k.length > best.keyLength))) {
            best = { pre, suf, v, keyLength: k.length };
        }
    }
    if (!best) return null;
    const rep = sub.slice(best.pre.length, best.suf.length ? -best.suf.length : undefined);
    return resolveTarget(ctx, best.v, rep, mode);
}

function exportsObjectKind(ctx: ResolveCtx, exports: Record<string, unknown>): 'subpath' | 'conditions' {
    let hasSubpath = false;
    let hasCondition = false;
    for (const key of Object.keys(exports)) {
        if (key.startsWith('.')) hasSubpath = true;
        else hasCondition = true;
    }
    if (hasSubpath && hasCondition) {
        throw invalidPackageConfigError(ctx, '"exports" cannot mix subpath and condition keys');
    }
    return hasSubpath ? 'subpath' : 'conditions';
}

function _resolveExports(ctx: ResolveCtx, sub: string): ResolvedPath | null {
    const { exports } = ctx.pkg;
    if (exports === undefined || exports === null) return null;
    if (typeof exports === 'object' && !Array.isArray(exports) && exportsObjectKind(ctx, exports) === 'subpath') {
        if (Object.prototype.hasOwnProperty.call(exports, sub) && !sub.includes('*') && !sub.endsWith('/')) {
            return resolveTarget(ctx, Reflect.get(exports, sub), undefined, 'exports');
        }
        return matchWildcard(ctx, Object.entries(exports), sub, 'exports');
    }
    return sub === '.' ? resolveTarget(ctx, exports, undefined, 'exports') : null;
}

/** Resolve a subpath import (package.json "imports" field, e.g. "#foo": "./path"). */
export function resolveImports(ctx: ResolveCtx, spec: string): ResolvedPath | null {
    if (!spec.startsWith('#') || spec === '#' || spec.endsWith('/')) {
        throw invalidModuleSpecifierError(spec);
    }
    const { imports } = ctx.pkg;
    if (!imports) return null;
    if (typeof imports !== 'object' || Array.isArray(imports)) {
        throw invalidPackageConfigError(ctx, '"imports" must be an object');
    }
    if (Object.prototype.hasOwnProperty.call(imports, spec) && !spec.includes('*')) {
        return resolveTarget(ctx, Reflect.get(imports, spec), undefined, 'imports');
    }
    return matchWildcard(ctx, Object.entries(imports), spec, 'imports');
}

export function resolveMain(ctx: ResolveCtx): ResolvedPath | null {
    if (ctx.pkg.exports !== undefined) return resolveExports(ctx, '.');
    if (ctx.operation !== ModuleOperation.Require && ctx.pkg.module) {
        const resolved = resolveTarget(ctx, ctx.pkg.module);
        if (resolved) return resolved;
    }
    if (ctx.pkg.main) {
        const resolved = resolveTarget(ctx, ctx.pkg.main);
        if (resolved) return resolved;
    }
    const fallbacks = ctx.operation === ModuleOperation.Require
        ? ['index.js', 'index.json', 'index.node', 'index.mjs', 'index.cjs', 'index.ts']
        : ['index.js', 'index.mjs', 'index.cjs', 'index.ts'];
    for (const f of fallbacks) {
        const p = joinPaths(ctx.pkgDir, f);
        if (fs.exists(p)) return { path: p };
    }
    return null;
}

/** Nested folder package.json (e.g. constants/package.json → main). */
function resolveNestedPackageDir(ctx: ResolveCtx, dir: string): ResolvedPath | null {
    try {
        if (!fs.stat(dir).isDirectory) return null;
    } catch {
        return null;
    }
    const nested = createCtx(dir, { operation: ctx.operation, conditions: ctx.conditions });
    return nested ? resolveMain(nested) : null;
}

function resolvedSubpath(path: string): ResolvedPath {
    return {
        path,
        fileKind: extname(path) ? undefined : 'source',
    };
}

export function resolveSubpath(ctx: ResolveCtx, sub: string): ResolvedPath | null {
    if (!sub || sub === '.' || sub === './') return resolveMain(ctx);
    const norm = sub.startsWith('./') ? sub : `./${sub}`;
    if (ctx.pkg.exports !== undefined) return resolveExports(ctx, norm);
    const base = packageLocalPath(ctx, norm);
    if (!base) return null;
    // Import package subpaths are exact. Keep the nested package.json exception,
    // but do not add source extensions or directory indexes here.
    if (ctx.operation !== ModuleOperation.Require) {
        if (isRegularFile(base)) return resolvedSubpath(base);
        // react-remove-scroll-bar/constants etc. — folder package, no exports field
        const nested = resolveNestedPackageDir(ctx, base);
        if (nested) return nested;
        return null;
    }
    try {
        const path = resolvePackagePath(base);
        return resolvedSubpath(path);
    } catch (error) {
        if (!isResolutionMiss(error)) throw error;
    }

    const main = resolveMain(ctx);
    if (!main) return null;
    const mainDir = dirname(main.path);
    if (mainDir === ctx.pkgDir) return null;
    try {
        const path = resolvePackagePath(joinPaths(mainDir, norm.slice(2)));
        return resolvedSubpath(path);
    } catch (error) {
        if (!isResolutionMiss(error)) throw error;
        return null;
    }
}
