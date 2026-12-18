import { freezeImportRequest, type ImportRequest } from '../types';
import { joinPaths } from '../utils/path';
import { ensureDir } from '../utils/io';
import { errMsg, isRecord } from '../utils/misc';
import { log } from '../utils/log';
import { bytesEqual, writeAtomically } from '../pack/integrity';

const engine = import.meta.use('engine');
const fs = import.meta.use('fs');
const crypto = import.meta.use('crypto');
const os = import.meta.use('os');

const MAGIC = new Uint8Array([0x43, 0x54, 0x53, 0x41]);
// Bump for native bytecode or host-binding changes without a version change.
const SCHEMA = 4;
const HEADER_LENGTH = MAGIC.byteLength + 32;

export interface CompiledArtifact {
    readonly bytecode: Uint8Array;
    readonly requests: readonly ImportRequest[];
    readonly openExports: boolean;
    readonly completionBinding?: string;
    readonly sourceMap?: string | Uint8Array | object;
}

interface ArtifactMetadata {
    readonly schema: number;
    readonly abi: string;
    readonly key: string;
    readonly bytecodeLength: number;
    readonly requests: readonly ImportRequest[];
    readonly openExports: boolean;
    readonly completionBinding?: string;
    readonly sourceMap?: string | object;
    readonly sourceMapByteLength?: number;
}

export class ArtifactCache {
    private readonly directory: string;
    private readonly abi: string | undefined;

    constructor(cacheDir: string) {
        this.directory = joinPaths(cacheDir, 'artifacts');
        this.abi = typeof engine.versions.bytecodeAbi !== 'string' ? undefined : JSON.stringify({
            versions: Object.entries(engine.versions).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0),
            platform: os.platform,
            architecture: os.uname().machine,
            byteOrder: new Uint8Array(new Uint16Array([1]).buffer)[0],
        });
    }

    load(key: string): CompiledArtifact | undefined {
        const path = this.path(key);
        if (!path) return undefined;
        try {
            const bytes = new Uint8Array(fs.readFile(path));
            if (bytes.byteLength < HEADER_LENGTH + 4 || !bytesEqual(bytes.subarray(0, MAGIC.byteLength), MAGIC)) return undefined;
            const payload = bytes.subarray(HEADER_LENGTH);
            const digest = new Uint8Array(crypto.sha256(payload));
            if (!bytesEqual(bytes.subarray(MAGIC.byteLength, HEADER_LENGTH), digest)) return undefined;

            const metadataLength = new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0, true);
            if (metadataLength === 0 || metadataLength > payload.byteLength - 4) return undefined;
            const metadata: unknown = JSON.parse(engine.decodeString(payload.subarray(4, 4 + metadataLength)));
            if (!isRecord(metadata) || metadata.schema !== SCHEMA || metadata.key !== key || metadata.abi !== this.abi ||
                !Number.isSafeInteger(metadata.bytecodeLength) || typeof metadata.bytecodeLength !== 'number' ||
                metadata.bytecodeLength <= 0 || !Array.isArray(metadata.requests) ||
                typeof metadata.openExports !== 'boolean') return undefined;
            if (metadata.completionBinding !== undefined && typeof metadata.completionBinding !== 'string' ||
                metadata.openExports && typeof metadata.completionBinding !== 'string' ||
                !metadata.openExports && metadata.completionBinding !== undefined) return undefined;
            if (metadata.sourceMap !== undefined && typeof metadata.sourceMap !== 'string' && !isRecord(metadata.sourceMap)) return undefined;
            const mapLength = metadata.sourceMapByteLength === undefined ? 0 : metadata.sourceMapByteLength;
            if (typeof mapLength !== 'number' || !Number.isSafeInteger(mapLength) || mapLength < 0 ||
                metadata.sourceMapByteLength !== undefined && metadata.sourceMap !== undefined) return undefined;

            const bytecodeStart = 4 + metadataLength;
            const remaining = payload.byteLength - bytecodeStart;
            if (metadata.bytecodeLength > remaining || mapLength !== remaining - metadata.bytecodeLength) return undefined;
            const requests = Object.freeze(metadata.requests.map((request: unknown) => {
                if (!isRecord(request) || request.runtimeUnknown !== undefined && typeof request.runtimeUnknown !== 'boolean') {
                    throw new TypeError('Invalid artifact import request');
                }
                return freezeImportRequest(request as unknown as ImportRequest);
            }));
            const bytecodeEnd = bytecodeStart + metadata.bytecodeLength;
            return {
                bytecode: payload.subarray(bytecodeStart, bytecodeEnd),
                requests,
                openExports: metadata.openExports,
                completionBinding: metadata.completionBinding as string | undefined,
                sourceMap: metadata.sourceMapByteLength === undefined
                    ? metadata.sourceMap as string | object | undefined
                    : payload.subarray(bytecodeEnd),
            };
        } catch (error) {
            log.debug('artifact', () => `load ${key}: ${errMsg(error)}`);
            return undefined;
        }
    }

    store(key: string, artifact: CompiledArtifact): void {
        const path = this.path(key);
        if (!path || this.abi === undefined) return;
        try {
            if (artifact.bytecode.byteLength === 0) return;
            const mapBytes = artifact.sourceMap instanceof Uint8Array ? artifact.sourceMap : undefined;
            const metadata: ArtifactMetadata = {
                schema: SCHEMA,
                abi: this.abi,
                key,
                bytecodeLength: artifact.bytecode.byteLength,
                requests: artifact.requests,
                openExports: artifact.openExports,
                completionBinding: artifact.completionBinding,
                sourceMap: mapBytes === undefined ? artifact.sourceMap : void 0,
                sourceMapByteLength: mapBytes?.byteLength,
            };
            const metadataBytes = engine.encodeString(JSON.stringify(metadata));
            if (metadataBytes.byteLength > 0xffffffff) return;
            const payloadLength = 4 + metadataBytes.byteLength + artifact.bytecode.byteLength + (mapBytes?.byteLength ?? 0);
            const bytes = new Uint8Array(HEADER_LENGTH + payloadLength);
            bytes.set(MAGIC);
            const payload = bytes.subarray(HEADER_LENGTH);
            new DataView(payload.buffer, payload.byteOffset, 4).setUint32(0, metadataBytes.byteLength, true);
            payload.set(metadataBytes, 4);
            const bytecodeStart = 4 + metadataBytes.byteLength;
            payload.set(artifact.bytecode, bytecodeStart);
            if (mapBytes !== undefined) payload.set(mapBytes, bytecodeStart + artifact.bytecode.byteLength);
            bytes.set(new Uint8Array(crypto.sha256(payload)), MAGIC.byteLength);
            writeAtomically(path, bytes, ensureDir);
        } catch (error) {
            log.debug('artifact', () => `store ${key}: ${errMsg(error)}`);
        }
    }

    invalidate(key: string): void {
        const path = this.path(key);
        if (!path) return;
        try { fs.unlink(path); } catch {}
    }

    private path(key: string): string | undefined {
        if (this.abi === undefined || !/^[a-f0-9]{64}$/i.test(key)) return undefined;
        return joinPaths(this.directory, key.slice(0, 2), `${key}.ctsa`);
    }
}
