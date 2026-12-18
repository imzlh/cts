import { transformCnoCode } from '../../deps/sucrase/src/cno';
import { transformCnoCapture } from '../../deps/sucrase/src/cnoCapture';
import { dirname, joinPaths, hasSchemeId, isAbsolute, normalizePath, toPosixPath, readText, errMsg, log, moduleExtension } from '../utils';
import { err, ErrorKind, TransformError } from '../errors';
import { OxcSourceFeature, type OxcTranspiler } from '../oxc';
import { decodeStringToken, extractImportRequestsFromFile } from '../scan';
import type { ImportRequest, SourceRequest } from '../types';
import type { SourceAnalysis } from '../import-scanner';
import { parse } from '../../deps/sucrase/src/parser';
import { TokenType } from '../../deps/sucrase/src/parser/tokenizer/types';
import { composeSourceMaps, validateSourceMap, type SourceMapInput } from './source-map';

const engine = import.meta.use('engine');
const smap = import.meta.use('sourcemap');
const algorithm = import.meta.use('algorithm');

const KIND_OTHER = 0;
const KIND_TS = 1;
const KIND_TSX = 2;
const KIND_JSX = 3;
const KIND_CTS = 4;
const KIND_JSON = 5;
const KIND_JS_TRANSFORM = 6;
const BUNDLE_SPECIFIER = 'bun:bundle';
const BUNDLE_SPECIFIER_BYTES = engine.encodeString('bun:bundle');
const ESCAPE_BYTE = new Uint8Array([92]);
const DECORATOR_BYTE = new Uint8Array([64]);

export interface TransformerOptions {
    sourceMaps?: boolean;
    /** Honor `//# sourceMappingURL` annotations in passthrough (untranspiled) sources. */
    inlineSourceMaps?: boolean;
    jsx?: 'react-jsx' | 'react-jsxdev';
    jsxImportSource?: string;
    jsxPragma?: string;
    jsxFragmentPragma?: string;
}

interface TransformCaptureResult<Code extends string | Uint8Array> {
    code: Code;
    sourceMap?: SourceMapInput;
    requests?: readonly ImportRequest[];
    originalRequests?: readonly SourceRequest[];
}

interface TransformAnalysis {
    kind: number;
    hasDecorators?: boolean;
    hasBundleImport?: boolean;
    requests?: readonly ImportRequest[];
}

interface SucraseInput {
    file: ReturnType<typeof parse>;
    originalRequests: readonly SourceRequest[];
    hasBundleImport: boolean;
}

function composeCaptureMap<Code extends string | Uint8Array>(
    result: TransformCaptureResult<Code>,
    inputMap?: SourceMapInput,
): TransformCaptureResult<Code> {
    if (inputMap === undefined) return result;
    if (result.sourceMap === undefined) {
        throw new Error('Language transformation did not produce a source map.');
    }
    return { ...result, sourceMap: composeSourceMaps(result.sourceMap, inputMap) };
}

export class Transformer {
    private readonly sourceMaps: boolean;
    private readonly inlineSourceMaps: boolean;
    private readonly jsx: TransformerOptions['jsx'];
    private readonly jsxImportSource: string | undefined;
    private readonly jsxPragma: string;
    private readonly jsxFragmentPragma: string;
    private oxc: OxcTranspiler | null = null;
    private oxcLoader: (() => OxcTranspiler | null) | null = null;
    private oxcLoaded = false;
    private readonly runtimeMappedKeys = new Map<string, SourceMapInput>();

    constructor(options: TransformerOptions = {}) {
        this.sourceMaps = options.sourceMaps ?? true;
        this.inlineSourceMaps = options.inlineSourceMaps ?? false;
        this.jsx = options.jsx;
        this.jsxImportSource = options.jsxImportSource;
        this.jsxPragma = options.jsxPragma ?? 'React.createElement';
        this.jsxFragmentPragma = options.jsxFragmentPragma ?? 'React.Fragment';
    }

    takeSourceMap(moduleKey: string): SourceMapInput | undefined {
        const sourceMap = this.runtimeMappedKeys.get(moduleKey);
        this.runtimeMappedKeys.delete(moduleKey);
        return sourceMap;
    }

