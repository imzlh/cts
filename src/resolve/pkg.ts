import { effectiveConditions, ModuleOperation, type FileKind, type PackageJson } from '../types';
import { dirname, extname, joinPaths, normalizePath, isPathWithin, toPosixPath, safeParse, LRU, isValidNpmPackageName } from '../utils';
import { clearResolveCache, FILE_EXTENSIONS, isMissingFileError, PathKind, probeExtensions, resolveFile, statKind } from '../utils/io';
import { err, ErrorKind, isResolutionMiss, setErrorCode } from '../errors';

const fs = import.meta.use('fs');
const engine = import.meta.use('engine');

const pkgCache      = new LRU<string, { pkg: PackageJson | null; at: number }>(512);
const exportsCache = new LRU<string, ResolvedPath | null>(1024);

const PKG_TTL = 5 * 60 * 1000;
const PACKAGE_SUBPATH_EXTS = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json', '.node', '.wasm'];
const BUN_IMPORT_EXTS = ['.tsx', '.jsx', '.mts', '.ts', '.mjs', '.js', '.cts', '.cjs', '.json'];
const BUN_REQUIRE_EXTS = ['.tsx', '.ts', '.jsx', '.cts', '.cjs', '.js', '.mjs', '.mts', '.json', '.node'];
const BUN_PACKAGE_IMPORT_EXTS = ['.mjs', '.jsx', '.mts', '.js', '.cjs', '.tsx', '.ts', '.cts', '.json'];
const BUN_PACKAGE_REQUIRE_EXTS = ['.jsx', '.cjs', '.js', '.mjs', '.mts', '.tsx', '.ts', '.cts', '.json', '.node'];
const BUN_MAIN_EXTS = ['.js', '.cjs', '.cts', '.tsx', '.ts', '.jsx', '.json'];
const BUN_JS_FALLBACKS = ['.ts', '.tsx', '.mts'];
const DIRECTORY_REQUEST = /(?:^|[\\/])\.{0,2}$/;

export enum FileLookup { Default, BunEntry, BunImport, BunRequire }

export function fileLookup(bun: boolean | undefined, operation?: ModuleOperation): FileLookup {
    if (!bun) return FileLookup.Default;
    return operation === ModuleOperation.Require ? FileLookup.BunRequire : FileLookup.BunImport;
}

function invalidPackageConfig(packagePath: string, message: string): Error {
    return setErrorCode(err(ErrorKind.InvalidSpecifier,
        `Invalid package config ${packagePath}: ${message}`), 'ERR_INVALID_PACKAGE_CONFIG');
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
    // A miss is not stable: setup/install workflows can create package.json
    // after a directory has already been probed during the same resolver run.
    if (pkg) pkgCache.set(dir, { pkg, at: Date.now() });
    return pkg;
}

export function readPkgFresh(dir: string): PackageJson | null {
    const pkgPath = joinPaths(dir, 'package.json');
    try {
        return packageFromText(engine.decodeString(fs.readFile(pkgPath)), pkgPath);
    } catch (error) {
        if (isMissingFileError(error)) return null;
        throw error;
    }
}

