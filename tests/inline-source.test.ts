import { deepStrictEqual, rejects, strictEqual, throws } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createConfig } from '../src/config.ts';
import { ExtensionErrorCode, LoaderExtensions, sourceRequest } from '../src/extensions/registry.ts';
import { EngineModuleDriver, ModuleGraph } from '../src/graph/index.ts';
import { ImportScanner } from '../src/import-scanner.ts';
import { ResolverSourceLoader } from '../src/load/adapter.ts';
import { SourceCacheMode, type SourceLoader, type SourceLocation, type TransformHook } from '../src/load/providers.ts';
import { PayloadKind } from '../src/model/module.ts';
import { registerModuleHooks } from '../src/module-hooks.ts';
import { ModuleResolver } from '../src/resolve/index.ts';
import { V4Runtime } from '../src/runtime/v4.ts';
import type { ArtifactCache, CompiledArtifact } from '../src/source/artifact.ts';
import { Transformer } from '../src/source/transform.ts';
import { ModuleOperation } from '../src/types.ts';
import { cwd, toPosixPath } from '../src/utils/path.ts';

const engine = import.meta.use('engine');

const loader: SourceLoader = {
    cacheKey: 'inline-source-test',
    resolve(specifier) { throw new Error(`Unexpected resolution: ${specifier}`); },
    async resolveAsync(specifier) { throw new Error(`Unexpected resolution: ${specifier}`); },
    loadSync(location) { throw new Error(`Unexpected load: ${location.specPath}`); },
    async load(location) { throw new Error(`Unexpected load: ${location.specPath}`); },
    transform(input) { return input; },
};

Deno.test('cts published modules outlive staging transactions and remain linkable', async () => {
    const graph = new ModuleGraph(new EngineModuleDriver());
    deepStrictEqual(graph.records(), []);
    const publish = () => {
        const transaction = graph.begin();
        const record = transaction.prepare({ specPath: 'inline:published' }, {
            descriptor: { payloadKind: PayloadKind.JavaScript, sourceDigest: 'published' },
            source: 'export const answer = 42;',
        });
        transaction.result(record).initialize({});
        deepStrictEqual(graph.records(), []);
        transaction.commit();
        transaction.rollback();
        strictEqual(graph.get(record.id), record);
        return new WeakRef(transaction);
    };
    const previous = publish();
    await new Promise(resolve => setTimeout(resolve, 0));
    engine.gc.run();
    strictEqual(previous.deref(), undefined);
    const previousRecords = graph.records();
    deepStrictEqual(previousRecords.map(record => record.id), ['inline:published']);

    const transaction = graph.begin();
    const consumer = transaction.prepare({ specPath: 'inline:consumer' }, {
        descriptor: { payloadKind: PayloadKind.JavaScript, sourceDigest: 'consumer' },
        source: 'import { answer as first } from "inline:published"; import { answer as second } from "inline:alias"; export const answer = first + second;',
    });
    transaction.connect(consumer, {
        ordinal: 1, operation: ModuleOperation.StaticImport, specifier: 'inline:alias',
    }, graph.get('inline:published')!, 1);
    transaction.connect(consumer, {
        ordinal: 0, operation: ModuleOperation.StaticImport, specifier: 'inline:published',
    }, graph.get('inline:published')!, 0);
    deepStrictEqual(graph.records(), previousRecords);
    transaction.commit();
    transaction.rollback();
    const records = graph.records();
    deepStrictEqual(records.map(record => record.id), ['inline:published', 'inline:consumer']);
    strictEqual(previousRecords.length, 1);
    strictEqual(Reflect.set(records, 'length', 0), true);
    strictEqual(graph.records().length, 2);
    strictEqual((await graph.evaluate(consumer)).namespace.answer, 84);
});