    restoreSourceMap(moduleKey: string, sourceMap: SourceMapInput | undefined): void {
        if (sourceMap === undefined) {
            this.runtimeMappedKeys.delete(moduleKey);
            smap.remove(moduleKey);
        } else {
            this.registerSourceMap(moduleKey, sourceMap);
        }
    }

    /** Install the native oxc transpiler. When set, it takes priority over Sucrase. */
    setOxc(oxc: OxcTranspiler): void {
        this.oxc = oxc;
        this.oxcLoaded = true;
    }

    /** Defer native extension loading until source analysis or transformation is needed. */
    setOxcLoader(loader: () => OxcTranspiler | null): void {
        this.oxcLoader = loader;
    }

    private getOxc(): OxcTranspiler | null {
        if (!this.oxcLoaded) {
            this.oxcLoaded = true;
            this.oxc = this.oxcLoader?.() ?? null;
        }
        return this.oxc;
    }

    private canUseOxc(kind: number): boolean {
        if (kind !== KIND_TSX && kind !== KIND_JSX) return true;
        if (this.jsx === 'react-jsxdev') return false;
        if (this.jsxImportSource !== undefined && this.jsxImportSource !== 'react') return false;
        return this.jsx !== 'react-jsx' || this.jsxImportSource === undefined || this.jsxImportSource === 'react';
    }

    private sucraseJsxRuntime(): 'classic' | 'automatic' {
        return this.jsx === undefined && this.jsxImportSource === undefined ? 'classic' : 'automatic';
    }

    private analyzeTransform(source: string | Uint8Array, filename: string, lang?: string, analysis?: SourceAnalysis): TransformAnalysis {
        const kind = sourceKind(filename, lang);
        if (kind !== KIND_OTHER) return { kind };
        if (analysis?.featureFlags === 0) return { kind, requests: analysis.requests };
        const decoratorCandidate = typeof source === 'string'
            ? source.includes('@')
            : algorithm.bytesIndexOf(source, DECORATOR_BYTE) !== -1;
        const bundleCandidate = hasBundleFeatureCandidate(source);
        if (!decoratorCandidate && !bundleCandidate) return { kind };
        const analysisSource = typeof source !== 'string' && hasShebang(source)
            ? stripShebang(engine.decodeString(source))
            : source;
        const oxc = this.getOxc();
        const native = typeof analysisSource === 'string'
            ? oxc?.analyzeSource(analysisSource, filename, 'js')
            : oxc?.analyzeSourceBytes(analysisSource, filename, 'js');
        if (native !== undefined && native !== null) {
            return {
                kind: native.featureFlags === 0 ? kind : KIND_JS_TRANSFORM,
                hasDecorators: (native.featureFlags & OxcSourceFeature.Decorators) !== 0,
                hasBundleImport: (native.featureFlags & OxcSourceFeature.BundleImport) !== 0,
                requests: native.featureFlags === 0 ? native.requests : undefined,
            };
        }
        const text = typeof analysisSource === 'string' ? analysisSource : engine.decodeString(analysisSource);
        let file: ReturnType<typeof parse>;
        try {
            file = parse(text, true, false, false);
        } catch {
            return {
                kind: decoratorCandidate ? KIND_JS_TRANSFORM : kind,
                hasDecorators: decoratorCandidate,
                hasBundleImport: false,
            };
        }
        const hasDecorators = decoratorCandidate && file.tokens.some(token => token.type === TokenType.at);
        const requests = extractImportRequestsFromFile(text, file);
        const hasBundleImport = bundleCandidate && requests.some(request => request.specifier === BUNDLE_SPECIFIER);
        return {
            kind: hasDecorators || hasBundleImport ? KIND_JS_TRANSFORM : kind,
            hasDecorators,
            hasBundleImport,
            requests: hasDecorators || hasBundleImport ? undefined : requests,
        };
    }

