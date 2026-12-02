import { deepStrictEqual, strictEqual, throws } from 'node:assert';
import { extractImportRequests, extractImports } from '../src/scan.ts';
import { ModuleOperation } from '../src/types.ts';

Deno.test('import requests preserve operation and occurrence order', () => {
    const source = `
        import equal = require('./same');
        import './same';
        const dynamic = import('./same');
        const required = require('./same');
    `;
    const requests = extractImportRequests(source);

    deepStrictEqual(requests.map(({ specifier, operation }) => [specifier, operation]), [
        ['./same', ModuleOperation.Require],
        ['./same', ModuleOperation.StaticImport],
        ['./same', ModuleOperation.DynamicImport],
        ['./same', ModuleOperation.Require],
    ]);
    deepStrictEqual(extractImports(source), ['./same']);
});

Deno.test('import request spans retain raw literals with cooked specifiers', () => {
    const source = "import './\\u0061.js';\nconst dynamic = import(`./😀.js`);\nconst required = require(\"./\\x62.js\");";
    const requests = extractImportRequests(source);

    deepStrictEqual(requests.map(({ specifier }) => specifier), ['./a.js', './😀.js', './b.js']);
    deepStrictEqual(requests.map(({ specifierStart, specifierEnd }) =>
        source.slice(specifierStart, specifierEnd)), [
        "'./\\u0061.js'",
        '`./😀.js`',
        '"./\\x62.js"',
    ]);
});

Deno.test('import requests omit type-only and unresolved calls', () => {
    const source = `
        type Imported = import('./type-only.js').Value;
        type Queried = typeof import('./typeof-type-only.js');
        import type { Shape } from './shape.js';
        const runtimeTypeof = typeof import('./runtime-typeof.js');
        const dynamic = import('./runtime.js');
        const computedImport = import(prefix + './computed-import.js');
        const computedRequire = require(prefix + './computed-require.js');
        function local(require: (specifier: string) => unknown) {
            require('./parameter-shadow.js');
        }
        {
            const require = (specifier: string) => specifier;
            require('./block-shadow.js');
        }
        require('./runtime-require.js');
    `;

    deepStrictEqual(extractImportRequests(source).map(({ specifier, operation }) => [specifier, operation]), [
        ['./runtime-typeof.js', ModuleOperation.DynamicImport],
        ['./runtime.js', ModuleOperation.DynamicImport],
        ['./runtime-require.js', ModuleOperation.Require],
    ]);
    deepStrictEqual(extractImportRequests(source, true, false, { includeTypeOnlyImports: true })
        .filter(({ specifier }) => specifier.includes('type-only'))
        .map(({ specifier }) => specifier), ['./type-only.js', './typeof-type-only.js']);
});

Deno.test('import requests preserve non-strict and strict parse error behavior', () => {
    deepStrictEqual(extractImportRequests('import {'), []);
    throws(() => extractImportRequests('import {', true, true));
});
