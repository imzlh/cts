import type { PayloadKind } from '../model/module';
import type { ModuleOperation } from '../types';

export enum SourceCacheMode {
    None = 0,
    Runtime = 1,
    Persistent = 2,
}

export interface SourceLocation {
    readonly specPath: string;
    readonly payloadKind: PayloadKind;
    readonly url?: string;
    readonly localPath?: string;
    readonly lang?: string;
}

export interface ModuleRequire {
    (specifier: string): unknown;
    resolve(specifier: string): string;
}

export interface ModuleHostFacade {
    id: string;
    readonly filename: string;
    readonly dirname: string;
    readonly loaded: boolean;
    readonly hasExports: boolean;
    readonly hasReplacement: boolean;
    exports: unknown;
    require: ModuleRequire;
}

export interface ModuleHostOptions {
    readonly moduleId?: (location: SourceLocation) => string | undefined;
    readonly createRequire?: (
        location: SourceLocation,
        rawRequire: ModuleRequire,
        module: ModuleHostFacade,
    ) => ModuleRequire;
}

export interface SourceRequest {
    readonly specifier: string;
    readonly parent: string;
    readonly operation: ModuleOperation;
    readonly occurrence?: number;
    readonly attributes: Readonly<Record<string, string>>;
    readonly conditions: readonly string[];
}

export interface SourceResolveOptions {
    readonly parentURL?: string;
    readonly parentLocation?: SourceLocation;
    readonly operation?: ModuleOperation;
    readonly occurrence?: number;
    readonly attributes?: Readonly<Record<string, string>>;
    readonly conditions?: readonly string[];
    readonly mapDefaultLocation?: (location: SourceLocation) => SourceLocation;
}

export interface SourceSnapshot {
    readonly source: string | Uint8Array | ArrayBuffer;
    readonly descriptor: {
        readonly payloadKind: PayloadKind;
        readonly sourceDigest: string;
        readonly lang?: string;
    };
    readonly cacheMode: SourceCacheMode;
}

export interface SourceProvider {
    resolve?(request: SourceRequest): SourceLocation | null;
    load?(location: SourceLocation): SourceSnapshot;
    loadAsync?(location: SourceLocation): Promise<SourceSnapshot>;
}

export interface TransformInput {
    readonly source: string | Uint8Array;
    readonly sourceMap?: string | Uint8Array | object;
}

export type TransformHook = (
    input: TransformInput,
    location: SourceLocation,
    next: (input?: TransformInput) => TransformInput,
) => TransformInput;

export interface SourceLoader {
    readonly cacheKey?: string;
    resolve(specifier: string, parent: string, options?: SourceResolveOptions): SourceLocation;
    resolveAsync(specifier: string, parent: string, options?: SourceResolveOptions): Promise<SourceLocation>;
    loadSync(location: SourceLocation): SourceSnapshot;
    load(location: SourceLocation): Promise<SourceSnapshot>;
    transform(input: TransformInput, location: SourceLocation): TransformInput;
}