    transform(code: string, filename: string, lang?: string, mapKey?: string, inputMap?: SourceMapInput): string {
        const result = this.transformCapture(code, filename, lang, mapKey, inputMap);
        if (result.sourceMap) this.registerSourceMap(mapKey ?? filename, result.sourceMap, inputMap !== undefined);
        return result.code;
    }

    /** Like transform(); return sourcemap for remote JSContext. */
    transformCapture(code: string, filename: string, lang?: string, mapKey?: string, inputMap?: SourceMapInput, sourceAnalysis?: SourceAnalysis): TransformCaptureResult<string> {
        const originalCode = code;
        code = stripShebang(code);
        const analysis = this.analyzeTransform(code, filename, lang, code === originalCode ? sourceAnalysis : undefined);
        const kind = analysis.kind;
        switch (kind) {
            case KIND_TS:
            case KIND_CTS:
            case KIND_TSX:
            case KIND_JS_TRANSFORM:
            case KIND_JSX: {
                const oxc = this.canUseOxc(kind) ? this.getOxc() : null;
                if (oxc) {
                    const result = oxc.transpileCapture(code, filename, mapKey, oxcLang(kind));
                    if (result !== null) {
                        log.debug('transformer', () => `oxc: ${filename}`);
                        return composeCaptureMap(
                            this.sourceMaps || inputMap !== undefined ? result : { code: result.code },
                            inputMap,
                        );
                    }
                    log.debug('transformer', () => `oxc fallback to sucrase: ${filename}`);
                }
                const result = this.runSucrase(
                    code, filename,
                    kind !== KIND_JSX && kind !== KIND_JS_TRANSFORM,
                    kind === KIND_TSX || kind === KIND_JSX,
                    mapKey,
                    kind === KIND_CTS,
                    inputMap !== undefined,
                    analysis.hasDecorators,
                    analysis.hasBundleImport,
                    undefined,
                    this.sucraseJsxRuntime(),
                    this.jsx !== 'react-jsxdev',
                    this.jsxImportSource,
                );
                if (code !== originalCode) result.originalRequests = undefined;
                return composeCaptureMap(result, inputMap);
            }
            case KIND_JSON:
                if (inputMap !== undefined) throw new Error('Source maps require JavaScript payloads.');
                return { code: `export default ${code};` };
            default:
                log.debug('transformer', () => `passthrough: ${filename}`);
                // No inline-map load here: string inputs (stdin/eval entries)
                // have no file to resolve an annotation against. TS-family
                // shebang sources pre-load in transformBytes; passthrough
                // shebang sources load via the bytes-tail path.
                if (inputMap !== undefined) validateSourceMap(inputMap);
                return { code, sourceMap: inputMap, requests: analysis.requests };
        }
    }

