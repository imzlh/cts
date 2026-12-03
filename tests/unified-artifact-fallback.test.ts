import { strictEqual } from 'node:assert';
import type { CompiledArtifact } from '../src/source/artifact.ts';
import { SourceCacheMode, type SourceLoader, type SourceLocation } from '../src/load/providers.ts';
import { PayloadKind } from '../src/model/module.ts';
import { V4Runtime } from '../src/runtime/v4.ts';

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
}

Deno.test('cts artifact fallback retries source when a stale edge fails child loading', async () => {
    const entry: SourceLocation = {
        specPath: 'artifact:entry', localPath: '/virtual/entry.ts',
        payloadKind: PayloadKind.JavaScript, lang: 'ts',
    };
    const dependency: SourceLocation = {
        specPath: 'artifact:dependency', localPath: '/virtual/dependency.ts',
        payloadKind: PayloadKind.JavaScript, lang: 'ts',
    };
    const staleDependency: SourceLocation = {
        specPath: 'artifact:stale-dependency', localPath: '/virtual/stale-dependency.ts',
        payloadKind: PayloadKind.JavaScript, lang: 'ts',
    };
    const brokenLeaf: SourceLocation = {
        specPath: 'artifact:broken-leaf', localPath: '/virtual/broken-leaf.ts',
        payloadKind: PayloadKind.JavaScript, lang: 'ts',
    };
    const sourceByPath = new Map([
        [entry.specPath, 'import "./dependency.ts"; export const value = 42;'],
        [dependency.specPath, 'export const dependency = true;'],
        [staleDependency.specPath, 'import "./broken-leaf.ts";'],
    ]);
    const cachedArtifacts = new Map<string, CompiledArtifact>();
    let staleLoads = 0;
    let transforms = 0;
    let invalidations = 0;
    const artifactCache = {
        load: (key: string) => cachedArtifacts.get(key),
        store: (key: string, artifact: CompiledArtifact) => cachedArtifacts.set(key, artifact),
        invalidate: (key: string) => {
            invalidations++;
            cachedArtifacts.delete(key);
        },
    } as unknown as import('../src/source/artifact.ts').ArtifactCache;
    const resolve = (specifier: string, parent: string): SourceLocation => {
        if (parent === entry.specPath && specifier === './dependency.ts') return dependency;
        if (parent === entry.specPath && specifier === './stale.ts') return staleDependency;
        if (parent === staleDependency.specPath && specifier === './broken-leaf.ts') return brokenLeaf;
        throw new Error(`Cannot resolve ${specifier} from ${parent}`);
    };
    const loader: SourceLoader = {
        cacheKey: 'artifact-fallback-loader-v1',
        resolve,
        async resolveAsync(specifier, parent) { return resolve(specifier, parent); },
        loadSync(location) {
            const source = sourceByPath.get(location.specPath);
            if (source === undefined) throw new Error(`Cannot load ${location.specPath}`);
            return {
                source,
                descriptor: {
                    payloadKind: PayloadKind.JavaScript,
                    sourceDigest: location.specPath,
                    lang: 'ts',
                },
                cacheMode: SourceCacheMode.Persistent,
            };
        },
        async load(location) {
            if (location.specPath === brokenLeaf.specPath) {
                staleLoads++;
                throw new Error('stale dependency load failure');
            }
            return this.loadSync(location);
        },
        transform(input) {
            transforms++;
            return input;
        },
    };
    const makeRuntime = () => new V4Runtime({
        loader,
        artifactCache,
        transformKey: 'artifact-fallback-v1',
    });

    const coldRuntime = makeRuntime();
    try {
        await coldRuntime.compiler.prepareAsync(entry);
    } finally {
        coldRuntime.dispose();
    }
    const rootArtifact = [...cachedArtifacts.entries()].find(([, artifact]) =>
        artifact.requests.some(request => request.specifier === './dependency.ts'));
    if (!rootArtifact) throw new Error('cold run did not cache the entry module');
    const [rootKey, artifact] = rootArtifact;
    cachedArtifacts.set(rootKey, {
        ...artifact,
        requests: artifact.requests.map(request => ({ ...request, specifier: './stale.ts' })),
    });
    transforms = 0;

    const warmRuntime = makeRuntime();
    try {
        strictEqual((await warmRuntime.evaluate(entry)).value, 42);
    } finally {
        warmRuntime.dispose();
    }
    strictEqual(staleLoads, 1);
    strictEqual(transforms, 3, 'the failed source child and source retry should transform');
    strictEqual(invalidations, 1, 'confirmed stale artifact should be invalidated once');
});

