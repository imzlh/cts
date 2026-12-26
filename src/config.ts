import type { RuntimeConfig, ConfigOptions } from './types';
import { dirname, joinPaths, normalizePath, resolvePath, toFileUrl, toPosixPath, readText, writeText, ensureDir, stripJsonc, safeParse, parseArgs, log, isWindows, getMemoryTier, isRelative, isAbsolute, isRecord, type MemoryTier } from './utils';
import { URL } from './utils/url';
import { err, ErrorKind } from './errors';
import { readEnv } from './utils/env';

const os = import.meta.use('os');
const fs = import.meta.use('fs');
const engine = import.meta.use('engine');

const DEFAULTS = {
    enableHttp:  true,
    enableJsr:   true,
    enableNode:  true,
    silent:      false,
    jsrCacheTTL: 7 * 24 * 60 * 60 * 1000,
    // Large registry tarballs (multi-MB) often need >30s on slow links.
    requestTimeout: 120000,
    enableCache: true,
    cachedOnly: false,
    enableOxc: true,
    enableInlineSourceMap: false,
    ignoreScripts: false,
    nodeModulesMode: 'normal',
    polyfill:    '',
    cacheDir:    '',
} as const;


const TIER_MEM_LIMIT: Record<MemoryTier, number> = {
    low:    32 * 1024 * 1024,  // 32 MB
    normal: 256 * 1024 * 1024, // 256 MB
    high:   0,                 // unlimited
};

const TIER_STACK_SIZE: Record<MemoryTier, number> = {
    low:     2 * 1024 * 1024,  // 2 MB
    // Windows stack usage is higher than linux, expand to avoid panic
    normal: (isWindows ? 12 : 4) * 1024 * 1024,
    high:   (isWindows ? 12 : 6) * 1024 * 1024,
};

export function parseSize(s: string | undefined): number | undefined {
    if (!s) return undefined;
    const m = s.match(/^(\d+(?:\.\d+)?)\s*([KMGT]B?|B)?$/i);
    if (!m) throw err(ErrorKind.InvalidSpecifier, `Invalid size "${s}" — use e.g. 256MB, 1GB, 4MB`);
    const value = m[1];
    if (value === undefined) throw err(ErrorKind.InvalidSpecifier, `Invalid size "${s}" — use e.g. 256MB, 1GB, 4MB`);
    const units: Record<string, number> = {
        B: 1,
        K: 1024, KB: 1024,
        M: 1024**2, MB: 1024**2,
        G: 1024**3, GB: 1024**3,
        T: 1024**4, TB: 1024**4,
    };
    return Math.floor(parseFloat(value) * (units[(m[2] || 'B').toUpperCase()] ?? 1));
}

