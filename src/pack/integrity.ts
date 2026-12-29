import { dirname } from '../utils/path';

const fs = import.meta.use('fs');
const crypto = import.meta.use('crypto');
export const { bytesEqual } = import.meta.use('algorithm');

export function hasExpectedContent(path: string, expected: Uint8Array): boolean {
    try {
        const stat = fs.lstat(path);
        if (!stat.isFile || stat.size !== expected.byteLength) return false;
        return bytesEqual(new Uint8Array(fs.readFile(path)), expected);
    } catch {
        return false;
    }
}

export function writeAll(fd: number, bytes: Uint8Array): void {
    let offset = 0;
    while (offset < bytes.byteLength) {
        const written = fs.write(fd, bytes.subarray(offset));
        if (written <= 0) throw new Error('Failed to make progress while writing pack bytes');
        offset += written;
    }
}

export function writeAtomically(path: string, bytes: Uint8Array, ensureParent: (dir: string) => void): void {
    writeAtomicallyStreamed(path, fd => writeAll(fd, bytes), ensureParent, bytes);
}

export function writeAtomicallyStreamed(
    path: string,
    write: (fd: number) => void,
    ensureParent: (dir: string) => void,
    expectedFinal?: Uint8Array,
): void {
    const dir = dirname(path);
    if (dir !== '.') ensureParent(dir);
    const tempPath = `${path}.tmp-${crypto.randomUUID()}`;
    let fd: number | null = fs.open(tempPath, 'wx', 0o600);
    try {
        write(fd);
        fs.fsync(fd);
        fs.close(fd);
        fd = null;
        fs.rename(tempPath, path);
    } catch (error) {
        if (fd !== null) {
            try { fs.close(fd); } catch {}
        }
        try { fs.unlink(tempPath); } catch {}
        if (fd !== null || !expectedFinal || !hasExpectedContent(path, expectedFinal)) throw error;
    }
}

/** Sanitize basename for extract names; never use manifest paths as filesystem paths. */
export function safeExtractBaseName(specPath: string, index: number): string {
    const suffixAt = specPath.search(/[?#]/);
    const pathPart = suffixAt === -1 ? specPath : specPath.slice(0, suffixAt);
    const slash = pathPart.lastIndexOf('/');
    const rawBase = (slash === -1 ? pathPart : pathPart.slice(slash + 1)) || 'module';
    let clean = '';
    for (let i = 0; i < rawBase.length; i++) {
        const ch = rawBase[i]!;
        const code = ch.charCodeAt(0);
        clean += (code >= 48 && code <= 57) || (code >= 65 && code <= 90) ||
            (code >= 97 && code <= 122) || ch === '.' || ch === '_' || ch === '-'
            ? ch : '_';
    }
    return `${index}-${clean || 'module'}`;
}
