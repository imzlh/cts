import { deepStrictEqual, strictEqual } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig } from '../src/config.ts';
import { runAsync, runSync, StepType, type Flow, type StepResult } from '../src/flow.ts';
import { loadNpmConfig, npmAuthHeaders, parseNpmrc } from '../src/resolve/npm-config.ts';
import { NpmHandler } from '../src/resolve/protocols/npm.ts';

const engine = import.meta.use('engine');

async function withEnvironment(values: Record<string, string | undefined>, run: () => void | Promise<void>): Promise<void> {
    const previous = Object.fromEntries(Object.keys(values).map(name => [name, Deno.env.get(name)]));
    try {
        for (const [name, value] of Object.entries(values)) {
            if (value === undefined) Deno.env.delete(name);
            else Deno.env.set(name, value);
        }
        await run();
    } finally {
        for (const [name, value] of Object.entries(previous)) {
            if (value === undefined) Deno.env.delete(name);
            else Deno.env.set(name, value);
        }
    }
}

Deno.test('npmrc scalars preserve last values and apply INI escapes before environment expansion', async () => {
    await withEnvironment({
        CTS_NPMRC_REGISTRY: 'https://registry.example.test',
        CTS_NPMRC_TOKEN: 'fake-token',
        CTS_NPMRC_HOST: 'registry.example.test',
        CTS_NPMRC_EMPTY: '',
        CTS_NPMRC_MISSING: undefined,
        CTS_NPMRC_NESTED: '${CTS_NPMRC_TOKEN}',
    }, () => {
        const config = parseNpmrc([
            'registry=https://first.example.test/',
            'registry="${CTS_NPMRC_REGISTRY}/"',
            '@fixture:registry=https://first.example.test/',
            '@fixture:registry=${CTS_NPMRC_REGISTRY}/scoped/',
            '//${CTS_NPMRC_HOST}/:_authToken=${CTS_NPMRC_TOKEN}',
            'duplicate=first', 'duplicate=',
            'empty=${CTS_NPMRC_EMPTY}',
            'missing=${CTS_NPMRC_MISSING}',
            'optional=${CTS_NPMRC_MISSING?}',
            "single='${CTS_NPMRC_TOKEN}'",
            'escaped=\\${CTS_NPMRC_TOKEN}',
            'slashes=' + '\\'.repeat(4) + '${CTS_NPMRC_TOKEN}',
            'nested=${CTS_NPMRC_NESTED}',
            'literal=fake\\#value\\;part # ignored',
            'quoted="fake#value;part"',
            'ignored[]=array',
            '[ignored]',
            'registry=https://section.example.test/',
            'sectionValue=ignored',
        ].join('\n'));
        deepStrictEqual(Object.fromEntries(config), {
            registry: 'https://registry.example.test/',
            '@fixture:registry': 'https://registry.example.test/scoped/',
            '//registry.example.test/:_authToken': 'fake-token',
            duplicate: '', empty: '', missing: '${CTS_NPMRC_MISSING}', optional: '',
            single: 'fake-token', escaped: '${CTS_NPMRC_TOKEN}', slashes: '\\fake-token',
            nested: '${CTS_NPMRC_TOKEN}', literal: 'fake#value;part', quoted: 'fake#value;part',
        });
    });
});

