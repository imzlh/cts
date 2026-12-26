import { readEnv } from '../utils/env';
import { readText } from '../utils/io';
import { joinPaths, toPosixPath } from '../utils/path';
import { URL } from '../utils/url';

const os = import.meta.use('os');

export interface NpmConfig {
    registry: string;
    authToken?: string;
    scopeRegistries: Record<string, string>;
    scopeTokens: Record<string, string>;
}

export interface NpmRegistryOptions {
    registry?: string;
    scopeRegistries?: Record<string, string>;
    userOnly?: boolean;
}

function decodeScalar(raw: string): string {
    const value = raw.trim();
    if (value.startsWith('"') && value.endsWith('"')) {
        try { return JSON.parse(value); } catch { return value; }
    }
    if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
    let decoded = '';
    for (let index = 0; index < value.length; index++) {
        const character = value[index]!;
        if (character === ';' || character === '#') break;
        if (character === '\\' && index + 1 < value.length && '\\;#'.includes(value[index + 1]!)) {
            decoded += value[++index];
        } else {
            decoded += character;
        }
    }
    return decoded.trim();
}

function expandEnvironment(value: string): string {
    return value.replace(/(?<!\\)(\\*)\$\{([^${}?]+)(\?)?\}/g, (match, escapes: string, name: string, optional: string | undefined) => {
        if (escapes.length % 2) return match.slice((escapes.length + 1) / 2);
        return escapes.slice(escapes.length / 2) + (readEnv(name) ?? (optional ? '' : `\${${name}}`));
    });
}

export function parseNpmrc(text: string): Map<string, string> {
    const values = new Map<string, string>();
    let inSection = false;
    for (const raw of text.split(/[\r\n]+/)) {
        const line = raw.trim();
        if (!line || line[0] === '#' || line[0] === ';') continue;
        if (/^\[[^\]]*\]\s*$/.test(line)) inSection = true;
        if (inSection) continue;
        const equal = line.indexOf('=');
        if (equal <= 0) continue;
        const key = decodeScalar(line.slice(0, equal));
        if (!key.endsWith('[]')) values.set(key, decodeScalar(line.slice(equal + 1)));
    }
    const expanded = new Map<string, string>();
    for (const [key, value] of values) {
        expanded.set(expandEnvironment(key), expandEnvironment(value.trim()));
    }
    return expanded;
}

function trimRegistry(value: string): string {
    return value.endsWith('/') ? value.slice(0, -1) : value;
}

export function normalizePublicRegistry(value: string): string {
    const input = value.trim();
    const parsed = /^https?:\/\/(?:\[[a-f\d:.]+\]|[a-z\d._-]+)(?::\d+)?(?:\/[^?#\\\s\x00-\x1f\x7f]*)?$/i.test(input) && URL.parse(input);
    if (!parsed) throw new TypeError('Invalid npm registry: expected an HTTP(S) URL without credentials, query or fragment');
    return parsed.href.replace(/\/+$/, '');
}

export function loadNpmConfig(projectDir: string, options?: NpmRegistryOptions): NpmConfig {
    const config: NpmConfig = {
        registry: 'https://registry.npmjs.org',
        scopeRegistries: Object.create(null),
        scopeTokens: Object.create(null),
    };
    const userConfig = options && (readEnv('NPM_CONFIG_USERCONFIG') || readEnv('npm_config_userconfig'));
    const files = [userConfig || joinPaths(toPosixPath(String(os.homeDir ?? '/root')), '.npmrc')];
    if (!options?.userOnly) files.push(joinPaths(projectDir, '.npmrc'));
    for (const file of files) {
        try {
            for (const [key, value] of parseNpmrc(readText(file))) {
                if (key === 'registry') config.registry = trimRegistry(value);
                else if (key.startsWith('@') && key.endsWith(':registry')) {
                    config.scopeRegistries[key.slice(0, -9)] = trimRegistry(value);
                } else if (options) continue;
                else if (key === '_authToken' || key === 'authToken') config.authToken = value;
                else if (key.startsWith('//') && (key.endsWith(':_authToken') || key.endsWith(':authToken'))) {
                    config.scopeTokens[trimRegistry(key.slice(0, key.lastIndexOf(':')))] = value;
                }
            }
        } catch {}
    }
    if (options) {
        config.registry = normalizePublicRegistry(options.registry ?? config.registry);
        Object.assign(config.scopeRegistries, options.scopeRegistries);
        for (const scope in config.scopeRegistries) {
            config.scopeRegistries[scope] = normalizePublicRegistry(config.scopeRegistries[scope]!);
        }
        return config;
    }
    const registry = readEnv('NPM_CONFIG_REGISTRY');
    if (registry !== undefined) config.registry = trimRegistry(registry);
    const token = readEnv('NPM_TOKEN') ?? readEnv('NODE_AUTH_TOKEN');
    if (token !== undefined) config.authToken = token;
    return config;
}

function stripUrlScheme(url: string): string {
    const index = url.indexOf('://');
    return index === -1 ? url : url.slice(index + 1);
}

function urlUnderBase(target: string, base: string): boolean {
    const normalized = trimRegistry(base);
    if (!target.startsWith(normalized)) return false;
    const rest = target.slice(normalized.length);
    return rest === '' || rest.charCodeAt(0) === 47;
}

/** Select the longest registry path; the default token stays on its own registry. */
export function npmAuthHeaders(url: string, config: NpmConfig): Record<string, string> {
    const target = stripUrlScheme(url);
    let token: string | undefined;
    let longest = 0;
    for (const ref in config.scopeTokens) {
        if (ref.length > longest && urlUnderBase(target, ref)) {
            longest = ref.length;
            token = config.scopeTokens[ref];
        }
    }
    if (token !== undefined) return token ? { Authorization: `Bearer ${token}` } : {};
    if (config.authToken && urlUnderBase(target, stripUrlScheme(config.registry))) {
        return { Authorization: `Bearer ${config.authToken}` };
    }
    return {};
}
