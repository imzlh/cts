import { extname } from './path';
import { err, ErrorKind } from '../errors';
import { URL } from './url';

const algorithm = import.meta.use('algorithm');
const crypto = import.meta.use('crypto');
const zlib = import.meta.use('zlib');

export const errMsg = (e: unknown) => e instanceof Error ? e.message : String(e);
export function assert(c: unknown, msg?: string): asserts c {
    if (!c) throw err(ErrorKind.Generic, msg ?? 'Assertion failed');
}

/** A plain (non-null, non-array) object — the single type-guard the repo shares. */
export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** FNV-1a 32-bit over UTF-16 code units, as 8 hex chars. Deliberately NOT the
 *  native algorithm.fnv1a32 (UTF-8 bytes): the value names on-disk cache
 *  entries, and switching the unit would orphan every non-ASCII keyed file
 *  (--cached-only would miss warm caches). */
export function hashString(s: string): string {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
}

export function isValidNpmPackageName(name: string): boolean {
    if (!name || name.length > 214 || name.includes('\\')) return false;
    const parts = name.startsWith('@') ? name.slice(1).split('/') : [name];
    if (name.startsWith('@') ? parts.length !== 2 : name.includes('/')) return false;
    for (const part of parts) {
        if (!part || part === '.' || part === '..' || part.includes(':') ||
            /[\u0000-\u0020\u007f]/.test(part)) return false;
    }
    return true;
}

/** A dependency edge after npm alias syntax has been resolved. */
export interface NpmDepTarget {
    /** Name the parent imports/links the dep under — the package.json key. */
    linkName: string;
    /** Registry package name to fetch (differs from linkName only for aliases). */
    name: string;
    /** Version range to resolve against the registry. */
    range: string;
    /** True when the declared value used `npm:` alias syntax. */
    aliased: boolean;
}

/**
 * `"<localName>": "npm:<realName>[@<range>]"`; query the real name, never the
 * local key. Null for non-aliases so callers keep `(key, value)` verbatim.
 */
export function parseNpmAliasDep(value: string): { name: string; range: string } | null {
    if (!value.startsWith('npm:')) return null;
    let rest = value.slice(4);
    while (rest.startsWith('/')) rest = rest.slice(1);
    if (!rest) return null;
    const at = rest.startsWith('@') ? rest.indexOf('@', 1) : rest.indexOf('@');
    const name = at === -1 ? rest : rest.slice(0, at);
    const range = at === -1 ? '' : rest.slice(at + 1);
    // A malformed target must not change behaviour — let the caller fail as before.
    if (!isValidNpmPackageName(name)) return null;
    return { name, range: range || '*' };
}

/** Resolve one `dependencies` entry, honouring `npm:` alias syntax. */
export function npmDepTarget(key: string, value: string): NpmDepTarget {
    const alias = parseNpmAliasDep(value);
    if (!alias) return { linkName: key, name: key, range: value, aliased: false };
    return { linkName: key, name: alias.name, range: alias.range, aliased: true };
}

export function isOpaqueNpmDependencyRange(range: string): boolean {
    return /^https?:\/\//i.test(range) || range.startsWith('github:') ||
        /^git\+https:\/\/github\.com\//i.test(range);
}

/** True for URL/github package store keys (`1.2.3+u` plus eight hex digits). */
export function isNpmUrlStoreVersion(version: string): boolean {
    const marker = version.lastIndexOf('+u');
    if (marker < 0) return false;
    const tag = version.slice(marker + 2);
    if (tag.length !== 8) return false;
    for (let index = 0; index < 8; index++) {
        const code = tag.charCodeAt(index);
        if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 102) || (code >= 65 && code <= 70))) return false;
    }
    return true;
}

/** Build a stable cache filename from a URL; ext from path, hash includes query. */
export function cacheFilename(url: string): string {
    try {
        const u = new URL(url);
        const pathname = u.pathname;
        // Query/hash change content identity (CDN ?v=); path alone collides.
        const key = pathname + (u.search || '') + (u.hash || '');
        const dirHash = hashString(key);
        const name = extname(pathname) || '.js';
        return `${dirHash}${name}`;
    } catch {
        return hashString(url);
    }
}

