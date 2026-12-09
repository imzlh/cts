import { ModuleOperation, type ImportRequest, type SourceImportRequest, type SourceRequest, type SourceUnknownRuntimeImportRequest } from './types';
import { parse, type File } from '../deps/sucrase/src/parser';
import {
    IdentifierRole,
    isBlockScopedDeclaration,
    isFunctionScopedDeclaration,
    isTopLevelDeclaration,
} from '../deps/sucrase/src/parser/tokenizer';
import { TokenType as tt } from '../deps/sucrase/src/parser/tokenizer/types';
import { ContextualKeyword } from '../deps/sucrase/src/parser/tokenizer/keywords';
import { getIdentifierName } from '../deps/sucrase/src/util/getLiteralName';

/** Per-statement window for hasImportAttributes (was 4000 — too small for minified bundles). */
const STATEMENT_SCAN_CAP = 64 * 1024;

interface ImportScanOptions {
    includeTypeOnlyImports?: boolean;
    keepUnusedImports?: boolean;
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
        file = parse(source, true, isTs, false);
    } catch (e) {
        if (strict) throw e;
        return [];
    }

    return extractImportRequestsFromFile(source, file, options);
}

export function extractImportRequestsFromFile(
    source: string,
    file: File,
    options: ImportScanOptions = {},
): SourceRequest[] {
    const tokens = file.tokens;
    const requireShadowScopes = findRequireShadowScopes(source, tokens, file.scopes);
    const requests: SourceRequest[] = [];

    const tokenCount = tokens.length;
    for (let tokenIndex = 0; tokenIndex < tokenCount; tokenIndex++) {
        const tok = tokens[tokenIndex];
        if (!tok) continue;
        if (tok.type === tt._import) {
            const next = tokens[tokenIndex + 1];
            if (!next) continue;
            if (next.type === tt.parenL) {
                if (tok.isType && !options.includeTypeOnlyImports) continue;
                const request = callImportRequestAt(tokens, source, tokenIndex + 1, ModuleOperation.DynamicImport, tok.start);
                if (request !== null) requests.push(request);
                continue;
            }
            if (next.type === tt.string) {
                requests.push({
                    specifier: decodeStringToken(source, next.start, next.end),
                    operation: ModuleOperation.StaticImport,
                    ...staticImportAttributes(tokens, source, tokenIndex + 2, next.end),
                    specifierStart: next.start,
                    specifierEnd: next.end,
                });
                continue;
            }
            // `import x = require('y')` — TS import-equals. Sucrase leaves that
            // `require` token without IdentifierRole.Access, so the generic
            // require branch below never sees it.
            const eqReq = importEqualsRequireRequest(tokens, source, tokenIndex + 1);
            if (eqReq !== null) {
                requests.push(eqReq);
                continue;
            }
            // A default binding named `type` remains a runtime import.
            if (!options.includeTypeOnlyImports &&
                next.type === tt.name && next.contextualKeyword === ContextualKeyword._type &&
                next.identifierRole !== IdentifierRole.ImportDeclaration) continue;
            const si = findFromString(tokens, tokenIndex + 1, true);
            if (si !== -1 && (options.includeTypeOnlyImports || options.keepUnusedImports ||
                hasRuntimeImportSpecifier(tokens, tokenIndex + 1, si))) {
                const specToken = tokens[si];
                if (specToken) {
                    requests.push({
                        specifier: decodeStringToken(source, specToken.start, specToken.end),
                        operation: ModuleOperation.StaticImport,
                        ...staticImportAttributes(tokens, source, si + 1, specToken.end),
                        specifierStart: specToken.start,
                        specifierEnd: specToken.end,
                    });
                }
            }
            continue;
        }
        if (tok.type === tt._export) {
            // `export type { X } from '...'` / `export type * from '...'` — type-only, skip.
            const next = tokens[tokenIndex + 1];
            if (next && next.type === tt.name && next.contextualKeyword === ContextualKeyword._type) continue;
            const si = findFromString(tokens, tokenIndex + 1);
            if (si !== -1 && (options.keepUnusedImports || hasRuntimeExportSpecifier(tokens, tokenIndex + 1, si))) {
                const specToken = tokens[si];
                if (specToken) {
                    requests.push({
                        specifier: decodeStringToken(source, specToken.start, specToken.end),
                        operation: ModuleOperation.StaticImport,
                        ...staticImportAttributes(tokens, source, si + 1, specToken.end),
                        specifierStart: specToken.start,
                        specifierEnd: specToken.end,
                    });
                }
            }
            continue;
        }
        const parenIndex = tokenIndex + (tokens[tokenIndex + 1]?.type === tt.questionDot ? 2 : 1);
        const parenToken = tokens[parenIndex];
        if (tok.type === tt.name &&
            tok.identifierRole === IdentifierRole.Access &&
            isRequireToken(source, tok.start, tok.end) &&
            !isShadowedRequire(tokenIndex, requireShadowScopes) &&
            parenToken && parenToken.type === tt.parenL)
        {
            const request = callImportRequestAt(tokens, source, parenIndex, ModuleOperation.Require, tok.start);
            if (request !== null) requests.push(request);
        }
    }
    return requests;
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

interface TokenRange {
    startTokenIndex: number;
    endTokenIndex: number;
}

function findRequireShadowScopes(source: string, tokens: Tokens, scopes: Scopes): TokenRange[] {
    const ranges: TokenRange[] = [];
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (!token || token.type !== tt.name || token.isType ||
            !isRequireToken(source, token.start, token.end)) {
            continue;
        }
        if (isTopLevelDeclaration(token)) {
            return [{ startTokenIndex: 0, endTokenIndex: tokens.length }];
        }
        const functionScoped = isFunctionScopedDeclaration(token);
        if (!functionScoped && !isBlockScopedDeclaration(token)) continue;

        let best: TokenRange | null = null;
        for (const scope of scopes) {
            if (scope.startTokenIndex > i || i >= scope.endTokenIndex ||
                (functionScoped && !scope.isFunctionScope)) {
                continue;
            }
            if (!best ||
                scope.endTokenIndex - scope.startTokenIndex <
                    best.endTokenIndex - best.startTokenIndex) {
                best = scope;
            }
        }
        if (best && !ranges.some(range =>
            range.startTokenIndex === best.startTokenIndex &&
            range.endTokenIndex === best.endTokenIndex)) {
            ranges.push(best);
        }
    }
    return ranges;
}