function resolveImportMapTarget(target: string, baseDir?: string): string {
    if (!baseDir || !isRelative(target)) return target;
    const suffixStart = target.search(/[?#]/);
    const path = suffixStart === -1 ? target : target.slice(0, suffixStart);
    const suffix = suffixStart === -1 ? '' : target.slice(suffixStart);
    const keepTrailingSlash = path.endsWith('/') || path.endsWith('\\');
    let resolved = normalizePath(joinPaths(baseDir, toPosixPath(path)));
    if (keepTrailingSlash && !resolved.endsWith('/')) resolved += '/';
    return resolved + suffix;
}

/** tsconfig `baseUrl` may already be absolute (`/opt/src`, `C:/proj/src`). */
function resolveConfigDirOption(dir: string, value: string): string {
    const p = toPosixPath(value);
    return isAbsolute(p) ? normalizePath(p) : joinPaths(dir, p);
}

/** Filter import map entries: keep only string-valued, non-# entries. */
function filterImports(raw: unknown, baseDir?: string): Record<string, string> {
    if (!raw || typeof raw !== 'object') return {};
    return Object.fromEntries(
        Object.entries(raw)
            .filter(([key, value]) => !key.startsWith('#') && typeof value === 'string')
            .map(([key, value]) => [key, resolveImportMapTarget(value as string, baseDir)]),
    );
}

function filterImportMapScopes(raw: unknown, baseDir: string): Record<string, Record<string, string>> {
    if (!raw || typeof raw !== 'object') return {};
    const entries: Array<[string, Record<string, string>]> = [];
    for (const [scope, mappings] of Object.entries(raw)) {
        const filtered = filterImports(mappings, baseDir);
        if (Object.keys(filtered).length === 0) continue;
        const baseURL = toFileUrl(baseDir.endsWith('/') ? baseDir : `${baseDir}/`);
        const suffixStart = scope.search(/[?#]/);
        const scopePath = suffixStart === -1 ? scope : scope.slice(0, suffixStart);
        const suffix = suffixStart === -1 ? '' : scope.slice(suffixStart);
        const scopeRef = isRelative(scope) ? new URL(toPosixPath(scopePath), baseURL).href + suffix : scope;
        entries.push([scopeRef, filtered]);
    }
    return Object.fromEntries(entries);
}

function mergeImportMapScopes(
    current: Record<string, Record<string, string>> | undefined,
    next: Record<string, Record<string, string>>,
): Record<string, Record<string, string>> | undefined {
    if (Object.keys(next).length === 0) return current;
    const entries = new Map<string, Record<string, string>>();
    for (const [scope, mappings] of Object.entries(current ?? {})) entries.set(scope, mappings);
    for (const [scope, mappings] of Object.entries(next)) {
        const previous = entries.get(scope);
        entries.set(scope, Object.fromEntries([
            ...Object.entries(previous ?? {}),
            ...Object.entries(mappings),
        ]));
    }
    return Object.fromEntries(entries);
}

/**
 * Load a standalone import-map file (`{ imports, scopes }`), resolving
 * relative targets and scopes against the map's own directory. Returns
 * undefined when the file is missing, unparseable, or has an invalid root.
 */
export function importMapFromFile(mapPath: string): {
    importMap?: Record<string, string>;
    importMapScopes?: Record<string, Record<string, string>>;
} | undefined {
    let parsed: ConfigJson | null;
    try {
        parsed = safeParse(stripJsonc(engine.decodeString(fs.readFile(mapPath))));
    } catch {
        return undefined;
    }
    if (!isRecord(parsed)) return undefined;
    // A relative --import-map path is relative to the invocation cwd. Making
    // the map absolute also keeps its relative targets from becoming bare
    // package specifiers (for example `maps/x.ts`).
    const base = dirname(resolvePath(mapPath));
    const out: { importMap?: Record<string, string>; importMapScopes?: Record<string, Record<string, string>> } = {};
    if (parsed.imports) out.importMap = filterImports(parsed.imports, base);
    const scopes = filterImportMapScopes(parsed.scopes, base);
    if (Object.keys(scopes).length > 0) out.importMapScopes = scopes;
    return out;
}

interface ConfigJson {
    extends?: unknown;
    compilerOptions?: {
        paths?: unknown;
        baseUrl?: unknown;
        jsx?: unknown;
        jsxImportSource?: unknown;
        jsxFactory?: unknown;
        jsxFragmentFactory?: unknown;
    };
    imports?: unknown;
    scopes?: unknown;
    importMap?: unknown;
    cts?: {
        nodeModulesMode?: unknown;
    };
}

function applyJsxCompilerOptions(cfg: Partial<ConfigOptions>, options: ConfigJson['compilerOptions']): void {
    if (options?.jsx === 'react' || options?.jsx === 'react-jsx' || options?.jsx === 'react-jsxdev') cfg.jsx = options.jsx;
    if (typeof options?.jsxImportSource === 'string') cfg.jsxImportSource = options.jsxImportSource;
    if (typeof options?.jsxFactory === 'string') cfg.jsxPragma = options.jsxFactory;
    if (typeof options?.jsxFragmentFactory === 'string') cfg.jsxFragmentPragma = options.jsxFragmentFactory;
}

function filterPathAliases(raw: unknown, resolveTarget?: (target: string) => string | undefined): Record<string, string[]> | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const entries: Array<[string, string[]]> = [];
    for (const [key, value] of Object.entries(raw)) {
        if (!Array.isArray(value)) continue;
        const targets: string[] = [];
        for (const item of value) {
            if (typeof item !== 'string') continue;
            const target = resolveTarget ? resolveTarget(item) : item;
            if (target !== undefined) targets.push(target);
        }
        if (targets.length > 0) {
            entries.push([key, targets]);
        }
    }
    return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function envConfig(): Partial<ConfigOptions> {
    const c: Partial<ConfigOptions> = {};
    const bool = (v: string | undefined) => v !== undefined ? v === 'true' : undefined;
    const E = 'CTS_';
    const v = (k: string) => readEnv(E + k);
    const cacheDir = v('CACHE_DIR'); if (cacheDir) c.cacheDir = cacheDir;
    const lockDir = v('LOCK_DIR'); if (lockDir) c.lockDir = lockDir;
    const dc  = bool(v('DISABLE_CACHE')); if (dc  !== undefined) c.enableCache = !dc;
    // OXC env vars
    const no  = bool(v('NO_OXC'));         if (no === true) c.enableOxc = false;
    const oxc = bool(v('ENABLE_OXC'));     if (oxc !== undefined) c.enableOxc = oxc;
    const http = bool(v('ENABLE_HTTP')); if (http !== undefined) c.enableHttp = http;
    const jsr  = bool(v('ENABLE_JSR'));  if (jsr  !== undefined) c.enableJsr  = jsr;
    const node = bool(v('ENABLE_NODE')); if (node !== undefined) c.enableNode = node;
    const ismap = bool(v('ENABLE_INLINE_SOURCEMAP')); if (ismap !== undefined) c.enableInlineSourceMap = ismap;
    const sil  = bool(v('SILENT'));      if (sil  !== undefined) c.silent = sil;
    const ml = v('MEMORY_LIMIT');   if (ml) c.memoryLimit  = parseSize(ml);
    const ms = v('MAX_STACK_SIZE'); if (ms) c.maxStackSize = parseSize(ms);
    const ttl = v('JSR_CACHE_TTL'); if (ttl) c.jsrCacheTTL = +ttl * 24 * 60 * 60 * 1000;
    const rt = v('REQUEST_TIMEOUT'); if (rt) c.requestTimeout = +rt;
    const jsxP = v('JSX_PRAGMA'); if (jsxP) c.jsxPragma = jsxP;
    const jsxF = v('JSX_FRAGMENT_PRAGMA'); if (jsxF) c.jsxFragmentPragma = jsxF;
    return c;
}

function defaultCacheDir(): string {
    let home: string | null = getHomeDir();
    if (!home) home = readEnv(isWindows ? 'USERPROFILE' : 'HOME') ?? '/root';
    return joinPaths(toPosixPath(home), '.cts');
}

function getHomeDir(): string | null {
    try {
        return os.homeDir;
    } catch {
        return null;
    }
}

function statOrNull(path: string): CModuleFS.Stats | null {
    try {
        return fs.stat(path);
    } catch {
        return null;
    }
}

function unlinkQuietly(path: string): void {
    try {
        fs.unlink(path);
    } catch {
        // Ignore best-effort cache cleanup failures.
    }
}

function rmdirQuietly(path: string): void {
    try {
        fs.rmdir(path);
    } catch {
        // Ignore best-effort cache cleanup failures.
    }
}

function readTextOrEmpty(path: string): string {
    try {
        return readText(path);
    } catch {
        return '';
    }
}

function isJscArtifact(path: string): boolean {
    return path.endsWith('.jsc') || path.endsWith('.jsc.mt');
}

function clearJscSync(dir: string): void {
    try {
        for (const e of fs.readdir(dir)) {
            const p = joinPaths(dir, e);
            const stat = statOrNull(p);
            if (!stat) continue;
            if (stat.isDirectory) {
                clearJscSync(p);
            } else if (isJscArtifact(p)) {
                unlinkQuietly(p);
            }
        }
    } catch {}
}

function rmrf(dir: string): void {
    try {
        for (const e of fs.readdir(dir)) {
            const p = joinPaths(dir, e);
            const stat = statOrNull(p);
            if (!stat) continue;
            if (stat.isDirectory) {
                rmrf(p);
            } else {
                unlinkQuietly(p);
            }
        }
        rmdirQuietly(dir);
    } catch {}
}

function verifyCacheDir(dir: string): void {
    if (!fs.exists(dir)) {
        ensureDir(dir);
        writeText(joinPaths(dir, 'version'), engine.versions.quickjs);
        return;
    }
    const vf = joinPaths(dir, 'version');
    const stored = readTextOrEmpty(vf);
    if (stored !== engine.versions.quickjs) {
        log.debug('config', 'cache version mismatch, clearing .jsc + local/');
        clearJscSync(dir);
        rmrf(joinPaths(dir, 'local'));
        writeText(vf, engine.versions.quickjs);
    }
}

// CLI template — all flags declared here

const CLI_TPL = {
    'cache-dir':      'string',
    'polyfill':       'string',
    'lock-dir':       'string',
    'memory-limit':   'string',
    'max-stack-size': 'string',
    'jsr-cache-ttl':  'number',
    'eval':           'string',
    'e':              'string',
    'silent':         'boolean',
    'no-http':        'boolean',
    'no-jsr':         'boolean',
    'no-node':        'boolean',
    'disable-cache':  'boolean',
    'cached-only':    'boolean',
    'no-oxc':         'boolean',
    'precache':       'boolean',
    'no-lock':        'boolean',
    'frozen':         'boolean',
    'ignore-scripts': 'boolean',
    'npm-mode': 'string',
    'help':           'boolean',
    'h':              'boolean',
    'version':        'boolean',
    'v':              'boolean',
    'jsx-pragma':     'string',
    'jsx-fragment-pragma': 'string',
} satisfies Record<string, 'string'|'boolean'|'number'>;

export function createConfig(userConfig: Partial<ConfigOptions> = {}, argv: string[] = []): RuntimeConfig {
    // Embedders already own argument parsing. Only the standalone CTS entry
    // passes argv; a library runtime must never reinterpret its host's args.
    const cli = parseArgs(argv, CLI_TPL);
    const cfg = { ...DEFAULTS, ...envConfig(), ...userConfig } as RuntimeConfig;
    if (cfg.bun && !cfg.conditions?.includes('bun')) cfg.conditions = ['bun', ...cfg.conditions ?? []];

    if (cli['cache-dir'])     cfg.cacheDir     = cli['cache-dir'];
    if (cli['polyfill'])      cfg.polyfill      = cli['polyfill'];
    if (cli['eval'] || cli['e']) cfg.eval        = cli['eval'] || cli['e'];
    if (cli['lock-dir'])      cfg.lockDir       = cli['lock-dir'];
    if (cli['disable-cache']) cfg.enableCache  = false;
    if (cli['cached-only'])   cfg.cachedOnly   = true;
    if (cli['no-oxc']) cfg.enableOxc = false;
    if (cli['silent'])        cfg.silent        = true;
    if (cli['no-http'])       cfg.enableHttp    = false;
    if (cli['no-jsr'])        cfg.enableJsr     = false;
    if (cli['no-node'])       cfg.enableNode    = false;
    if (cli['no-lock'])       cfg.disableLock    = true;
    if (cli['frozen'])        cfg.frozen        = true;
    if (cli['ignore-scripts']) cfg.ignoreScripts = true;
    if (cli['npm-mode']) {
        const m = cli['npm-mode'];
        if (m === 'normal' || m === 'soft' || m === 'hard') cfg.nodeModulesMode = m;
        else log.warn('config', () => `invalid --npm-mode "${m}", ignoring`);
    }
    if (cli['memory-limit'] !== undefined)
        cfg.memoryLimit = parseSize(cli['memory-limit'] || readEnv('CTS_MEMORY_LIMIT') || '1GB');
    if (cli['max-stack-size'] !== undefined)
        cfg.maxStackSize = parseSize(cli['max-stack-size'] || readEnv('CTS_MAX_STACK_SIZE') || '0');
    if (cli['jsr-cache-ttl'] !== undefined)
        cfg.jsrCacheTTL = cli['jsr-cache-ttl'] * 24 * 60 * 60 * 1000;
    if (cli['jsx-pragma']) cfg.jsxPragma = cli['jsx-pragma'];
    if (cli['jsx-fragment-pragma']) cfg.jsxFragmentPragma = cli['jsx-fragment-pragma'];

    cfg._ = cli._; cfg._args = cli._args; cfg._offset = cli._offset;

    if (!cfg.cacheDir) cfg.cacheDir = defaultCacheDir();
    // Freeze cache ownership at runtime construction. Relative cache paths must
    // not drift if a worker or embedder changes cwd after setup/resolution.
    cfg.cacheDir = resolvePath(toPosixPath(cfg.cacheDir));
    cfg.npmConfigDir = resolvePath(toPosixPath(cfg.npmConfigDir ?? '.'));
    verifyCacheDir(cfg.cacheDir);

    // Apply tier defaults unless explicitly overridden by CLI or env.
    const tier = getMemoryTier();
    if (cfg.memoryLimit === undefined) cfg.memoryLimit = TIER_MEM_LIMIT[tier];
    if (cfg.maxStackSize === undefined) cfg.maxStackSize = TIER_STACK_SIZE[tier];
    engine.setMemoryLimit(cfg.memoryLimit);
    engine.setMaxStackSize(cfg.maxStackSize);
    cfg._cli = cli;  // keep raw CLI args for unknown flag warning
    return cfg;
}

export const PACKAGE_MANIFESTS = ['package.json'] as const;
const PROJECT_MANIFESTS = ['deno.json', 'deno.jsonc', ...PACKAGE_MANIFESTS];

export function findProjectRoot(start: string, manifests: readonly string[] = PROJECT_MANIFESTS): string | undefined {
    let directory = resolvePath(toPosixPath(start));
    for (;;) {
        for (const name of manifests) {
            if (fs.exists(joinPaths(directory, name))) return directory;
        }
        const parent = dirname(directory);
        if (parent === directory) return undefined;
        directory = parent;
    }
}

function readConfigJson(path: string, required = false, trailingCommas = false): ConfigJson | null {
    let source: string;
    try { source = engine.decodeString(fs.readFile(path)); }
    catch (error) {
        if (!required) return null;
        throw new Error(`Failed to read config file "${path}": ${error instanceof Error ? error.message : error}`);
    }
    let value: unknown;
    try { value = safeParse(stripJsonc(source, trailingCommas)); }
    catch (error) {
        if (!required) return null;
        throw new Error(`Failed to parse config file "${path}": ${error instanceof Error ? error.message : error}`);
    }
    if (isRecord(value)) return value;
    if (required) throw new Error(`Config file "${path}" must contain a JSON object`);
    return null;
}

export function tsconfigIn(directory: string): string | undefined {
    for (const name of ['tsconfig.json', 'jsconfig.json']) {
        const path = joinPaths(directory, name);
        if (fs.exists(path)) return path;
    }
    return undefined;
}

export function loadTsconfig(path: string, required = false): Partial<ConfigOptions> {
    const cfg: Partial<ConfigOptions> = {};
    const seen = new Set<string>();
    const chain: Array<{ dir: string; options: NonNullable<ConfigJson['compilerOptions']> }> = [];
    let current = resolvePath(path);
    for (;;) {
        if (seen.size >= 64 || seen.has(current)) return cfg;
        const config = readConfigJson(current, required && seen.size === 0, true);
        if (!config) break;
        seen.add(current);
        const dir = dirname(current);
        if (isRecord(config.compilerOptions)) chain.push({ dir, options: config.compilerOptions });
        if (typeof config.extends !== 'string' || !config.extends) break;
        current = normalizePath(resolveConfigDirOption(dir, config.extends));
    }

    const configDir = '${configDir}';
    const paths = chain.find(({ options }) => isRecord(options.paths));
    for (const { dir, options } of chain.reverse()) {
        if (typeof options.jsx === 'string') options.jsx = options.jsx.toLowerCase();
        applyJsxCompilerOptions(cfg, options);
        if (typeof options.baseUrl === 'string') {
            const base = options.baseUrl.startsWith(configDir) ? '.' + options.baseUrl.slice(configDir.length) : options.baseUrl;
            cfg.baseUrl = normalizePath(resolveConfigDirOption(dir, base));
        }
    }
    if (!paths) return cfg;
    cfg.pathAliases = filterPathAliases(paths.options.paths, target => {
        if (target.indexOf('*') !== target.lastIndexOf('*')) return undefined;
        if (target.startsWith(configDir)) return paths.dir + target.slice(configDir.length);
        if (isAbsolute(target)) return target;
        if (!isRelative(target) && typeof paths.options.baseUrl !== 'string') return undefined;
        return cfg.baseUrl ? target : joinPaths(paths.dir, target);
    });
    return cfg;
}

function applyCompilerOptions(cfg: Partial<ConfigOptions>, config: ConfigJson, base: string): void {
    applyJsxCompilerOptions(cfg, config.compilerOptions);
    const paths = filterPathAliases(config.compilerOptions?.paths);
    if (paths) cfg.pathAliases = { ...cfg.pathAliases, ...paths };
    if (typeof config.compilerOptions?.baseUrl === 'string') {
        cfg.baseUrl = resolveConfigDirOption(base, config.compilerOptions.baseUrl);
    } else if (paths && cfg.baseUrl === undefined) {
        cfg.baseUrl = normalizePath(toPosixPath(base));
    }
}

function applyProjectConfig(cfg: Partial<ConfigOptions>, config: ConfigJson, base: string): void {
    applyCompilerOptions(cfg, config, base);
    if (config.imports) cfg.importMap = { ...cfg.importMap, ...filterImports(config.imports, base) };
    cfg.importMapScopes = mergeImportMapScopes(cfg.importMapScopes, filterImportMapScopes(config.scopes, base));
    if (typeof config.importMap === 'string') {
        const path = isAbsolute(config.importMap) ? config.importMap : joinPaths(base, config.importMap);
        const fromFile = importMapFromFile(path);
        if (fromFile?.importMap) cfg.importMap = { ...cfg.importMap, ...fromFile.importMap };
        if (fromFile?.importMapScopes) cfg.importMapScopes = mergeImportMapScopes(cfg.importMapScopes, fromFile.importMapScopes);
    }
}

export function loadConfigFile(
    dir: string,
    explicitPath?: string,
    options: { deno?: boolean; tsconfigPath?: string; tsconfigDir?: string } = {},
): Partial<ConfigOptions> {
    const cfg: Partial<ConfigOptions> = {};
    const projectPath = explicitPath && resolvePath(toPosixPath(explicitPath));
    let directory = projectPath ? dirname(projectPath) : dir;
    let tsconfig = options.tsconfigPath ?? (options.tsconfigDir && tsconfigIn(options.tsconfigDir));
    let deno = projectPath;
    let pkg: string | undefined;
    for (;;) {
        if (!tsconfig && !options.tsconfigDir) {
            if (options.deno === false) tsconfig = tsconfigIn(directory);
            else if (fs.exists(joinPaths(directory, 'tsconfig.json'))) tsconfig = joinPaths(directory, 'tsconfig.json');
        }
        if (options.deno !== false && !deno) {
            for (const name of ['deno.json', 'deno.jsonc']) {
                const candidate = joinPaths(directory, name);
                if (fs.exists(candidate)) { deno = candidate; break; }
            }
        }
        if (!pkg && fs.exists(joinPaths(directory, 'package.json'))) pkg = joinPaths(directory, 'package.json');
        if ((tsconfig || options.tsconfigDir) && (options.deno === false || deno) && pkg) break;
        const parent = dirname(directory);
        if (parent === directory) break;
        directory = parent;
    }
    if (tsconfig && options.deno === false) {
        Object.assign(cfg, loadTsconfig(tsconfig, !!options.tsconfigPath));
    } else if (tsconfig) {
        const config = readConfigJson(tsconfig, !!options.tsconfigPath);
        if (config) applyCompilerOptions(cfg, config, dirname(tsconfig));
    }
    if (tsconfig) log.debug('config', () => `tsconfig: ${tsconfig}`);
    if (pkg) {
        const manifest = readConfigJson(pkg);
        if (manifest?.imports) cfg.importMap = filterImports(manifest.imports, dirname(pkg));
        const mode = manifest?.cts?.nodeModulesMode;
        if (mode === 'normal' || mode === 'soft' || mode === 'hard') cfg.nodeModulesMode = mode;
    }
    if (deno) {
        const config = readConfigJson(deno, !!projectPath);
        if (config) applyProjectConfig(cfg, config, dirname(deno));
        log.debug('config', () => `project config: ${deno}`);
    }

    return cfg;
}

export { CLI_TPL };
