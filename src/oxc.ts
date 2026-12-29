import { log, errMsg } from './utils';
import { readEnv } from './utils/env';
import { DEFAULT_RUNTIME_EXPORT_COMPLETION_BINDING, type JavaScriptAnalysis } from './scan';
import { moduleExtension } from './utils/path';
import { err, ErrorKind, TransformError } from './errors';
import type { SourceImportRequest, SourceRequest, SourceUnknownRuntimeImportRequest } from './types';

const os = import.meta.use('os');
const fs = import.meta.use('fs');
const smap = import.meta.use('sourcemap');

// ── oxc native extension types ────────────────────────────────────────────────

export { SourceFeature as OxcSourceFeature, type JavaScriptAnalysis as OxcSourceAnalysis } from './scan';

export interface OxcModule {
    transpile(source: string, opts?: OxcOptions): { code: string; deps: string[]; sourceMap?: string };
    scanImports(source: string, opts?: OxcOptions): string[];
    transpileFast?: (source: string, kind: OxcKind, filename: string, isCjs?: boolean) => OxcTransformResult;
    transpileBytes?: (source: Uint8Array, kind: OxcKind, filename: string, isCjs?: boolean) => OxcTransformResult;
    transpileSharedBytes?: (source: Uint8Array, kind: OxcKind, filename: string, isCjs?: boolean) => OxcSharedBytesResult;
    scanImportsFast?: (source: string, kind: OxcKind) => string[];
    scanImportsBytes?: (source: Uint8Array, kind: OxcKind) => string[];
    scanRequests?: (source: string, kind: OxcKind) => readonly NativeSourceRequest[];
    scanRequestsBytes?: (source: Uint8Array, kind: OxcKind) => readonly NativeSourceRequest[];
    analyzeSource?: (source: string, kind: OxcKind) => NativeSourceAnalysis;
    analyzeSourceBytes?: (source: Uint8Array, kind: OxcKind) => NativeSourceAnalysis;
    version: string;
    cacheKey?: string;
    maxSourceKind?: number;
}

interface OxcTransformResult {
    code: string;
    sourceMap?: string;
}

interface OxcSharedBytesResult {
    code: Uint8Array;
    sourceMap?: Uint8Array;
}

type OxcKind = 0 | 1 | 2 | 3 | 4;
type NativeSourceRequest = Omit<SourceRequest, 'specifier' | 'runtimeUnknown'> & {
    specifier: string | null;
    runtimeUnknown: boolean;
};
interface NativeSourceAnalysis {
    featureFlags: number;
    requests: readonly NativeSourceRequest[];
    openExports?: boolean;
}
type OxcOptionKind = 'js' | 'jsx' | 'ts' | 'tsx' | 'cts';

interface OxcOptions {
    kind?: OxcOptionKind;
    depsOnly?: boolean;
    filename?: string;
    isCjs?: boolean;
}

const OXC_KIND_JS = 0;
const OXC_KIND_JSX = 1;
const OXC_KIND_TS = 2;
const OXC_KIND_TSX = 3;
const OXC_KIND_CTS = 4;

const OXC_SCAN_JS_OPTIONS: OxcOptions = { kind: 'js' };
const OXC_SCAN_JSX_OPTIONS: OxcOptions = { kind: 'jsx' };
const OXC_SCAN_TS_OPTIONS: OxcOptions = { kind: 'ts' };
const OXC_SCAN_TSX_OPTIONS: OxcOptions = { kind: 'tsx' };
const OXC_SCAN_CTS_OPTIONS: OxcOptions = { kind: 'cts' };

export function isOxcModule(value: unknown): value is OxcModule {
    return value !== null
        && typeof value === 'object'
        && typeof Reflect.get(value, 'transpile') === 'function'
        && typeof Reflect.get(value, 'scanImports') === 'function'
        && typeof Reflect.get(value, 'version') === 'string';
}

// ── OxcTranspiler — wraps the native oxc extension ───────────────────────────

export class OxcTranspiler {
    readonly cacheKey: string | undefined;
    private mod: OxcModule;
    private transpileOptions: OxcOptions = { kind: 'js', filename: '' };
    private transpileFast: OxcModule['transpileFast'] | null = null;
    private transpileBytesFn: OxcModule['transpileBytes'] | null = null;
    private transpileSharedBytesFn: OxcModule['transpileSharedBytes'] | null = null;
    private scanImportsFast: ((source: string, kind: OxcKind) => string[]) | null = null;
    private scanImportsBytesFn: ((source: Uint8Array, kind: OxcKind) => string[]) | null = null;
    private scanRequestsFn: OxcModule['scanRequests'] | null = null;
    private scanRequestsBytesFn: OxcModule['scanRequestsBytes'] | null = null;
    private analyzeSourceFn: OxcModule['analyzeSource'] | null = null;
    private analyzeSourceBytesFn: OxcModule['analyzeSourceBytes'] | null = null;
    private scanLogged = false;