    transformCaptureBytes(bytes: Uint8Array, filename: string, lang?: string, mapKey?: string, inputMap?: SourceMapInput, sourceAnalysis?: SourceAnalysis): TransformCaptureResult<string | Uint8Array> | null {
        const initialKind = sourceKind(filename, lang);
        if ((initialKind === KIND_OTHER || initialKind === KIND_JSX) && !algorithm.bytesIsUtf8(bytes)) {
            return null;
        }
        const analysis = this.analyzeTransform(bytes, filename, lang, hasShebang(bytes) ? undefined : sourceAnalysis);
        const kind = analysis.kind;
        switch (kind) {
            case KIND_TS:
            case KIND_CTS:
            case KIND_TSX:
            case KIND_JS_TRANSFORM:
            case KIND_JSX: {
                if (bytes.byteLength >= 2 && bytes[0] === 35 && bytes[1] === 33) return null;
                const oxc = this.canUseOxc(kind) ? this.getOxc() : null;
                if (oxc) {
                    const result = oxc.transpileBytes(bytes, filename, mapKey, oxcLang(kind));
                    if (result !== null) {
                        log.debug('transformer', () => `oxc bytes: ${filename}`);
                        return composeCaptureMap(
                            this.sourceMaps || inputMap !== undefined ? result : { code: result.code },
                            inputMap,
                        );
                    }
                    log.debug('transformer', () => `oxc fallback to sucrase: ${filename}`);
                }
                rejectNonUtf8(bytes, filename);
                const decoded = engine.decodeString(bytes);
                let sucraseInput: SucraseInput;
                try {
                    sucraseInput = this.parseSucraseInput(
                        decoded,
                        kind !== KIND_JSX && kind !== KIND_JS_TRANSFORM,
                        kind === KIND_TSX || kind === KIND_JSX,
                        kind === KIND_CTS,
                    );
                } catch {
                    return null;
                }
                if (sucraseInput.hasBundleImport) return null;
                return composeCaptureMap(this.runSucrase(
                    decoded, filename,
                    kind !== KIND_JSX && kind !== KIND_JS_TRANSFORM,
                    kind === KIND_TSX || kind === KIND_JSX,
                    mapKey,
                    kind === KIND_CTS,
                    inputMap !== undefined,
                    analysis.hasDecorators,
                    analysis.hasBundleImport,
                    sucraseInput,
                    this.sucraseJsxRuntime(),
                    this.jsx !== 'react-jsxdev',
                    this.jsxImportSource,
                ), inputMap);
            }
            case KIND_JSON:
                return null;
            default:
                return {
                    code: this.passthroughBytes(bytes, filename, mapKey, inputMap),
                    sourceMap: this.takeSourceMap(mapKey ?? filename),
                    requests: hasShebang(bytes) ? undefined : analysis.requests,
                };
        }
    }

    /** transform from file bytes; prefer no JS string. Sucrase/shebang fall back. */
    transformBytes(bytes: Uint8Array, filename: string, lang?: string, mapKey?: string, inputMap?: SourceMapInput): string | Uint8Array {
        const initialKind = sourceKind(filename, lang);
        if ((initialKind === KIND_OTHER || initialKind === KIND_JSX) && !algorithm.bytesIsUtf8(bytes)) {
            return this.transformDecodedBytes(bytes, filename, lang, mapKey, inputMap);
        }
        const analysis = this.analyzeTransform(bytes, filename, lang);
        const kind = analysis.kind;
        switch (kind) {
            case KIND_TS:
            case KIND_CTS:
            case KIND_TSX:
            case KIND_JS_TRANSFORM:
            case KIND_JSX: {
                if (bytes.byteLength >= 2 && bytes[0] === 35 && bytes[1] === 33) {
                    rejectNonUtf8(bytes, filename);
                    return this.transformDecodedBytes(bytes, filename, lang, mapKey, inputMap);
                }
                const oxc = this.canUseOxc(kind) ? this.getOxc() : null;
                if (oxc) {
                    const result = oxc.transpileBytes(bytes, filename, mapKey, oxcLang(kind));
                    if (result !== null) {
                        log.debug('transformer', () => `oxc bytes: ${filename}`);
                        if (this.sourceMaps || inputMap !== undefined) {
                            const mapped = composeCaptureMap<string | Uint8Array>(result, inputMap);
                            if (mapped.sourceMap) this.registerSourceMap(mapKey ?? filename, mapped.sourceMap, inputMap !== undefined);
                        }
                        return result.code;
                    }
                    log.debug('transformer', () => `oxc fallback to sucrase: ${filename}`);
                }
                rejectNonUtf8(bytes, filename);
                const decoded = engine.decodeString(bytes);
                return this.run(
                    decoded, filename,
                    kind !== KIND_JSX && kind !== KIND_JS_TRANSFORM,
                    kind === KIND_TSX || kind === KIND_JSX,
                    mapKey,
                    kind === KIND_CTS,
                    inputMap,
                    analysis.hasDecorators,
                    analysis.hasBundleImport,
                    this.sucraseJsxRuntime(),
                    this.jsx !== 'react-jsxdev',
                    this.jsxImportSource,
                );
            }
            case KIND_JSON:
                if (inputMap !== undefined) throw new Error('Source maps require JavaScript payloads.');
                return `export default ${engine.decodeString(bytes)};`;
            default:
                return this.passthroughBytes(bytes, filename, mapKey, inputMap);
        }
    }

