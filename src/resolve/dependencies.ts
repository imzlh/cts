import { readEnv } from '../utils/env';
import { isValidNpmPackageName, npmDepTarget } from '../utils/misc';
import { isWindows, uname } from '../utils/platform';

interface DependencyManifest {
    dependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

export interface DeclaredDep {
    name: string;
    linkName: string;
    range: string;
    optional: boolean;
}

export interface PackageSeed {
    names: string[];
    optional: boolean;
}

export function collectDeclaredDeps(pkg: DependencyManifest, resolveAliases = false): DeclaredDep[] {
    const out: DeclaredDep[] = [];
    const index = new Map<string, number>();
    const push = (name: string, range: string, optional: boolean, prefer = false) => {
        const target = resolveAliases ? npmDepTarget(name, range) : { name, linkName: name, range };
        if (!isValidNpmPackageName(target.linkName) || !isValidNpmPackageName(target.name)) return;
        const entry = { name: target.name, linkName: target.linkName, range: target.range || '*', optional };
        const position = index.get(target.linkName);
        if (position !== undefined) {
            if (prefer) out[position] = entry;
            return;
        }
        index.set(target.linkName, out.length);
        out.push(entry);
    };
    const deps = pkg.dependencies;
    if (deps) for (const name in deps) push(name, deps[name] ?? '*', false);
    const peers = pkg.peerDependencies;
    const meta = pkg.peerDependenciesMeta;
    if (peers) for (const name in peers) push(name, peers[name] ?? '*', meta?.[name]?.optional === true);
    const optional = pkg.optionalDependencies;
    if (optional) for (const name in optional) push(name, optional[name] ?? '*', true, true);
    return out;
}

function currentOs(): string {
    if (isWindows) return 'win32';
    if (uname.sysname === 'Darwin') return 'darwin';
    if (uname.sysname === 'Linux') return 'linux';
    if (uname.sysname === 'FreeBSD') return 'freebsd';
    if (uname.sysname === 'OpenBSD') return 'openbsd';
    return uname.sysname.toLowerCase();
}

function currentCpu(): string {
    const machine = String(uname.machine || '').toLowerCase();
    if (machine === 'x86_64' || machine === 'amd64') return 'x64';
    if (machine === 'aarch64' || machine === 'arm64') return 'arm64';
    if (machine === 'i386' || machine === 'i686' || machine === 'x86') return 'ia32';
    if (machine.startsWith('arm')) return 'arm';
    return machine;
}

function currentAbi(): 'msvc' | 'gnu' | 'musl' | '' {
    const sys = String(uname.sysname || '').toLowerCase();
    const machine = String(uname.machine || '').toLowerCase();
    const msystem = String(readEnv('MSYSTEM') ?? '').toLowerCase();
    const ostype = String(readEnv('OSTYPE') ?? '').toLowerCase();

    if (sys.includes('windows')) {
        if (sys.includes('mingw') || sys.includes('msys') || sys.includes('cygwin')
            || msystem.includes('mingw') || msystem.includes('msys')
            || ostype.includes('msys') || ostype.includes('mingw')) {
            return 'gnu';
        }
        return 'msvc';
    }

    if (sys === 'linux') {
        if (machine.includes('musl') || ostype.includes('musl')) return 'musl';
        return 'gnu';
    }

    return '';
}

function matchesConstraint(list: string[] | undefined, current: string): boolean {
    if (!list || !list.length) return true;
    let allowed = false;
    let hasPositive = false;
    for (const raw of list) {
        const item = String(raw || '').trim();
        if (!item) continue;
        if (item.startsWith('!')) {
            if (item.slice(1) === current) return false;
            continue;
        }
        hasPositive = true;
        if (item === current) allowed = true;
    }
    return hasPositive ? allowed : true;
}

function matchesAbiVariant(pkgName: string, abi: string): boolean {
    if (!abi) return true;
    if (pkgName.endsWith('-msvc')) return abi === 'msvc';
    if (pkgName.endsWith('-gnu')) return abi === 'gnu';
    if (pkgName.endsWith('-musl')) return abi === 'musl';
    return true;
}

export function supportsOptionalPackage(name: string, manifest: { os?: string[]; cpu?: string[] } | null | undefined): boolean {
    return !!manifest && matchesConstraint(manifest.os, currentOs()) && matchesConstraint(manifest.cpu, currentCpu()) &&
        matchesAbiVariant(name, currentAbi());
}
