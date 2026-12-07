import { deepStrictEqual, strictEqual } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadNpmConfig, npmAuthHeaders, parseNpmrc } from '../src/resolve/npm-config.ts';

function withEnvironment(values: Record<string, string | undefined>, run: () => void): void {
    const previous = Object.fromEntries(Object.keys(values).map(name => [name, Deno.env.get(name)]));
    try {
        for (const [name, value] of Object.entries(values)) {
            if (value === undefined) Deno.env.delete(name);
            else Deno.env.set(name, value);
        }
        run();
    } finally {
        for (const [name, value] of Object.entries(previous)) {
            if (value === undefined) Deno.env.delete(name);
            else Deno.env.set(name, value);
        }
    }
}

Deno.test('npmrc scalars preserve last values and apply INI escapes before environment expansion', () => {
    withEnvironment({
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

Deno.test('npmrc layers merge equivalent token keys and keep authentication within registry paths', () => {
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
        withEnvironment({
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
