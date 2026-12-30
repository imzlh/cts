import { ModuleOperation } from '../types';
import { PayloadKind } from '../model/module';
import { isBuiltinSpecifier } from '../resolve/builtins';
import { errMsg, isRecord } from '../utils/misc';

const engine = import.meta.use('engine');
const crypto = import.meta.use('crypto');

// .jspack container layout: see cts/docs/pack-format.md
const MAGIC = [0x4a, 0x53, 0x50, 0x4b]; // "JSPK"
const VERSION = 5;
/** Format versions this reader refuses, with the reason, for a usable error. */
const SUPERSEDED_VERSIONS = new Set([1, 2, 3, 4]);
const MANIFEST_DIGEST_LEN = 32; // sha256
const HEADER_LEN = 4 + 2 + 4 + MANIFEST_DIGEST_LEN;
const MAX_MANIFEST_LEN = 64 * 1024 * 1024;
export interface PackBlobRange {
    offset: number;
    length: number;
    digest?: string;
}

export interface PackCompilerArtifact extends PackBlobRange {
    fingerprint: string;
}

export interface PackModuleEntry {
    payloadKind: PayloadKind;
    source: PackBlobRange;
    artifact?: PackCompilerArtifact;
    lang?: string;
}

export interface PackEdge {
    occurrence: number;
    operation: ModuleOperation;
    specifier: string;
    attributes: Readonly<Record<string, string>>;
    conditions: readonly string[];
    policyVersion: number;
    target: string;
    specifierStart?: number;
    specifierEnd?: number;
}

export interface PackEdgeQuery {
    specifier: string;
    operation: ModuleOperation;
    attributes: Readonly<Record<string, string>>;
    conditions: readonly string[];
    policyVersion: number;
}

function sameAttributes(
    left: Readonly<Record<string, string>>,
    right: Readonly<Record<string, string>>,
): boolean {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
        if (!Object.prototype.hasOwnProperty.call(right, key) || left[key] !== right[key]) return false;
    }
    return true;
}

function sameConditions(left: readonly string[], right: readonly string[]): boolean {
    if (left.length !== right.length) return false;
    for (let i = 0; i < left.length; i++) {
        if (left[i] !== right[i]) return false;
    }
    return true;
}

const validatedPackEdgeBuckets = new WeakSet<object>();

function matchesPackEdge(edge: PackEdge, query: PackEdgeQuery): boolean {
    return edge.specifier === query.specifier && edge.operation === query.operation &&
        edge.policyVersion === query.policyVersion &&
        sameAttributes(edge.attributes, query.attributes) &&
        sameConditions(edge.conditions, query.conditions);
}

/** Resolve one typed occurrence without collapsing repeated specifiers. */
export function findPackEdge(
    manifest: Pick<ValidatedPackManifest, 'edges'>,
    parent: string,
    query: PackEdgeQuery,
    occurrence?: number,
): Readonly<PackEdge> | null {
    const bucket = manifest.edges[parent] ?? [];
    if (occurrence !== undefined && Number.isSafeInteger(occurrence) && occurrence >= 0 &&
        validatedPackEdgeBuckets.has(bucket)) {
        let low = 0;
        let high = bucket.length;
        while (low < high) {
            const middle = low + ((high - low) >>> 1);
            if (bucket[middle]!.occurrence < occurrence) low = middle + 1;
            else high = middle;
        }
        const edge = bucket[low];
        return edge !== undefined && edge.occurrence === occurrence && matchesPackEdge(edge, query)
            ? edge
            : null;
    }

    let candidate: Readonly<PackEdge> | undefined;
    for (const edge of bucket) {
        if ((occurrence !== undefined && edge.occurrence !== occurrence) || !matchesPackEdge(edge, query)) continue;
        if (candidate && candidate.target !== edge.target) {
            throw new Error(`Invalid .jspack file: ambiguous typed edge from "${parent}" for "${query.specifier}"`);
        }
        candidate ??= edge;
    }
    return candidate ?? null;
}

function contentDigest(bytes: Uint8Array): string {
    return crypto.hexEncode(crypto.sha256(bytes));
}

function digestEqual(a: string, b: string): boolean {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
}