    constructor(mod: OxcModule) {
        this.mod = mod;
        this.cacheKey = typeof mod.cacheKey === 'string' && mod.cacheKey.length > 0 ? mod.cacheKey : undefined;
        const transpileFast = Reflect.get(mod, 'transpileFast');
        if (typeof transpileFast === 'function') {
            this.transpileFast = transpileFast;
        }
        const transpileBytes = Reflect.get(mod, 'transpileBytes');
        if (typeof transpileBytes === 'function') {
            this.transpileBytesFn = transpileBytes;
        }
        const transpileSharedBytes = Reflect.get(mod, 'transpileSharedBytes');
        if (typeof transpileSharedBytes === 'function') {
            this.transpileSharedBytesFn = transpileSharedBytes;
        }
        const scanImportsFast = Reflect.get(mod, 'scanImportsFast');
        if (typeof scanImportsFast === 'function') {
            this.scanImportsFast = scanImportsFast;
        }
        const scanImportsBytes = Reflect.get(mod, 'scanImportsBytes');
        if (typeof scanImportsBytes === 'function') {
            this.scanImportsBytesFn = scanImportsBytes;
        }
        const scanRequests = Reflect.get(mod, 'scanRequests');
        if (typeof scanRequests === 'function') {
            this.scanRequestsFn = scanRequests;
        }
        const scanRequestsBytes = Reflect.get(mod, 'scanRequestsBytes');
        if (typeof scanRequestsBytes === 'function') {
            this.scanRequestsBytesFn = scanRequestsBytes;
        }
        const analyzeSource = Reflect.get(mod, 'analyzeSource');
        if (typeof analyzeSource === 'function') {
            this.analyzeSourceFn = analyzeSource;
        }
        const analyzeSourceBytes = Reflect.get(mod, 'analyzeSourceBytes');
        if (typeof analyzeSourceBytes === 'function') {
            this.analyzeSourceBytesFn = analyzeSourceBytes;
        }
        log.debug('oxc', () => `loaded ${mod.version}`);
    }

    /** Transpile to JS. mapKey = runtime id (sourcemap + Module name), not disk path. */
    transpile(source: string, filename: string, mapKey?: string, lang?: string): string | null {
        const result = this.transpileCapture(source, filename, mapKey, lang);
        if (!result) return null;
        if (result.sourceMap) {
            try { smap.load(mapKey ?? filename, result.sourceMap); }
            catch (e) { log.debug('oxc', () => `smap: ${filename}: ${errMsg(e)}`); }
        }
        return result.code;
    }

    /** Like transpile(); return sourcemap for remote JSContext to register. */
    transpileCapture(source: string, filename: string, mapKey?: string, lang?: string): { code: string; sourceMap?: string } | null {
        try {
            const kind = this.sourceKind(filename, lang);
            if (kind === null) return null;
            const name = mapKey ?? filename;
            const { code, sourceMap } = this.transpileFast
                ? this.transpileFast(source, kind, name)
                : this.transpileCompat(source, kind, name);
            return { code, sourceMap };
        } catch (e) {
            return oxcFailure(e, filename, 'transpile');
        }
    }

    transpileBytes(source: Uint8Array, filename: string, mapKey?: string, lang?: string): OxcTransformResult | OxcSharedBytesResult | null {
        if (!this.transpileSharedBytesFn && !this.transpileBytesFn) return null;
        try {
            const kind = this.sourceKind(filename, lang);
            if (kind === null) return null;
            const name = mapKey ?? filename;
            return this.transpileSharedBytesFn
                ? this.transpileSharedBytesFn(source, kind, name)
                : this.transpileBytesFn!(source, kind, name);
        } catch (e) {
            return oxcFailure(e, filename, 'transpileBytes');
        }
    }

    /** Extract import specifiers without full codegen. */
    scanImports(source: string, filename: string, lang?: string): string[] | null {
        try {
            const kind = this.sourceKind(filename, lang);
            if (kind === null) return null;
            const deps = this.scanImportsFast
                ? this.scanImportsFast(source, kind)
                : this.mod.scanImports(source, scanOptionsForKind(kind));
            if (!this.scanLogged) {
                this.scanLogged = true;
                log.debug('oxc', () => `scan active: ${filename}`);
            }
            return deps;
        } catch (e) {
            return oxcFailure(e, filename, 'scanImports');
        }
    }

