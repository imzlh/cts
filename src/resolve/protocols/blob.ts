import type { RuntimeConfig, ModuleInfo } from '../../types';
import type { ProtocolHandler } from './base';
import { runAsync, type Flow } from '../../flow';
import { err, ErrorKind } from '../../errors';
import { materializePayload, mimeToExt, mimeToKind, payloadCachePath } from './payload';

const evbus = import.meta.use('evbus');

export interface BlobPayload {
    type: string;
    bytes: Uint8Array | ArrayBuffer;
}

type BlobResolver = (url: string) => BlobPayload | null;
type ParentBlobUrls = { resolve(url: string): Promise<BlobPayload | null> };

function localBlobPayload(spec: string): BlobPayload | null {
    const resolver = evbus.get<BlobResolver>('cno.runtime', 'blobUrlResolver');
    if (typeof resolver !== 'function') {
        throw err(ErrorKind.ProtocolDisabled, 'blob: object URLs are not available in this runtime');
    }
    return resolver(spec);
}

export async function resolveBlobPayloadAsync(spec: string): Promise<BlobPayload> {
    const payload = localBlobPayload(spec) ?? await evbus.get<ParentBlobUrls>('cno.runtime', 'parentBlobUrls')?.resolve(spec);
    if (!payload) throw err(ErrorKind.ModuleNotFound, `Invalid object URL: ${spec}`);
    return payload;
}

export class BlobHandler implements ProtocolHandler {
    readonly protocols = ['blob'];
    private readonly resolved = new Map<string, ModuleInfo>();

    constructor(private readonly cfg: RuntimeConfig) {}

    clearCache(): void {
        this.resolved.clear();
    }

    async resolveAsync(spec: string): Promise<ModuleInfo> {
        spec = spec.replace(/^blob:/i, 'blob:');
        const cached = this.resolved.get(spec);
        if (cached) return cached;
        return runAsync(this.materialize(spec, await resolveBlobPayloadAsync(spec)));
    }

    *resolve(spec: string, _parent: string): Flow<ModuleInfo> {
        spec = spec.replace(/^blob:/i, 'blob:');
        const cached = this.resolved.get(spec);
        if (cached !== undefined) return cached;
        const payload = localBlobPayload(spec);
        if (!payload) throw err(ErrorKind.ModuleNotFound, `Invalid object URL: ${spec}`);
        return yield* this.materialize(spec, payload);
    }

    private *materialize(spec: string, payload: BlobPayload): Flow<ModuleInfo> {
        const mime = payload.type || 'application/javascript';
        const localPath = yield* materializePayload(this.cfg.cacheDir, 'blob', spec, mimeToExt(mime), payload.bytes);

        const info: ModuleInfo = {
            specPath: spec,
            localPath,
            fileKind: mimeToKind(mime),
        };
        this.resolved.set(spec, info);
        return info;
    }

    localPath(specPath: string): string {
        const cached = this.resolved.get(specPath);
        if (cached !== undefined) return cached.localPath;
        return payloadCachePath(this.cfg.cacheDir, 'blob', specPath, '.js');
    }
}