Deno.test('cts artifact fallback validates stale ancestors after a descendant resolution failure', async () => {
    const entry: SourceLocation = {
        specPath: 'artifact:static-error-entry', localPath: '/virtual/static-error-entry.ts',
        payloadKind: PayloadKind.JavaScript, lang: 'ts',
    };
    const dependency: SourceLocation = {
        specPath: 'artifact:static-error-dependency', localPath: '/virtual/static-error-dependency.ts',
        payloadKind: PayloadKind.JavaScript, lang: 'ts',
    };
    const intermediate: SourceLocation = {
        specPath: 'artifact:static-error-intermediate', localPath: '/virtual/static-error-intermediate.ts',
        payloadKind: PayloadKind.JavaScript, lang: 'ts',
    };
    const sources = new Map([
        [entry.specPath, 'import "./dependency.ts"; export const value = 42;'],
        [dependency.specPath, 'export const dependency = true;'],
        [intermediate.specPath, 'import "./missing.ts";'],
    ]);
    const cachedArtifacts = new Map<string, CompiledArtifact>();
    let transforms = 0;
    let invalidations = 0;
    const artifactCache = {
        load: (key: string) => cachedArtifacts.get(key),
        store: (key: string, artifact: CompiledArtifact) => cachedArtifacts.set(key, artifact),
        invalidate: (key: string) => {
            invalidations++;
            cachedArtifacts.delete(key);
        },
    } as unknown as import('../src/source/artifact.ts').ArtifactCache;
    const resolve = (specifier: string, parent: string): SourceLocation => {
        if (parent === entry.specPath && specifier === './dependency.ts') return dependency;
        if (parent === entry.specPath && specifier === './intermediate.ts') return intermediate;
        throw new Error(`Cannot resolve ${specifier} from ${parent}`);
    };
    const loader: SourceLoader = {
        cacheKey: 'artifact-static-error-fallback-loader-v1',
        resolve,
        async resolveAsync(specifier, parent) { return resolve(specifier, parent); },
        loadSync(location) {
            const source = sources.get(location.specPath);
            if (source === undefined) throw new Error(`Cannot load ${location.specPath}`);
            return {
                source,
                descriptor: {
                    payloadKind: PayloadKind.JavaScript,
                    sourceDigest: location.specPath,
                    lang: 'ts',
                },
                cacheMode: SourceCacheMode.Persistent,
            };
        },
        async load(location) { return this.loadSync(location); },
        transform(input) {
            transforms++;
            return input;
        },
    };
    const makeRuntime = () => new V4Runtime({
        loader,
        artifactCache,
        transformKey: 'artifact-static-error-fallback-v1',
    });

    const coldRuntime = makeRuntime();
    try {
        await coldRuntime.compiler.prepareAsync(entry);
        await coldRuntime.compiler.prepareAsync(intermediate);
    } finally {
        coldRuntime.dispose();
    }
    const rootArtifact = [...cachedArtifacts.entries()].find(([, artifact]) =>
        artifact.requests.some(request => request.specifier === './dependency.ts'));
    const intermediateArtifact = [...cachedArtifacts.entries()].find(([, artifact]) =>
        artifact.requests.some(request => request.specifier === './missing.ts'));
    if (!rootArtifact || !intermediateArtifact) throw new Error('cold run did not cache both artifacts');
    const [rootKey, root] = rootArtifact;
    cachedArtifacts.set(rootKey, {
        ...root,
        requests: root.requests.map(request => ({ ...request, specifier: './intermediate.ts' })),
    });
    transforms = 0;

    const warmRuntime = makeRuntime();
    try {
        strictEqual((await warmRuntime.evaluate(entry)).value, 42);
    } finally {
        warmRuntime.dispose();
    }
    strictEqual(transforms, 2, 'source retry should transform the entry and its dependency');
    strictEqual(invalidations, 1, 'the stale ancestor artifact should be invalidated');
});