    private passthroughBytes(bytes: Uint8Array, filename: string, mapKey?: string, inputMap?: SourceMapInput): string | Uint8Array {
        log.debug('transformer', () => `passthrough bytes: ${filename}`);
        if (inputMap === undefined) this.loadInlineSourceMapBytes(mapKey ?? filename, filename, bytes);
        else {
            validateSourceMap(inputMap);
            this.registerSourceMap(mapKey ?? filename, inputMap, true);
        }
        if (bytes.byteLength >= 2 && bytes[0] === 35 && bytes[1] === 33) {
            return stripShebang(engine.decodeString(bytes));
        }
        return bytes;
    }

    private transformDecodedBytes(
        bytes: Uint8Array,
        filename: string,
        lang?: string,
        mapKey?: string,
        inputMap?: SourceMapInput,
    ): string {
        const decoded = engine.decodeString(bytes);
        if (inputMap === undefined) this.loadInlineSourceMap(mapKey ?? filename, filename, decoded);
        return this.transform(decoded, filename, lang, mapKey, inputMap);
    }

    private registerSourceMap(name: string, sourceMap: string | Uint8Array | object, strict = false): void {
        try {
            const loaded = smap.load(name, sourceMap);
            if (strict && loaded === 0) throw new Error(`Source map registration failed: ${name}`);
            this.runtimeMappedKeys.set(name, sourceMap);
        } catch (e) {
            if (strict) throw e;
            log.debug('transformer', () => `smap: ${name}: ${errMsg(e)}`);
        }
    }

    private loadInlineSourceMap(moduleKey: string, localPath: string, code: string): void {
        if (!this.inlineSourceMaps) return;
        const url = embeddedSourceMapUrl(code);
        if (url !== undefined) this.loadResolvedInlineSourceMap(moduleKey, localPath, url);
    }

    /** Byte variant: only the tail is decoded, so multi-MB bundles stay cheap. */
    private loadInlineSourceMapBytes(moduleKey: string, localPath: string, bytes: Uint8Array): void {
        if (!this.inlineSourceMaps || bytes.byteLength === 0) return;
        const windowStart = Math.max(0, bytes.byteLength - INLINE_SOURCEMAP_TAIL_BYTES);
        const url = embeddedSourceMapUrlFromTail(engine.decodeString(bytes.subarray(windowStart)));
        if (url !== undefined) this.loadResolvedInlineSourceMap(moduleKey, localPath, url);
    }

    private loadResolvedInlineSourceMap(moduleKey: string, localPath: string, url: string): void {
        if (hasSchemeId(url)) {
            log.debug('transformer', () => `smap: ${moduleKey}: data URI / URL maps are not loaded`);
            return;
        }
        const posix = toPosixPath(url);
        const mapPath = isAbsolute(posix) ? normalizePath(posix) : joinPaths(dirname(localPath), posix);
        try {
            const sourceMap = readText(mapPath);
            smap.load(moduleKey, sourceMap);
            this.runtimeMappedKeys.set(moduleKey, sourceMap);
            log.debug('transformer', () => `smap: inline map loaded for ${moduleKey}`);
        } catch (e) {
            log.debug('transformer', () => `smap: ${moduleKey}: ${errMsg(e)}`);
        }
    }

    private run(
        code: string,
        filename: string,
        isTypeScriptEnabled: boolean,
        isJSXEnabled: boolean,
        mapKey?: string,
        keepUnusedImports = false,
        inputMap?: SourceMapInput,
        hasDecorators?: boolean,
        hasBundleImport?: boolean,
        jsxRuntime: 'classic' | 'automatic' = this.sucraseJsxRuntime(),
        jsxProduction = this.jsx !== 'react-jsxdev',
        jsxImportSource = this.jsxImportSource,
    ): string {
        const result = composeCaptureMap(this.runSucrase(
            code, filename, isTypeScriptEnabled, isJSXEnabled, mapKey,
            keepUnusedImports, inputMap !== undefined, hasDecorators, hasBundleImport,
            undefined,
            jsxRuntime, jsxProduction, jsxImportSource,
        ), inputMap);
        if (result.sourceMap) this.registerSourceMap(mapKey ?? filename, result.sourceMap, inputMap !== undefined);
        return result.code;
    }