/** Verify a Subresource Integrity digest using the strongest supported token. */
export function matchesIntegrity(data: Uint8Array | ArrayBuffer, integrity: string): boolean {
    let strongest = 0;
    let matched = false;
    for (const token of integrity.trim().split(/\s+/)) {
        const separator = token.indexOf('-');
        if (separator <= 0) continue;
        const algorithm = token.slice(0, separator).toLowerCase();
        const strength = algorithm === 'sha512' ? 3 : algorithm === 'sha384' ? 2 : algorithm === 'sha256' ? 1 : 0;
        if (strength === 0 || strength < strongest) continue;
        const expected = token.slice(separator + 1).split('?')[0];
        if (!expected) continue;
        const digest = algorithm === 'sha512'
            ? crypto.sha512(data)
            : algorithm === 'sha384'
                ? crypto.sha384(data)
                : crypto.sha256(data);
        const equal = crypto.base64Encode(digest) === expected;
        if (strength > strongest) {
            strongest = strength;
            matched = equal;
        } else if (equal) {
            matched = true;
        }
    }
    return strongest > 0 && matched;
}

/** True when an SRI string carries at least one supported (sha256+) token. */
export function hasSupportedIntegrity(integrity: string): boolean {
    for (const token of integrity.trim().split(/\s+/)) {
        const separator = token.indexOf('-');
        if (separator <= 0) continue;
        const algorithm = token.slice(0, separator).toLowerCase();
        if (algorithm === 'sha256' || algorithm === 'sha384' || algorithm === 'sha512') return true;
    }
    return false;
}

export const isCacheExpired = (ts: number, ttl: number) => Date.now() - ts > ttl;

