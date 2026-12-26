import { loadTsconfig, tsconfigIn } from '../config';
import { err, ErrorKind, isResolutionMiss } from '../errors';
import type { ConfigOptions } from '../types';
import { LRU } from '../utils/lru';
import { dirname, fileUrlToPath, isAbsolute, joinPaths, normalizePath, schemeId } from '../utils/path';
import { resolveLocalFilePath, type FileLookup } from './pkg';

const fs = import.meta.use('fs');

interface PathAliasEntry {
    prefix: string;
    suffix?: string;
    targets: string[];
}

interface AliasIndex {
    entries: PathAliasEntry[];
    baseUrl?: string;
}

const EMPTY_INDEX: AliasIndex = { entries: [] };

function isRealAbsolutePath(spec: string): boolean {
    return spec.startsWith('/') ? fs.exists(spec) : /^[a-z]:[\\/]/i.test(spec);
}

function buildAliasIndex({ pathAliases, baseUrl }: ConfigOptions, bun: boolean): AliasIndex {
    const entries: PathAliasEntry[] = [];
    for (const [alias, paths] of Object.entries(pathAliases ?? {})) {
        const wildcard = bun ? alias.indexOf('*') : alias.endsWith('/*') ? alias.length - 2 : -1;
        if (bun && wildcard !== alias.lastIndexOf('*')) continue;
        const targets: string[] = [];
        for (const path of paths) {
            if (!path) continue;
            const target = !bun && path.endsWith('/*') ? path.slice(0, -2) : path;
            if (!baseUrl || schemeId(target) || isAbsolute(target)) targets.push(target);
            else {
                const joined = joinPaths(baseUrl, target);
                targets.push(bun ? joined : normalizePath(joined));
            }
        }
        if (!targets.length) continue;
        const prefix = wildcard < 0 ? alias : alias.slice(0, wildcard);
        const suffix = wildcard < 0 ? undefined : bun ? alias.slice(wildcard + 1) : '';
        entries.push({ prefix, suffix, targets });
    }
    if (bun) entries.sort((left, right) => {
        if (left.suffix === undefined) return right.suffix === undefined ? 0 : -1;
        if (right.suffix === undefined) return 1;
        return right.prefix.length - left.prefix.length || right.suffix.length - left.suffix.length;
    });
    return { entries, baseUrl: bun ? baseUrl : undefined };
}

export class PathAliases {
    private readonly bun: boolean;
    private readonly index: AliasIndex;
    private readonly directories?: LRU<string, AliasIndex>;

    constructor(config: ConfigOptions) {
        this.bun = !!config.bun;
        this.index = buildAliasIndex(config, this.bun);
        if (this.bun && config.discoverTsconfig) this.directories = new LRU(512);
    }

    clear(): void {
        this.directories?.clear();
    }

    private indexFor(parent: string): AliasIndex {
        if (!this.directories) return this.index;
        const path = parent.startsWith('file:') ? fileUrlToPath(parent) : parent;
        if (!isAbsolute(path)) return EMPTY_INDEX;
        let directory = dirname(path);
        const cached = this.directories.get(directory);
        if (cached) return cached;
        const visited: string[] = [];
        let index = EMPTY_INDEX;
        for (;;) {
            visited.push(directory);
            const config = tsconfigIn(directory);
            if (config) {
                index = buildAliasIndex(loadTsconfig(config), true);
                break;
            }
            const next = dirname(directory);
            if (next === directory) break;
            directory = next;
            const ancestor = this.directories.get(directory);
            if (ancestor) {
                index = ancestor;
                break;
            }
        }
        for (const dir of visited) this.directories.set(dir, index);
        return index;
    }

    private candidates(spec: string, { entries, baseUrl }: AliasIndex): string[] {
        const candidates: string[] = [];
        for (const { prefix, suffix, targets } of entries) {
            if (suffix === undefined) {
                if (spec !== prefix) continue;
                if (!this.bun) return targets;
                candidates.push(...targets);
            } else if (this.bun) {
                if (spec.length < prefix.length + suffix.length || !spec.startsWith(prefix) || !spec.endsWith(suffix)) continue;
                if (!prefix && isRealAbsolutePath(spec)) break;
                const match = spec.slice(prefix.length, spec.length - suffix.length);
                for (const target of targets) candidates.push(target.replace('*', () => match));
                break;
            } else if (spec === prefix || spec.startsWith(prefix + '/')) {
                if (prefix === '' && isRealAbsolutePath(spec)) return [];
                const rest = spec.slice(prefix.length);
                return targets.map(target => target + rest);
            }
        }
        if (baseUrl && !isAbsolute(spec)) candidates.push(joinPaths(baseUrl, spec));
        return candidates;
    }

    resolve(spec: string, lookup: FileLookup, parent: string): string | null {
        const index = this.indexFor(parent);
        if (!index.entries.length && !index.baseUrl) return null;
        const candidates = this.candidates(spec, index);
        if (!candidates.length || (candidates.length === 1 && candidates[0] === spec)) return null;
        let lastError: unknown;
        for (const aliased of candidates) {
            try {
                return resolveLocalFilePath(aliased, lookup);
            } catch (error) {
                if (!isResolutionMiss(error)) throw error;
                lastError = error;
            }
        }
        if (this.bun) return null;
        throw err(ErrorKind.ModuleNotFound,
            `Path alias "${spec}" → ${candidates.map(candidate => JSON.stringify(candidate)).join(', ')} does not resolve to an existing file: ${lastError instanceof Error ? lastError.message : lastError}`,
            lastError);
    }
}