Deno.test('cts inline entries resolve dependencies from their local source location', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cts-inline-parent-'));
    const config = createConfig({
        cacheDir: join(root, 'cache'), disableLock: true, enableCache: false, enableOxc: false,
        cachedOnly: true, silent: true,
        importMap: { 'extension-alias:entry': toPosixPath(join(root, 'static.js')) },
    });
    const resolver = new ModuleResolver(config, root, true);
    const runtime = new V4Runtime({ loader: new ResolverSourceLoader(resolver) });
    const alternate = join(root, 'alternate');
    const location: SourceLocation = {
        specPath: 'inline:relative-parent',
        localPath: toPosixPath(join(root, 'entry.js')),
        payloadKind: PayloadKind.JavaScript,
    };
    try {
        mkdirSync(alternate);
        const localPackage = join(root, 'node_modules', 'local-entry');
        mkdirSync(localPackage, { recursive: true });
        writeFileSync(join(root, 'package.json'), JSON.stringify({
            name: 'inline-parent-test', version: '1.0.0', imports: { '#local': './local.js' },
        }));
        writeFileSync(join(root, 'entry.js'), '');
        writeFileSync(join(root, 'local.js'), 'export const url = import.meta.url;');
        writeFileSync(join(localPackage, 'package.json'), JSON.stringify({
            name: 'local-entry', version: '1.0.0', main: './index.js',
        }));
        writeFileSync(join(localPackage, 'index.js'), 'export const url = import.meta.url;');
        for (const name of ['static', 'required', 'dynamic', 'meta', 'transparent', 'hooked']) {
            writeFileSync(join(root, `${name}.js`), 'export const url = import.meta.url;');
        }
        writeFileSync(join(alternate, 'hooked.js'), 'export const url = import.meta.url;');
        runtime.setEntry(location);
        strictEqual(runtime.resolve('./static.js', location.specPath).specPath,
            pathToFileURL(join(root, 'static.js')).href);
        strictEqual(runtime.resolve('extension-alias:entry', location.specPath).specPath,
            pathToFileURL(join(root, 'static.js')).href);
        const namespace = await runtime.evaluateSource(`
            import { url } from './static.js';
            import { url as localPackageUrl } from 'local-entry';
            import { url as packageImportUrl } from '#local';
            export const staticUrl = url;
            export const packageUrl = localPackageUrl;
            export const importUrl = packageImportUrl;
            export const requiredUrl = require('./required.js').url;
            export const requiredPackageUrl = require('local-entry').url;
            export const resolveMetaUrl = () => import.meta.resolve('./meta.js');
        `, location.specPath, { localPath: location.localPath });
        strictEqual(namespace.staticUrl, pathToFileURL(join(root, 'static.js')).href);
        strictEqual(namespace.packageUrl, pathToFileURL(join(localPackage, 'index.js')).href);
        strictEqual(namespace.importUrl, pathToFileURL(join(root, 'local.js')).href);
        strictEqual(namespace.requiredUrl, pathToFileURL(join(root, 'required.js')).href);
        strictEqual(namespace.requiredPackageUrl, pathToFileURL(join(localPackage, 'index.js')).href);
        strictEqual((await runtime.import('./dynamic.js', location.specPath)).url,
            pathToFileURL(join(root, 'dynamic.js')).href);
        strictEqual((await runtime.import('extension-alias:entry', location.specPath)).url,
            pathToFileURL(join(root, 'static.js')).href);
        strictEqual((await runtime.import('#local', location.specPath)).url,
            pathToFileURL(join(root, 'local.js')).href);
        strictEqual((await runtime.import('local-entry', location.specPath)).url,
            pathToFileURL(join(localPackage, 'index.js')).href);
        strictEqual((namespace.resolveMetaUrl as () => string)(), pathToFileURL(join(root, 'meta.js')).href);

        const hook = registerModuleHooks({
            resolve(specifier, context, next) {
                if (specifier !== './hooked.js') return next(specifier, context);
                return next(specifier, { ...context, parentURL: pathToFileURL(join(alternate, 'entry.js')).href });
            },
        });
        try {
            strictEqual(runtime.resolve('./transparent.js', location.specPath).specPath,
                pathToFileURL(join(root, 'transparent.js')).href);
            strictEqual(runtime.resolve('./hooked.js', location.specPath).specPath,
                pathToFileURL(join(alternate, 'hooked.js')).href);
        } finally {
            hook.deregister();
        }

        const directLoader = new ResolverSourceLoader(resolver);
        let observedParentURL: string | undefined;
        const directHook = registerModuleHooks({
            resolve(specifier, context, next) {
                observedParentURL = context.parentURL;
                return next(specifier, context);
            },
        });
        try {
            directLoader.resolve('./transparent.js', location.specPath, { parentLocation: location });
            strictEqual(observedParentURL, location.specPath);

            const explicitParentURL = pathToFileURL(join(alternate, 'entry.js')).href;
            const explicitLocation = directLoader.resolve('./hooked.js', location.specPath, {
                parentURL: explicitParentURL,
                parentLocation: location,
            });
            strictEqual(observedParentURL, explicitParentURL);
            strictEqual(explicitLocation.specPath, pathToFileURL(join(alternate, 'hooked.js')).href);

            const canonicalParent = directLoader.resolve(pathToFileURL(location.localPath).href, location.specPath);
            const mismatchedLocation = { ...location, specPath: 'inline:wrong-parent' };
            const fallbackLocation = directLoader.resolve('./transparent.js', canonicalParent.specPath, {
                parentLocation: mismatchedLocation,
            });
            strictEqual(observedParentURL, canonicalParent.specPath);
            strictEqual(fallbackLocation.specPath, pathToFileURL(join(root, 'transparent.js')).href);

            const inspectedLocation = directLoader.resolveForInspection('./transparent.js', location.specPath, {
                parentLocation: location,
            });
            strictEqual(inspectedLocation.specPath, pathToFileURL(join(root, 'transparent.js')).href);

            const runtimeFallback = runtime.resolve('./transparent.js', location.specPath, {
                parentLocation: mismatchedLocation,
            });
            strictEqual(observedParentURL, location.specPath);
            strictEqual(runtimeFallback.specPath, pathToFileURL(join(root, 'transparent.js')).href);
        } finally {
            directHook.deregister();
        }

        const secondDir = join(root, 'second');
        mkdirSync(secondDir);
        const retryLocation = { ...location, specPath: 'inline:relative-parent-retry' };
        const retrySource = `
            export { url as knownUrl } from './static.js';
            export { url as lateUrl } from './late.js';
        `;
        const unregisterFirst = runtime.inline.register(retryLocation, retrySource);
        try {
            for (let attempt = 0; attempt < 2; attempt++) {
                await rejects(runtime.compiler.loadAsync(retryLocation), { code: 'ENOENT' });
                strictEqual(runtime.graph.get(retryLocation.specPath), undefined);
            }
        } finally {
            unregisterFirst();
        }
        for (const name of ['static', 'late']) {
            writeFileSync(join(secondDir, `${name}.js`), 'export const url = import.meta.url;');
        }
        const secondLocation = {
            ...retryLocation,
            localPath: toPosixPath(join(secondDir, 'entry.js')),
        };
        const unregisterSecond = runtime.inline.register(secondLocation, retrySource);
        try {
            const retried = await runtime.evaluate(secondLocation);
            strictEqual(retried.knownUrl, pathToFileURL(join(secondDir, 'static.js')).href);
            strictEqual(retried.lateUrl, pathToFileURL(join(secondDir, 'late.js')).href);
        } finally {
            unregisterSecond();
        }
    } finally {
        runtime.dispose();
        resolver.close();
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts resolver resolves relative source paths from cwd and ignores protocol paths', () => {
    const root = mkdtempSync(join(tmpdir(), 'cts-relative-parent-'));
    const config = createConfig({
        cacheDir: join(root, 'cache'), disableLock: true, enableCache: false, enableOxc: false,
        cachedOnly: true, silent: true,
    });
    const resolver = new ModuleResolver(config, root, true);
    const dependency = join(root, 'dependency.js');
    const relativeEntry = toPosixPath(relative(cwd(), join(root, 'entry.js')));
    try {
        writeFileSync(dependency, 'export const value = 1;');
        const resolved = resolver.resolve('./dependency.js', 'inline:relative-parent', undefined, relativeEntry);
        strictEqual(resolved.localPath, toPosixPath(dependency));
        throws(() => resolver.resolve('./missing.js', 'inline:protocol-parent', undefined, `pack:${relativeEntry}`));
    } finally {
        resolver.close();
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test({ name: 'cts inline registrations survive pending evaluation and caller cancellation', timeout: 15000 }, async () => {
    const gate = () => {
        let resolve!: () => void;
        const promise = new Promise<void>(done => { resolve = done; });
        return { promise, resolve };
    };
    const bodyEntered = gate();
    const releaseBody = gate();
    const dependencyEntered = gate();
    const releaseDependency = gate();
    const dependency: SourceLocation = { specPath: 'inline:lease-dependency', payloadKind: PayloadKind.JavaScript };
    const runtime = new V4Runtime({ loader: {
        ...loader,
        resolve(specifier) {
            strictEqual(specifier, './dependency.ts');
            return dependency;
        },
        async resolveAsync(specifier) { return this.resolve(specifier); },
        async load(location) {
            strictEqual(location.specPath, dependency.specPath);
            dependencyEntered.resolve();
            await releaseDependency.promise;
            return {
                source: 'export const dependency = 42;',
                descriptor: { payloadKind: PayloadKind.JavaScript, sourceDigest: 'inline-lease-dependency' },
                cacheMode: SourceCacheMode.Runtime,
            };
        },
    } });
    const host = globalThis as typeof globalThis & {
        __ctsInlineBodyGate?: () => Promise<void>;
        __ctsInlineCancelledBridge?: () => Promise<Record<string, unknown>>;
    };
    const evaluation = engine.createEvaluation();
    let awaitingBody: Promise<Record<string, unknown>> | undefined;
    let preparation: Promise<CModuleEngine.Module> | undefined;
    let cancelled: Promise<void> | undefined;
    try {
        const first = runtime.evaluateSource('export const value = "first";', 'inline:shared');
        const conflicting = runtime.evaluateSource('export const value = "second";', 'inline:shared');
        await rejects(conflicting, { code: 'ERR_MODULE_IDENTITY_CONFLICT' });
        strictEqual((await first).value, 'first');

        host.__ctsInlineBodyGate = () => {
            bodyEntered.resolve();
            return releaseBody.promise;
        };
        awaitingBody = runtime.evaluateSource(
            'await globalThis.__ctsInlineBodyGate(); export const value = "awaited";', 'inline:awaited',
        );
        await bodyEntered.promise;
        await rejects(runtime.evaluateSource('export default "conflict";', 'inline:awaited'), {
            code: 'ERR_MODULE_IDENTITY_CONFLICT',
        });
        releaseBody.resolve();
        strictEqual((await awaitingBody).value, 'awaited');

        const location: SourceLocation = { specPath: 'inline:cancelled', payloadKind: PayloadKind.JavaScript };
        host.__ctsInlineCancelledBridge = () => runtime.evaluateSource(
            'import "./dependency.ts"; export const value = "cancelled";', location.specPath,
        );
        cancelled = rejects(evaluation.run('await globalThis.__ctsInlineCancelledBridge()'), { name: 'AbortError' });
        await dependencyEntered.promise;
        const replacement = 'export default "replacement";';
        throws(() => runtime.inline.register(location, replacement), { code: 'ERR_MODULE_IDENTITY_CONFLICT' });
        evaluation.cancel();
        await cancelled;
        throws(() => runtime.inline.register(location, replacement), { code: 'ERR_MODULE_IDENTITY_CONFLICT' });
        preparation = runtime.compiler.loadAsync(location);
        releaseDependency.resolve();
        await preparation;
        await Promise.resolve();
        runtime.inline.register(location, replacement)();
    } finally {
        releaseBody.resolve();
        releaseDependency.resolve();
        evaluation.cancel();
        delete host.__ctsInlineBodyGate;
        delete host.__ctsInlineCancelledBridge;
        await Promise.allSettled([awaitingBody, preparation, cancelled]);
        runtime.dispose();
    }
});

Deno.test('cts inline registration keeps identity reserved until each disposer runs once', async () => {
    const runtime = new V4Runtime({ loader });
    const location: SourceLocation = {
        specPath: 'inline:shared',
        localPath: 'inline:shared',
        payloadKind: PayloadKind.JavaScript,
    };
    try {
        const unregisterFirst = runtime.inline.register(location, 'export default 1;');
        const unregisterSecond = runtime.inline.register(location, 'export default 1;');
        unregisterFirst();
        unregisterFirst();
        throws(() => runtime.inline.register(location, 'export default 2;'), {
            code: 'ERR_MODULE_IDENTITY_CONFLICT',
        });
        unregisterSecond();
        const unregisterReplacement = runtime.inline.register(location, 'export default 2;');
        strictEqual((await runtime.loader.load(location)).source, 'export default 2;');
        unregisterReplacement();
    } finally {
        runtime.dispose();
    }
});

Deno.test('cts protocol registrations retain provider instances and method snapshots', async () => {
    const location: SourceLocation = { specPath: 'provider:entry', payloadKind: PayloadKind.JavaScript };
    const request = sourceRequest(location.specPath, 'provider:parent', ModuleOperation.StaticImport);
    class Provider {
        #location = location;
        #snapshot = {
            source: 'export const value = 42;',
            descriptor: { payloadKind: PayloadKind.JavaScript, sourceDigest: 'provider-source' },
            cacheMode: SourceCacheMode.Runtime,
        };
        resolve() { return this.#location; }
        async resolveAsync() { await Promise.resolve(); return this.#location; }
        load() { return this.#snapshot; }
        async loadAsync() { await Promise.resolve(); return this.#snapshot; }
    }
    const provider = new Provider();
    const extensions = new LoaderExtensions();
    const registration = extensions.registerProtocol('provider', provider);
    const unexpected = (): never => { throw new Error('Protocol registration lost its provider'); };
    Object.assign(provider, { resolve: unexpected, resolveAsync: unexpected, load: unexpected, loadAsync: unexpected });
    try {
        strictEqual(extensions.resolve(request, unexpected).specPath, location.specPath);
        strictEqual((await extensions.resolveAsync(request, unexpected)).specPath, location.specPath);
        strictEqual(extensions.loadSync(location, unexpected).source, 'export const value = 42;');
        strictEqual((await extensions.load(location, unexpected)).source, 'export const value = 42;');
        registration.dispose();
        const fallbackLocation: SourceLocation = { specPath: 'file:///fallback.json', payloadKind: PayloadKind.Json };
        for (const specifier of [request.specifier, 'absent:entry']) {
            const fallbackRequest = sourceRequest(specifier, request.parent, request.operation);
            let fallbacks = 0;
            const fallback = (current: typeof request): SourceLocation => {
                strictEqual(current, fallbackRequest);
                fallbacks++;
                return fallbackLocation;
            };
            strictEqual(extensions.resolve(fallbackRequest, fallback), fallbackLocation);
            strictEqual(fallbacks, 1);
            strictEqual(await extensions.resolveAsync(fallbackRequest, fallback), fallbackLocation);
            strictEqual(fallbacks, 2);
        }
        for (const extension of [{ resolve: () => null }, { resolveAsync: async () => null }]) {
            const declining = extensions.registerProtocol('provider', extension);
            try {
                let fallbacks = 0;
                strictEqual(await extensions.resolveAsync(request, async () => {
                    fallbacks++;
                    return fallbackLocation;
                }), fallbackLocation);
                strictEqual(fallbacks, 1);
            } finally {
                declining.dispose();
            }
        }
        const invalid = extensions.registerProtocol('provider', { resolve: () => fallbackLocation });
        try {
            throws(() => extensions.resolve(request, unexpected), { code: ExtensionErrorCode.IdentityMismatch });
            await rejects(extensions.resolveAsync(request, unexpected), { code: ExtensionErrorCode.IdentityMismatch });
        } finally {
            invalid.dispose();
        }
        registration.dispose();
    } finally {
        extensions.dispose();
    }
});

Deno.test('cts transformers preserve registration ownership and dispatch snapshots', () => {
    const location: SourceLocation = { specPath: 'inline:transformers', payloadKind: PayloadKind.JavaScript };
    const append = (marker: string): TransformHook => (input, _location, next) =>
        next({ ...input, source: `${input.source}${marker}` });
    const transform = (extensions: LoaderExtensions) =>
        extensions.transform({ source: '' }, location, input => input).source;
    const appendFirst = append('A');
    for (const [removed, expected] of [[0, 'BA'], [2, 'AB']] as const) {
        const extensions = new LoaderExtensions();
        strictEqual(transform(extensions), '');
        const registrations = [
            extensions.registerTransformer(appendFirst),
            extensions.registerTransformer(append('B')),
            extensions.registerTransformer(appendFirst),
        ];
        try {
            strictEqual(transform(extensions), 'ABA');
            const input = { source: '' };
            for (const specPath of ['pack:/entry.js', 'ctsview:entry']) {
                strictEqual(extensions.transform(input, { ...location, specPath }, current => current), input);
            }
            registrations[removed]!.dispose();
            strictEqual(transform(extensions), expected);
            const epoch = extensions.cacheEpoch;
            registrations[removed]!.dispose();
            strictEqual(extensions.cacheEpoch, epoch);
            strictEqual(transform(extensions), expected);
            for (const registration of registrations) registration.dispose();
            strictEqual(transform(extensions), '');
        } finally {
            extensions.dispose();
        }
    }

    const extensions = new LoaderExtensions();
    let changed = false;
    extensions.registerTransformer((input, location, next) => {
        const first = appendFirst(input, location, next);
        if (!changed) {
            changed = true;
            second.dispose();
            extensions.registerTransformer(append('D'));
        } else {
            extensions.dispose();
        }
        const retry = appendFirst({ ...input, source: `${input.source}retry:` }, location, next);
        return { ...input, source: `${first.source}|${retry.source}` };
    });
    const second = extensions.registerTransformer(append('B'));
    extensions.registerTransformer(append('C'));
    try {
        strictEqual(transform(extensions), 'ABC|retry:ABC');
        strictEqual(transform(extensions), 'ACD|retry:ACD');
        throws(() => transform(extensions), { code: ExtensionErrorCode.Closed });
    } finally {
        extensions.dispose();
    }
});

Deno.test('cts rejects conflicting inline metadata without replacing the active location', async () => {
    const runtime = new V4Runtime({ loader });
    try {
        const first = runtime.evaluateSource('export const value = "first";', 'inline:metadata');
        await rejects(
            runtime.evaluateSourceEntry('export default "other";', 'inline:metadata', { payloadKind: PayloadKind.Json }),
            { code: 'ERR_MODULE_IDENTITY_CONFLICT' },
        );
        strictEqual(runtime.entry, undefined);
        strictEqual(runtime.location('inline:metadata').payloadKind, PayloadKind.JavaScript);
        strictEqual((await first).value, 'first');
        const published = runtime.location('inline:metadata');
        const invalid = { ...published, payloadKind: PayloadKind.Bytes + 1 };
        throws(() => runtime.requireLocation(invalid), TypeError);
        await rejects(runtime.evaluate(invalid), TypeError);
        strictEqual(runtime.location('inline:metadata'), published);
        for (const specifier of ['embedder identity', '/embedded/./entry.ts']) {
            const namespace = await runtime.evaluateSource('export const id = module.id;', specifier);
            strictEqual(namespace.id, specifier);
            strictEqual(runtime.location(specifier).specPath, specifier);
        }
    } finally {
        runtime.dispose();
    }
});

Deno.test('cts fallback keeps block functions local when linking lexical hosts', async () => {
    const runtime = new V4Runtime({ loader, transformer: new Transformer(), importScanner: new ImportScanner(null) });
    try {
        const namespace = await runtime.evaluateSource(`
            {
                require('./local.js');
                function require() {}
                function exports() {}
                exports.hidden = true;
            }
            exports.answer = 42;
            export const lazy = () => require('./external.js');
        `, 'inline:block-exports');
        strictEqual(namespace.answer, 42);
        strictEqual('hidden' in namespace, false);
        deepStrictEqual(runtime.graph.get('inline:block-exports')!.edges.map(edge => edge.request.specifier),
            ['./external.js']);

        const replacement = await runtime.evaluateSource(`
            function publish() {
                { async function* module() {} }
                module.exports = { answer: 43 };
            }
            publish();
        `, 'inline:block-module');
        strictEqual(replacement.answer, 43);
    } finally {
        runtime.dispose();
    }
});

Deno.test('cts module host identity is embedder-defined and stable after creation', async () => {
    const runtime: V4Runtime = new V4Runtime({
        loader,
        moduleId: (location): string | undefined => location.specPath === runtime.entry ? '.' : undefined,
    });
    const source = 'export const id = module.id; export const readId = () => module.id;';
    try {
        const firstNamespace = await runtime.evaluateSourceEntry(source, 'inline:identity-first');
        strictEqual(firstNamespace.id, '.');

        const secondNamespace = await runtime.evaluateSourceEntry(source, 'inline:identity-second');
        strictEqual(secondNamespace.id, '.');
        strictEqual((firstNamespace.readId as () => string)(), '.');

        const preloadNamespace = await runtime.evaluateSource(source, 'inline:identity-preload');
        strictEqual(preloadNamespace.id, 'inline:identity-preload');
        strictEqual(await runtime.evaluateSourceEntry(source, 'inline:identity-preload'), preloadNamespace);
        strictEqual((preloadNamespace.readId as () => string)(), 'inline:identity-preload');
    } finally {
        runtime.dispose();
    }
});

Deno.test('cts JSON payloads share their exact result with default imports', async () => {
    const cases: ReadonlyArray<readonly [string, string, unknown]> = [
        ['object', '{"__proto__":{"value":7},"default":"own default","browsers":[{"name":"chromium"}]}', {
            ['__proto__']: { value: 7 }, default: 'own default', browsers: [{ name: 'chromium' }],
        }],
        ['array', '[1,{"value":2},null]', [1, { value: 2 }, null]],
        ['null', 'null', null],
        ['number', '-0', -0],
        ['boolean', 'false', false],
        ['string', '"data"', 'data'],
        ['bom', '\ufeff{"value":1}', { value: 1 }],
    ];
    const locations = new Map<string, SourceLocation>(cases.map(([name]) => [
        `inline:json-${name}`, { specPath: `inline:json-${name}`, payloadKind: PayloadKind.Json },
    ]));
    const coldLocation: SourceLocation = { specPath: 'inline:json-cold', payloadKind: PayloadKind.Json };
    const asyncLocation: SourceLocation = { specPath: 'inline:json-async', payloadKind: PayloadKind.Json };
    locations.set(coldLocation.specPath, coldLocation);
    locations.set(asyncLocation.specPath, asyncLocation);
    const resolve = (specifier: string): SourceLocation => {
        const location = locations.get(specifier);
        if (!location) throw new Error(`Unexpected resolution: ${specifier}`);
        return location;
    };
    const sources = new Map(cases.map(([name, source]) => [`inline:json-${name}`, source]));
    sources.set(asyncLocation.specPath, cases[0][1]);
    const artifacts = new Map<string, CompiledArtifact>();
    let transforms = 0;
    let restores = 0;
    const artifactCache = {
        load(key: string) {
            const artifact = artifacts.get(key);
            if (artifact) restores++;
            return artifact;
        },
        store(key: string, artifact: CompiledArtifact) { artifacts.set(key, artifact); },
        invalidate(key: string) { artifacts.delete(key); },
    } as unknown as ArtifactCache;
    const payloadLoader: SourceLoader = {
        ...loader,
        resolve,
        async resolveAsync(specifier) { return resolve(specifier); },
        loadSync(location) {
            const source = sources.get(location.specPath);
            if (source === undefined) throw new Error(`Unexpected load: ${location.specPath}`);
            return {
                source,
                descriptor: { payloadKind: location.payloadKind, sourceDigest: source },
                cacheMode: SourceCacheMode.Persistent,
            };
        },
        async load(location) { return this.loadSync(location); },
        transform(input) { transforms++; return input; },
    };
    const createRuntime = () => new V4Runtime({
        loader: payloadLoader, artifactCache, transformKey: 'json-payload-test-v1',
    });
    const requireJson = (runtime: V4Runtime, location: SourceLocation): unknown => {
        const parse = JSON.parse;
        const stringify = JSON.stringify;
        JSON.parse = () => { throw new Error('global JSON.parse must not run'); };
        JSON.stringify = () => { throw new Error('global JSON.stringify must not run'); };
        try {
            return runtime.requireLocation(location);
        } finally {
            JSON.parse = parse;
            JSON.stringify = stringify;
        }
    };
    const runtime = createRuntime();
    try {
        for (const [name] of cases) runtime.compiler.prepare(resolve(`inline:json-${name}`));
        runtime.compiler.prepare(asyncLocation);
        strictEqual(runtime.graph.records().length, 0);
        const unregisterCold = runtime.inline.register(coldLocation, cases[0][1]);
        try {
            const required = requireJson(runtime, coldLocation);
            strictEqual((await runtime.evaluate(coldLocation)).default, required);
            deepStrictEqual(required, cases[0][2]);
            const imported = await runtime.evaluateSource(
                'import data from "inline:json-cold"; export default data;', 'inline:json-import',
            );
            strictEqual(imported.default, required);
        } finally {
            unregisterCold();
        }
        const invalid: SourceLocation = { specPath: 'inline:json-invalid', payloadKind: PayloadKind.Json };
        const unregister = runtime.inline.register(invalid, '{ value: 1 }');
        try {
            throws(() => runtime.compiler.prepare(invalid), SyntaxError);
            throws(() => requireJson(runtime, invalid), SyntaxError);
        } finally {
            unregister();
        }
        await rejects(runtime.evaluateSource('{ value: 1 }', 'inline:json-invalid-async', {
            payloadKind: PayloadKind.Json,
        }), SyntaxError);
        const javascript = await runtime.evaluateSource('export default { value: 1 };', 'inline:js-default');
        strictEqual(runtime.requireLocation(runtime.location('inline:js-default')), javascript);
    } finally {
        runtime.dispose();
    }
    strictEqual(artifacts.size, cases.length + 1);
    const transformsBeforeWarm = transforms;
    const warm = createRuntime();
    try {
        warm.compiler.prepare(resolve('inline:json-object'));
        for (const [name, , expected] of cases) {
            const location = resolve(`inline:json-${name}`);
            const required = requireJson(warm, location);
            strictEqual((await warm.evaluate(location)).default, required, name);
            strictEqual(warm.requireLocation(location), required, name);
            deepStrictEqual(required, expected, name);
        }
        const namespace = await warm.evaluate(asyncLocation);
        deepStrictEqual(namespace.default, cases[0][2]);
        strictEqual(requireJson(warm, asyncLocation), namespace.default);
    } finally {
        warm.dispose();
    }
    strictEqual(transforms, transformsBeforeWarm);
    strictEqual(restores >= cases.length + 2, true);
});

Deno.test('cts keeps module.exports accessors lazy and snapshots named properties at completion', async () => {
    const sources = new Map([
        ['inline:accessor-bundle', `
            export let reads = 0;
            export const fixed = 'static';
            var bundle = {};
            var __export = (target, getters) => {
                for (var name in getters) Object.defineProperty(target, name, {
                    enumerable: true, configurable: true, get: getters[name],
                });
            };
            __export(bundle, {
                PNG: () => { reads++; return imported.PNG; },
                never: () => { throw new Error('unread bundle getter'); },
                fixed: () => { throw new Error('static export wins'); },
            });
            Object.defineProperty(bundle, 'receiver', { enumerable: true, get() { return this === bundle; } });
            Object.defineProperty(bundle, 'setterOnly', { enumerable: true, set(value) {} });
            bundle.snapshot = 1;
            module.exports = bundle;
            bundle.snapshot = 2;
            var imported = { PNG: 'first' };
            export function update(value) { imported.PNG = value; }
            export function redefine() {
                Object.defineProperty(bundle, 'PNG', { get: () => 'replacement descriptor' });
            }
        `],
        ['inline:accessor-initial', `
            export let reads = 0;
            Object.defineProperty(exports, 'value', {
                enumerable: true, configurable: true,
                get() { reads++; return this === exports ? current : 'wrong receiver'; },
            });
            Object.defineProperty(exports, 'never', {
                enumerable: true, get() { throw new Error('unread initial getter'); },
            });
            var current = 'initial';
            export function update(value) { current = value; }
            export function redefine(value) {
                Object.defineProperty(exports, 'value', { get() { reads++; return this === exports ? value : 'wrong receiver'; } });
            }
            export function remove() { delete exports.value; }
        `],
        ['inline:accessor-replacement', `module.exports = require('inline:accessor-initial');`],
        ['inline:lazy-result', `
            export let reads = 0;
            exports.stale = true;
            Object.defineProperty(module, 'exports', {
                configurable: true,
                get() {
                    if (this !== module) throw new Error('wrong receiver');
                    if (++reads === 1) throw new Error('retry');
                    return bytes ??= Buffer.from('wasm');
                },
            });
            let bytes;
            exports.stale = 'detached';
            export const read = () => module.exports;
            export function replace() {
                Object.defineProperty(module, 'exports', { value: { first: 1 }, writable: true });
                module.exports = { last: 2 };
            }
        `],
        ['inline:accessor-swap', `
            exports.first = 'first';
            exports.second = 'second';
            Object.defineProperty(exports, 'lazy', { enumerable: true, get() { return 'lazy'; } });
            export function replaceSelf() { module.exports = require('inline:accessor-swap'); }
            export function replace() { module.exports = require('inline:accessor-swap-forward'); }
        `],
        ['inline:accessor-swap-forward', `
            export { second as first, first as second, default as previousDefault } from 'inline:accessor-swap';
        `],
        ['inline:accessor-consumer', `
            import { PNG } from 'inline:accessor-bundle';
            import { value } from 'inline:accessor-replacement';
            import { value as initialValue } from 'inline:accessor-initial';
            export { PNG as forwardedPNG } from 'inline:accessor-bundle';
            export { value as forwardedValue } from 'inline:accessor-replacement';
            export { value as forwardedInitial } from 'inline:accessor-initial';
            export const readPNG = () => PNG;
            export const readValue = () => value;
            export const readInitial = () => initialValue;
        `],
    ]);
    const resolve = (specifier: string): SourceLocation => {
        if (!sources.has(specifier)) throw new Error(`Unexpected resolution: ${specifier}`);
        return { specPath: specifier, localPath: specifier, payloadKind: PayloadKind.JavaScript };
    };
    const runtime = new V4Runtime({ loader: {
        ...loader,
        resolve,
        async resolveAsync(specifier) { return resolve(specifier); },
    } });
    const unregister = [...sources].map(([specifier, source]) => runtime.inline.register(resolve(specifier), source));
    try {
        const lazyLocation = resolve('inline:lazy-result');
        throws(() => runtime.requireLocation(lazyLocation), /retry/);
        const lazy = await runtime.evaluate(lazyLocation);
        strictEqual(lazy.reads, 1);
        strictEqual(lazy.stale, undefined);
        const bytes = runtime.requireLocation(lazyLocation);
        strictEqual(Buffer.isBuffer(bytes), true);
        strictEqual(lazy.default, bytes);
        strictEqual((lazy.read as () => unknown)(), bytes);
        strictEqual(lazy.reads, 4);
        (lazy.replace as () => void)();
        strictEqual(lazy.first, undefined);
        strictEqual(lazy.last, 2);
        strictEqual(runtime.requireLocation(lazyLocation), lazy.default);
        const consumer = await runtime.evaluate(resolve('inline:accessor-consumer'));
        const bundle = await runtime.evaluate(resolve('inline:accessor-bundle'));
        const initial = await runtime.evaluate(resolve('inline:accessor-initial'));
        const replacement = await runtime.evaluate(resolve('inline:accessor-replacement'));
        strictEqual(Object.keys(bundle).includes('never'), true);
        strictEqual(Object.keys(replacement).includes('never'), true);
        strictEqual(bundle.reads, 1);
        strictEqual(initial.reads, 1);
        strictEqual(bundle.never, undefined);
        strictEqual(initial.never, undefined);
        strictEqual(bundle.fixed, 'static');
        strictEqual(bundle.receiver, true);
        strictEqual(bundle.setterOnly, undefined);
        strictEqual(bundle.snapshot, 2);
        const result = runtime.requireLocation(resolve('inline:accessor-bundle')) as Record<string, unknown>;
        strictEqual(bundle.default, result);
        strictEqual(result.snapshot, 2);
        strictEqual(replacement.default, initial);
        strictEqual(runtime.requireLocation(resolve('inline:accessor-replacement')), initial);
        strictEqual(consumer.forwardedPNG, 'first');
        strictEqual((consumer.readPNG as () => unknown)(), 'first');
        strictEqual(consumer.forwardedValue, 'initial');
        strictEqual((consumer.readValue as () => unknown)(), 'initial');
        (bundle.update as (value: string) => void)('next');
        (initial.update as (value: string) => void)('updated');
        strictEqual(result.PNG, 'next');
        strictEqual((initial.default as Record<string, unknown>).value, 'updated');
        strictEqual(bundle.PNG, 'first');
        strictEqual(consumer.forwardedPNG, 'first');
        strictEqual((consumer.readPNG as () => unknown)(), 'first');
        strictEqual(initial.value, 'initial');
        strictEqual(replacement.value, 'initial');
        strictEqual(consumer.forwardedValue, 'initial');
        strictEqual((consumer.readValue as () => unknown)(), 'initial');
        (bundle.redefine as () => void)();
        strictEqual(result.PNG, 'replacement descriptor');
        strictEqual(bundle.PNG, 'first');
        strictEqual(Object.getOwnPropertyDescriptor(bundle, 'PNG')?.value, 'first');
        strictEqual(Object.getOwnPropertyDescriptor(replacement, 'value')?.value, 'initial');
        strictEqual(replacement.reads, 1);
        (initial.redefine as (value: string) => void)('redefined');
        strictEqual(initial.reads, 2);
        strictEqual(initial.value, 'redefined');
        strictEqual(consumer.forwardedInitial, 'redefined');
        strictEqual((consumer.readInitial as () => unknown)(), 'redefined');
        strictEqual(initial.reads, 5);
        strictEqual(replacement.value, 'initial');
        strictEqual(consumer.forwardedValue, 'initial');
        strictEqual((consumer.readValue as () => unknown)(), 'initial');
        (initial.remove as () => void)();
        strictEqual(initial.value, undefined);
        strictEqual(consumer.forwardedInitial, undefined);
        strictEqual((consumer.readInitial as () => unknown)(), undefined);
        strictEqual(replacement.value, 'initial');
        strictEqual(consumer.forwardedValue, 'initial');
        strictEqual((consumer.readValue as () => unknown)(), 'initial');
        const swap = await runtime.evaluate(resolve('inline:accessor-swap'));
        (swap.replaceSelf as () => void)();
        strictEqual(runtime.requireLocation(resolve('inline:accessor-swap')), swap);
        strictEqual(swap.first, 'first');
        strictEqual(swap.second, 'second');
        strictEqual(swap.lazy, 'lazy');
        (swap.replace as () => void)();
        strictEqual(swap.first, 'second');
        strictEqual(swap.second, 'first');
        strictEqual(swap.previousDefault, swap);
    } finally {
        for (const dispose of unregister) dispose();
        runtime.dispose();
    }
});

Deno.test({ name: 'cts runtime preserves large primitive module replacements without synthetic names', timeout: 20000 }, async () => {
    const runtime = new V4Runtime({ loader });
    const location: SourceLocation = {
        specPath: 'inline:large-string-result',
        payloadKind: PayloadKind.JavaScript,
    };
    const payload = 'A'.repeat(73_956);
    try {
        const namespace = await runtime.evaluateSource(`
            export const fixed = 'static';
            exports.stale = 1;
            module.exports = '${payload}';
        `, location.specPath);
        strictEqual(namespace.default, payload);
        strictEqual(namespace.stale, undefined);
        strictEqual(namespace.fixed, 'static');
        strictEqual(Object.keys(namespace).some(name => /^\d+$/.test(name)), false);
        strictEqual(runtime.requireLocation(location), payload);
        const boxedLocation: SourceLocation = {
            specPath: 'inline:boxed-string-result',
            payloadKind: PayloadKind.JavaScript,
        };
        const boxed = await runtime.evaluateSource("module.exports = new String('ab');", boxedLocation.specPath);
        strictEqual(boxed['0'], 'a');
        strictEqual(boxed['1'], 'b');
        strictEqual(runtime.requireLocation(boxedLocation), boxed.default);
    } finally {
        runtime.dispose();
    }
});