    private runSucrase(
        code: string,
        filename: string,
        isTypeScriptEnabled: boolean,
        isJSXEnabled: boolean,
        mapKey?: string,
        keepUnusedImports = false,
        captureSourceMap = false,
        hasDecorators?: boolean,
        hasBundleImport?: boolean,
        sucraseInput?: SucraseInput,
        jsxRuntime: 'classic' | 'automatic' = this.sucraseJsxRuntime(),
        jsxProduction = this.jsx !== 'react-jsxdev',
        jsxImportSource = this.jsxImportSource,
    ): TransformCaptureResult<string> {
        let input: SucraseInput;
        try {
            input = sucraseInput ?? this.parseSucraseInput(
                code, isTypeScriptEnabled, isJSXEnabled, keepUnusedImports,
            );
        } catch (e) {
            throw this.toTransformError(e, filename);
        }
        if (hasBundleImport === true || input.hasBundleImport) {
            throw err(ErrorKind.TransformError, `${filename}: bun:bundle requires native OXC transformation`);
        }
        try {
            const name = mapKey ?? filename;
            if (captureSourceMap || this.sourceMaps &&
                (hasDecorators ?? input.file.tokens.some(token => token.type === TokenType.at))) {
                const result = transformCnoCapture(
                    code, name, isTypeScriptEnabled, isJSXEnabled,
                    this.jsxPragma, this.jsxFragmentPragma, name,
                    keepUnusedImports, false, input.file,
                    jsxRuntime, jsxProduction, jsxImportSource,
                );
                return { ...result, originalRequests: input.originalRequests };
            }
            return { code: transformCnoCode(
                code,
                name,
                isTypeScriptEnabled,
                isJSXEnabled,
                this.jsxPragma,
                this.jsxFragmentPragma,
                keepUnusedImports, false, input.file,
                jsxRuntime, jsxProduction, jsxImportSource,
            ), originalRequests: input.originalRequests };
        } catch (e) {
            throw this.toTransformError(e, filename);
        }
    }

    private parseSucraseInput(
        code: string,
        isTypeScriptEnabled: boolean,
        isJSXEnabled: boolean,
        keepUnusedImports: boolean,
    ): SucraseInput {
        const file = parse(code, isJSXEnabled, isTypeScriptEnabled, false);
        const originalRequests = extractImportRequestsFromFile(code, file, { keepUnusedImports });
        const hasBundleImport = hasBundleFeatureCandidate(code) &&
            extractImportRequestsFromFile(code, file, { includeTypeOnlyImports: true })
                .some(request => request.specifier === BUNDLE_SPECIFIER);
        return { file, originalRequests, hasBundleImport };
    }

    private toTransformError(error: unknown, filename: string): Error {
        const message = errMsg(error);
        const match = message.match(/\((\d+):(\d+)\)\s*$/);
        const location = error !== null && typeof error === 'object'
            ? Reflect.get(error, 'loc')
            : undefined;
        const line = location !== null && typeof location === 'object'
            ? Reflect.get(location, 'line')
            : undefined;
        const column = location !== null && typeof location === 'object'
            ? Reflect.get(location, 'column')
            : undefined;
        const clean = message
            .replace(/^Error transforming .+?:\s*/, '')
            .replace(/\s*\(\d+:\d+\)\s*$/, '')
            .trim();
        if (match) {
            return new TransformError(clean, filename, Number(match[1]), Number(match[2]));
        }
        if (typeof line === 'number' && Number.isInteger(line) && line >= 1 &&
            typeof column === 'number' && Number.isInteger(column) && column >= 0) {
            // Sucrase's lowering diagnostics carry a zero-based column in loc;
            // normalize it to the one-based column used by TransformError.
            return new TransformError(clean, filename, line, column + 1);
        }
        return err(ErrorKind.TransformError, `Transform failed (${filename}): ${clean}`);
    }
}

