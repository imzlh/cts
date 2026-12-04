import { isAbsolute, schemeId, toFileUrl } from '../utils/path';
import type { SourceLocation } from './providers';

export function sourceLocationUrl(location: SourceLocation): string {
    if (location.url !== undefined) return location.url;
    const { specPath } = location;
    const localPath = location.localPath ?? specPath;
    if (schemeId(specPath) !== null) {
        if (!specPath.startsWith('npm:') && !specPath.startsWith('jsr:')) return specPath;
        const query = specPath.indexOf('?');
        const hash = specPath.indexOf('#');
        const start = query === -1 ? hash : hash === -1 ? query : Math.min(query, hash);
        return toFileUrl(localPath) + (start === -1 ? '' : specPath.slice(start));
    }
    if (!isAbsolute(specPath) && !isAbsolute(localPath)) return specPath;
    const suffix = specPath.startsWith(localPath) ? specPath.slice(localPath.length) : '';
    return toFileUrl(localPath) + (suffix.startsWith('?') || suffix.startsWith('#') ? suffix : '');
}