function isShadowedRequire(tokenIndex: number, ranges: TokenRange[]): boolean {
    return ranges.some(range =>
        range.startTokenIndex <= tokenIndex && tokenIndex < range.endTokenIndex);
}

export function decodeStringToken(source: string, start: number, end: number): string {
    const contentStart = start + 1;
    const contentEnd = end - 1;
    const isTemplate = source.charCodeAt(start) === 96;
    const firstSlash = source.indexOf('\\', contentStart);
    if (firstSlash === -1 || firstSlash >= contentEnd) {
        const value = source.slice(contentStart, contentEnd);
        return isTemplate ? value.replace(/\r\n?/g, '\n') : value;
    }

    let value = source.slice(contentStart, firstSlash);
    if (isTemplate) value = value.replace(/\r\n?/g, '\n');
    let i = firstSlash;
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
                    const close = source.indexOf('}', i + 1);
                    const raw = close === -1 || close >= contentEnd ? '' : source.slice(i + 1, close);
                    const decoded = raw.length > 0 ? decodeHex(raw) : null;
                    if (decoded === null || decoded > 0x10ffff) value += '\\u';
                    else {
                        value += String.fromCodePoint(decoded);
                        i = close + 1;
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
    const length = filename.length;
    if (length < 3) return false;
    const last = filename.charCodeAt(length - 1);
    if (last === 115) {
        if (filename.charCodeAt(length - 2) !== 116) return false;
        const third = filename.charCodeAt(length - 3);
        if (third === 46) return true;
        if (length >= 4 &&
            (third === 109 || third === 99) &&
            filename.charCodeAt(length - 4) === 46) {
            return true;
        }
        return false;
    }
    if (last !== 120 || length < 4) return false;
    if (filename.charCodeAt(length - 2) !== 115 ||
        filename.charCodeAt(length - 3) !== 116) {
        return false;
    }
    const fourth = filename.charCodeAt(length - 4);
    return fourth === 46 ||
        (length >= 5 &&
            (fourth === 109 || fourth === 99) &&
            filename.charCodeAt(length - 5) === 46);
}

export function isScannablePath(filename: string): boolean {
    const length = filename.length;
    if (length < 3) return false;
    const last = filename.charCodeAt(length - 1);
    if (last === 115) {
        const prev = filename.charCodeAt(length - 2);
        // .ts / .mts / .cts (same family as isTsLikePath, plus JS below)
        if (prev === 116) {
            const third = filename.charCodeAt(length - 3);
            if (third === 46) return true;
            return length >= 4 &&
                (third === 109 || third === 99) &&
                filename.charCodeAt(length - 4) === 46;
        }
        // .js / .mjs / .cjs
        if (prev !== 106) return false;
        const third = filename.charCodeAt(length - 3);
        return third === 46 ||
            (length >= 4 &&
                (third === 109 || third === 99) &&
                filename.charCodeAt(length - 4) === 46);
    }
    if (last !== 120 || length < 4) return false;
    const prev = filename.charCodeAt(length - 2);
    if (prev !== 115) return false;
    const third = filename.charCodeAt(length - 3);
    return (third === 116 || third === 106) &&
        filename.charCodeAt(length - 4) === 46;
}

export function isWasmPath(filename: string): boolean {
    const length = filename.length;
    return length >= 5 &&
        filename.charCodeAt(length - 1) === 109 &&
        filename.charCodeAt(length - 2) === 115 &&
        filename.charCodeAt(length - 3) === 97 &&
        filename.charCodeAt(length - 4) === 119 &&
        filename.charCodeAt(length - 5) === 46;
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

/**
 * `import(`./a.js`)` — index of the template token, or -1.
 * Requires ` template ` then ) or , so a substitution (${ after the template)
 * is excluded.
 */
function staticTemplateSpec(tokens: Tokens, start: number): number {
    if (tokens[start]?.type !== tt.backQuote) return -1;
    const spec = tokens[start + 1];
    if (!spec || spec.type !== tt.template) return -1;
    if (tokens[start + 2]?.type !== tt.backQuote) return -1;
    const after = tokens[start + 3];
    if (!after || (after.type !== tt.parenR && after.type !== tt.comma)) return -1;
    return start + 1;
}

/**
 * Request for a call whose `(` is at `parenIndex`, or null when not static.
 * Accepts a string literal or a no-substitution template, then `)` or `,`
 * (a second argument is import()'s attributes bag / a require() shim's).
 */
function callImportRequestAt(
    tokens: Tokens,
    source: string,
    parenIndex: number,
    operation: ModuleOperation,
    callStart?: number,
): SourceRequest | null {
    if (tokens[parenIndex]?.type !== tt.parenL) return null;
    const specToken = tokens[parenIndex + 1];
    const afterSpec = tokens[parenIndex + 2];
    if (specToken && specToken.type === tt.string &&
        afterSpec && (afterSpec.type === tt.parenR || afterSpec.type === tt.comma)) {
        const requestAttributes = operation === ModuleOperation.DynamicImport
            ? dynamicImportAttributes(tokens, source, parenIndex + 2)
            : { attributes: {}, attributesKnown: true };
        return {
            specifier: decodeStringToken(source, specToken.start, specToken.end),
            operation,
            ...requestAttributes,
            specifierStart: specToken.start,
            specifierEnd: specToken.end,
        };
    }
    // import(`./a.js`): no-substitution template is as static as a string.
    // Tokens are ` template ` — a substitution puts ${ after the template, so
    // requiring backQuote here excludes dynamic ones.
    const spec = staticTemplateSpec(tokens, parenIndex + 1);
    if (spec === -1) {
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
        ? dynamicImportAttributes(tokens, source, spec + 2)
        : { attributes: {}, attributesKnown: true };
    return {
        specifier: decodeStringToken(source, tokens[spec - 1]!.start, tokens[spec + 1]!.end),
        operation,
        ...requestAttributes,
        specifierStart: tokens[spec - 1]!.start,
        specifierEnd: tokens[spec + 1]!.end,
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
        if (tokens[index]?.contextualKeyword === ContextualKeyword._type &&
            tokens[index]?.identifierRole !== IdentifierRole.ImportDeclaration) index++;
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