    scanImportsBytes(source: Uint8Array, filename: string, lang?: string): string[] | null {
        if (!this.scanImportsBytesFn) return null;
        try {
            const kind = this.sourceKind(filename, lang);
            if (kind === null) return null;
            const deps = this.scanImportsBytesFn(source, kind);
            if (!this.scanLogged) {
                this.scanLogged = true;
                log.debug('oxc', () => `scan active: ${filename}`);
            }
            return deps;
        } catch (e) {
            return oxcFailure(e, filename, 'scanImportsBytes');
        }
    }

    /** Extract ordered, occurrence-preserving module requests when supported by OXC. */
    scanRequests(source: string, filename: string, lang?: string): SourceRequest[] | null {
        if (!this.scanRequestsFn) return null;
        try {
            const kind = this.sourceKind(filename, lang);
            if (kind === null) return null;
            return normalizeNativeRequests(this.scanRequestsFn(source, kind));
        } catch (e) {
            return oxcFailure(e, filename, 'scanRequests');
        }
    }

    scanRequestsBytes(source: Uint8Array, filename: string, lang?: string): SourceRequest[] | null {
        if (!this.scanRequestsBytesFn) return null;
        try {
            const kind = this.sourceKind(filename, lang);
            if (kind === null) return null;
            return normalizeNativeRequests(this.scanRequestsBytesFn(source, kind));
        } catch (e) {
            return oxcFailure(e, filename, 'scanRequestsBytes');
        }
    }

    analyzeSource(source: string, filename: string, lang?: string): JavaScriptAnalysis | null {
        if (!this.analyzeSourceFn) return null;
        try {
            const kind = this.sourceKind(filename, lang);
            if (kind === null) return null;
            return normalizeNativeAnalysis(this.analyzeSourceFn(source, kind));
        } catch (e) {
            return oxcFailure(e, filename, 'analyzeSource');
        }
    }

    analyzeSourceBytes(source: Uint8Array, filename: string, lang?: string): JavaScriptAnalysis | null {
        if (!this.analyzeSourceBytesFn) return null;
        try {
            const kind = this.sourceKind(filename, lang);
            if (kind === null) return null;
            return normalizeNativeAnalysis(this.analyzeSourceBytesFn(source, kind));
        } catch (e) {
            return oxcFailure(e, filename, 'analyzeSourceBytes');
        }
    }

    private sourceKind(filename: string, lang?: string): OxcKind | null {
        const kind = kindFromFilename(filename, lang);
        if (kind !== OXC_KIND_CTS) return kind;
        return this.mod.maxSourceKind !== undefined && this.mod.maxSourceKind >= kind ? kind : null;
    }

    private transpileCompat(source: string, kind: OxcKind, filename: string): OxcTransformResult {
        const opts = this.transpileOptions;
        opts.kind = optionKindForKind(kind);
        opts.filename = filename;
        return this.mod.transpile(source, opts);
    }
}

function normalizeNativeAnalysis({ featureFlags, requests, openExports }: NativeSourceAnalysis): JavaScriptAnalysis {
    const result: JavaScriptAnalysis = { featureFlags, requests: normalizeNativeRequests(requests) };
    if (openExports !== undefined) {
        result.runtimeExports = openExports
            ? { openExports, completionBinding: DEFAULT_RUNTIME_EXPORT_COMPLETION_BINDING }
            : { openExports };
    }
    return result;
}

function normalizeNativeRequests(requests: readonly NativeSourceRequest[]): SourceRequest[] {
    return requests.map(request => {
        if (request.runtimeUnknown) {
            if (request.specifier !== null) throw new TypeError('Invalid OXC runtime-unknown import request');
            return request as SourceUnknownRuntimeImportRequest;
        }
        if (typeof request.specifier !== 'string') throw new TypeError('Invalid OXC static import request');
        const { runtimeUnknown: _runtimeUnknown, ...staticRequest } = request;
        return staticRequest as SourceImportRequest;
    });
}

function oxcFailure(error: unknown, filename: string, operation: string): null {
    const message = errMsg(error);
    const decoratorError = parseLocatedDecoratorError(message, filename);
    if (decoratorError !== null) throw decoratorError;
    if (message.startsWith('oxc: bun:bundle:') || message.startsWith('oxc: decorators:')) {
        throw err(ErrorKind.TransformError, `${filename}: ${message}`, error);
    }
    log.debug('oxc', () => `${operation} failed for ${filename}: ${message}`);
    return null;
}

function parseLocatedDecoratorError(message: string, filename: string): TransformError | null {
    const loweringError = /^oxc: decorators: (.+):(\d+):(\d+): (.+)$/.exec(message);
    if (loweringError !== null) {
        return new TransformError(
            loweringError[4]!,
            filename,
            Number(loweringError[2]),
            Number(loweringError[3]),
        );
    }

    const placementError = /^oxc: (.+):(\d+):(\d+): (parameter decorators are not supported|decorators are not valid here)$/.exec(message);
    if (placementError === null) return null;
    return new TransformError(
        placementError[4]!,
        filename,
        Number(placementError[2]),
        Number(placementError[3]),
    );
}

