/** Durable replacement for packs and bytecode caches. */

import { dirname } from '../utils/path';

const fs = import.meta.use('fs');
const os = import.meta.use('os');

let tempSeq = 0;

export function bytesEqual(actual: Uint8Array, expected: Uint8Array): boolean {
    if (actual.byteLength !== expected.byteLength) return false;
    for (let i = 0; i < expected.byteLength; i++) {
        if (actual[i] !== expected[i]) return false;
    }
    return true;
}

/** True only when the file exists and every byte matches expected. */
export function hasExpectedContent(path: string, expected: Uint8Array): boolean {
    try {
        if (fs.stat(path).size !== expected.byteLength) return false;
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

function tempBeside(path: string): string {
    const pid = typeof os.pid === 'number' || typeof os.pid === 'string' ? String(os.pid) : 'runtime';
    return `${path}.tmp-${pid}-${Date.now()}-${tempSeq++}`;
}

/** Keep the previous file intact if native atomic replacement fails. */
export function writeAtomically(path: string, bytes: Uint8Array, ensureParent: (dir: string) => void): void {
    writeTempAtomically(path, fd => writeAll(fd, bytes), ensureParent, bytes);
}

/** Stream header then body chunks to path with the same atomic replace rules. */
export function writeAtomicallyStreamed(
    path: string,
    writeBody: (fd: number) => void,
    ensureParent: (dir: string) => void,
    expectedFinal?: Uint8Array,
): void {
    writeTempAtomically(path, writeBody, ensureParent, expectedFinal);
}

function writeTempAtomically(
    path: string,
    write: (fd: number) => void,
    ensureParent: (dir: string) => void,
    expectedFinal?: Uint8Array,
): void {
    const dir = dirname(path);
    if (dir !== '.') ensureParent(dir);
    const tempPath = tempBeside(path);
    let fd: number | null = fs.open(tempPath, 'wx', 0o600);
    try {
        write(fd);
        fs.fsync(fd);
        fs.close(fd);
        fd = null;
        try {
            fs.rename(tempPath, path);
        } catch (error) {
            if (!expectedFinal || !hasExpectedContent(path, expectedFinal)) throw error;
        }
    } finally {
        if (fd !== null) {
            try { fs.close(fd); } catch { /* ignore */ }
        }
        try { fs.unlink(tempPath); } catch { /* ignore */ }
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
