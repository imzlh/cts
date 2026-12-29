import { ModuleOperation, type ImportRequest, type SourceImportRequest, type SourceRequest, type SourceUnknownRuntimeImportRequest } from './types';
import { parse, type File } from '../deps/sucrase/src/parser';
import {
    IdentifierRole,
    isDeclaration,
    isFunctionScopedDeclaration,
    isTopLevelDeclaration,
} from '../deps/sucrase/src/parser/tokenizer';
import { TokenType as tt } from '../deps/sucrase/src/parser/tokenizer/types';
import { ContextualKeyword } from '../deps/sucrase/src/parser/tokenizer/keywords';
import { getIdentifierName } from '../deps/sucrase/src/util/getLiteralName';
import { moduleExtension } from './utils/path';

/** Per-statement window for hasImportAttributes (was 4000 — too small for minified bundles). */
const STATEMENT_SCAN_CAP = 64 * 1024;
const RUNTIME_EXPORT_COMPLETION_PREFIX = '__ctsModuleExportsComplete';
export const DEFAULT_RUNTIME_EXPORT_COMPLETION_BINDING = `${RUNTIME_EXPORT_COMPLETION_PREFIX}0`;

export enum SourceFeature {
    Decorators = 1,
    BundleImport = 2,
}

export interface JavaScriptAnalysis {
    featureFlags: number;
    requests: readonly SourceRequest[];
    runtimeExports?: RuntimeExportAnalysis;
}

interface ImportScanOptions {
    includeTypeOnlyImports?: boolean;
    keepUnusedImports?: boolean;
    jsx?: boolean;
    runtimeExports?: boolean;
}

/**
 * Imports of compile-time-only modules must not become resolver edges. Keep
 * this list deliberately narrower than the Bun builtin family: unknown Bun
 * builtins still need to fail closed when they are real runtime imports.
 */
export function isCompileTimeOnlyImport(specifier: string): boolean {
    return specifier === 'bun:bundle';
}

export function extractImports(
    source: string,
    isTs = true,
    strict = false,
    options: ImportScanOptions = {},
): string[] {
    return requestSpecifiers(extractImportRequests(source, isTs, strict, options));
}

export function requestSpecifiers(requests: readonly ImportRequest[]): string[] {
    const specifiers = new Set<string>();
    for (const request of requests) {
        if (request.specifier !== null) specifiers.add(request.specifier);
    }
    return [...specifiers];
}

export function extractImportRequests(
    source: string,
    isTs = true,
    strict = false,
    options: ImportScanOptions = {},
): SourceRequest[] {
    let file: ReturnType<typeof parse>;
    try {
        file = parse(source, options.jsx ?? true, isTs, false);
    } catch (e) {
        if (strict) throw e;
        return [];
    }

    return analyzeImportsFromFile(source, file, options).requests;
}

export function analyzeJavaScript(source: string, strict = false): JavaScriptAnalysis | null {
    let file: File;
    try {
        file = parse(source, true, false, false);
    } catch (error) {
        if (strict) throw error;
        return null;
    }
    return analyzeImportsFromFile(source, file, { runtimeExports: true });
}