function kindFromFilename(filename: string, lang?: string): OxcKind {
    const normalizedLang = lang?.toLowerCase();
    if (normalizedLang === 'cts') return OXC_KIND_CTS;
    if (normalizedLang === 'ts' || normalizedLang === 'mts') return OXC_KIND_TS;
    if (normalizedLang === 'tsx') return OXC_KIND_TSX;
    if (normalizedLang === 'jsx') return OXC_KIND_JSX;
    if (normalizedLang === 'js') return OXC_KIND_JS;
    const ext = moduleExtension(filename);
    if (ext === '.cts') return OXC_KIND_CTS;
    if (ext === '.ts' || ext === '.mts') return OXC_KIND_TS;
    if (ext === '.tsx') return OXC_KIND_TSX;
    if (ext === '.jsx') return OXC_KIND_JSX;
    return OXC_KIND_JS;
}

function scanOptionsForKind(kind: OxcKind): OxcOptions {
    switch (kind) {
        case OXC_KIND_CTS: return OXC_SCAN_CTS_OPTIONS;
        case OXC_KIND_TS: return OXC_SCAN_TS_OPTIONS;
        case OXC_KIND_TSX: return OXC_SCAN_TSX_OPTIONS;
        case OXC_KIND_JSX: return OXC_SCAN_JSX_OPTIONS;
        default: return OXC_SCAN_JS_OPTIONS;
    }
}

function optionKindForKind(kind: OxcKind): OxcOptionKind {
    switch (kind) {
        case OXC_KIND_CTS: return 'cts';
        case OXC_KIND_TS: return 'ts';
        case OXC_KIND_TSX: return 'tsx';
        case OXC_KIND_JSX: return 'jsx';
        default: return 'js';
    }
}

/** OXC ext path: CTS_EXT_PATH, <exe>/ext, <exe>/lib/ext. */
export function oxcExtPath(): string | null {
    try {
        const sep = os.platform === 'windows' ? '\\' : '/';
        const suffix = os.platform === 'windows' ? 'dll'
                     : os.platform === 'darwin'  ? 'dylib'
                     : 'so';
        const file = `oxc.${suffix}`;
        const candidates: string[] = [];

        // CTS_EXT_PATH (same env var bootstrap.ts's resolveExtDir() honors) wins.
        const envDir = readEnv('CTS_EXT_PATH');
        if (envDir) candidates.push(`${envDir.replace(/[\\/]+$/, '')}${sep}${file}`);

        const exeDir = os.exePath.replace(/[\\/][^\\/]+$/, '');
        candidates.push(`${exeDir}${sep}ext${sep}${file}`);
        candidates.push(`${exeDir}${sep}lib${sep}ext${sep}${file}`);

        for (const path of candidates) {
            try {
                if (fs.exists(path) && fs.stat(path).isFile) return path;
            } catch {}
        }

        log.debug('oxc', () => `native extension not found: ${candidates.join(', ')}`);
        return null;
    } catch {
        return null;
    }
}

let localOxc: OxcTranspiler | null = null;

function wrapOxc(mod: unknown): OxcTranspiler | null {
    if (!isOxcModule(mod)) return null;
    localOxc = new OxcTranspiler(mod);
    return localOxc;
}

/** import.meta.use returns null (not throw) when the name is unknown. */
function useRegisteredOxc(): OxcTranspiler | null {
    try {
        return wrapOxc(import.meta.use('oxc'));
    } catch (e) {
        log.debug('oxc', () => `use('oxc') failed: ${errMsg(e)}`);
        return null;
    }
}

function registerOxcPath(extPath: string): boolean {
    try {
        import.meta.register('oxc', extPath);
        return true;
    } catch (e) {
        const msg = errMsg(e);
        // Bootstrap / concurrent register is success for our purposes.
        if (/already registered|built-in/i.test(msg)) return true;
        log.debug('oxc', () => `register failed at ${extPath}: ${msg}`);
        return false;
    }
}

/** Load oxc: use() first, else register(path)+use(). "Already registered" is success. */
export function tryLoadOxc(): OxcTranspiler | null {
    if (localOxc) return localOxc;

    const existing = useRegisteredOxc();
    if (existing) return existing;

    const extPath = oxcExtPath();
    if (!extPath) return null;
    if (!registerOxcPath(extPath)) return null;

    const loaded = useRegisteredOxc();
    if (loaded) return loaded;
    log.debug('oxc', () => `register path ok but module API unexpected at ${extPath}`);
    return null;
}
