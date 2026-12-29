import { isNpmUrlStoreVersion, isValidNpmPackageName } from '../utils/misc';
import { joinPaths } from '../utils/path';

const fs = import.meta.use('fs');

export type StoreListings = Map<string, Map<string, string[]>>;

export function registryStoreVersions(root: string, name: string, listings: StoreListings): string[] {
    if (!isValidNpmPackageName(name)) return [];
    const slash = name.indexOf('/');
    const scope = slash === -1 ? '' : name.slice(0, slash);
    let listing = listings.get(scope);
    if (!listing) {
        listing = new Map();
        listings.set(scope, listing);
        let entries: string[];
        try {
            entries = fs.readdir(joinPaths(root, scope));
        } catch {
            return [];
        }
        for (const entry of entries) {
            const at = entry.indexOf('@');
            if (at <= 0) continue;
            const version = entry.slice(at + 1);
            if (!version || isNpmUrlStoreVersion(version)) continue;
            const leaf = entry.slice(0, at);
            const versions = listing.get(leaf);
            if (versions) versions.push(version);
            else listing.set(leaf, [version]);
        }
    }
    return listing.get(name.slice(slash + 1)) ?? [];
}