/**
 * Extract the sourceMappingURL from the complete last source line. String
 * callers already own the source, so retaining a long data URL or path here is
 * cheap and avoids silently truncating a valid annotation. Byte callers keep
 * their bounded tail scan below so multi-MB files are not decoded wholesale.
 */
function embeddedSourceMapUrl(code: string): string | undefined {
    let end = code.length;
    while (end > 0) {
        const ch = code.charCodeAt(end - 1);
        if (ch !== 10 && ch !== 13 && ch !== 32 && ch !== 9) break;
        end--;
    }
    const lineStart = Math.max(code.lastIndexOf('\n', end - 1), code.lastIndexOf('\r', end - 1)) + 1;
    return matchSourceMapAnnotation(code.slice(lineStart, end), lineStart === 0);
}

const INLINE_SOURCEMAP_TAIL_BYTES = 4096;

/**
 * Tail variant for byte pipelines. When the window begins mid-line
 * (lineStart === 0) the full-line match is unavailable, so the annotation is
 * matched end-anchored instead — minified single-line bundles end with it
 * glued after code.
 */
function embeddedSourceMapUrlFromTail(tail: string): string | undefined {
    let end = tail.length;
    while (end > 0) {
        const ch = tail.charCodeAt(end - 1);
        if (ch !== 10 && ch !== 13 && ch !== 32 && ch !== 9) break;
        end--;
    }
    const lineStart = Math.max(tail.lastIndexOf('\n', end - 1), tail.lastIndexOf('\r', end - 1)) + 1;
    return matchSourceMapAnnotation(tail.slice(lineStart, end), lineStart === 0);
}