export function clearPkgCache(): void {
    pkgCache.clear();
    exportsCache.clear();
    clearResolveCache(readDirectoryMain);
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

export function isSafeBinName(name: string): boolean {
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
    bun?: boolean;
    packageSource?: boolean;
    operation?: ModuleOperation;
    conditions?: readonly string[];
    resolvedConditions?: readonly string[];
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

export function createCtx(dir: string, opts: Omit<ResolveCtx, 'pkgDir' | 'pkg'> = {}): ResolveCtx | null {
    const pkg = readPkg(dir);
    return pkg ? { pkgDir: dir, pkg, ...opts } : null;
}

// Exports resolution — bounded cache

function packageConditions(ctx: ResolveCtx): readonly string[] {
    return ctx.resolvedConditions ?? effectiveConditions(ctx.conditions, { operation: ctx.operation }, ctx.bun);
}

function exportsKey(ctx: ResolveCtx, sub: string): string {
    const source = ctx.bun ? ctx.packageSource ? 'package' : 'bun' : '';
    return `${ctx.pkgDir}\0${sub}\0${ctx.operation ?? ModuleOperation.StaticImport}\0${source}\0${packageConditions(ctx).join('\0')}`;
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
    let path = normalizePath(joinPaths(ctx.pkgDir, pathTarget.slice(2)));
    if (ctx.bun && statKind(path) === PathKind.Missing) {
        path = bunSourceFallback(path, ctx.packageSource || path.includes('/node_modules/')) ?? path;
    }
    return { path, suffix };
}

function externalImportTarget(ctx: ResolveCtx, target: string): ResolvedPath {
    if (!target || target.startsWith('.') || target.startsWith('/') || target.includes('\\') ||
        /^[a-z][a-z0-9+.-]*:/i.test(target)) {
        throw invalidPackageTargetError(ctx, target);
    }
    return { path: target, externalSpecifier: true };
}

function isRegularFile(path: string): boolean {
    try {
        return fs.stat(path).isFile;
    } catch (error) {
        if (!isMissingFileError(error)) throw error;
        return false;
    }
}

function readDirectoryMain(base: string): string | null {
    const pkg = readPkg(base);
    if (typeof pkg?.main === 'string' && pkg.main) {
        return packageLocalPath({ pkgDir: base, pkg }, pkg.main);
    }
    return null;
}

export function resolvePackagePath(base: string, exts: readonly string[] = PACKAGE_SUBPATH_EXTS): string {
    return resolveFile(base, exts, readDirectoryMain);
}

function bunSourceFallback(path: string, inPackage: boolean): string | null {
    const extension = extname(path);
    if (extension === '.js' || extension === '.jsx') {
        return probeExtensions(path.slice(0, -extension.length), BUN_JS_FALLBACKS);
    }
    if (inPackage || (extension !== '.mjs' && extension !== '.cjs')) return null;
    const alternate = path.slice(0, -4) + (extension === '.mjs' ? '.mts' : '.cts');
    return statKind(alternate) === PathKind.File ? alternate : null;
}

function bunExtensions(lookup: FileLookup, inPackage: boolean): readonly string[] {
    if (lookup === FileLookup.BunRequire) return inPackage ? BUN_PACKAGE_REQUIRE_EXTS : BUN_REQUIRE_EXTS;
    return inPackage ? BUN_PACKAGE_IMPORT_EXTS : BUN_IMPORT_EXTS;
}

function bunDirectoryEntry(
    base: string, pkg: PackageJson | null, lookup: FileLookup, inPackage: boolean,
): string | null {
    const extensions = bunExtensions(lookup, inPackage);
    const index = joinPaths(base, 'index');
    if (pkg) {
        const entry = lookup === FileLookup.BunEntry;
        for (const key of entry ? ['module', 'main'] as const : ['main', 'module'] as const) {
            const field = pkg[key];
            if (typeof field !== 'string' || !field) continue;
            const target = packageLocalPath({ pkgDir: base, pkg }, field);
            if (!target) continue;
            const order = key === 'main' ? BUN_MAIN_EXTS : extensions;
            const path = probeBunPath(target, order, inPackage, DIRECTORY_REQUEST.test(field));
            if (!path) continue;
            if (!entry && key === 'module' && !pkg.main) return probeExtensions(index, BUN_MAIN_EXTS) ?? path;
            return path;
        }
    }
    return probeExtensions(index, extensions);
}

function probeBunPath(
    path: string, lookup: FileLookup | readonly string[], inPackage: boolean, directory: boolean,
): string | null {
    const kind = statKind(path);
    const extensions = typeof lookup === 'number' ? bunExtensions(lookup, inPackage) : lookup;
    if (!directory) {
        if (kind === PathKind.File) return path;
        const source = probeExtensions(path, extensions) ?? bunSourceFallback(path, inPackage);
        if (source) return source;
    }
    if (kind !== PathKind.Directory) return null;
    return typeof lookup === 'number' ? bunDirectoryEntry(path, readPkg(path), lookup, inPackage)
        : probeExtensions(joinPaths(path, 'index'), extensions);
}

export function resolveLocalFilePath(raw: string, lookup: FileLookup, packageSource = false): string {
    const path = normalizePath(raw);
    const inPackage = packageSource || path.includes('/node_modules/');
    if (lookup !== FileLookup.Default) {
        const found = probeBunPath(path, lookup, inPackage, DIRECTORY_REQUEST.test(raw));
        if (found) return found;
        throw err(ErrorKind.FileNotFound, 'Cannot resolve: ' + path);
    }
    let resolutionError: unknown;
    try {
        return resolvePackagePath(path, FILE_EXTENSIONS);
    } catch (error) {
        if (!isResolutionMiss(error)) throw error;
        resolutionError = error;
    }

    const extension = extname(path);
    let fallbacks: string[];
    if (extension === '.js' || extension === '.jsx') fallbacks = ['.ts', '.tsx'];
    else if (!inPackage && extension === '.mjs') fallbacks = ['.mts'];
    else if (!inPackage && extension === '.cjs') fallbacks = ['.cts'];
    else throw resolutionError;
    try {
        const stat = fs.stat(path);
        if (stat.isFile || stat.isDirectory) throw resolutionError;
    } catch (error) {
        if (error === resolutionError || !isMissingFileError(error)) throw error;
    }
    for (const fallback of fallbacks) {
        try {
            return resolvePackagePath(path.slice(0, -extension.length) + fallback, FILE_EXTENSIONS);
        } catch (error) {
            if (!isResolutionMiss(error)) throw error;
        }
    }
    throw resolutionError;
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
        const active = packageConditions(ctx);
        for (const [c, value] of Object.entries(t)) {
            if (!active.includes(c)) continue;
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
    let best: { key: string; prefixLength: number; value: unknown } | null = null;
    for (const [key, value] of entries) {
        const wildcard = key.indexOf('*');
        if (wildcard === -1 || sub.length < key.length || key.indexOf('*', wildcard + 1) !== -1) continue;
        if (best && (wildcard < best.prefixLength ||
            (wildcard === best.prefixLength && key.length <= best.key.length))) continue;
        if (sub.startsWith(key.slice(0, wildcard)) && sub.endsWith(key.slice(wildcard + 1))) {
            best = { key, prefixLength: wildcard, value };
        }
    }
    if (!best) return null;
    const suffixLength = best.key.length - best.prefixLength - 1;
    const rep = sub.slice(best.prefixLength, sub.length - suffixLength);
    return resolveTarget(ctx, best.value, rep, mode);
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
    if (ctx.bun) {
        const path = bunDirectoryEntry(ctx.pkgDir, ctx.pkg, fileLookup(true, ctx.operation),
            ctx.packageSource || ctx.pkgDir.includes('/node_modules/'));
        return path ? resolvedSubpath(path) : null;
    }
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
        if (isRegularFile(p)) return { path: p };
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
    const nested = createCtx(dir, { operation: ctx.operation, resolvedConditions: packageConditions(ctx) });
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
    if (ctx.bun) {
        const lookup = fileLookup(true, ctx.operation);
        const inPackage = ctx.packageSource || base.includes('/node_modules/');
        const path = probeBunPath(base, lookup, inPackage, DIRECTORY_REQUEST.test(sub));
        return path ? resolvedSubpath(path) : null;
    }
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