export interface PackManifest {
    entry: string;
    modules: Record<string, PackModuleEntry>;
    edges: Record<string, PackEdge[]>;
    /** Declared blob length; without it trailing-data/truncation are undetectable. */
    blobLength?: number;
}

export type ValidatedPackModuleEntry = Readonly<Omit<PackModuleEntry, 'source' | 'artifact'>> & {
    readonly source: Readonly<PackBlobRange>;
    readonly artifact?: Readonly<PackCompilerArtifact>;
};

export type ValidatedPackManifest = Readonly<Omit<PackManifest, 'edges' | 'modules'>> & {
    readonly modules: Readonly<Record<string, ValidatedPackModuleEntry>>;
    readonly edges: Readonly<Record<string, readonly Readonly<PackEdge>[]>>;
};

export type PackManifestInput = PackManifest | ValidatedPackManifest;

/** Random-access view of blob bytes; the writer streams its blob and never
 *  materializes one buffer. */
export interface PackBlobSource {
    readonly byteLength: number;
    /** Exact bytes at offset+length; must throw if it cannot serve them. */
    range(offset: number, length: number): Uint8Array;
}

export interface PackContainer {
    readonly manifest: ValidatedPackManifest;
    blob: Uint8Array;
}

export function encodePack(manifest: PackManifestInput, blob: Uint8Array): Uint8Array {
    const header = encodePackHeader(manifest, blobSourceFromBytes(blob));
    const totalLength = header.byteLength + blob.byteLength;
    if (!Number.isSafeInteger(totalLength)) throw new Error('Cannot encode .jspack file: container is too large');
    let out: Uint8Array;
    try {
        out = new Uint8Array(totalLength);
    } catch (e) {
        throw new Error(`Cannot encode .jspack file: container allocation failed: ${errMsg(e)}`);
    }
    out.set(header, 0);
    out.set(blob, header.byteLength);
    return out;
}

export function blobSourceFromBytes(blob: Uint8Array): PackBlobSource {
    return {
        byteLength: blob.byteLength,
        range(offset: number, length: number): Uint8Array {
            if (!validRange(offset, length, blob.byteLength)) {
                throw new Error(`Cannot encode .jspack file: blob range ${offset}+${length} is out of bounds`);
            }
            return blob.subarray(offset, offset + length);
        },
    };
}

/** Fill in blobLength and per-module digests, returning a copy. A digest already
 *  present is verified, not trusted. */
export function completePackManifest(manifest: PackManifest, source: PackBlobSource): PackManifest;
export function completePackManifest(manifest: ValidatedPackManifest, source: PackBlobSource): PackManifestInput;
export function completePackManifest(manifest: PackManifestInput, source: PackBlobSource): PackManifestInput {
    const modules: Record<string, PackModuleEntry> = Object.create(null);
    for (const [id, entry] of Object.entries(manifest.modules)) {
        const out: PackModuleEntry = {
            ...entry,
            source: completeRange(entry.source, source, id, 'source'),
        };
        if (entry.artifact) out.artifact = {
            ...entry.artifact,
            ...completeRange(entry.artifact, source, id, 'artifact'),
        };
        modules[id] = out;
    }
    return { ...manifest, modules, blobLength: source.byteLength };
}

function completeRange(range: PackBlobRange, source: PackBlobSource, id: string, what: string): PackBlobRange {
    const digest = contentDigest(source.range(range.offset, range.length));
    if (range.digest !== undefined && !digestEqual(range.digest, digest)) {
        throw new Error(
            `Cannot encode .jspack file: supplied ${what} digest for "${id}" does not match its blob bytes ` +
            `(declared ${range.digest}, actual ${digest})`);
    }
    return { offset: range.offset, length: range.length, digest };
}

/** Serialize the header and manifest (the bytes preceding the blob). */
export function encodePackHeader(manifest: PackManifestInput, source: PackBlobSource): Uint8Array {
    return encodePackHeaderAndManifest(manifest, source).header;
}