Deno.test({ name: 'cts artifact fallback reuses a concurrently published shared module', timeout: 15000 }, async () => {
    const entryA: SourceLocation = {
        specPath: 'artifact:entry-a', localPath: '/virtual/entry-a.ts',
        payloadKind: PayloadKind.JavaScript, lang: 'ts',
    };
    const entryB: SourceLocation = {
        specPath: 'artifact:entry-b', localPath: '/virtual/entry-b.ts',
        payloadKind: PayloadKind.JavaScript, lang: 'ts',
    };
    const shared: SourceLocation = {
        specPath: 'artifact:shared', localPath: '/virtual/shared.ts',
        payloadKind: PayloadKind.JavaScript, lang: 'ts',
    };
    const real: SourceLocation = {
        specPath: 'artifact:real', localPath: '/virtual/real.ts',
        payloadKind: PayloadKind.JavaScript, lang: 'ts',
    };
    const stale: SourceLocation = {
        specPath: 'artifact:stale', localPath: '/virtual/stale.ts',
        payloadKind: PayloadKind.JavaScript, lang: 'ts',
    };
    const sources = new Map([
        [entryA.specPath, 'import "./shared.ts"; export const value = "a";'],
        [entryB.specPath, 'import "./shared.ts"; export const value = "b";'],
        [shared.specPath, 'import "./real.ts"; export const shared = true;'],
        [real.specPath, 'export const real = true;'],
    ]);
    const cachedArtifacts = new Map<string, CompiledArtifact>();
    const firstStaleLoad = deferred<void>();
    const secondStaleLoad = deferred<void>();
    const bothStaleLoadsStarted = deferred<void>();
    let staleLoads = 0;
    let invalidations = 0;
    const artifactCache = {
        load: (key: string) => cachedArtifacts.get(key),
        store: (key: string, artifact: CompiledArtifact) => cachedArtifacts.set(key, artifact),
        invalidate: (key: string) => {
            invalidations++;
            cachedArtifacts.delete(key);
        },
    } as unknown as import('../src/source/artifact.ts').ArtifactCache;
    const resolve = (specifier: string, parent: string): SourceLocation => {
        if (parent === entryA.specPath && specifier === './shared.ts') return shared;
        if (parent === entryB.specPath && specifier === './shared.ts') return shared;
        if (parent === shared.specPath && specifier === './real.ts') return real;
        if (parent === shared.specPath && specifier === './stale.ts') return stale;
        throw new Error(`Cannot resolve ${specifier} from ${parent}`);
    };
    const loader: SourceLoader = {
        cacheKey: 'artifact-concurrent-fallback-loader-v1',
        resolve,
        async resolveAsync(specifier, parent) { return resolve(specifier, parent); },
        loadSync(location) {
            const source = sources.get(location.specPath);
            if (source === undefined) throw new Error(`Cannot load ${location.specPath}`);
            return {
                source,
                descriptor: {
                    payloadKind: PayloadKind.JavaScript,
                    sourceDigest: location.specPath,
                    lang: 'ts',
                },
                cacheMode: SourceCacheMode.Persistent,
            };
        },
        async load(location) {
            if (location.specPath === stale.specPath) {
                staleLoads++;
                if (staleLoads === 2) bothStaleLoadsStarted.resolve();
                await (staleLoads === 1 ? firstStaleLoad.promise : secondStaleLoad.promise);
                throw new Error('stale dependency load failure');
            }
            return this.loadSync(location);
        },
        transform(input) { return input; },
    };
    const makeRuntime = () => new V4Runtime({
        loader,
        artifactCache,
        transformKey: 'artifact-concurrent-fallback-v1',
    });

    const coldRuntime = makeRuntime();
    try {
        await coldRuntime.compiler.prepareAsync(entryA);
        await coldRuntime.compiler.prepareAsync(entryB);
        await coldRuntime.compiler.prepareAsync(shared);
    } finally {
        coldRuntime.dispose();
    }
    const sharedArtifact = [...cachedArtifacts.entries()].find(([, artifact]) =>
        artifact.requests.some(request => request.specifier === './real.ts'));
    if (!sharedArtifact) throw new Error('cold run did not cache the shared module');
    const [sharedKey, artifact] = sharedArtifact;
    cachedArtifacts.set(sharedKey, {
        ...artifact,
        requests: artifact.requests.map(request => ({ ...request, specifier: './stale.ts' })),
    });

    const warmRuntime = makeRuntime();
    const releaseSecondAfterPublish = warmRuntime.observeLinked(location => {
        if (location.specPath === shared.specPath) secondStaleLoad.resolve();
    });
    try {
        const evaluationA = warmRuntime.evaluate(entryA);
        const evaluationB = warmRuntime.evaluate(entryB);
        await bothStaleLoadsStarted.promise;
        firstStaleLoad.resolve();
        const [resultA, resultB] = await Promise.all([evaluationA, evaluationB]);
        strictEqual(resultA.value, 'a');
        strictEqual(resultB.value, 'b');
    } finally {
        firstStaleLoad.resolve();
        secondStaleLoad.resolve();
        releaseSecondAfterPublish();
        warmRuntime.dispose();
    }
    strictEqual(staleLoads, 2);
    strictEqual(invalidations, 1);
});
