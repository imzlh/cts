export type FileKind     = 'source' | 'json' | 'wasm' | 'binary' | 'text';
export type LifecycleScriptName = 'install' | 'postinstall';

export enum ModuleOperation {
    StaticImport = 0,
    DynamicImport = 1,
    Require = 2,
}

export const MODULE_CONDITIONS_ATTRIBUTE = '__ctsConditions';

interface ImportRequestBase {
    readonly operation: ModuleOperation;
    readonly sourceOccurrence?: number | null;
    readonly attributes?: Readonly<Record<string, string>>;
    readonly attributesKnown?: boolean;
    readonly specifierStart?: number;
    readonly specifierEnd?: number;
}

export interface StaticImportRequest extends ImportRequestBase {
    readonly specifier: string;
    readonly runtimeUnknown?: false;
}

export interface UnknownRuntimeImportRequest extends ImportRequestBase {
    readonly specifier: null;
    readonly runtimeUnknown: true;
}

export type ImportRequest = StaticImportRequest | UnknownRuntimeImportRequest;

export type SourceImportRequest = StaticImportRequest & {
    readonly specifierStart: number;
    readonly specifierEnd: number;
};

export type SourceUnknownRuntimeImportRequest = UnknownRuntimeImportRequest & {
    readonly specifierStart: number;
    readonly specifierEnd: number;
};

export type SourceRequest = SourceImportRequest | SourceUnknownRuntimeImportRequest;

export interface ResolvedImportEdgeQuery {
    readonly parentSpecPath: string;
    readonly specifier: string;
    readonly operation: ModuleOperation;
    readonly conditions: readonly string[];
    readonly attributes: Readonly<Record<string, string>>;
    readonly policyVersion: number;
}

export interface ResolvedImportEdgeKey extends ResolvedImportEdgeQuery {
    readonly occurrence: number;
}

export interface ResolvedImportEdge extends ResolvedImportEdgeKey {
    readonly childSpecPath: string;
    readonly specifierStart?: number;
    readonly specifierEnd?: number;
}

export function requestOperation(options?: Record<string, unknown>): ModuleOperation {
    return options?.operation === ModuleOperation.Require ? ModuleOperation.Require
        : options?.operation === ModuleOperation.DynamicImport ? ModuleOperation.DynamicImport
        : ModuleOperation.StaticImport;
}

export function effectiveConditions(
    configured: readonly string[] = [],
    attr?: Record<string, unknown>,
    bun = false,
): readonly string[] {
    const conditions = new Set(configured);
    const requested = attr?.[MODULE_CONDITIONS_ATTRIBUTE];
    if (Array.isArray(requested)) {
        for (const condition of requested) {
            if (typeof condition === 'string') conditions.add(condition);
        }
    }
    conditions.add(requestOperation(attr) === ModuleOperation.Require ? 'require' : 'import');
    conditions.add('node');
    conditions.add('node-addons');
    if (!bun) conditions.add('module-sync');
    conditions.add('default');
    if (attr?.bunConditions === true) conditions.add('bun');
    return Object.freeze([...conditions].sort());
}

export function freezeImportRequest(request: ImportRequest): ImportRequest {
    const runtimeUnknown = request.runtimeUnknown === true && request.specifier === null;
    if ((request.runtimeUnknown === true ? request.specifier !== null : typeof request.specifier !== 'string') ||
        (request.operation !== ModuleOperation.StaticImport &&
         request.operation !== ModuleOperation.DynamicImport &&
         request.operation !== ModuleOperation.Require) ||
        (request.sourceOccurrence !== undefined && request.sourceOccurrence !== null &&
            (!Number.isSafeInteger(request.sourceOccurrence) || request.sourceOccurrence < 0)) ||
        (request.attributesKnown !== undefined && typeof request.attributesKnown !== 'boolean')) {
        throw new TypeError('Invalid import request');
    }
    if (runtimeUnknown && request.specifierStart === undefined) {
        throw new TypeError('Unknown runtime import request requires a source range');
    }
    const hasStart = request.specifierStart !== undefined;
    const hasEnd = request.specifierEnd !== undefined;
    if (hasStart !== hasEnd || (hasStart && (!Number.isSafeInteger(request.specifierStart) ||
        !Number.isSafeInteger(request.specifierEnd) || request.specifierStart! < 0 ||
        request.specifierEnd! <= request.specifierStart!))) {
        throw new TypeError('Invalid import request source range');
    }
    const attributes = request.attributes;
    if (attributes === undefined && request.attributesKnown === undefined) {
        return Object.freeze({ ...request });
    }
    if (attributes !== undefined && (typeof attributes !== 'object' || attributes === null || Array.isArray(attributes))) {
        throw new TypeError('Invalid import attributes');
    }
    const frozenAttributes: Record<string, string> = Object.create(null);
    if (attributes !== undefined) {
        for (const key of Object.keys(attributes).sort()) {
            const value = attributes[key];
            if (typeof value !== 'string') throw new TypeError(`Invalid import attribute value for "${key}"`);
            frozenAttributes[key] = value;
        }
    }
    if (request.attributesKnown === false && Object.keys(frozenAttributes).length !== 0) {
        throw new TypeError('Unknown import attributes cannot contain partial values');
    }
    return Object.freeze({
        ...request,
        attributes: Object.freeze(frozenAttributes),
    });
}

