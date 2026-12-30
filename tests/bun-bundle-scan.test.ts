import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createConfig } from '../src/config.ts';
import { DepScanner } from '../../src/loader/dependencies.ts';
import { extractImportRequests, requestSpecifiers } from '../src/scan.ts';
import { OxcTranspiler, tryLoadOxc } from '../src/oxc.ts';
import { ModuleResolver } from '../src/resolve/index.ts';
import { Transformer } from '../src/source/transform.ts';

Deno.test('bun:bundle detection can include type-only imports without changing graph edges', () => {
    for (const declaration of [
        `import type { feature } from 'bun:bundle';`,
        `import type Feature from 'bun:bundle';`,
        `import type * as Bundle from 'bun:bundle';`,
        `import { type feature } from 'bun:bundle';`,
        `import type Feature = require('bun:bundle');`,
        `type Feature = import('bun:bundle').feature;`,
        `import type { feature } from 'bun:\\x62undle';`,
    ]) {
        const source = `${declaration}\nimport './dependency.ts';`;
        deepStrictEqual(requestSpecifiers(extractImportRequests(source, true, true)), ['./dependency.ts'], declaration);
        deepStrictEqual(
            requestSpecifiers(extractImportRequests(source, true, true, { includeTypeOnlyImports: true })),
            ['bun:bundle', './dependency.ts'],
            declaration,
        );
    }
    const ordinary = `
        // import type { feature } from 'bun:bundle';
        const text = "import type { feature } from 'bun:bundle';";
        import type { Feature } from './types.ts';
        import type from './value.ts';
        export type { Feature } from './export-types.ts';
    `;
    deepStrictEqual(requestSpecifiers(extractImportRequests(ordinary, true, true)), ['./value.ts']);
    deepStrictEqual(requestSpecifiers(extractImportRequests(ordinary, true, true, { includeTypeOnlyImports: true })),
        ['./types.ts', './value.ts']);
});

Deno.test('bun:bundle is omitted from precache edges across scanner paths only', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cts-bun-bundle-scan-'));
    const dependency = join(root, 'dependency.ts');
    const source = [
        `import { feature } from 'bun:bundle';`,
        `import './dependency.ts';`,
        `import './dependency.ts';`,
        `import 'bun:not-a-real-module';`,
        `if (feature('DISABLED')) throw new Error('disabled branch');`,
    ].join('\n');
    try {
        writeFileSync(dependency, 'export const value = 1;\n');
        let fallbackScans = 0;
        const failing = new OxcTranspiler({
            version: 'test',
            transpile(code) { return { code, deps: [] }; },
            scanImports() { return []; },
            scanRequestsBytes() {
                fallbackScans++;
                throw new Error('injected scanner fallback');
            },
        });
        const native = tryLoadOxc();
        const scanners = new Map<string, OxcTranspiler | null>([['sucrase', null], ['oxc-fallback', failing]]);
        if (native) scanners.set('oxc', native);
        for (const [name, oxc] of scanners) {
            const entry = join(root, `${name}.ts`);
            const cfg = createConfig({
                cacheDir: join(root, `cache-${name}`),
                disableLock: true,
                enableOxc: oxc !== null,
                silent: true,
            });
            writeFileSync(entry, source);
            const resolver = new ModuleResolver(cfg, root, false);
            try {
                const result = await new DepScanner(resolver, cfg, null, oxc).scanFromSpecifiers([entry], root);

                const parent = pathToFileURL(entry).href;
                deepStrictEqual(result.errors.map(item => [item.spec, item.occurrence]), [['bun:not-a-real-module', 2]], name);
                ok(result.modules.some(module => module.localPath === dependency),
                    `${name} must retain ordinary dependency edges`);
                deepStrictEqual(
                    result.scannedRequests.find(item => item.parentSpecPath === parent)?.requests
                        .map(request => request.specifier),
                    ['./dependency.ts', './dependency.ts', 'bun:not-a-real-module'], name,
                );
                deepStrictEqual(
                    result.resolutions.filter(edge => edge.parentSpecPath === parent).map(edge => [
                        edge.occurrence, edge.specifier, source.slice(edge.specifierStart, edge.specifierEnd),
                    ]),
                    [[0, './dependency.ts', "'./dependency.ts'"], [1, './dependency.ts', "'./dependency.ts'"]], name,
                );
            } finally {
                resolver.close();
            }
        }

        ok(fallbackScans > 0, 'injected OXC failure must reach the fallback');
        const transformer = new Transformer({ sourceMaps: false });
        transformer.setOxcLoader(() => null);
        let rejected = false;
        try {
            transformer.transform(
                `import { feature } from 'bun:bundle'; if (feature(name)) {}`, 'invalid-feature.ts');
        } catch (error) {
            rejected = error instanceof Error && error.message.includes('bun:bundle requires native OXC transformation');
        }
        strictEqual(rejected, true, 'graph filtering must not make transform fallback accept invalid feature() use');
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
