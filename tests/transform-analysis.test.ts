import { deepStrictEqual, strictEqual } from 'node:assert';
import { SourceCacheMode, type SourceLoader, type SourceLocation } from '../src/load/providers.ts';
import { PayloadKind } from '../src/model/module.ts';
import { ImportScanner } from '../src/import-scanner.ts';
import { OxcSourceFeature, OxcTranspiler, type OxcModule } from '../src/oxc.ts';
import { Transformer } from '../src/source/transform.ts';
import { ModuleOperation, type SourceRequest } from '../src/types.ts';
import { V4Runtime } from '../src/runtime/v4.ts';

const engine = import.meta.use('engine');

function requestsFor(source: string): SourceRequest[] {
    const staticSpecifier = "'./same.js'";
    const requiredSpecifier = '"./same.js"';
    const dynamicCall = 'import(prefix)';
    const range = (value: string, from = 0): [number, number] => {
        const start = source.indexOf(value, from);
        return [start, start + value.length];
    };
    const first = range(staticSpecifier);
    const required = range(requiredSpecifier, first[1]);
    const dynamic = range(dynamicCall, required[1]);
    return [
        {
            specifier: './same.js', operation: ModuleOperation.StaticImport,
            specifierStart: first[0], specifierEnd: first[1],
            attributes: { type: 'json' }, attributesKnown: true,
        },
        {
            specifier: './same.js', operation: ModuleOperation.Require,
            specifierStart: required[0], specifierEnd: required[1],
        },
        {
            specifier: null, operation: ModuleOperation.DynamicImport, runtimeUnknown: true,
            specifierStart: dynamic[0], specifierEnd: dynamic[1],
        },
    ];
}

Deno.test('cts reuses OXC analysis requests for unchanged JavaScript', () => {
    const body = `/* @__PURE__ */\nconst emoji = '😀';\nimport './same.js' with { type: 'json' };\nconst value = require("./same.js");\nconst pending = import(prefix);`;
    const source = `#!/usr/bin/env cno\n${body}`;
    const transformedSource = `\n${body}`;
    const expected = requestsFor(transformedSource);
    let stringAnalyses = 0;
    let byteAnalyses = 0;
    const native: OxcModule = {
        version: 'analysis-request-reuse-test',
        analyzeSource(input, kind) {
            strictEqual(kind, 0);
            strictEqual(input, transformedSource);
            stringAnalyses++;
            return { featureFlags: 0, requests: expected.map(request => ({ ...request, runtimeUnknown: request.runtimeUnknown === true })) };
        },
        analyzeSourceBytes(input, kind) {
            strictEqual(kind, 0);
            strictEqual(engine.decodeString(input), body);
            byteAnalyses++;
            return { featureFlags: 0, requests: requestsFor(body).map(request => ({ ...request, runtimeUnknown: request.runtimeUnknown === true })) };
        },
        scanRequests() { throw new Error('analysis requests should be reused by the compiler'); },
        scanRequestsBytes() { throw new Error('analysis requests should be reused by the compiler'); },
        transpile(input) { return { code: input, deps: [] }; },
        scanImports() { return []; },
    };
    const oxc = new OxcTranspiler(native);
    const transformer = new Transformer({ sourceMaps: false });
    transformer.setOxc(oxc);

    const stringCapture = transformer.transformCapture(source, 'subject.js');
    strictEqual(stringCapture.code, transformedSource);
    deepStrictEqual(stringCapture.requests, expected);
    deepStrictEqual(stringCapture.requests?.map(request =>
        stringCapture.code.slice(request.specifierStart, request.specifierEnd)), [
        "'./same.js'", '"./same.js"', 'import(prefix)',
    ]);

    const bytesSource = engine.encodeString(body);
    const bytesCapture = transformer.transformCaptureBytes(bytesSource, 'subject.js');
    strictEqual(bytesCapture?.code, bytesSource);
    deepStrictEqual(bytesCapture?.requests, requestsFor(body));
    strictEqual(stringAnalyses, 1);
    strictEqual(byteAnalyses, 1);
});