/** Full-line first; end-anchored only where the line start is provably present. */
const SOURCEMAP_FULL_LINE = /^[\t ]*\/\/[#@][\t ]*sourceMappingURL=([^\s]+)[\t ]*$/;
const SOURCEMAP_END_ANCHORED = /\/\/[#@][\t ]*sourceMappingURL=([^\s]+)[\t ]*$/;

function matchSourceMapAnnotation(line: string, mayBeTruncatedHead: boolean): string | undefined {
    const fullLine = SOURCEMAP_FULL_LINE.exec(line);
    if (fullLine) return fullLine[1];
    if (mayBeTruncatedHead) {
        const endAnchored = SOURCEMAP_END_ANCHORED.exec(line);
        if (endAnchored) return endAnchored[1];
    }
    return undefined;
}

function hasBundleFeatureCandidate(source: string | Uint8Array): boolean {
    const hasRawSpecifier = typeof source === 'string'
        ? source.includes(BUNDLE_SPECIFIER)
        : algorithm.bytesIndexOf(source, BUNDLE_SPECIFIER_BYTES) !== -1;
    if (!hasRawSpecifier) {
        const hasEscape = typeof source === 'string'
            ? source.includes('\\')
            : algorithm.bytesIndexOf(source, ESCAPE_BYTE) !== -1;
        if (!hasEscape || !hasEscapedBundleLiteral(source)) return false;
    }
    return true;
}

function hasEscapedBundleLiteral(source: string | Uint8Array): boolean {
    for (let index = 0; index < source.length; index++) {
        const quote = codeAt(source, index);
        if ((quote !== 34 && quote !== 39 && quote !== 96) ||
            (codeAt(source, index + 1) !== 98 && codeAt(source, index + 1) !== 92)) continue;

        let end = index + 1;
        let hasEscape = false;
        while (end < source.length && end - index <= 128) {
            const code = codeAt(source, end);
            if (code === quote) {
                if (hasEscape) {
                    const token = typeof source === 'string'
                        ? source.slice(index, end + 1)
                        : engine.decodeString(source.subarray(index, end + 1));
                    if (decodeStringToken(token, 0, token.length) === BUNDLE_SPECIFIER) return true;
                }
                break;
            }
            if (code === 10 || code === 13 || code === 0x2028 || code === 0x2029) break;
            if (code === 92) {
                hasEscape = true;
                const next = codeAt(source, end + 1);
                if (next === 10 || next === 13 || next === 0x2028 || next === 0x2029 ||
                    (next === 0xe2 && codeAt(source, end + 2) === 0x80 &&
                        (codeAt(source, end + 3) === 0xa8 || codeAt(source, end + 3) === 0xa9))) return true;
                end++;
            }
            end++;
        }
        if (end - index > 128) return true;
    }
    return false;
}

function codeAt(source: string | Uint8Array, index: number): number {
    return typeof source === 'string' ? source.charCodeAt(index) : source[index]!;
}

function sourceKind(filename: string, lang?: string): number {
    if (lang) {
        switch (lang.toLowerCase()) {
            case 'ts':
            case 'mts': return KIND_TS;
            case 'tsx': return KIND_TSX;
            case 'jsx': return KIND_JSX;
            case 'cts': return KIND_CTS;
            case 'json': return KIND_JSON;
            default: return KIND_OTHER;
        }
    }
    switch (moduleExtension(filename)) {
        case '.ts':
        case '.mts': return KIND_TS;
        case '.cts': return KIND_CTS;
        case '.tsx': return KIND_TSX;
        case '.jsx': return KIND_JSX;
        case '.json': return KIND_JSON;
        default: return KIND_OTHER;
    }
}

function oxcLang(kind: number): string {
    switch (kind) {
        case KIND_TS: return 'ts';
        case KIND_CTS: return 'cts';
        case KIND_TSX: return 'tsx';
        case KIND_JSX: return 'jsx';
        default: return 'js';
    }
}

function stripShebang(code: string): string {
    if (code.length < 2 || code.charCodeAt(0) !== 35 || code.charCodeAt(1) !== 33) {
        return code;
    }
    for (let index = 2; index < code.length; index++) {
        const character = code.charCodeAt(index);
        if (character === 10 || character === 13 || character === 0x2028 || character === 0x2029) {
            return code.slice(index);
        }
    }
    return '';
}

function hasShebang(bytes: Uint8Array): boolean {
    return bytes.byteLength >= 2 && bytes[0] === 35 && bytes[1] === 33;
}

/** Reject malformed source before decoding a transform fallback. */
export function rejectNonUtf8(bytes: Uint8Array, filename: string): void {
    const bad = firstInvalidUtf8(bytes);
    if (bad < 0) return;
    let line = 1;
    let column = 0;
    for (let i = 0; i < bad; i++) {
        if (bytes[i] === 10) { line++; column = 0; } else { column++; }
    }
    const hex = bytes[bad].toString(16).padStart(2, '0');
    throw new TransformError(
        `source is not valid UTF-8 (byte 0x${hex} at offset ${bad}); `
        + 'save the file as UTF-8',
        filename, line, column,
    );
}

/**
 * Byte offset of the first invalid UTF-8 sequence, or -1. Valid OXC input
 * bypasses this validator, so it is exported for direct tests.
 */
export function firstInvalidUtf8(bytes: Uint8Array): number {
    const len = bytes.byteLength;
    let i = 0;
    while (i < len) {
        const b = bytes[i];
        if (b < 0x80) { i++; continue; }
        let need: number;
        let min: number;
        if (b >= 0xc2 && b <= 0xdf) { need = 1; min = 0x80; }
        else if (b >= 0xe0 && b <= 0xef) { need = 2; min = 0x800; }
        else if (b >= 0xf0 && b <= 0xf4) { need = 3; min = 0x10000; }
        else return i; // 0x80-0xc1 continuation/overlong lead, or 0xf5-0xff
        if (i + need > len - 1) return i;                // truncated sequence
        let cp = b & (need === 1 ? 0x1f : need === 2 ? 0x0f : 0x07);
        for (let k = 1; k <= need; k++) {
            const c = bytes[i + k];
            if ((c & 0xc0) !== 0x80) return i;
            cp = (cp << 6) | (c & 0x3f);
        }
        if (cp < min) return i;                          // overlong
        if (cp >= 0xd800 && cp <= 0xdfff) return i;      // surrogate half
        if (cp > 0x10ffff) return i;                     // out of range
        i += need + 1;
    }
    return -1;
}
