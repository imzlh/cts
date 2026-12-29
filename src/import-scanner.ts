import type { OxcTranspiler } from './oxc';
import {
    analyzeJavaScript, extractImportRequests, hasRuntimeExportCandidate,
    isWasmPath, requestSpecifiers, type RuntimeExportAnalysis,
} from './scan';
import { ModuleOperation, type ImportRequest, type SourceRequest } from './types';
import { scanWasmImportModules } from './wasm-imports';
import { errMsg, log, readBytes, readText } from './utils';
import { ErrorKind } from './errors';
import { moduleExtension } from './utils/path';

const engine = import.meta.use('engine');

export interface SourceAnalysis {
    readonly requests: readonly ImportRequest[];
    readonly featureFlags?: number;
    readonly runtimeExports?: RuntimeExportAnalysis;
}

export interface SourceAnalysisHint extends SourceAnalysis {
    readonly sourceDigest: string;
    readonly lang?: string;
}

function scanSyntax(localPath: string, lang?: string) {
    const language = lang ? (lang.startsWith('.') ? lang.slice(1) : lang).toLowerCase() : moduleExtension(localPath).slice(1);
    const tsx = language === 'tsx' || language === 'mtsx' || language === 'ctsx';
    const typescript = tsx || language === 'ts' || language === 'mts' || language === 'cts';
    return {
        typescript,
        jsx: tsx || language === 'jsx',
        keepUnusedImports: language === 'cts',
    };
}

function hasImportRequestCandidate(source: string): boolean {
    return source.includes('\\u') || source.includes('import') || source.includes('require') ||
        source.includes('export') && source.includes('from');
}

export class ImportScanner {
    private fallbackLogged = false;

    constructor(private readonly oxc: OxcTranspiler | null) {}

    scanFile(localPath: string, lang?: string, strict = false): string[] {
        return this.scanFileResult(localPath, lang, strict) ?? [];
    }

    scanFileResult(localPath: string, lang?: string, strict = false): string[] | null {
        const requests = this.scanRequestsFileResult(localPath, lang, strict);
        return requests === null ? null : requestSpecifiers(requests);
    }

    scanRequestsFileResult(localPath: string, lang?: string, strict = false): readonly ImportRequest[] | null {
        try {
            return this.scanRequestsBytes(readBytes(localPath), localPath, lang, strict);
        } catch (e) {
            if (e instanceof Error && e.kind === ErrorKind.TransformError) throw e;
            log.debug('scan', () => `read fail ${localPath}: ${errMsg(e)}`);
            if (strict) throw e;
            return null;
        }
    }

    scanBytes(bytes: Uint8Array, localPath: string, lang?: string, strict = false): string[] {
        return requestSpecifiers(this.scanRequestsBytes(bytes, localPath, lang, strict));
    }

    scanSource(source: string, localPath: string, lang?: string, strict = false): string[] {
        return requestSpecifiers(this.scanRequests(source, localPath, lang, strict));
    }

    scanRequests(
        source: string,
        localPath: string,
        lang?: string,
        strict = false,
        fallbackRequests?: readonly SourceRequest[],
    ): readonly SourceRequest[] {
        if (this.oxc) {
            try {
                const requests = this.oxc.scanRequests(source, localPath, lang);
                if (requests !== null) return requests;
            } catch (e) {
                if (e instanceof Error && e.kind === ErrorKind.TransformError) throw e;
                log.debug('oxc', () => `scanRequests ${localPath}: ${errMsg(e)}`);
            }
            if (!this.fallbackLogged) {
                this.fallbackLogged = true;
                log.debug('oxc', () => `structured scan fallback to sucrase (first: ${localPath})`);
            }
        }
        if (fallbackRequests !== undefined) return fallbackRequests;
        const { typescript, jsx, keepUnusedImports } = scanSyntax(localPath, lang);
        return extractImportRequests(source, typescript, strict, { keepUnusedImports, jsx: !typescript || jsx });
    }

    scanRequestsBytes(
        bytes: Uint8Array,
        localPath: string,
        lang?: string,
        strict = false,
        fallbackRequests?: readonly SourceRequest[],
    ): readonly ImportRequest[] {
        if (lang === 'wasm' || (!lang && isWasmPath(localPath))) {
            return scanWasmImportModules(bytes, strict).map(specifier => ({
                specifier, operation: ModuleOperation.StaticImport,
            }));
        }
        if (this.oxc) {
            try {
                const requests = this.oxc.scanRequestsBytes(bytes, localPath, lang);
                if (requests !== null) return requests;
            } catch (e) {
                if (e instanceof Error && e.kind === ErrorKind.TransformError) throw e;
                log.debug('oxc', () => `scanRequestsBytes ${localPath}: ${errMsg(e)}`);
            }
        }
        if (!this.oxc && fallbackRequests !== undefined) return fallbackRequests;
        return this.scanRequests(engine.decodeString(bytes), localPath, lang, strict, fallbackRequests);
    }

    analyzeRequestsBytes(
        bytes: Uint8Array,
        localPath: string,
        lang?: string,
        strict = false,
        deferSyntaxValidation = false,
    ): SourceAnalysis {
        const { typescript, jsx } = scanSyntax(localPath, lang);
        if (typescript || jsx || lang === 'wasm' || (!lang && isWasmPath(localPath))) {
            return { requests: this.scanRequestsBytes(bytes, localPath, lang, strict) };
        }
        if (this.oxc) {
            const analysis = this.oxc.analyzeSourceBytes(bytes, localPath, lang);
            if (analysis) return analysis;
            const requests = this.oxc.scanRequestsBytes(bytes, localPath, lang);
            if (requests) return { requests };
        }
        return this.analyzeRequests(engine.decodeString(bytes), localPath, lang, strict, deferSyntaxValidation);
    }

    analyzeRequests(
        source: string,
        localPath: string,
        lang?: string,
        strict = false,
        deferSyntaxValidation = false,
    ): SourceAnalysis {
        const { typescript, jsx } = scanSyntax(localPath, lang);
        if (typescript || jsx || lang === 'wasm' || (!lang && isWasmPath(localPath))) {
            return { requests: this.scanRequests(source, localPath, lang, strict) };
        }
        if (this.oxc) {
            const analysis = this.oxc.analyzeSource(source, localPath, lang);
            if (analysis) return analysis;
            const requests = this.oxc.scanRequests(source, localPath, lang);
            if (requests) return { requests };
        }
        if (deferSyntaxValidation && !hasImportRequestCandidate(source)) {
            if (source.includes('@')) return { requests: [] };
            return {
                requests: [], featureFlags: 0,
                runtimeExports: hasRuntimeExportCandidate(source) ? undefined : { openExports: false },
            };
        }
        return analyzeJavaScript(source, strict) ?? { requests: [] };
    }

    scanTextFile(localPath: string, lang?: string): string[] {
        try {
            return this.scanSource(readText(localPath), localPath, lang);
        } catch (e) {
            if (e instanceof Error && e.kind === ErrorKind.TransformError) throw e;
            log.debug('scan', () => `readText fail ${localPath}: ${errMsg(e)}`);
            return [];
        }
    }
}