Deno.test('cts reuses empty analysis results and drops requests when source transforms', () => {
    let scans = 0;
    let featureFlags = 0;
    const native: OxcModule = {
        version: 'analysis-empty-request-reuse-test',
        analyzeSource() { return { featureFlags, requests: [] }; },
        scanRequests() { scans++; return []; },
        transpile(source) { return { code: source.replace('original', 'changed'), deps: [] }; },
        scanImports() { return []; },
    };
    const oxc = new OxcTranspiler(native);
    const transformer = new Transformer({ sourceMaps: false });
    transformer.setOxc(oxc);
    const passthrough = transformer.transformCapture('/* @__PURE__ */ original;', 'subject.js');
    deepStrictEqual(passthrough.requests, []);
    strictEqual(scans, 0);

    featureFlags = OxcSourceFeature.Decorators;
    const transformed = transformer.transformCapture('/* @__PURE__ */ original; @decorator class Subject {}', 'subject.js');
    strictEqual(transformed.requests, undefined);
    strictEqual(transformed.code, '/* @__PURE__ */ changed; @decorator class Subject {}');
    strictEqual(scans, 0);
});

Deno.test('cts compiler reuses unchanged analysis requests without changing scanner fallback precedence', async () => {
    const entry: SourceLocation = {
        specPath: 'analysis:entry', localPath: '/virtual/entry.js',
        payloadKind: PayloadKind.JavaScript, lang: 'js',
    };
    const dependency: SourceLocation = {
        specPath: 'analysis:dependency', localPath: '/virtual/dependency.js',
        payloadKind: PayloadKind.JavaScript, lang: 'js',
    };
    const entrySource = `/* @__PURE__ */\nimport { value } from './dependency.js'; export const result = value;`;
    const dependencySource = '/* @__PURE__ */ export const value = 42;';
    const requestStart = entrySource.indexOf("'./dependency.js'");
    const request: SourceRequest = {
        specifier: './dependency.js', operation: ModuleOperation.StaticImport,
        specifierStart: requestStart, specifierEnd: requestStart + "'./dependency.js'".length,
    };
    const sources = new Map([
        [entry.specPath, entrySource],
        [dependency.specPath, dependencySource],
    ]);
    const loader: SourceLoader = {
        cacheKey: 'analysis-request-reuse-test',
        resolve(specifier, parent) {
            if (specifier === './dependency.js' && parent === entry.specPath) return dependency;
            throw new Error(`Unexpected resolution: ${specifier} from ${parent}`);
        },
        async resolveAsync(specifier, parent) { return this.resolve(specifier, parent); },
        loadSync(location) {
            const source = sources.get(location.specPath);
            if (source === undefined) throw new Error(`Unexpected load: ${location.specPath}`);
            return {
                source,
                descriptor: { payloadKind: PayloadKind.JavaScript, sourceDigest: location.specPath, lang: 'js' },
                cacheMode: SourceCacheMode.Persistent,
            };
        },
        async load(location) {
            const source = sources.get(location.specPath);
            if (source === undefined) throw new Error(`Unexpected load: ${location.specPath}`);
            return {
                source,
                descriptor: { payloadKind: PayloadKind.JavaScript, sourceDigest: location.specPath, lang: 'js' },
                cacheMode: SourceCacheMode.Persistent,
            };
        },
        transform(input) { return input; },
    };
    let analyses = 0;
    let scans = 0;
    const native: OxcModule = {
        version: 'analysis-request-reuse-integration-test',
        analyzeSource(source, kind) {
            strictEqual(kind, 0);
            analyses++;
            return {
                featureFlags: 0,
                requests: (source === entrySource ? [request] : []).map(item => ({
                    ...item, runtimeUnknown: false,
                })),
            };
        },
        scanRequests(source) {
            scans++;
            const start = source.indexOf("'./dependency.js'");
            return start < 0 ? [] : [{
                ...request,
                specifierStart: start,
                specifierEnd: start + "'./dependency.js'".length,
                runtimeUnknown: false,
            }];
        },
        transpile(source) { return { code: source, deps: [] }; },
        scanImports() { return []; },
    };
    const oxc = new OxcTranspiler(native);
    const transformer = new Transformer({ sourceMaps: false });
    transformer.setOxc(oxc);
    const scanner = new ImportScanner(oxc);
    const fallback: SourceRequest[] = [{
        ...request,
        specifier: './fallback.js',
        operation: ModuleOperation.Require,
    }];
    deepStrictEqual(scanner.scanRequests(entrySource, entry.localPath, 'js', true, fallback), [request]);
    strictEqual(scans, 1, 'the scanner keeps OXC precedence over caller fallback requests');
    scans = 0;

    const runtime = new V4Runtime({ loader, transformer, importScanner: scanner });
    try {
        strictEqual((await runtime.evaluate(entry)).result, 42);
    } finally {
        runtime.dispose();
    }
    strictEqual(analyses, 2);
    strictEqual(scans, 0, 'the compiler reuses requests returned by OXC source analysis');
});

