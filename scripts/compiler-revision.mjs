import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function sourceFiles(directory) {
    return readdirSync(resolve(root, directory), { withFileTypes: true }).flatMap(entry => {
        const path = `${directory}/${entry.name}`;
        return entry.isDirectory() ? sourceFiles(path) : entry.isFile() && path.endsWith('.ts') ? [path] : [];
    });
}

export function getCompilerRevision() {
    const hash = createHash('sha256');
    const files = [
        'package.json', 'deps/sucrase/package.json',
        ...sourceFiles('src'), ...sourceFiles('deps/sucrase/src'),
    ];
    for (const path of files.sort()) {
        hash.update(path).update('\0').update(readFileSync(resolve(root, path))).update('\0');
    }
    return hash.digest('hex');
}