export function analyzeImportsFromFile(
    source: string,
    file: File,
    options: ImportScanOptions = {},
): { requests: SourceRequest[]; featureFlags: number; runtimeExports?: RuntimeExportAnalysis } {
    const tokens = file.tokens;
    const runtime = options.runtimeExports === true && hasRuntimeExportCandidate(source);
    const bindings = runtime || source.includes('require') || source.includes('\\u')
        ? collectHostBindings(source, file, runtime) : undefined;
    const requests: SourceRequest[] = [];
    let featureFlags = 0;
    const collect = (request: SourceRequest, typeOnly = false): void => {
        if (request.specifier === 'bun:bundle') {
            featureFlags |= SourceFeature.BundleImport;
            if (!options.includeTypeOnlyImports) return;
        }
        if (!typeOnly || options.includeTypeOnlyImports) requests.push(request);
    };

    const tokenCount = tokens.length;
    for (let tokenIndex = 0; tokenIndex < tokenCount; tokenIndex++) {
        const tok = tokens[tokenIndex];
        if (!tok) continue;
        if (tok.type === tt.at) {
            featureFlags |= SourceFeature.Decorators;
            continue;
        }
        if (tok.type === tt._import || tok.type === tt._export) {
            const isImport = tok.type === tt._import;
            const next = tokens[tokenIndex + 1];
            if (!next) continue;
            if (isImport && next.type === tt.parenL) {
                const request = callImportRequestAt(tokens, source, tokenIndex + 1, ModuleOperation.DynamicImport, tok.start);
                if (request !== null) collect(request, tok.isType);
                continue;
            }
            const typeOnly = next.type === tt.name && next.contextualKeyword === ContextualKeyword._type &&
                next.identifierRole !== IdentifierRole.ImportDeclaration;
            const start = tokenIndex + (typeOnly ? 2 : 1);
            if (isImport) {
                const assignment = importEqualsRequireRequest(tokens, source, start);
                if (assignment) {
                    collect(assignment, typeOnly);
                    continue;
                }
            }
            const specIndex = isImport && next.type === tt.string ? tokenIndex + 1 : findFromString(tokens, start, isImport);
            if (specIndex === -1) continue;
            const specToken = tokens[specIndex]!;
            const specifier = decodeStringToken(source, specToken.start, specToken.end);
            const erased = typeOnly || (!options.keepUnusedImports && !(isImport
                ? hasRuntimeImportSpecifier(tokens, start, specIndex)
                : hasRuntimeExportSpecifier(tokens, start, specIndex)));
            if (erased && !isImport) {
                if (specifier === 'bun:bundle') featureFlags |= SourceFeature.BundleImport;
                continue;
            }
            collect({
                specifier, operation: ModuleOperation.StaticImport,
                ...staticImportAttributes(tokens, source, specIndex + 1, specToken.end),
                specifierStart: specToken.start, specifierEnd: specToken.end,
            }, erased);
            continue;
        }
        if (tok.type !== tt.name || tok.isType || tok.identifierRole !== IdentifierRole.Access ||
            !isRequireToken(source, tok.start, tok.end)) continue;
        const parenIndex = requireCallParenIndex(tokens, tokenIndex);
        if (parenIndex < 0) continue;
        if (tokens[parenIndex]?.type !== tt.parenL || !isRequireCall(tokens, tokenIndex, parenIndex) ||
            isShadowed(bindings?.requireShadows, tokenIndex)) continue;
        const request = callImportRequestAt(tokens, source, parenIndex, ModuleOperation.Require, tok.start);
        if (request !== null) collect(request);
    }
    if (!options.runtimeExports || featureFlags !== 0) return { requests, featureFlags };
    const runtimeExports = bindings?.openExports ? {
        openExports: true,
        completionBinding: bindings.completionConflict
            ? completionBindingName([{ source, file }]) : DEFAULT_RUNTIME_EXPORT_COMPLETION_BINDING,
    } : { openExports: false };
    return { requests, featureFlags, runtimeExports };
}

/** Skip whitespace and // or /* *\/ comments starting at idx. */
function skipWsAndComments(source: string, idx: number, end: number): number {
    let i = idx;
    while (i < end) {
        const c = source.charCodeAt(i);
        if (isWs(c)) { i++; continue; }
        if (c === 47 && i + 1 < end) {
            const n1 = source.charCodeAt(i + 1);
            if (n1 === 47) {
                i += 2;
                while (i < end && source.charCodeAt(i) !== 10) i++;
                continue;
            }
            if (n1 === 42) {
                i += 2;
                while (i + 1 < end && !(source.charCodeAt(i) === 42 && source.charCodeAt(i + 1) === 47)) i++;
                i += 2;
                continue;
            }
        }
        break;
    }
    return i;
}

/**
 * Import attrs present? Linear scan only (no full TS parse).
 * False positives are safe (they only disable bytecode reuse); a false negative
 * lets a warm .jsc erase attributes, so the per-statement scan window fails
 * OPEN — hitting the cap reports true rather than missing a trailing `with`.
 */
export function hasImportAttributes(source: string, _isTs = true): boolean {
    const n = source.length;
    let i = 0;
    while (i < n) {
        const c = source.charCodeAt(i);
        // Skip // and /* */ comments so "with" inside them is ignored.
        if (c === 47 && i + 1 < n) {
            const n1 = source.charCodeAt(i + 1);
            if (n1 === 47) {
                i += 2;
                while (i < n && source.charCodeAt(i) !== 10) i++;
                continue;
            }
            if (n1 === 42) {
                i += 2;
                while (i + 1 < n && !(source.charCodeAt(i) === 42 && source.charCodeAt(i + 1) === 47)) i++;
                i += 2;
                continue;
            }
        }
        // Skip string / template literals.
        if (c === 34 || c === 39 || c === 96) {
            const q = c;
            i++;
            while (i < n) {
                const ch = source.charCodeAt(i);
                if (ch === 92) { i += 2; continue; }
                if (ch === q) { i++; break; }
                i++;
            }
            continue;
        }
        // import / export … with {  |  assert {
        if ((c === 105 || c === 101) && isWordAt(source, i, c === 105 ? 'import' : 'export')) {
            const kwLen = 6;
            const capped = i + STATEMENT_SCAN_CAP;
            const end = Math.min(n, capped);
            let j = i + kwLen;
            let depth = 0;
            let sawEnd = false;
            while (j < end) {
                const cj = source.charCodeAt(j);
                if (cj === 34 || cj === 39 || cj === 96) {
                    const q = cj;
                    j++;
                    while (j < end) {
                        const ch = source.charCodeAt(j);
                        if (ch === 92) { j += 2; continue; }
                        if (ch === q) { j++; break; }
                        j++;
                    }
                    // After a string in an import/export, accept with/assert {.
                    // Comments may sit between the specifier and the keyword.
                    j = skipWsAndComments(source, j, end);
                    if (isWordAt(source, j, 'with') || isWordAt(source, j, 'assert')) {
                        let k = j + (source.charCodeAt(j) === 119 ? 4 : 6);
                        k = skipWsAndComments(source, k, end);
                        if (k < end && source.charCodeAt(k) === 123) return true;
                    }
                    continue;
                }
                if (cj === 123) depth++;
                else if (cj === 125) depth = Math.max(0, depth - 1);
                else if (cj === 59 && depth === 0) { sawEnd = true; break; }
                j++;
            }
            // Statement longer than the cap: cannot prove there is no `with`.
            if (!sawEnd && capped < n) return true;
            i = j;
            continue;
        }
        i++;
    }
    return false;
}