Deno.test('cts byte analysis does not reuse request ranges across a stripped shebang', () => {
    const body = `/* @__PURE__ */\nimport './dependency.js';`;
    const source = `#!/usr/bin/env cno\n${body}`;
    let analyzed = '';
    const native: OxcModule = {
        version: 'analysis-shebang-range-test',
        analyzeSource(input) {
            analyzed = input;
            return {
                featureFlags: 0,
                requests: [{
                    specifier: './dependency.js', operation: ModuleOperation.StaticImport,
                    specifierStart: input.indexOf("'./dependency.js'"),
                    specifierEnd: input.indexOf("'./dependency.js'") + "'./dependency.js'".length,
                    runtimeUnknown: false,
                }],
            };
        },
        scanRequests(input) {
            const start = input.indexOf("'./dependency.js'");
            return [{
                specifier: './dependency.js', operation: ModuleOperation.StaticImport,
                specifierStart: start, specifierEnd: start + "'./dependency.js'".length,
                runtimeUnknown: false,
            }];
        },
        transpile(input) { return { code: input, deps: [] }; },
        scanImports() { return []; },
    };
    const oxc = new OxcTranspiler(native);
    const transformer = new Transformer({ sourceMaps: false });
    transformer.setOxc(oxc);
    const captured = transformer.transformCaptureBytes(engine.encodeString(source), 'subject.js');
    strictEqual(analyzed, `\n${body}`);
    strictEqual(captured?.code, `\n${body}`);
    strictEqual(captured?.requests, undefined);
    const scanner = new ImportScanner(oxc);
    const requests = scanner.scanRequests(String(captured?.code), 'subject.js', 'js', true);
    strictEqual(String(captured?.code).slice(requests[0]?.specifierStart, requests[0]?.specifierEnd), "'./dependency.js'");
});

