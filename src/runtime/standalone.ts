import { LoaderExtensions } from '../extensions/registry';
import { ImportScanner } from '../import-scanner';
import { ResolverSourceLoader } from '../load/adapter';
import { tryLoadOxc } from '../oxc';
import { ModuleResolver } from '../resolve/index';
import { createCompilerCache } from '../source/compiler-options';
import { Transformer } from '../source/transform';
import type { RuntimeConfig } from '../types';
import { installEngineHooksV4 } from './hooks-v4';
import { ResourceManager } from './resources';
import { V4Runtime } from './v4';

export interface StandaloneLoader {
    readonly config: RuntimeConfig;
    readonly resolver: ModuleResolver;
    readonly extensions: LoaderExtensions;
    readonly runtime: V4Runtime;
    dispose(): void;
}

export function createStandaloneLoader(config: RuntimeConfig): StandaloneLoader {
    const ownedConfig: RuntimeConfig = { ...config, persistLock: false, ignoreScripts: true };
    const resources = new ResourceManager();
    try {
        const resolver = new ModuleResolver(ownedConfig, ownedConfig.lockDir ?? ownedConfig.cacheDir, true);
        resources.register(() => resolver.close());
        resources.register(() => resolver.clearHandlerCaches());
        resources.register(() => resolver.clearRuntimeCaches());
        const extensions = new LoaderExtensions();
        resources.register(() => extensions.dispose());
        const transformer = new Transformer({
            sourceMaps: true,
            inlineSourceMaps: ownedConfig.enableInlineSourceMap,
            jsx: ownedConfig.jsx,
            jsxImportSource: ownedConfig.jsxImportSource,
            jsxPragma: ownedConfig.jsxPragma,
            jsxFragmentPragma: ownedConfig.jsxFragmentPragma,
        });
        const oxc = ownedConfig.enableOxc ? tryLoadOxc() : null;
        if (oxc) transformer.setOxc(oxc);
        const runtime = new V4Runtime({
            loader: new ResolverSourceLoader(resolver, extensions),
            transformer,
            importScanner: new ImportScanner(oxc),
            conditions: ownedConfig.conditions,
            ...createCompilerCache(ownedConfig, oxc),
        });
        resources.register(() => runtime.dispose());
        installEngineHooksV4(runtime);
        return { config: ownedConfig, resolver, extensions, runtime, dispose: () => resources.release() };
    } catch (error) {
        resources.release();
        throw error;
    }
}