function isWs(c: number): boolean {
    return c === 32 || c === 9 || c === 10 || c === 13;
}

function isIdentBoundary(source: string, idx: number): boolean {
    if (idx >= source.length) return true;
    const c = source.charCodeAt(idx);
    return !((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 36 || c === 95);
}

function isWordAt(source: string, idx: number, word: string): boolean {
    if (idx + word.length > source.length) return false;
    // The word must not start mid-identifier: an identifier-continue char
    // immediately before disqualifies it (boundary = not identifier-continue).
    if (idx > 0 && !isIdentBoundary(source, idx - 1) && !isWs(source.charCodeAt(idx - 1))) return false;
    for (let k = 0; k < word.length; k++) {
        if (source.charCodeAt(idx + k) !== word.charCodeAt(k)) return false;
    }
    return isIdentBoundary(source, idx + word.length);
}

type Tokens = ReturnType<typeof parse>['tokens'];
type Scopes = ReturnType<typeof parse>['scopes'];

interface HostUses {
    readonly shadows: Scopes;
    readonly accesses: number[];
}

function collectHostBindings(source: string, { tokens, scopes }: File, runtime: boolean) {
    const hosts = new Map<string, HostUses>();
    const scopeStack: Scopes = [];
    const functionScopes: Scopes = [];
    let scopeIndex = scopes.length - 1;
    let completionConflict = false;
    // Scopes are appended on close, so reverse traversal visits enclosing ranges first.
    for (let tokenIndex = tokens.length - 1; tokenIndex >= 0; tokenIndex--) {
        const token = tokens[tokenIndex];
        if (!token || token.type !== tt.name || token.end - token.start < 4) continue;
        const first = source[token.start];
        if (first !== 'r' && first !== '\\' && first !== 'e' && first !== 'm' && first !== '_') continue;
        const raw = source.slice(token.start, token.end);
        const name = raw.includes('\\u') ? getIdentifierName(source, token) : raw;
        if (name === DEFAULT_RUNTIME_EXPORT_COMPLETION_BINDING) {
            completionConflict = true;
            continue;
        }
        if (token.isType) continue;
        if (name !== 'require' && (!runtime || name !== 'module' && name !== 'exports' && name !== 'eval')) continue;
        let host = hosts.get(name);
        if (!host) {
            host = { shadows: [], accesses: [] };
            hosts.set(name, host);
        }
        const role = token.identifierRole;
        if (role === IdentifierRole.Access || role === IdentifierRole.ExportAccess ||
            role === IdentifierRole.ObjectShorthand) {
            if (name === 'require') continue;
            const previous = tokens[tokenIndex - 1];
            if (name === 'eval' ? isDirectEvalCall(tokens, tokenIndex) :
                previous?.type !== tt.dot && previous?.type !== tt.questionDot) {
                host.accesses.push(tokenIndex);
            }
            continue;
        }
        if (role !== IdentifierRole.ImportDeclaration && !isDeclaration(token)) continue;
        while (scopeStack.length > 0 && scopeStack[scopeStack.length - 1].startTokenIndex > tokenIndex) {
            if (scopeStack.pop()!.isFunctionScope) functionScopes.pop();
        }
        while (scopeIndex >= 0 && scopes[scopeIndex].endTokenIndex > tokenIndex) {
            const scope = scopes[scopeIndex--];
            if (scope.startTokenIndex > tokenIndex) continue;
            scopeStack.push(scope);
            if (scope.isFunctionScope) functionScopes.push(scope);
        }
        const candidates = isFunctionScopedDeclaration(token) ? functionScopes : scopeStack;
        const scope = isTopLevelDeclaration(token) ? scopes[scopes.length - 1] : candidates[candidates.length - 1];
        if (scope && host.shadows[host.shadows.length - 1] !== scope) host.shadows.push(scope);
    }
    let openExports = false;
    for (const { shadows, accesses } of hosts.values()) {
        shadows.sort((first, second) => second.startTokenIndex - first.startTokenIndex);
        for (let index = accesses.length - 1; !openExports && index >= 0; index--) {
            openExports = !isShadowed(shadows, accesses[index]!);
        }
    }
    return { requireShadows: hosts.get('require')?.shadows, openExports, completionConflict };
}

function isShadowed(shadows: Scopes | undefined, tokenIndex: number): boolean {
    if (!shadows) return false;
    while (shadows.length > 0) {
        const scope = shadows[shadows.length - 1]!;
        if (scope.startTokenIndex > tokenIndex) return false;
        if (scope.endTokenIndex > tokenIndex) return true;
        shadows.pop();
    }
    return false;
}

function isDirectEvalCall(tokens: Tokens, tokenIndex: number): boolean {
    let left = tokenIndex;
    let right = tokenIndex;
    while (tokens[left - 1]?.type === tt.parenL && tokens[left - 1]?.contextId === null &&
        tokens[right + 1]?.type === tt.parenR && tokens[right + 1]?.contextId === null) {
        left--;
        right++;
    }
    return tokens[left - 1]?.type !== tt._new && tokens[right + 1]?.type === tt.parenL;
}

function completionBindingName(
    sources: readonly { source: string; file: ReturnType<typeof parse> }[],
): string {
    const used = new Set<string>();
    for (const { source, file } of sources) {
        if (!source.includes(RUNTIME_EXPORT_COMPLETION_PREFIX) && !source.includes('\\u')) continue;
        for (const token of file.tokens) {
            if (token.type !== tt.name || token.end - token.start < DEFAULT_RUNTIME_EXPORT_COMPLETION_BINDING.length) continue;
            const rawName = source.slice(token.start, token.end);
            if (!rawName.startsWith(RUNTIME_EXPORT_COMPLETION_PREFIX) && !rawName.includes('\\u')) continue;
            const name = rawName.includes('\\u') ? getIdentifierName(source, token) : rawName;
            if (name.startsWith(RUNTIME_EXPORT_COMPLETION_PREFIX)) used.add(name);
        }
    }
    for (let index = 0; ; index++) {
        const name = `${RUNTIME_EXPORT_COMPLETION_PREFIX}${index}`;
        if (!used.has(name)) return name;
    }
}

export interface RuntimeExportAnalysis {
    readonly openExports: boolean;
    readonly completionBinding?: string;
}

export function hasRuntimeExportCandidate(source: string): boolean {
    return source.includes('module') || source.includes('exports') || source.includes('eval') || source.includes('\\u');
}

/** Analyze runtime CommonJS exports and choose a collision-free completion binding. */
export function analyzeRuntimeExports(source: string, ...additionalSources: readonly string[]): RuntimeExportAnalysis {
    if (!hasRuntimeExportCandidate(source) && additionalSources.every(value => !hasRuntimeExportCandidate(value))) {
        return { openExports: false };
    }
    let file: ReturnType<typeof parse> | undefined;
    try {
        file = parse(source, true, false, false);
    } catch {
        file = undefined;
    }
    const openExports = file === undefined || collectHostBindings(source, file, true).openExports;
    if (!openExports) return { openExports: false };

    const parsed = new Map<string, ReturnType<typeof parse>>();
    if (file) parsed.set(source, file);
    for (const additional of additionalSources) {
        if (parsed.has(additional)) continue;
        try {
            parsed.set(additional, parse(additional, true, true, false));
        } catch {
            // Invalid source cannot contribute a binding that would compile.
        }
    }
    const sources = [...parsed].map(([source, file]) => ({ source, file }));
    return {
        openExports: true,
        completionBinding: completionBindingName(sources),
    };
}

/** Whether source references the lexical CommonJS hosts that can publish names at runtime. */
export function mayCreateRuntimeExports(source: string): boolean {
    let file: ReturnType<typeof parse>;
    try {
        file = parse(source, true, false, false);
    } catch {
        return true;
    }
    return collectHostBindings(source, file, true).openExports;
}

export function decodeStringToken(source: string, start: number, end: number): string {
    const contentStart = start + 1;
    const contentEnd = end - 1;
    const isTemplate = source.charCodeAt(start) === 96;
    const content = source.slice(contentStart, contentEnd);
    const firstSlash = content.indexOf('\\');
    if (firstSlash === -1) return isTemplate ? content.replace(/\r\n?/g, '\n') : content;

    let value = content.slice(0, firstSlash);
    if (isTemplate) value = value.replace(/\r\n?/g, '\n');
    let i = contentStart + firstSlash;
    while (i < contentEnd) {
        const code = source.charCodeAt(i++);
        if (code !== 92) {
            if (isTemplate && code === 13) {
                value += '\n';
                if (source.charCodeAt(i) === 10) i++;
            } else value += String.fromCharCode(code);
            continue;
        }
        if (i >= contentEnd) {
            value += '\\';
            break;
        }

        const escaped = source.charCodeAt(i++);
        if (escaped === 10 || escaped === 0x2028 || escaped === 0x2029) continue;
        if (escaped === 13) {
            if (source.charCodeAt(i) === 10) i++;
            continue;
        }
        if (escaped >= 48 && escaped <= 55) {
            let charCode = escaped - 48;
            const limit = escaped <= 51 ? 3 : 2;
            let digits = 1;
            while (digits < limit && i < contentEnd) {
                const next = source.charCodeAt(i);
                if (next < 48 || next > 55) break;
                charCode = charCode * 8 + next - 48;
                digits++;
                i++;
            }
            value += String.fromCharCode(charCode);
            continue;
        }

        switch (escaped) {
            case 98: value += '\b'; break;
            case 102: value += '\f'; break;
            case 110: value += '\n'; break;
            case 114: value += '\r'; break;
            case 116: value += '\t'; break;
            case 118: value += '\v'; break;
            case 120: {
                const decoded = decodeFixedHex(source, i, 2, contentEnd);
                if (decoded === null) value += '\\x';
                else {
                    value += String.fromCharCode(decoded);
                    i += 2;
                }
                break;
            }
            case 117: {
                if (source.charCodeAt(i) === 123) {
                    const escapeStart = i + 1 - contentStart;
                    const close = content.indexOf('}', escapeStart);
                    const raw = close === -1 ? '' : content.slice(escapeStart, close);
                    const decoded = raw.length > 0 ? decodeHex(raw) : null;
                    if (decoded === null || decoded > 0x10ffff) value += '\\u';
                    else {
                        value += String.fromCodePoint(decoded);
                        i = contentStart + close + 1;
                    }
                } else {
                    const decoded = decodeFixedHex(source, i, 4, contentEnd);
                    if (decoded === null) value += '\\u';
                    else {
                        value += String.fromCharCode(decoded);
                        i += 4;
                    }
                }
                break;
            }
            default: value += String.fromCharCode(escaped);
        }
    }
    return value;
}

function decodeFixedHex(source: string, start: number, length: number, end: number): number | null {
    if (start + length > end) return null;
    let value = 0;
    for (let i = start; i < start + length; i++) {
        const digit = hexDigit(source.charCodeAt(i));
        if (digit === -1) return null;
        value = value * 16 + digit;
    }
    return value;
}

function decodeHex(raw: string): number | null {
    let value = 0;
    for (let i = 0; i < raw.length; i++) {
        const digit = hexDigit(raw.charCodeAt(i));
        if (digit === -1) return null;
        value = value * 16 + digit;
    }
    return value;
}

function hexDigit(code: number): number {
    if (code >= 48 && code <= 57) return code - 48;
    if (code >= 65 && code <= 70) return code - 55;
    if (code >= 97 && code <= 102) return code - 87;
    return -1;
}

export function isTsLikePath(filename: string): boolean {
    const ext = moduleExtension(filename);
    return ext === '.ts' || ext === '.mts' || ext === '.cts' ||
        ext === '.tsx' || ext === '.mtsx' || ext === '.ctsx';
}

export function isScannablePath(filename: string): boolean {
    const ext = moduleExtension(filename);
    return ext === '.ts' || ext === '.mts' || ext === '.cts' ||
        ext === '.js' || ext === '.mjs' || ext === '.cjs' ||
        ext === '.tsx' || ext === '.jsx';
}

export function isWasmPath(filename: string): boolean {
    return moduleExtension(filename) === '.wasm';
}

function isRequireToken(source: string, start: number, end: number): boolean {
    if (end - start > 7 && (source.charCodeAt(start) === 114 || source.charCodeAt(start) === 92)) {
        return getIdentifierName(source, { start, end }) === 'require';
    }
    return end - start === 7 &&
        source.charCodeAt(start) === 114 &&
        source.charCodeAt(start + 1) === 101 &&
        source.charCodeAt(start + 2) === 113 &&
        source.charCodeAt(start + 3) === 117 &&
        source.charCodeAt(start + 4) === 105 &&
        source.charCodeAt(start + 5) === 114 &&
        source.charCodeAt(start + 6) === 101;
}

function hasRuntimeImportSpecifier(tokens: Tokens, start: number, fromStringIndex: number): boolean {
    let sawImportDeclaration = false;
    for (let i = start; i < fromStringIndex; i++) {
        const t = tokens[i];
        if (!t) continue;
        if (t.identifierRole !== IdentifierRole.ImportDeclaration) continue;
        sawImportDeclaration = true;
        if (!t.isType) return true;
    }
    return !sawImportDeclaration;
}

function hasRuntimeExportSpecifier(tokens: Tokens, start: number, fromStringIndex: number): boolean {
    let sawExportAccess = false;
    for (let i = start; i < fromStringIndex; i++) {
        const t = tokens[i];
        if (!t) continue;
        if (t.identifierRole !== IdentifierRole.ExportAccess) continue;
        sawExportAccess = true;
        if (!t.isType) return true;
    }
    return !sawExportAccess;
}

function staticCallSpecifier(tokens: Tokens, start: number, end: number):
    { readonly startIndex: number; readonly endIndex: number } | undefined {
    let literal: { readonly startIndex: number; readonly endIndex: number; readonly runtime: boolean } | undefined;
    for (let index = start; index < end; index++) {
        const token = tokens[index]!;
        if (token.type === tt.string) {
            if (!literal || !token.isType && !literal.runtime) {
                literal = { startIndex: index, endIndex: index, runtime: !token.isType };
            } else if (!token.isType && literal.runtime) return undefined;
        } else if (token.type === tt.backQuote) {
            if (tokens[index + 1]?.type !== tt.template || tokens[index + 2]?.type !== tt.backQuote) {
                return undefined;
            }
            if (!literal || !token.isType && !literal.runtime) {
                literal = { startIndex: index, endIndex: index + 2, runtime: !token.isType };
            } else if (!token.isType && literal.runtime) return undefined;
            index += 2;
        } else if (!token.isType && token.type !== tt.bang && token.type !== tt.nonNullAssertion) {
            return undefined;
        }
    }
    if (!literal) return undefined;
    return { startIndex: literal.startIndex, endIndex: literal.endIndex };
}

function matchingDelimiterIndex(tokens: Tokens, openIndex: number): number | undefined {
    const firstType = tokens[openIndex]?.type;
    const firstClose = firstType === tt.parenL ? tt.parenR
        : firstType === tt.braceL ? tt.braceR
        : firstType === tt.bracketL ? tt.bracketR
        : firstType === tt.dollarBraceL ? tt.braceR : undefined;
    if (firstClose === undefined) return undefined;

    const stack = [firstClose];
    for (let index = openIndex + 1; index < tokens.length; index++) {
        const type = tokens[index]?.type;
        if (type === tt.parenL) stack.push(tt.parenR);
        else if (type === tt.braceL || type === tt.dollarBraceL) stack.push(tt.braceR);
        else if (type === tt.bracketL) stack.push(tt.bracketR);
        else if (type === stack[stack.length - 1]) {
            stack.pop();
            if (stack.length === 0) return index;
        }
    }
    return undefined;
}

function requireCallParenIndex(tokens: Tokens, tokenIndex: number): number {
    for (let index = tokenIndex + 1; index < tokens.length; index++) {
        const token = tokens[index]!;
        if (token.type === tt.questionDot && token.subscriptStartIndex !== null) {
            let callIndex = index + 1;
            while (tokens[callIndex]?.isType) callIndex++;
            return tokens[callIndex]?.type === tt.parenL ? callIndex : -1;
        }
        if (token.type === tt.parenL) return token.subscriptStartIndex !== null ? index : -1;
        if (token.type !== tt.parenR && token.type !== tt.questionDot && !token.isType) return -1;
    }
    return -1;
}

function optionalCallTokenIndex(tokens: Tokens, tokenIndex: number, callParenIndex: number): number {
    let index = callParenIndex - 1;
    while (index > tokenIndex && tokens[index]?.isType) index--;
    return tokens[index]?.type === tt.questionDot && tokens[index]?.subscriptStartIndex !== undefined ? index : -1;
}

function isRequireCall(tokens: Tokens, tokenIndex: number, parenIndex: number): boolean {
    let calleeEnd = parenIndex;
    const optionalIndex = optionalCallTokenIndex(tokens, tokenIndex, parenIndex);
    const optionalCall = optionalIndex >= 0;
    const callStart = optionalCall
        ? tokens[optionalIndex]?.subscriptStartIndex
        : tokens[parenIndex]?.subscriptStartIndex;
    if (callStart === null || callStart === undefined) return false;
    if (optionalCall) calleeEnd = optionalIndex;
    if (tokenIndex < callStart || tokenIndex >= calleeEnd) return false;
    for (let index = callStart; index < calleeEnd; index++) {
        const token = tokens[index]!;
        if (index === tokenIndex || token.isType || token.type === tt.parenL || token.type === tt.parenR) continue;
        return false;
    }
    return true;
}

/**
 * Request for a call whose `(` is at `parenIndex`, or null when not static.
 * Accepts a literal wrapped in parentheses or erased TypeScript syntax; other
 * expressions remain unknown. A second argument may carry import attributes.
 */
function callImportRequestAt(
    tokens: Tokens,
    source: string,
    parenIndex: number,
    operation: ModuleOperation,
    callStart?: number,
): SourceRequest | null {
    if (tokens[parenIndex]?.type !== tt.parenL) return null;
    const callEndIndex = matchingDelimiterIndex(tokens, parenIndex);
    if (callEndIndex === undefined) return null;
    let argumentEndIndex = callEndIndex;
    let index = parenIndex + 1;
    while (index < callEndIndex) {
        const token = tokens[index]!;
        if (token.type === tt.comma) {
            argumentEndIndex = index;
            break;
        }
        const closeIndex = matchingDelimiterIndex(tokens, index);
        index = closeIndex === undefined ? index + 1 : closeIndex + 1;
    }

    let specIndex = parenIndex + 1;
    let expressionEndIndex = argumentEndIndex;
    while (tokens[specIndex]?.type === tt.parenL) {
        const closeIndex = matchingDelimiterIndex(tokens, specIndex);
        if (closeIndex !== expressionEndIndex - 1) break;
        specIndex++;
        expressionEndIndex = closeIndex;
    }
    const literal = staticCallSpecifier(tokens, specIndex, expressionEndIndex);
    if (literal && tokens[literal.startIndex]?.type === tt.string) {
        const specToken = tokens[literal.startIndex]!;
        const requestAttributes = operation === ModuleOperation.DynamicImport
            ? dynamicImportAttributes(tokens, source, argumentEndIndex)
            : { attributes: {}, attributesKnown: true };
        return {
            specifier: decodeStringToken(source, specToken.start, specToken.end),
            operation,
            ...requestAttributes,
            specifierStart: specToken.start,
            specifierEnd: specToken.end,
        };
    }
    if (!literal) {
        const expression = tokens[parenIndex + 1];
        const end = matchingCallEnd(tokens, parenIndex);
        if (!expression) return null;
        return {
            specifier: null,
            runtimeUnknown: true,
            operation,
            attributes: {},
            attributesKnown: true,
            specifierStart: callStart ?? tokens[parenIndex]!.start,
            specifierEnd: end ?? expression.end,
        };
    }
    const requestAttributes = operation === ModuleOperation.DynamicImport
        ? dynamicImportAttributes(tokens, source, argumentEndIndex)
        : { attributes: {}, attributesKnown: true };
    const first = tokens[literal.startIndex]!;
    const last = tokens[literal.endIndex]!;
    return {
        specifier: decodeStringToken(source, first.start, last.end),
        operation,
        ...requestAttributes,
        specifierStart: first.start,
        specifierEnd: last.end,
    };
}

function matchingCallEnd(tokens: Tokens, parenIndex: number): number | undefined {
    let depth = 0;
    for (let index = parenIndex; index < tokens.length; index++) {
        const token = tokens[index];
        if (token?.type === tt.parenL) depth++;
        else if (token?.type === tt.parenR && --depth === 0) return token.end;
    }
    return undefined;
}

type ParsedAttributes = { attributes: Readonly<Record<string, string>>; attributesKnown: boolean };

const EMPTY_ATTRIBUTES: ParsedAttributes = { attributes: {}, attributesKnown: true };
const UNKNOWN_ATTRIBUTES: ParsedAttributes = { attributes: {}, attributesKnown: false };

function staticImportAttributes(tokens: Tokens, source: string, start: number, previousEnd: number): ParsedAttributes {
    const marker = tokens[start];
    const key = marker?.type === tt._with ? 'with'
        : marker?.type === tt.name && marker.contextualKeyword === ContextualKeyword._assert ? 'assert'
        : null;
    if (key === null) return EMPTY_ATTRIBUTES;
    if (key === 'assert' && /[\r\n\u2028\u2029]/.test(source.slice(previousEnd, marker.start))) return EMPTY_ATTRIBUTES;
    if (tokens[start + 1]?.type !== tt.braceL) return EMPTY_ATTRIBUTES;
    const parsed = parseStringAttributes(tokens, source, start + 1);
    return parsed === null ? UNKNOWN_ATTRIBUTES : { attributes: parsed.attributes, attributesKnown: true };
}

function dynamicImportAttributes(tokens: Tokens, source: string, afterSpecifierIndex: number): ParsedAttributes {
    const comma = tokens[afterSpecifierIndex];
    if (comma?.type !== tt.comma) return EMPTY_ATTRIBUTES;
    const optionsIndex = afterSpecifierIndex + 1;
    const options = tokens[optionsIndex];
    if (options?.type === tt.parenR) return EMPTY_ATTRIBUTES;
    if (options?.type !== tt.braceL) return UNKNOWN_ATTRIBUTES;

    let index = optionsIndex + 1;
    let attributes: Readonly<Record<string, string>> | undefined;
    while (index < tokens.length) {
        const token = tokens[index]!;
        if (token.type === tt.braceR) {
            const afterOptions = tokens[index + 1]?.type === tt.comma ? index + 2 : index + 1;
            return tokens[afterOptions]?.type === tt.parenR
                ? { attributes: attributes ?? {}, attributesKnown: true }
                : UNKNOWN_ATTRIBUTES;
        }
        if (token.type === tt.bracketL || token.type === tt.ellipsis) return UNKNOWN_ATTRIBUTES;
        const key = readObjectKey(tokens, source, index);
        if (key === null) return UNKNOWN_ATTRIBUTES;
        if (tokens[index + 1]?.type === tt.colon) {
            if (key === '__proto__') return UNKNOWN_ATTRIBUTES;
            if (key === 'with' || key === 'assert') {
                if (attributes !== undefined) return UNKNOWN_ATTRIBUTES;
                const parsed = parseStringAttributes(tokens, source, index + 2, true);
                if (!parsed) return UNKNOWN_ATTRIBUTES;
                attributes = parsed.attributes;
                index = parsed.endIndex;
            } else {
                index += 2;
                let depth = 0;
                while (index < tokens.length) {
                    const value = tokens[index]!;
                    if (!value.isType) {
                        if (depth === 0 && (value.type === tt.comma || value.type === tt.braceR)) break;
                        if (value.type === tt.parenL || value.type === tt.bracketL ||
                            value.type === tt.braceL || value.type === tt.dollarBraceL) depth++;
                        else if (value.type === tt.parenR || value.type === tt.bracketR || value.type === tt.braceR) depth--;
                    }
                    index++;
                }
            }
        } else if (token.identifierRole === IdentifierRole.ObjectShorthand && key !== 'with' && key !== 'assert') {
            index++;
        } else return UNKNOWN_ATTRIBUTES;
        if (tokens[index]?.type === tt.comma) index++;
        else if (tokens[index]?.type !== tt.braceR) return UNKNOWN_ATTRIBUTES;
    }
    return UNKNOWN_ATTRIBUTES;
}

function readObjectKey(tokens: Tokens, source: string, index: number): string | null {
    const token = tokens[index];
    if (!token) return null;
    if (token.type === tt.string) return decodeStringToken(source, token.start, token.end);
    return token.type === tt.name || (token.type & tt.IS_KEYWORD) !== 0
        ? getIdentifierName(source, token) : null;
}

function parseStringAttributes(
    tokens: Tokens,
    source: string,
    openIndex: number,
    rejectPrototype = false,
): { attributes: Readonly<Record<string, string>>; endIndex: number } | null {
    if (tokens[openIndex]?.type !== tt.braceL) return null;
    const attributes: Record<string, string> = Object.create(null);
    let index = openIndex + 1;
    while (index < tokens.length) {
        if (tokens[index]?.type === tt.braceR) return { attributes, endIndex: index + 1 };
        const key = readObjectKey(tokens, source, index);
        if (key === null || (rejectPrototype && key === '__proto__') || tokens[index + 1]?.type !== tt.colon ||
            tokens[index + 2]?.type !== tt.string ||
            Object.hasOwn(attributes, key)) return null;
        const value = tokens[index + 2]!;
        attributes[key] = decodeStringToken(source, value.start, value.end);
        index += 3;
        if (tokens[index]?.type === tt.braceR) return { attributes, endIndex: index + 1 };
        if (tokens[index]?.type !== tt.comma) return null;
        index++;
        if (tokens[index]?.type === tt.braceR) return { attributes, endIndex: index + 1 };
    }
    return null;
}

/**
 * `import x = require('y')` — TS import-equals. `start` is the token after
 * `import`. Sucrase does not give that `require` IdentifierRole.Access, so the
 * generic require branch cannot see it. Returns the request, or null.
 */
function importEqualsRequireRequest(tokens: Tokens, source: string, start: number): SourceRequest | null {
    if (tokens[start]?.type !== tt.name) return null;
    if (tokens[start + 1]?.type !== tt.eq) return null;
    const req = tokens[start + 2];
    if (!req || req.type !== tt.name || !isRequireToken(source, req.start, req.end)) return null;
    return callImportRequestAt(tokens, source, start + 3, ModuleOperation.Require);
}

function findFromString(
    tokens: Tokens,
    start: number,
    isImport = false,
): number {
    let index = start;
    if (isImport) {
        if (tokens[index]?.contextualKeyword === ContextualKeyword._module &&
            tokens[index]?.identifierRole !== IdentifierRole.ImportDeclaration) index++;
        if (tokens[index]?.identifierRole === IdentifierRole.ImportDeclaration) {
            index++;
            if (tokens[index]?.type === tt.comma) index++;
        }
    }
    if (tokens[index]?.type === tt.braceL) {
        while (index < tokens.length && tokens[index]?.type !== tt.braceR) index++;
        index++;
    } else if (tokens[index]?.type === tt.star) {
        index++;
        if (tokens[index]?.type === tt._as ||
            tokens[index]?.contextualKeyword === ContextualKeyword._as) index += 2;
    } else if (!isImport) return -1;
    return tokens[index]?.type === tt.name &&
        tokens[index]?.contextualKeyword === ContextualKeyword._from &&
        tokens[index + 1]?.type === tt.string ? index + 1 : -1;
}
