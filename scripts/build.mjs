#!/usr/bin/env node
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { getCompilerRevision } from './compiler-revision.mjs';

const args = process.argv.slice(2);
if (args.length > 1 || args.some(argument => argument !== '--minify')) {
    throw new Error('Usage: node scripts/build.mjs [--minify]');
}

const minify = args.includes('--minify');
await build({
    absWorkingDir: fileURLToPath(new URL('..', import.meta.url)),
    entryPoints: ['main.ts'],
    bundle: true,
    platform: 'node',
    target: 'es2024',
    format: 'esm',
    minify,
    outfile: minify ? 'dist.min.js' : 'dist.js',
    define: {
        __CTS_COMPILER_REVISION__: JSON.stringify(await getCompilerRevision()),
    },
    logLevel: 'info',
});
