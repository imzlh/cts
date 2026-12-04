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

Deno.test('cts runtime export accessors stay lazy across shared namespace cells', async () => {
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
                Object.defineProperty(exports, 'value', { get() { return this === exports ? value : 'wrong receiver'; } });
            }
            export function remove() { delete exports.value; }
        `],
        ['inline:accessor-replacement', `module.exports = require('inline:accessor-initial');`],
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
        const consumer = await runtime.evaluate(resolve('inline:accessor-consumer'));
        const bundle = await runtime.evaluate(resolve('inline:accessor-bundle'));
        const initial = await runtime.evaluate(resolve('inline:accessor-initial'));
        const replacement = await runtime.evaluate(resolve('inline:accessor-replacement'));
        strictEqual(Object.keys(bundle).includes('never'), true);
        strictEqual(Object.keys(replacement).includes('never'), true);
        strictEqual(bundle.reads, 0);
        strictEqual(initial.reads, 0);
        strictEqual(bundle.fixed, 'static');
        strictEqual(bundle.receiver, true);
        strictEqual(bundle.setterOnly, undefined);
        strictEqual(bundle.snapshot, 1);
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
        strictEqual(bundle.PNG, 'next');
        strictEqual(consumer.forwardedPNG, 'next');
        strictEqual((consumer.readPNG as () => unknown)(), 'next');
        strictEqual(initial.value, 'updated');
        strictEqual(replacement.value, 'updated');
        strictEqual(consumer.forwardedValue, 'updated');
        strictEqual((consumer.readValue as () => unknown)(), 'updated');
        (bundle.redefine as () => void)();
        strictEqual(result.PNG, 'replacement descriptor');
        strictEqual(bundle.PNG, 'next');
        strictEqual(Object.getOwnPropertyDescriptor(bundle, 'PNG')?.value, 'next');
        strictEqual(Object.getOwnPropertyDescriptor(replacement, 'value')?.value, 'updated');
        strictEqual(replacement.reads, 0);
        (initial.redefine as (value: string) => void)('redefined');
        strictEqual(initial.value, 'redefined');
        strictEqual(consumer.forwardedInitial, 'redefined');
        strictEqual((consumer.readInitial as () => unknown)(), 'redefined');
        strictEqual(replacement.value, 'updated');
        strictEqual(consumer.forwardedValue, 'updated');
        strictEqual((consumer.readValue as () => unknown)(), 'updated');
        (initial.remove as () => void)();
        strictEqual(initial.value, undefined);
        strictEqual(consumer.forwardedInitial, undefined);
        strictEqual((consumer.readInitial as () => unknown)(), undefined);
        strictEqual(replacement.value, 'updated');
        strictEqual(consumer.forwardedValue, 'updated');
        strictEqual((consumer.readValue as () => unknown)(), 'updated');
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
