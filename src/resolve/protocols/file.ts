import type { ModuleInfo, RuntimeConfig } from '../../types';
import type { ProtocolHandler } from './base';
import { guessFileKind } from './base';
import { StepType, type Flow } from '../../flow';
import { canonicalizePath, fileUrlToPath, schemeId, toFileUrl } from '../../utils/path';
import { err, ErrorKind } from '../../errors';

export class FileHandler implements ProtocolHandler {
    readonly protocols = ['file'];
    constructor(
        _cfg: RuntimeConfig,
        private readonly canonicalizePackage?: (localPath: string) => ModuleInfo | null,
    ) {}

    *resolve(spec: string, _parent: string): Flow<ModuleInfo> {
        const localPath = this.strip(spec);
        const exists = yield { type: StepType.FS_EXISTS, path: localPath };
        if (!exists) throw err(ErrorKind.FileNotFound, `File not found: ${localPath}`);
        const query = spec.indexOf('?');
        const hash = spec.indexOf('#');
        const start = query === -1 ? hash : hash === -1 ? query : Math.min(query, hash);
        const suffix = start === -1 ? '' : spec.slice(start);
        const packageInfo = suffix === '' ? this.canonicalizePackage?.(localPath) : undefined;
        return packageInfo ?? { specPath: toFileUrl(localPath) + suffix, localPath, fileKind: guessFileKind(localPath) };
    }

    localPath(specPath: string): string { return this.strip(specPath); }

    private strip(url: string): string {
        return canonicalizePath(schemeId(url) === 'file' ? fileUrlToPath(url) : url);
    }
}