export function encodePackHeaderAndManifest(
    manifest: PackManifest,
    source: PackBlobSource,
): { readonly header: Uint8Array; readonly manifest: PackManifest };
export function encodePackHeaderAndManifest(
    manifest: ValidatedPackManifest,
    source: PackBlobSource,
): { readonly header: Uint8Array; readonly manifest: PackManifestInput };
export function encodePackHeaderAndManifest(
    manifest: PackManifestInput,
    source: PackBlobSource,
): { readonly header: Uint8Array; readonly manifest: PackManifestInput } {
    if (!Number.isSafeInteger(source.byteLength) || source.byteLength < 0) {
        throw new Error('Cannot encode .jspack file: invalid blob length');
    }
    // Validate before digesting: bounds errors must not surface as digest errors.
    validateManifest(manifest, source.byteLength, false);
    const completed = completePackManifest(manifest, source);
    const manifestBytes = engine.encodeString(JSON.stringify(completed));
    if (manifestBytes.byteLength > MAX_MANIFEST_LEN) {
        throw new Error('Cannot encode .jspack file: manifest is too large');
    }
    const out = new Uint8Array(HEADER_LEN + manifestBytes.byteLength);
    const view = new DataView(out.buffer);
    out.set(MAGIC, 0);
    view.setUint16(4, VERSION, true);
    view.setUint32(6, manifestBytes.byteLength, true);
    out.set(new Uint8Array(crypto.sha256(manifestBytes)), 10);
    out.set(manifestBytes, HEADER_LEN);
    return { header: out, manifest: completed };
}