Deno.test('npmrc layers merge equivalent token keys and keep authentication within registry paths', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cts-npm-config-'));
    const home = join(root, 'home');
    const project = join(root, 'project');
    mkdirSync(home);
    mkdirSync(project);
    try {
        writeFileSync(join(home, '.npmrc'), [
            'registry=https://home.example.test/',
            'authToken=home-default',
            '@fixture:registry=https://home.example.test/',
            '//registry.example.test/:_authToken=home-host',
            '//registry.example.test/path/:_authToken=home-path',
            '//registry.example.test/only-home/:_authToken=home-only',
            '//same-key.example.test/:_authToken=home-same',
        ].join('\n'));
        writeFileSync(join(project, '.npmrc'), [
            'registry=https://registry.npmjs.org/',
            '_authToken=project-default',
            '@fixture:registry=https://first.example.test/',
            '@fixture:registry=https://project.example.test/',
            '//registry.example.test:authToken=project-host',
            '//registry.example.test/path:authToken=project-path',
            '//same-key.example.test/:_authToken=project-same',
            '//registry.example.test/disabled/:_authToken=',
        ].join('\n'));
        await withEnvironment({
            HOME: home, USERPROFILE: home,
            NPM_CONFIG_REGISTRY: undefined, NPM_TOKEN: undefined, NODE_AUTH_TOKEN: undefined,
        }, () => {
            const config = loadNpmConfig(project);
            strictEqual(config.registry, 'https://registry.npmjs.org');
            strictEqual(config.scopeRegistries['@fixture'], 'https://project.example.test');
            for (const [url, token] of [
                ['https://registry.npmjs.org/package', 'project-default'],
                ['https://registry.example.test/package', 'project-host'],
                ['https://registry.example.test/path/package', 'project-path'],
                ['https://registry.example.test/pathology/package', 'project-host'],
                ['https://registry.example.test/only-home/package', 'home-only'],
                ['https://same-key.example.test/package', 'project-same'],
                ['https://registry.example.test/disabled/package', undefined],
                ['https://registry.example.test.evil/package', undefined],
                ['https://third-party.example.test/package', undefined],
            ] as const) {
                deepStrictEqual(npmAuthHeaders(url, config), token ? { Authorization: `Bearer ${token}` } : {}, url);
            }
            Deno.env.set('NPM_CONFIG_REGISTRY', 'https://env.example.test/root/');
            Deno.env.set('NPM_TOKEN', 'env-primary');
            Deno.env.set('NODE_AUTH_TOKEN', 'env-fallback');
            const overridden = loadNpmConfig(project);
            strictEqual(overridden.registry, 'https://env.example.test/root');
            strictEqual(overridden.authToken, 'env-primary');
            strictEqual(overridden.scopeRegistries['@fixture'], config.scopeRegistries['@fixture']);
            deepStrictEqual(npmAuthHeaders('https://registry.example.test/path/package', overridden), {
                Authorization: 'Bearer project-path',
            });
            deepStrictEqual(npmAuthHeaders('https://env.example.test/root/package', overridden), {
                Authorization: 'Bearer env-primary',
            });
            deepStrictEqual(npmAuthHeaders('https://env.example.test/root-other/package', overridden), {});
            Deno.env.set('NPM_TOKEN', '');
            strictEqual(loadNpmConfig(project).authToken, '');
            Deno.env.delete('NPM_TOKEN');
            strictEqual(loadNpmConfig(project).authToken, 'env-fallback');
        });
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('npm metadata follows default and scoped registry changes in a shared cache', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cts-npm-registry-cache-'));
    const home = join(root, 'home');
    const cacheDir = join(root, 'cache');
    mkdirSync(home);
    try {
        await withEnvironment({
            HOME: home, USERPROFILE: home,
            NPM_CONFIG_REGISTRY: undefined, NPM_TOKEN: undefined, NODE_AUTH_TOKEN: undefined,
        }, async () => {
            const actual: unknown[] = [];
            const expected: unknown[] = [];
            for (const scope of [undefined, '@registry-fixture']) {
                const projects = new Map<string, string>();
                for (const registryName of ['a', 'b']) {
                    const npmConfigDir = join(root, `${scope ? 'scoped' : 'default'}-${registryName}`);
                    mkdirSync(npmConfigDir, { recursive: true });
                    writeFileSync(join(npmConfigDir, '.npmrc'),
                        `${scope ? `${scope}:registry` : 'registry'}=https://registry.example.test/${registryName}/\n`);
                    projects.set(registryName, npmConfigDir);
                }
                for (const scenario of ['concurrent-same', 'concurrent-different', 'sequential']) {
                    const name = scope ? `${scope}/${scenario}` : `registry-fixture-${scenario}`;
                    for (const version of ['1.0.0', '2.0.0']) {
                        const directory = join(cacheDir, 'npm', `${name}@${version}`);
                        mkdirSync(directory, { recursive: true });
                        writeFileSync(join(directory, 'package.json'), JSON.stringify({ name, version, main: 'index.js' }));
                        writeFileSync(join(directory, 'index.js'), `export const version = ${JSON.stringify(version)};`);
                    }
                    const requests: string[] = [];
                    function* mockRegistry<T>(flow: Flow<T>, registryName: string): Flow<T> {
                        const registry = `https://registry.example.test/${registryName}`;
                        const version = registryName === 'a' ? '1.0.0' : '2.0.0';
                        let state = flow.next();
                        while (!state.done) {
                            const step = state.value;
                            let result: StepResult = undefined;
                            if (step.type === StepType.NET_FETCH) {
                                strictEqual(step.url, `${registry}/${name}`);
                                requests.push(step.url);
                                result = {
                                    status: 200, headers: [], body: engine.encodeString(JSON.stringify({
                                        versions: { [version]: { version } },
                                        'dist-tags': { latest: version, 'registry-tag': version },
                                    })),
                                };
                            } else if (step.type === StepType.FLOW) {
                                result = yield { ...step, flow: mockRegistry(step.flow, registryName) };
                            } else if (step.type === StepType.FLOW_ALL) {
                                result = yield { ...step, flows: step.flows.map(nested => mockRegistry(nested, registryName)) };
                            } else {
                                result = yield step;
                            }
                            state = flow.next(result);
                        }
                        return state.value;
                    }
                    const resolve = (registryName: string, tag: string) => {
                        const npmConfigDir = projects.get(registryName)!;
                        const handler = new NpmHandler(createConfig({
                            cacheDir, npmConfigDir, silent: true, ignoreScripts: true, disableLock: true,
                        }));
                        return mockRegistry(handler.resolve(`npm:${name}@${tag}`, join(npmConfigDir, 'entry.ts')), registryName);
                    };
                    let identities: string[];
                    if (scenario === 'sequential') {
                        identities = ['a', 'b', 'a'].map(registryName => runSync(resolve(registryName, 'latest')).specPath);
                    } else {
                        const tag = scenario === 'concurrent-same' ? 'registry-tag' : 'latest';
                        const registries = scenario === 'concurrent-same' ? ['a', 'a'] : ['a', 'b'];
                        const results = await Promise.allSettled(registries.map(registryName => runAsync(resolve(registryName, tag))));
                        identities = results.map(result => result.status === 'fulfilled' ? result.value.specPath : String(result.reason));
                    }
                    actual.push({ name, identities, requests: [...requests].sort() });
                    const versions = scenario === 'sequential' ? ['1.0.0', '2.0.0', '1.0.0']
                        : scenario === 'concurrent-same' ? ['1.0.0', '1.0.0'] : ['1.0.0', '2.0.0'];
                    expected.push({
                        name, identities: versions.map(version => `npm:${name}@${version}/index.js`),
                        requests: (scenario === 'concurrent-same' ? ['a'] : ['a', 'b'])
                            .map(registryName => `https://registry.example.test/${registryName}/${name}`),
                    });
                }
            }
            deepStrictEqual(actual, expected);
        });
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
