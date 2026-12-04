import type { OxcTranspiler } from './oxc';
import { extractImportRequests, requestSpecifiers, isTsLikePath, isWasmPath } from './scan';
import { ModuleOperation, type ImportRequest, type SourceRequest } from './types';
import { scanWasmImportModules } from './wasm-imports';
import { errMsg, log, readBytes, readText } from './utils';
import { ErrorKind } from './errors';

const engine = import.meta.use('engine');

function isTypeScriptLanguage(lang: string | undefined, localPath: string): boolean {
    if (!lang) return isTsLikePath(localPath);
    const normalized = (lang.startsWith('.') ? lang.slice(1) : lang).toLowerCase();
    return normalized === 'ts' || normalized === 'tsx' || normalized === 'cts' || normalized === 'mts';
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
        return fallbackRequests ?? extractImportRequests(source, isTypeScriptLanguage(lang, localPath), strict, {
            keepUnusedImports: lang
                ? (lang.startsWith('.') ? lang.slice(1) : lang).toLowerCase() === 'cts'
                : localPath.endsWith('.cts'),
        });
    }

    scanRequestsBytes(
        bytes: Uint8Array,
        localPath: string,
        lang?: string,
        strict = false,
        fallbackRequests?: readonly SourceRequest[],
    ): readonly ImportRequest[] {
        if (isWasmPath(localPath) && (!lang || lang === 'wasm')) {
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
