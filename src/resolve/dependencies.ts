import { isValidNpmPackageName, npmDepTarget } from '../utils/misc';

interface DependencyManifest {
    dependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

interface DeclaredDep {
    name: string;
    linkName: string;
    range: string;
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