Deno.test('cts Sucrase capture keeps original UTF-16 requests across TypeScript erasure', () => {
    const source = `const emoji = '😀';
import type { TypeOnly } from './type-only.js';
import { type Erased } from './erased.js';
import { value } from './runtime.js';
const first = require('./same.js');
const second = require('./same.js');
export const result = value + first + second;`;
    const transformer = new Transformer({ sourceMaps: false });
    transformer.setOxcLoader(() => null);
    const captured = transformer.transformCapture(source, 'subject.ts');

    deepStrictEqual(captured.originalRequests?.map(request => [
        request.specifier, request.operation,
        source.slice(request.specifierStart, request.specifierEnd),
    ]), [
        ['./runtime.js', ModuleOperation.StaticImport, "'./runtime.js'"],
        ['./same.js', ModuleOperation.Require, "'./same.js'"],
        ['./same.js', ModuleOperation.Require, "'./same.js'"],
    ]);
    strictEqual(captured.originalRequests?.[0]?.specifierStart, source.indexOf("'./runtime.js'"));
    strictEqual(captured.originalRequests?.some(request =>
        request.specifier === './type-only.js' || request.specifier === './erased.js'), false);
    strictEqual(captured.requests, undefined);

    const bytesCapture = transformer.transformCaptureBytes(engine.encodeString(source), 'subject.ts', 'ts');
    strictEqual(bytesCapture?.code instanceof Uint8Array, false);
    deepStrictEqual(bytesCapture?.originalRequests?.map(request => request.specifier), [
        './runtime.js', './same.js', './same.js',
    ]);
    strictEqual(bytesCapture?.originalRequests?.[0]?.specifierStart, source.indexOf("'./runtime.js'"));

    const jsxSource = `const emoji = '😀';
import type { TypeOnly } from './type-only.js';
import { value } from './runtime.js';
const view = <Widget value={value} />;`;
    const jsxCapture = transformer.transformCaptureBytes(
        engine.encodeString(jsxSource), 'subject.tsx', 'tsx',
    );
    strictEqual(jsxCapture === null, false);
    strictEqual(typeof jsxCapture?.code, 'string');
    deepStrictEqual(jsxCapture?.originalRequests?.map(request => request.specifier), ['./runtime.js']);
});

Deno.test('cts compiler maps .cts byte fallback requests to original occurrences', async () => {
    const entry: SourceLocation = {
        specPath: 'sucrase:entry', localPath: '/virtual/entry.cts',
        payloadKind: PayloadKind.JavaScript, lang: 'cts',
    };
    const erased: SourceLocation = {
        specPath: 'sucrase:erased', localPath: '/virtual/erased.js',
        payloadKind: PayloadKind.JavaScript, lang: 'js',
    };
    const dependency: SourceLocation = {
        specPath: 'sucrase:dependency', localPath: '/virtual/dependency.js',
        payloadKind: PayloadKind.JavaScript, lang: 'js',
    };
    const same: SourceLocation = {
        specPath: 'sucrase:same', localPath: '/virtual/same.js',
        payloadKind: PayloadKind.JavaScript, lang: 'js',
    };
    const entrySource = `const emoji = '😀';
import { type Erased } from './erased.js';
import { value } from './dependency.js';
const first = require('./same.js');
const second = require('./same.js');
export const result = value + first.value + second.value;`;
    const sources = new Map<string, string | Uint8Array>([
        [entry.specPath, engine.encodeString(entrySource)],
        [erased.specPath, 'export const value = 0;'],
        [dependency.specPath, 'export const value = 1;'],
        [same.specPath, 'export const value = 2;'],
    ]);
    const occurrences: number[] = [];
    const loader: SourceLoader = {
        cacheKey: 'sucrase-byte-occurrence-test',
        resolve(specifier, parent, options) {
            const location = specifier === './erased.js' ? erased
                : specifier === './dependency.js' ? dependency
                : specifier === './same.js' ? same : undefined;
            if (location && parent === entry.specPath) {
                occurrences.push(options?.occurrence ?? -1);
                return location;
            }
            throw new Error(`Unexpected resolution: ${specifier} from ${parent}`);
        },
        async resolveAsync(specifier, parent, options) { return this.resolve(specifier, parent, options); },
        loadSync(location) {
            const source = sources.get(location.specPath);
            if (source === undefined) throw new Error(`Unexpected load: ${location.specPath}`);
            return {
                source,
                descriptor: { payloadKind: PayloadKind.JavaScript, sourceDigest: location.specPath, lang: location.lang },
                cacheMode: SourceCacheMode.Runtime,
            };
        },
        async load(location) { return this.loadSync(location); },
        transform(input) { return input; },
    };
    const transformer = new Transformer({ sourceMaps: false });
    transformer.setOxcLoader(() => null);
    const runtime = new V4Runtime({ loader, transformer, importScanner: new ImportScanner(null) });
    try {
        strictEqual((await runtime.evaluate(entry)).result, 5);
        deepStrictEqual(occurrences, [0, 1, -1, -1]);
    } finally {
        runtime.dispose();
    }
});
