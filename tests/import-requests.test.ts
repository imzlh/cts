import { deepStrictEqual, strictEqual, throws } from 'node:assert';
import { ImportScanner } from '../src/import-scanner.ts';
import { extractImportRequests, extractImports } from '../src/scan.ts';
import { ModuleOperation } from '../src/types.ts';

const engine = import.meta.use('engine');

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
    const source = [
        "import './\\u0061.js';",
        "import '\\u002e/leading.js';",
        'const dynamic = import(`./😀.js`);',
        'const newline = import(`./line\r\nbreak.js`);',
        'const mixed = require(`./raw\rline\\u{1F600}.js`);',
        'const continued = require("./line\\\r\nbreak.js");',
        'const empty = require("");',
        'const required = require("./\\x62.js");',
        "const fixed = requ\\u0069re('./fixed.js');",
        "const braced = re\\u{71}uire('./braced.js');",
        "const escapedHead = \\u0072equire('./escaped-head.js');",
    ].join('\n');
    const requests = extractImportRequests(source);

    deepStrictEqual(requests.map(({ specifier }) => specifier), [
        './a.js', './leading.js', './😀.js', './line\nbreak.js', './raw\nline😀.js',
        './linebreak.js', '', './b.js', './fixed.js', './braced.js', './escaped-head.js',
    ]);
    deepStrictEqual(requests.map(({ specifierStart, specifierEnd }) =>
        source.slice(specifierStart, specifierEnd)), [
        "'./\\u0061.js'",
        "'\\u002e/leading.js'",
        '`./😀.js`',
        '`./line\r\nbreak.js`',
        '`./raw\rline\\u{1F600}.js`',
        '"./line\\\r\nbreak.js"',
        '""',
        '"./\\x62.js"',
        "'./fixed.js'",
        "'./braced.js'",
        "'./escaped-head.js'",
    ]);
});

Deno.test('import requests stop at static clause boundaries with ASI and repeated edges', () => {
    const source = `
        export function helper() { return 1 }
        export class Example {}
        export const local = helper()
        export default { local }
        export { local }
        const meta = import.meta
        const methods = { import() {}, export() {} }
        import defaultValue, { value as first, "quoted-value" as quoted } from './same'
        export { first }
        import { value as second } from './same'
        import from from './same'
        import * as importedNamespace from './same'
        export { value as forwarded } from './same'
        export * as "quoted-namespace" from './same'
        export * from './same'
        export { "quoted-value" as "renamed-value" } from './quoted'
    `;
    const expected = [...Array<string>(7).fill('./same'), './quoted'];
    for (const isTs of [false, true]) {
        const requests = extractImportRequests(source, isTs, true);
        deepStrictEqual(requests.map(({ specifier, operation }) => [specifier, operation]),
            expected.map(specifier => [specifier, ModuleOperation.StaticImport]));
        deepStrictEqual(requests.map(({ specifierStart, specifierEnd }) =>
            source.slice(specifierStart, specifierEnd)), expected.map(specifier => `'${specifier}'`));
    }
});

