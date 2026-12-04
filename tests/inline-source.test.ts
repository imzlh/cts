import { rejects, strictEqual, throws } from 'node:assert';
import type { SourceLoader, SourceLocation } from '../src/load/providers.ts';
import { PayloadKind } from '../src/model/module.ts';
import { V4Runtime } from '../src/runtime/v4.ts';

const loader: SourceLoader = {
    cacheKey: 'inline-source-test',
    resolve(specifier) { throw new Error(`Unexpected resolution: ${specifier}`); },
    async resolveAsync(specifier) { throw new Error(`Unexpected resolution: ${specifier}`); },
    loadSync(location) { throw new Error(`Unexpected load: ${location.specPath}`); },
    async load(location) { throw new Error(`Unexpected load: ${location.specPath}`); },
    transform(input) { return input; },
};

Deno.test('cts rejects concurrent inline sources that reuse one module identity', async () => {
    const runtime = new V4Runtime({ loader });
    try {
        const first = runtime.evaluateSource('export const value = "first";', 'inline:shared');
        const conflicting = runtime.evaluateSource('export const value = "second";', 'inline:shared');
        await rejects(conflicting, { code: 'ERR_MODULE_IDENTITY_CONFLICT' });
        strictEqual((await first).value, 'first');
    } finally {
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
    } finally {
        runtime.dispose();
    }
});
