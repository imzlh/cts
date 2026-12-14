import type { RuntimeConfig, ModuleInfo } from '../../types';
import type { ProtocolHandler } from './base';
import type { Flow } from '../../flow';
import { errMsg } from '../../utils/misc';
import { err, ErrorKind } from '../../errors';
import { materializePayload, mimeToExt, mimeToKind, payloadCachePath } from './payload';

const engine = import.meta.use('engine');
const algorithm = import.meta.use('algorithm');
const crypto = import.meta.use('crypto');

interface DataParsed { mime: string; isBase64: boolean; data: string }

function parseDataUrl(url: string): DataParsed {
    if (!url.startsWith('data:')) throw err(ErrorKind.InvalidSpecifier, `Not a data URL: ${url}`);
    const hash = url.indexOf('#');
    const rest = url.slice(5, hash === -1 ? undefined : hash);
    const ci = rest.indexOf(',');
    if (ci === -1) throw err(ErrorKind.InvalidSpecifier, `Invalid data URL: ${url}`);
    const meta = rest.slice(0, ci).replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '');
    const base64Start = meta.search(/; *base64$/i);
    const media = base64Start === -1 ? meta : meta.slice(0, base64Start);
    const semi = media.indexOf(';');
    // RFC 2397: an omitted media type defaults to text/plain, base64 or not.
    const mime = (semi === -1 ? media : media.slice(0, semi))
        .replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '').toLowerCase() || 'text/plain';
    return { mime, isBase64: base64Start !== -1, data: rest.slice(ci + 1) };
}

const IMAGE_EXT: Record<string, string> = {
    'image/png': '.png', 'image/jpeg': '.jpg', 'image/svg+xml': '.svg',
};

function hexValue(byte: number): number {
    if (byte >= 48 && byte <= 57) return byte - 48;
    const lower = byte | 32;
    return lower >= 97 && lower <= 102 ? lower - 87 : -1;
}

export function resolveDataPayload(spec: string): { type: string; bytes: Uint8Array } {
    const parsed = parseDataUrl(spec);
    const bytes = engine.encodeString(parsed.data);
    let written = 0;
    for (let index = 0; index < bytes.length; index++) {
        const byte = bytes[index]!;
        if (byte === 37 && index + 2 < bytes.length) {
            const high = hexValue(bytes[index + 1]!);
            const low = hexValue(bytes[index + 2]!);
            if (high !== -1 && low !== -1) {
                bytes[written++] = high * 16 + low;
                index += 2;
                continue;
            }
        }
        bytes[written++] = byte;
    }
    const decoded = bytes.subarray(0, written);
    if (parsed.isBase64) {
        try {
            return { type: parsed.mime, bytes: algorithm.base64DecodeLoose(algorithm.latin1DecodeLoose(decoded)) };
        } catch (e) {
            throw err(ErrorKind.Generic, `data: base64 decode failed: ${errMsg(e)}`);
        }
    }
    return { type: parsed.mime, bytes: decoded };
}

/** Digest of the full data: URL. Keying by digest instead of the raw URL
 *  keeps a megabyte payload string from living in the cache key as well as
 *  the stored ModuleInfo; the digest is verified against the spec on hit. */
function dataCacheKey(spec: string): string {
    return crypto.hexEncode(crypto.md5(engine.encodeString(spec)));
}

export class DataHandler implements ProtocolHandler {
    readonly protocols = ['data'];
    private readonly resolved = new Map<string, ModuleInfo>();

    constructor(private readonly cfg: RuntimeConfig) {}

    clearCache(): void {
        this.resolved.clear();
    }

    *resolve(spec: string, _parent: string): Flow<ModuleInfo> {
        const key = dataCacheKey(spec);
        const cached = this.resolved.get(key);
        if (cached !== undefined && cached.specPath === spec) return cached;

        const { type, bytes } = resolveDataPayload(spec);
        const localPath = yield* materializePayload(this.cfg.cacheDir, 'data', spec, mimeToExt(type, IMAGE_EXT), bytes);

        const info: ModuleInfo = { specPath: spec, localPath, fileKind: mimeToKind(type) };
        this.resolved.set(key, info);
        return info;
    }

    localPath(specPath: string): string {
        const cached = this.resolved.get(dataCacheKey(specPath));
        if (cached !== undefined && cached.specPath === specPath) return cached.localPath;
        const { mime } = parseDataUrl(specPath);
        return payloadCachePath(this.cfg.cacheDir, 'data', specPath, mimeToExt(mime, IMAGE_EXT));
    }
}
