import type { V4RuntimeOptions } from '../runtime/v4';
import type { RuntimeConfig } from '../types';
import type { OxcTranspiler } from '../oxc';
import { ArtifactCache } from './artifact';

declare const __CTS_COMPILER_REVISION__: string;

export function createCompilerCache(
    config: RuntimeConfig,
    oxc: OxcTranspiler | null,
): Pick<V4RuntimeOptions, 'artifactCache' | 'transformKey'> {
    const revision = typeof __CTS_COMPILER_REVISION__ === 'string' ? __CTS_COMPILER_REVISION__ : undefined;
    const backend = oxc === null ? 'sucrase' : oxc.cacheKey;
    if (!config.enableCache || config.enableInlineSourceMap || revision === undefined || backend === undefined) return {};
    return {
        artifactCache: new ArtifactCache(config.cacheDir),
        transformKey: JSON.stringify([
            revision, backend,
            config.jsx, config.jsxImportSource,
            config.jsxPragma, config.jsxFragmentPragma,
        ]),
    };
}