Deno.test('import requests omit type-only calls and retain unknown runtime requests', () => {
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
            requ\\u0069re('./escaped-call-shadow.js');
        }
        function escapedParameter(requ\\u0069re: (specifier: string) => unknown) {
            require('./escaped-parameter-shadow.js');
        }
        {
            const re\\u{71}uire = (specifier: string) => specifier;
            require('./escaped-block-shadow.js');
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
        [null, ModuleOperation.DynamicImport],
        [null, ModuleOperation.Require],
        ['./runtime-require.js', ModuleOperation.Require],
    ]);
    const unknown = extractImportRequests(source).filter(request => request.runtimeUnknown);
    deepStrictEqual(unknown.map(request => request.runtimeUnknown), [true, true]);
    deepStrictEqual(unknown.map(({ specifierStart, specifierEnd }) => source.slice(specifierStart, specifierEnd)), [
        "import(prefix + './computed-import.js')",
        "require(prefix + './computed-require.js')",
    ]);
    deepStrictEqual(extractImportRequests(source, true, false, { includeTypeOnlyImports: true })
        .filter(({ specifier }) => specifier?.includes('type-only'))
        .map(({ specifier }) => specifier), ['./type-only.js', './typeof-type-only.js']);

    const declarations = `
        import { type Imported } from './inline-import.js';
        export { type Exported } from './inline-export.js';
        import {} from './empty-import.js';
        export {} from './empty-export.js';
        import type ExplicitDefault from './default-type.js';
        import type { ExplicitNamed } from './named-type.js';
        import type * as ExplicitNamespace from './namespace-type.js';
        import type ExplicitEquals = require('./equals-type.js');
        export type { ExportedOnly } from './type-export.js';
        export type * from './type-star.js';
        import type from './type-value.js';
        export { type } from './type-export-name.js';
    `;
    const ordinary = ['./empty-import.js', './empty-export.js', './type-value.js', './type-export-name.js'];
    const preserved = ['./inline-import.js', './inline-export.js', ...ordinary];
    const keptRequests = extractImportRequests(declarations, true, true, { keepUnusedImports: true });
    deepStrictEqual(keptRequests.map(({ specifier, operation }) => [specifier, operation]),
        preserved.map(specifier => [specifier, ModuleOperation.StaticImport]));
    deepStrictEqual(keptRequests.map(({ specifierStart, specifierEnd }) =>
        declarations.slice(specifierStart, specifierEnd)), preserved.map(specifier => `'${specifier}'`));

    const scanner = new ImportScanner(null);
    const bytes = engine.encodeString(declarations);
    for (const [filename, lang, keep] of [
        ['subject.cts', undefined, true],
        ['subject.CTS', undefined, true],
        ['subject.ts', 'cts', true],
        ['inline:opaque', 'cts', true],
        ['subject.cts', 'ts', false],
        ['subject.cts', 'mts', false],
        ['subject.ts', undefined, false],
    ] as const) {
        const expected = keep ? preserved : ordinary;
        deepStrictEqual(scanner.scanRequests(declarations, filename, lang, true).map(request => request.specifier),
            expected, `${filename} (${lang}): string source`);
        deepStrictEqual(scanner.scanRequestsBytes(bytes, filename, lang, true).map(request => request.specifier),
            expected, `${filename} (${lang}): byte source`);
    }
});

Deno.test('import requests preserve non-strict and strict parse error behavior', () => {
    deepStrictEqual(extractImportRequests('import {'), []);
    throws(() => extractImportRequests('import {', true, true));
});

Deno.test('require requests respect lexical and hoisted scope boundaries', () => {
    const source = `
        require('./entry.js');
        {
            require('./outer-block.js');
            {
                require('./block-tdz.js');
                const require = () => {};
                require('./block-local.js');
            }
            require('./after-block.js');
        }
        function hoisted() {
            require('./before-var.js');
            { var require = () => {}; require('./nested-var.js'); }
            require('./after-var.js');
        }
        function defaults(value = require('./parameter-default.js')) {
            var require = () => {};
            require('./function-var.js');
        }
        try {} catch ({ require }) { require('./catch-local.js'); }
        require('./after-catch.js');
        for (const require of [0]) require('./for-local.js');
        require('./after-for.js');
        const named = function require() { require('./function-name.js'); };
        require('./after-function.js');
        const namedClass = class require { method() { require('./class-name.js'); } };
        require('./after-class.js');
        const arrow = (require) => require('./arrow-local.js');
        const openArrow = () => require('./arrow-open.js');
        require('./after-arrow.js');
    `;
    const expected = [
        './entry.js', './outer-block.js', './after-block.js', './parameter-default.js',
        './after-catch.js', './after-for.js', './after-function.js', './after-class.js',
        './arrow-open.js', './after-arrow.js',
    ];
    for (const isTs of [false, true]) {
        const requests = extractImportRequests(source, isTs, true);
        deepStrictEqual(requests.map(({ specifier }) => specifier), expected);
        deepStrictEqual(requests.map(({ operation }) => operation),
            expected.map(() => ModuleOperation.Require));
        deepStrictEqual(extractImportRequests(`
            require('./before.js');
            { var require = () => {}; }
            require('./after.js');
        `, isTs, true), []);
        deepStrictEqual(extractImportRequests(`
            require('./before.js');
            const require = () => {};
            require('./after.js');
        `, isTs, true), []);
    }
});