// normal: flat store only; soft: dir symlinks/junctions; hard: hardlink (copy cross-volume).
export type NodeModulesMode = 'normal' | 'soft' | 'hard';

export enum NpmInstallPolicy {
    Auto = 0,
    Disable = 1,
    Fallback = 2,
    Force = 3,
}

export interface ModuleInfo {
    specPath:  string;
    localPath: string;
    fileKind:  FileKind;
    /** QuickJS-facing runtime identity when a request needs a non-canonical module view. */
    moduleId?: string;
    /** Explicit language when localPath has no useful extension (pack entry --ext). */
    lang?: string;
}

export function moduleRef(info: Pick<ModuleInfo, 'specPath' | 'moduleId'>): string {
    return info.moduleId ?? info.specPath;
}

/** File aliases share a cycle guard; explicit import views keep their own identity. */
export function moduleEvaluationKey(info: Pick<ModuleInfo, 'localPath' | 'moduleId'>): string {
    return info.moduleId ?? info.localPath;
}

/** Collision-free runtime identity for alternate text/bytes/json views. */
export function moduleViewRef(specPath: string, fileKind: FileKind): string {
    return `ctsview:${fileKind}/${encodeURIComponent(specPath)}`;
}

export interface LifecycleScriptEntry {
    name:      string;
    version:   string;
    dir:       string;
    lifecycle: LifecycleScriptName;
    script:    string;
}

export interface ConfigOptions {
    cacheDir?:      string;
    npmConfigDir?:  string;
    npmRegistry?:   import('./resolve/npm-config').NpmRegistryOptions;
    npmInstallPolicy?: NpmInstallPolicy;
    enableHttp?:    boolean;
    enableJsr?:     boolean;
    enableNode?:    boolean;
    silent?:        boolean;
    jsrCacheTTL?:   number;
    requestTimeout?: number;
    memoryLimit?:   number;
    maxStackSize?:  number;
    pathAliases?:   Record<string, string[]>;
    discoverTsconfig?: boolean;
    baseUrl?:       string;
    importMap?:     Record<string, string>;
    importMapScopes?: Record<string, Record<string, string>>;
    conditions?:    string[];
    loaders?:       Record<string, string>;
    defines?:       Record<string, string>;
    bun?:           boolean;
    bunPort?:       number;
    consoleDepth?:  number;
    polyfill?:      string;
    enableCache?:   boolean;
    cachedOnly?:    boolean;
    enableOxc?:     boolean;
    enableInlineSourceMap?: boolean; // honor //# sourceMappingURL in passthrough js/mjs/cjs
    eval?:          string;   // inline code to evaluate (-e / --eval)
    // Lock options
    lockDir?:       string;   // dir containing cts.lock (default: entry file dir)
    frozen?:        boolean;  // refuse to resolve anything not already in lock
    disableLock?:   boolean;  // disable lock entirely
    persistLock?:   boolean;  // write cts.lock to disk (only `cno cache`); else read-only/in-memory
    // Lifecycle scripts
    ignoreScripts?: boolean;  // skip deferred npm lifecycle scripts during cno cache
    // node_modules materialization (see NodeModulesMode)
    nodeModulesMode?: NodeModulesMode;
    // JSX options
    jsx?:             'react' | 'react-jsx' | 'react-jsxdev';
    jsxImportSource?: string;
    jsxPragma?:     string;   // JSX element factory (default: React.createElement)
    jsxFragmentPragma?: string; // JSX fragment factory (default: React.Fragment)
}

// RuntimeConfig: ConfigOptions with fields that createConfig() always fills
// (via DEFAULTS) promoted to required. All other fields stay optional.
export interface RuntimeConfig extends ConfigOptions {
    // Always set by createConfig() (see config.ts DEFAULTS)
    cacheDir:       string;
    npmConfigDir:   string;
    enableHttp:     boolean;
    enableJsr:      boolean;
    enableNode:     boolean;
    silent:         boolean;
    jsrCacheTTL:    number;
    requestTimeout: number;
    enableCache:    boolean;
    cachedOnly:     boolean;
    enableOxc:      boolean;
    enableInlineSourceMap: boolean;
    ignoreScripts:  boolean;
    nodeModulesMode: NodeModulesMode;
    polyfill:       string;
    npmInstallLayout?: number;
    // Injected by ModuleResolver constructor
    lockStore?:     import('./lock').LockStore;
    // CLI parse output
    _?:             string;
    _args?:         string[];
    _offset:        number;
    _cli?:          import('./utils/misc').ParsedArgs;
}

// Package.json

export interface PackageJson {
    name?:         string;
    version?:      string;
    main?:         string;
    module?:       string;
    exports?:      string | unknown[] | Record<string, unknown> | null;
    type?:         'module' | 'commonjs';
    // Import targets may be conditional objects/arrays, like `exports`.
    imports?:      Record<string, unknown>;
    bin?:          string | Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    peerDependenciesMeta?: Record<string, { optional?: boolean }>;
    os?:           string[];
    cpu?:          string[];
    scripts?:      Record<string, string>;
}

export interface JsrPackageMeta {
    versions: Record<string, { yanked?: boolean }>;
    latest?:  string;
}

export interface JsrVersionMeta {
    manifest: Record<string, { size: number; checksum: string }>;
    exports?: Record<string, string>;
}

export interface ParsedJsrSpec {
    scope:   string;
    name:    string;
    version: string | null;
    path:    string;
}

export type NodeBuiltinResolver = (name: string, parent?: string) => string | null;