export function fmtBytes(n: number): string {
    if (n < 1024) return `${n}B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
    return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

type Version = [major: number, minor: number, patch: number, prerelease: string];
type VersionTest = (version: Version) => boolean;

function parseVersion(input: string): Version {
    const parts: Version = [0, 0, 0, ''];
    let part = 0;
    let value = 0;
    for (let index = 0; index < input.length; index++) {
        const code = input.charCodeAt(index);
        if (code >= 48 && code <= 57) {
            value = value * 10 + code - 48;
        } else if (code === 46) {
            if (part < 3) parts[part] = value;
            part++;
            value = 0;
        } else {
            if (code === 45) parts[3] = input.slice(index + 1);
            break;
        }
    }
    if (part < 3) parts[part] = value;
    return parts;
}

export function isDigitCode(c: number): boolean {
    return c >= 48 && c <= 57;
}

export function hasSemverPrefix(value: string): boolean {
    return /^\d+\.\d+\.\d/.test(value);
}

function compareParsed(left: Version, right: Version): number {
    const diff = left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
    if (diff || left[3] === right[3]) return diff;
    if (!left[3]) return 1;
    if (!right[3]) return -1;
    return left[3].localeCompare(right[3]);
}

export function compareVersions(left: string, right: string): number {
    return compareParsed(parseVersion(left), parseVersion(right));
}

function rangePart(part: string): VersionTest {
    if (/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(part)) {
        const exact = parseVersion(part);
        return version => compareParsed(version, exact) === 0;
    }
    if (part.startsWith('^') || part.startsWith('~')) {
        const base = part.slice(1);
        const lower = parseVersion(base);
        const major = lower[0];
        const minor = lower[1];
        const caret = part[0] === '^';
        let upper: Version;
        if ((caret && major > 0) || !/^\d+\.\d/.test(base)) {
            upper = [major + 1, 0, 0, ''];
        } else if (caret && minor === 0 && hasSemverPrefix(base)) {
            upper = [0, 0, lower[2] + 1, ''];
        } else {
            upper = [major, minor + 1, 0, ''];
        }
        return version => compareParsed(version, lower) >= 0 && compareParsed(version, upper) < 0;
    }
    if (/^\d+(?:\.\d+)?$/.test(part) || /[xX*]/.test(part)) {
        const components = part.toLowerCase().split('.');
        return version => {
            for (let index = 0; index < components.length; index++) {
                const field = components[index];
                if (field !== 'x' && field !== '*' && field !== String(version[index])) return false;
            }
            return true;
        };
    }
    const comparator = /^(>=|<=|>|<|=)(.*)$/.exec(part);
    if (!comparator?.[2]) return () => false;
    const target = parseVersion(comparator[2]);
    switch (comparator[1]) {
        case '>=': return version => compareParsed(version, target) >= 0;
        case '>': return version => compareParsed(version, target) > 0;
        case '<=': return version => compareParsed(version, target) <= 0;
        case '<': return version => compareParsed(version, target) < 0;
        default: return version => compareParsed(version, target) === 0;
    }
}

function compileRange(range: string): VersionTest {
    if (range.includes('||')) {
        const choices = range.split('||').map(compileRange);
        return version => choices.some(test => test(version));
    }
    range = range.trim();
    const separator = range.indexOf(' - ');
    let matches: VersionTest;
    if (separator !== -1) {
        const lower = parseVersion(range.slice(0, separator));
        const upper = parseVersion(range.slice(separator + 3));
        matches = version => compareParsed(version, lower) >= 0 && compareParsed(version, upper) <= 0;
    } else {
        const parts = range.replace(/([<>]=?|=)[\x00-\x20]+/g, '$1').split(/[\x00-\x20]+/).map(rangePart);
        matches = parts.length === 1 ? parts[0]! : version => parts.every(test => test(version));
    }
    return /-\w/.test(range) ? matches : version => !version[3] && matches(version);
}

export function versionSatisfies(version: string, range: string): boolean {
    return version === range || (!!version && compileRange(range)(parseVersion(version)));
}

export function latestVersion(versions: string[]): string | null {
    let selected: string | null = null;
    let best: Version | undefined;
    for (const name of versions) {
        if (name === undefined) continue;
        const current = parseVersion(name);
        if (best && Boolean(current[3]) === Boolean(best[3])) {
            if (compareParsed(current, best) <= 0) continue;
        } else if (best && current[3]) continue;
        selected = name;
        best = current;
    }
    return selected;
}

export function matchLatestVersion(versions: string[], range: string): string | null {
    if (!versions.length) return null;
    const matches = compileRange(range);
    let selected: string | null = null;
    let best: Version | undefined;
    for (const name of versions) {
        if (!name) continue;
        const current = parseVersion(name);
        if ((!best || compareParsed(current, best) > 0) && matches(current)) {
            selected = name;
            best = current;
        }
    }
    return selected;
}

export function npmNameVersion(specPath: string): { name: string; version: string } | null {
    if (!specPath.startsWith('npm:')) return null;
    const rest = specPath.slice(4);
    const nameEnd = rest.startsWith('@') ? rest.indexOf('@', 1) : rest.indexOf('@');
    if (nameEnd === -1) return null;
    const name = rest.slice(0, nameEnd);
    const afterName = rest.slice(nameEnd + 1);
    const slash = afterName.indexOf('/');
    const version = slash === -1 ? afterName : afterName.slice(0, slash);
    if (!isValidNpmPackageName(name) || !version || version.includes('\\') || version.includes('\0') ||
        version.includes(':') || /[\u0000-\u0020\u007f]/.test(version)) return null;
    return { name, version };
}

export function npmPackageName(specPath: string): string | null {
    return npmNameVersion(specPath)?.name ?? null;
}

// tar.gz extraction

export interface TarFile {
    path: string;
    content: Uint8Array;
    size: number;
    mode: number;
    type: 'file'|'dir'|'link'|'other';
}

const TAR_ENTRY_TYPES: Record<string, TarFile['type']> = {
    '0': 'file',
    '\0': 'file',
    '5': 'dir',
    '2': 'link',
};

/** ustar prefix (345..500) + name when magic is ustar; name alone is ≤100 bytes. */
function tarHeaderPath(bytes: Uint8Array, pos: number, name: string): string {
    const magic = algorithm.latin1DecodeLoose(bytes.subarray(pos + 257, pos + 263));
    if (magic !== 'ustar\0' && magic !== 'ustar ') return name;
    const prefixSlice = bytes.subarray(pos + 345, pos + 500);
    const n = prefixSlice.indexOf(0);
    const prefix = algorithm.latin1DecodeLoose(n === -1 ? prefixSlice : prefixSlice.subarray(0, n));
    if (!prefix) return name;
    return name ? `${prefix}/${name}` : prefix;
}

/** Parse pax `key=value\n` records; only `path` is required for long names. */
function parsePaxPath(content: Uint8Array): string | null {
    let i = 0;
    while (i < content.length) {
        let j = i;
        while (j < content.length && content[j]! >= 0x30 && content[j]! <= 0x39) j++;
        if (j === i || content[j] !== 0x20) break;
        const recLen = parseInt(algorithm.latin1DecodeLoose(content.subarray(i, j)), 10);
        if (!(recLen > 0) || i + recLen > content.length) break;
        const rec = algorithm.latin1DecodeLoose(content.subarray(j + 1, i + recLen));
        const eq = rec.indexOf('=');
        if (eq > 0 && rec.slice(0, eq) === 'path') {
            const v = rec.slice(eq + 1);
            return v.endsWith('\n') ? v.slice(0, -1) : v;
        }
        i += recLen;
    }
    return null;
}

export function unTarGz(data: ArrayBuffer | Uint8Array): TarFile[] {
    const bytes = new Uint8Array(zlib.gunzip(data));
    const str = (off: number, len: number) => {
        const slice = bytes.subarray(off, off + len);
        const n = slice.indexOf(0);
        return algorithm.latin1DecodeLoose(n === -1 ? slice : slice.subarray(0, n));
    };
    const oct = (off: number, len: number) => {
        const s = str(off, len).trim();
        return s ? parseInt(s, 8) : 0;
    };
    const zero = (off: number) => {
        for (let i = 0; i < 512; i++) {
            if (bytes[off + i]) return false;
        }
        return true;
    };
    const B = 512, files: TarFile[] = [];
    let pos = 0;
    let nextPath: string | null = null; // GNU 'L' / pax 'x' override for following entry
    while (pos < bytes.length) {
        if (zero(pos) && (pos + B >= bytes.length || zero(pos + B))) break;
        const rawName = str(pos, 100);
        const mode = oct(pos + 100, 8);
        const size = oct(pos + 124, 12);
        const flag = str(pos + 156, 1) || '0';
        if (size < 0) {
            pos += B;
            continue;
        }
        const hdr = pos;
        const start = pos + B;
        const content = bytes.slice(start, start + size);
        pos = start + Math.ceil(size / B) * B;

        // GNU long name / pax path apply to the next real entry only.
        if (flag === 'L') {
            const n = content.indexOf(0);
            nextPath = algorithm.latin1DecodeLoose(n === -1 ? content : content.subarray(0, n));
            continue;
        }
        if (flag === 'x' || flag === 'g') {
            if (flag === 'x') {
                const p = parsePaxPath(content);
                if (p) nextPath = p;
            }
            continue;
        }

        const name = nextPath ?? tarHeaderPath(bytes, hdr, rawName);
        nextPath = null;
        if (!name) continue;
        files.push({
            path: name,
            content,
            size,
            mode,
            type: TAR_ENTRY_TYPES[flag] ?? 'other',
        });
    }
    return files;
}

export function stripJsonc(src: string, trailingCommas = false): string {
    let out = '', inStr = false, quote = '', esc = false, block = false, line = false;
    let pendingComma = false, previous = '';
    for (let i = 0; i < src.length; i++) {
        const c = src.charAt(i), n = src.charAt(i + 1);
        if (block) {
            if (c === '*' && n === '/') {
                block = false;
                i++;
            }
            continue;
        }
        if (line) {
            if (c === '\n') {
                line = false;
                out += c;
            }
            continue;
        }
        if (inStr) {
            out += c;
            if (esc) {
                esc = false;
            }
            else if (c === '\\') {
                esc = true;
            }
            else if (c === quote) {
                inStr = false;
            }
            continue;
        }
        if (c === '/' && n === '/') {
            line = true;
            i++;
            continue;
        }
        if (c === '/' && n === '*') {
            block = true;
            i++;
            continue;
        }
        if (trailingCommas && c > ' ') {
            if (pendingComma && c !== '}' && c !== ']') out += ',';
            pendingComma = c === ',' && !'{[,:'.includes(previous);
            previous = c;
            if (pendingComma) continue;
        }
        if (c === '"' || c === "'") {
            inStr = true;
            quote = c;
        }
        out += c;
    }
    return pendingComma ? out + ',' : out;
}

export function safeParse<T = unknown>(json: string): T {
    try {
        const parsed: unknown = JSON.parse(json.trim());
        return parsed as T;
    }
    catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const m = msg.match(/\(line (\d+) column (\d+)\)/);
        if (m) {
            const ln = +m[1]!;
            const ctx = json.split(/\r?\n/).slice(Math.max(0, ln - 2), ln + 2)
                .map((l, i) => `  ${(i + ln - 1).toString().padStart(4)} | ${l}`).join('\n');
            throw err(ErrorKind.SyntaxError, msg + '\n' + ctx);
        }
        throw err(ErrorKind.SyntaxError, msg);
    }
}

type ArgType = 'string' | 'boolean' | 'number';
type ArgTemplate = Record<string, ArgType>;
type ArgResult<T extends ArgTemplate> = {
    [K in keyof T]?: T[K] extends 'string' ? string : T[K] extends 'number' ? number : boolean;
} & Record<string, string | number | boolean | string[] | undefined> & {
    _?: string;
    _args?: string[];
    _offset: number;
};
export type ParsedArgs = Record<string, string | number | boolean | string[] | undefined> & { _offset: number };

function shouldConsumeArgValue(token: string | undefined, type: ArgType): token is string {
    if (token === undefined || token === '--') return false;
    if (!token.startsWith('-')) return true;
    return type === 'number' && /^-\d+(?:\.\d+)?$/.test(token);
}

export function parseArgs<T extends ArgTemplate>(argv: string[], tpl: T): ArgResult<T> {
    const out: ParsedArgs = { _offset: 0 };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]!;
        if (arg === '--') {
            const positional = argv[i + 1];
            if (positional !== undefined) {
                out._ = positional;
                out._args = argv.slice(i + 2);
                out._offset = i + 2;
            } else {
                out._args = [];
                out._offset = i + 1;
            }
            break;
        }
        if (arg.startsWith('--')) {
            const eqIdx = arg.indexOf('=');
            const key = eqIdx >= 0 ? arg.slice(2, eqIdx) : arg.slice(2);
            const inlineVal = eqIdx >= 0 ? arg.slice(eqIdx + 1) : undefined;
            const type = tpl[key], next = argv[i + 1];
            if (!type) {
                out[key] = inlineVal ?? true;
                continue;
            }
            if (type === 'boolean') {
                out[key] = inlineVal !== 'false';
            }
            else if (inlineVal !== undefined) {
                out[key] = type === 'number' ? +inlineVal : inlineVal;
            }
            else if (shouldConsumeArgValue(next, type)) {
                out[key] = type === 'number' ? +next : next;
                i++;
            }
        } else if (arg.charAt(0) == '-') {
            for (let j = 1; j < arg.length; j++) {
                const key = arg.charAt(j);
                const type = tpl[key];
                if (!type || type === 'boolean') {
                    out[key] = true;
                    continue;
                }
                const inlineVal = arg.slice(j + 1);
                if (inlineVal) {
                    out[key] = type === 'number' ? +inlineVal : inlineVal;
                } else {
                    const next = argv[i + 1];
                    if (shouldConsumeArgValue(next, type)) {
                        out[key] = type === 'number' ? +next : next;
                        i++;
                    }
                }
                break;
            }
        } else {
            out._ = arg;
            out._args = argv.slice(i + 1);
            out._offset = i + 1;
            break;
        }
    }
    return out as ArgResult<T>;
}