export function decodePack(bytes: Uint8Array): PackContainer {
    if (bytes.byteLength < HEADER_LEN) throw new Error('Invalid .jspack file: too short');
    for (let i = 0; i < MAGIC.length; i++) {
        if (bytes[i] !== MAGIC[i]) throw new Error('Invalid .jspack file: bad magic');
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const version = view.getUint16(4, true);
    if (version !== VERSION) {
        // Never accept old versions: the attacker-controlled version must not
        // select a weaker verification mode. See cts/docs/pack-format.md.
        throw new Error(SUPERSEDED_VERSIONS.has(version)
            ? `Unsupported .jspack version: ${version}. This pack predates the typed graph format ` +
              `(current version ${VERSION}); ` +
              `rebuild it with \`cno pack\`.`
            : `Unsupported .jspack version: ${version}`);
    }
    const manifestLength = view.getUint32(6, true);
    if (manifestLength > MAX_MANIFEST_LEN) throw new Error('Invalid .jspack file: manifest is too large');
    const manifestStart = HEADER_LEN;
    const manifestEnd = manifestStart + manifestLength;
    if (manifestEnd > bytes.byteLength) throw new Error('Invalid .jspack file: truncated manifest');

    // Digest the raw bytes BEFORE parsing; hashing a re-serialization would
    // hide things JSON.parse normalizes away.
    const manifestBytes = bytes.subarray(manifestStart, manifestEnd);
    const declaredDigest = crypto.hexEncode(bytes.subarray(10, 10 + MANIFEST_DIGEST_LEN));
    const actualDigest = contentDigest(manifestBytes);
    if (!digestEqual(declaredDigest, actualDigest)) {
        throw new Error(
            `Invalid .jspack file: manifest digest mismatch (header declares ${declaredDigest}, ` +
            `manifest bytes hash to ${actualDigest}); the container is corrupt or has been modified`);
    }

    const manifestText = engine.decodeString(manifestBytes);
    // The digest cannot catch duplicate keys (it hashes them faithfully).
    assertNoDuplicateKeys(manifestText);
    let parsed: unknown;
    try {
        parsed = JSON.parse(manifestText);
    } catch (e) {
        throw new Error(`Invalid .jspack file: malformed manifest: ${errMsg(e)}`);
    }
    const blob = bytes.subarray(manifestEnd);
    const manifest = validateManifest(parsed, blob.byteLength, true);
    return { manifest: manifest as ValidatedPackManifest, blob };
}

/** Scan the JSON string at `start`; null if malformed. Escapes are decoded. */
function scanJsonString(text: string, start: number): { value: string; end: number } | null {
    let out = '';
    let i = start + 1;
    while (i < text.length) {
        const ch = text[i]!;
        if (ch === '"') return { value: out, end: i + 1 };
        if (ch !== '\\') { out += ch; i++; continue; }
        const esc = text[i + 1];
        if (esc === undefined) return null;
        if (esc === 'u') {
            const hex = text.slice(i + 2, i + 6);
            if (hex.length < 4) return null;
            let code = 0;
            for (let k = 0; k < 4; k++) {
                const c = hex.charCodeAt(k);
                const d = c >= 48 && c <= 57 ? c - 48
                    : c >= 97 && c <= 102 ? c - 87
                    : c >= 65 && c <= 70 ? c - 55
                    : -1;
                if (d < 0) return null;
                code = code * 16 + d;
            }
            out += String.fromCharCode(code);
            i += 6;
            continue;
        }
        const simple = esc === 'n' ? '\n' : esc === 't' ? '\t' : esc === 'r' ? '\r'
            : esc === 'b' ? '\b' : esc === 'f' ? '\f' : esc === '/' ? '/'
            : esc === '\\' ? '\\' : esc === '"' ? '"' : null;
        if (simple === null) return null;
        out += simple;
        i += 2;
    }
    return null;
}

/** Reject a repeated key inside any one object: JSON.parse keeps only the last,
 *  so the file would run differently than it reads. */
function assertNoDuplicateKeys(text: string): void {
    // null frame = array (no keys); Set frame = object.
    const stack: Array<Set<string> | null> = [];
    let i = 0;
    while (i < text.length) {
        const ch = text[i]!;
        if (ch === '{') { stack.push(new Set<string>()); i++; continue; }
        if (ch === '[') { stack.push(null); i++; continue; }
        if (ch === '}' || ch === ']') { stack.pop(); i++; continue; }
        if (ch !== '"') { i++; continue; }
        const str = scanJsonString(text, i);
        if (str === null) return; // JSON.parse reports it next
        let j = str.end;
        while (j < text.length && (text[j] === ' ' || text[j] === '\t' || text[j] === '\n' || text[j] === '\r')) j++;
        if (text[j] === ':') {
            const frame = stack.length > 0 ? stack[stack.length - 1] : undefined;
            if (frame) {
                if (frame.has(str.value)) {
                    throw new Error(
                        `Invalid .jspack file: manifest repeats the key "${str.value}"; ` +
                        `JSON keeps only the last value, so the file would run differently than it reads`);
                }
                frame.add(str.value);
            }
        }
        i = str.end;
    }
}

/** Ranges already digest-checked, per container (keys are shared between
 *  containers that reuse an entry object). */
const verifiedRanges = new WeakMap<PackContainer, Set<string>>();

/** Verify an embedded range against its manifest digest, once per container.
 *  A missing digest is a hard failure, never a skip. */
function verifyRange(
    container: PackContainer,
    id: string,
    offset: number,
    length: number,
    declared: string | undefined,
    what: string,
): void {
    if (declared === undefined) {
        throw new Error(`Invalid .jspack file: module "${id}" has no ${what} digest to verify against`);
    }
    let seen = verifiedRanges.get(container);
    if (seen === undefined) {
        seen = new Set<string>();
        verifiedRanges.set(container, seen);
    }
    const key = `${what}\0${offset}\0${length}\0${declared}`;
    if (seen.has(key)) return;
    const actual = contentDigest(container.blob.subarray(offset, offset + length));
    if (!digestEqual(declared, actual)) {
        throw new Error(
            `Invalid .jspack file: ${what} digest mismatch for "${id}" ` +
            `(manifest declares ${declared}, blob bytes at ${offset}+${length} hash to ${actual}); ` +
            `the container is corrupt or has been modified`);
    }
    seen.add(key);
}

export function readBlob(container: PackContainer, entry: PackModuleEntry, id = '<module>'): Uint8Array {
    const artifact = entry.artifact;
    if (!artifact) throw new Error(`Invalid .jspack file: module "${id}" has no compiler artifact`);
    assertRange(container, artifact.offset, artifact.length, 'artifact');
    verifyRange(container, id, artifact.offset, artifact.length, artifact.digest, 'artifact');
    return container.blob.subarray(artifact.offset, artifact.offset + artifact.length);
}

export function payloadFileKind(kind: PayloadKind): 'source' | 'json' | 'wasm' | 'binary' | 'text' {
    return kind === PayloadKind.JavaScript ? 'source'
        : kind === PayloadKind.Json ? 'json'
        : kind === PayloadKind.Wasm ? 'wasm'
        : kind === PayloadKind.Text ? 'text' : 'binary';
}

export function readSourceBlob(container: PackContainer, entry: PackModuleEntry, id = '<module>'): Uint8Array {
    const source = entry.source;
    assertRange(container, source.offset, source.length, 'source');
    verifyRange(container, id, source.offset, source.length, source.digest, 'source');
    return container.blob.subarray(source.offset, source.offset + source.length);
}

/** subarray clamps, so an unchecked out-of-range entry would look valid. */
function assertRange(container: PackContainer, offset: number, length: number, what: string): void {
    if (!validRange(offset, length, container.blob.byteLength)) {
        throw new Error(`Invalid .jspack file: ${what} range ${offset}+${length} is out of bounds`);
    }
}

function validRange(offset: unknown, length: unknown, blobLength: number): offset is number {
    return Number.isSafeInteger(offset) && Number.isSafeInteger(length)
        && Number(offset) >= 0 && Number(length) >= 0
        && Number(offset) <= blobLength - Number(length);
}

interface BlobSpan { start: number; end: number; id: string; what: string }

function spanKey(start: number, end: number): string {
    return `${start}\0${end}`;
}

function validateBlobLayout(modules: Record<string, unknown>): void {
    const spans = new Map<string, BlobSpan>();
    const artifactOwner = new Map<string, string>();
    const sourceSpans = new Set<string>();

    for (const [id, raw] of Object.entries(modules)) {
        if (!isRecord(raw)) continue;
        const source = raw.source as PackBlobRange;
        if (source.length > 0) {
            const key = spanKey(source.offset, source.offset + source.length);
            sourceSpans.add(key);
            const span = { start: source.offset, end: source.offset + source.length, id, what: 'source' };
            const capturedKey = spanKey(span.start, span.end);
            if (!spans.has(capturedKey)) spans.set(capturedKey, span);
        }
        const artifact = raw.artifact as PackCompilerArtifact | undefined;
        if (artifact && artifact.length > 0) {
            const key = spanKey(artifact.offset, artifact.offset + artifact.length);
            const previous = artifactOwner.get(key);
            if (previous !== undefined) {
                throw new Error(
                    `Invalid .jspack file: modules "${previous}" and "${id}" declare the same compiler artifact ` +
                    `range ${artifact.offset}+${artifact.length}; artifacts are compiled under their own module id`);
            }
            artifactOwner.set(key, id);
            const span = { start: artifact.offset, end: artifact.offset + artifact.length, id, what: 'artifact' };
            const capturedKey = spanKey(span.start, span.end);
            if (!spans.has(capturedKey)) spans.set(capturedKey, span);
        }
    }

    for (const [key, id] of artifactOwner) {
        if (sourceSpans.has(key)) {
            const sep = key.indexOf('\0');
            throw new Error(
                `Invalid .jspack file: module "${id}" points its compiler artifact at embedded source bytes ` +
                `(${key.slice(0, sep)}..${key.slice(sep + 1)})`);
        }
    }

    const sorted = [...spans.values()].sort((a, b) => a.start - b.start || a.end - b.end);
    let coveredTo = 0;
    let coveredBy: BlobSpan | null = null;
    for (const span of sorted) {
        if (coveredBy !== null && span.start < coveredTo) {
            throw new Error(
                `Invalid .jspack file: ${span.what} range ${span.start}+${span.end - span.start} of "${span.id}" ` +
                `overlaps ${coveredBy.what} range ${coveredBy.start}+${coveredBy.end - coveredBy.start} of ` +
                `"${coveredBy.id}"; blob entries must be disjoint or identical`);
        }
        if (span.end > coveredTo) {
            coveredTo = span.end;
            coveredBy = span;
        }
    }
}

const HEX_DIGEST_LEN = MANIFEST_DIGEST_LEN * 2;

/** Lowercase hex of exactly sha256 width. */
function isHexDigest(value: unknown): value is string {
    if (typeof value !== 'string' || value.length !== HEX_DIGEST_LEN) return false;
    for (let i = 0; i < value.length; i++) {
        const c = value.charCodeAt(i);
        const ok = (c >= 48 && c <= 57) || (c >= 97 && c <= 102); // 0-9 a-f
        if (!ok) return false;
    }
    return true;
}

function isInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value);
}

function isSafeInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value);
}

/** @param requireDigests false only inside encodePackHeader, before digests exist. */
function validateManifest(value: unknown, blobLength: number, requireDigests: boolean): PackManifest {
    if (!isRecord(value)) throw new Error('Invalid .jspack file: manifest must be an object');
    const { entry, modules, edges, blobLength: declaredBlobLength } = value;
    if (Object.keys(value).some(key => !['entry', 'modules', 'edges', 'blobLength'].includes(key))) {
        throw new Error('Invalid .jspack file: manifest contains unsupported fields');
    }
    if (typeof entry !== 'string' || !entry.startsWith('pack:') || entry.includes('\0') || entry.includes('\\')) {
        throw new Error('Invalid .jspack file: invalid entry module id');
    }
    if (!isRecord(modules) || !isRecord(edges)) {
        throw new Error('Invalid .jspack file: modules and edges must be objects');
    }
    // Catches truncation and trailing data that per-range checks cannot see.
    if (requireDigests || declaredBlobLength !== undefined) {
        if (!isSafeInteger(declaredBlobLength) || declaredBlobLength < 0) {
            throw new Error('Invalid .jspack file: missing or invalid blob length');
        }
        if (declaredBlobLength !== blobLength) {
            throw new Error(
                `Invalid .jspack file: blob length mismatch (manifest declares ${declaredBlobLength}, ` +
                `container carries ${blobLength}); the file is truncated or has trailing data`);
        }
    }

    for (const [id, raw] of Object.entries(modules)) {
        if (!id.startsWith('pack:') || id.includes('\0') || id.includes('\\') || !isRecord(raw)) {
            throw new Error(`Invalid .jspack file: invalid module entry "${id}"`);
        }
        if (Object.keys(raw).some(key => !['payloadKind', 'source', 'artifact', 'lang'].includes(key))) {
            throw new Error(`Invalid .jspack file: unsupported module metadata for "${id}"`);
        }
        if (!isInteger(raw.payloadKind) || raw.payloadKind < PayloadKind.JavaScript || raw.payloadKind > PayloadKind.Bytes) {
            throw new Error(`Invalid .jspack file: invalid payload kind for "${id}"`);
        }
        const source = raw.source;
        if (!isRecord(source) || !validRange(source.offset, source.length, blobLength)) {
            throw new Error(`Invalid .jspack file: source range is out of bounds for "${id}"`);
        }
        if (Object.keys(source).some(key => !['offset', 'length', 'digest'].includes(key))) {
            throw new Error(`Invalid .jspack file: unsupported source range metadata for "${id}"`);
        }
        if (requireDigests && !isHexDigest(source.digest)) {
            throw new Error(`Invalid .jspack file: module "${id}" is missing its source digest`);
        }
        if (source.digest !== undefined && !isHexDigest(source.digest)) {
            throw new Error(`Invalid .jspack file: invalid source digest for "${id}"`);
        }
        const artifact = raw.artifact;
        if (artifact !== undefined) {
            if (raw.payloadKind !== PayloadKind.JavaScript) {
                throw new Error(`Invalid .jspack file: compiler artifact is only valid for JavaScript module "${id}"`);
            }
            if (!isRecord(artifact) || typeof artifact.fingerprint !== 'string' || !artifact.fingerprint ||
                !validRange(artifact.offset, artifact.length, blobLength) || artifact.length === 0) {
                throw new Error(`Invalid .jspack file: invalid compiler artifact for "${id}"`);
            }
            if (Object.keys(artifact).some(key => !['offset', 'length', 'digest', 'fingerprint'].includes(key))) {
                throw new Error(`Invalid .jspack file: unsupported compiler artifact metadata for "${id}"`);
            }
            if (requireDigests && !isHexDigest(artifact.digest)) {
                throw new Error(`Invalid .jspack file: compiler artifact "${id}" is missing its digest`);
            }
            if (artifact.digest !== undefined && !isHexDigest(artifact.digest)) {
                throw new Error(`Invalid .jspack file: invalid compiler artifact digest for "${id}"`);
            }
        }
        if (raw.lang !== undefined && (raw.payloadKind !== PayloadKind.JavaScript ||
            typeof raw.lang !== 'string' || !raw.lang)) {
            throw new Error(`Invalid .jspack file: invalid source language for "${id}"`);
        }
        if (requireDigests) {
            Object.freeze(source);
            if (artifact !== undefined) Object.freeze(artifact);
            Object.freeze(raw);
        }
    }
    if (!Object.prototype.hasOwnProperty.call(modules, entry)) {
        throw new Error(`Invalid .jspack file: entry module "${entry}" is missing`);
    }
    validateBlobLayout(modules);
    if (requireDigests) Object.freeze(modules);

    for (const [parent, rawBucket] of Object.entries(edges)) {
        if (!Object.prototype.hasOwnProperty.call(modules, parent)) {
            throw new Error(`Invalid .jspack file: invalid edge parent "${parent}"`);
        }
        if (!Array.isArray(rawBucket)) throw new Error(`Invalid .jspack file: invalid edge list for "${parent}"`);
        let previousOccurrence = -1;
        for (const rawEdge of rawBucket) {
            if (!isRecord(rawEdge) || !isSafeInteger(rawEdge.occurrence) || rawEdge.occurrence < 0 ||
                rawEdge.occurrence <= previousOccurrence || !isInteger(rawEdge.operation) ||
                rawEdge.operation < ModuleOperation.StaticImport || rawEdge.operation > ModuleOperation.Require ||
                typeof rawEdge.specifier !== 'string' || !rawEdge.specifier || rawEdge.specifier.includes('\0') ||
                !isRecord(rawEdge.attributes) || !Object.values(rawEdge.attributes).every((v: unknown) => typeof v === 'string') ||
                !Array.isArray(rawEdge.conditions) ||
                !rawEdge.conditions.every((c: unknown) => typeof c === 'string') ||
                !isSafeInteger(rawEdge.policyVersion) || rawEdge.policyVersion < 0 ||
                typeof rawEdge.target !== 'string' || rawEdge.target.includes('\0')) {
                throw new Error(`Invalid .jspack file: invalid typed edge from "${parent}"`);
            }
            if (Object.keys(rawEdge).some(key => ![
                'occurrence', 'operation', 'specifier', 'attributes', 'conditions', 'policyVersion', 'target',
                'specifierStart', 'specifierEnd',
            ].includes(key))) {
                throw new Error(`Invalid .jspack file: unsupported typed-edge metadata from "${parent}"`);
            }
            const attributeKeys = Object.keys(rawEdge.attributes);
            if (attributeKeys.some((key, index) => index > 0 && key <= attributeKeys[index - 1]!)) {
                throw new Error(`Invalid .jspack file: edge attributes are not canonical from "${parent}"`);
            }
            for (let i = 1; i < rawEdge.conditions.length; i++) {
                if (rawEdge.conditions[i - 1]! >= rawEdge.conditions[i]!) {
                    throw new Error(`Invalid .jspack file: edge conditions are not canonical from "${parent}"`);
                }
            }
            if (rawEdge.target.includes('\\') || (!Object.prototype.hasOwnProperty.call(modules, rawEdge.target) &&
                !(rawEdge.target.startsWith('node:') && isBuiltinSpecifier(rawEdge.target)) && rawEdge.target !== 'bun' &&
                !(rawEdge.target.startsWith('bun:') && rawEdge.target.length > 4))) {
                throw new Error(`Invalid .jspack file: edge target is not packed from "${parent}"`);
            }
            const edgeStart = rawEdge.specifierStart;
            const edgeEnd = rawEdge.specifierEnd;
            if ((edgeStart === undefined) !== (edgeEnd === undefined) ||
                (edgeStart !== undefined && (!isSafeInteger(edgeStart) || edgeStart < 0)) ||
                (edgeEnd !== undefined && (!isSafeInteger(edgeEnd) ||
                    !isSafeInteger(edgeStart) || edgeEnd <= edgeStart))) {
                throw new Error(`Invalid .jspack file: invalid source range on edge from "${parent}"`);
            }
            previousOccurrence = rawEdge.occurrence;
            if (requireDigests) {
                Object.freeze(rawEdge.attributes);
                Object.freeze(rawEdge.conditions);
                Object.freeze(rawEdge);
            }
        }
        if (requireDigests) {
            Object.freeze(rawBucket);
            validatedPackEdgeBuckets.add(rawBucket);
        }
    }

    if (requireDigests) {
        Object.freeze(edges);
        Object.freeze(value);
    }
    return value as unknown as PackManifest;
}
