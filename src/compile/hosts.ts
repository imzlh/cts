import type { ModuleRecord, ModuleResultCapability } from '../graph/record';
import type { ModuleHostOptions, ModuleRequire, SourceLocation } from '../load/providers';
import { ModuleRecordState } from '../model/module';
import { dirname } from '../utils/path';

export interface ModuleHosts {
    readonly module: Record<string, unknown> & {
        readonly id: string;
        readonly filename: string;
        readonly dirname: string;
        readonly loaded: boolean;
        exports: unknown;
        require: ModuleRequire;
    };
    readonly exports: Record<string, unknown>;
}

export function createModuleHosts(
    location: SourceLocation,
    record: ModuleRecord,
    result: ModuleResultCapability,
    rawRequire: (specifier: string) => unknown,
    resolve: (specifier: string) => string,
    options?: ModuleHostOptions,
): ModuleHosts {
    const filename = location.localPath ?? location.specPath;
    const initialExports = Object.create(null) as Record<string, unknown>;
    const publishedNames = new Set<string>();
    const pendingPublications = new Map<string, object>();
    let revision = 0;
    let moduleExports: unknown;

    const publishInitial = (key: string | symbol): void => {
        if (typeof key !== 'string' || key === 'default' || moduleExports !== exportsObject) return;
        const currentRevision = revision;
        const publication = {};
        pendingPublications.set(key, publication);
        try {
            const enumerable = Reflect.getOwnPropertyDescriptor(initialExports, key)?.enumerable === true;
            const value = enumerable ? Reflect.get(initialExports, key, exportsObject) : undefined;
            if (revision !== currentRevision || pendingPublications.get(key) !== publication ||
                moduleExports !== exportsObject) return;
            if (!enumerable) {
                if (publishedNames.delete(key)) result.export(key, undefined);
            } else if (result.export(key, value)) {
                publishedNames.add(key);
            }
        } finally {
            if (pendingPublications.get(key) === publication) pendingPublications.delete(key);
        }
    };
    const exportsObject = new Proxy(initialExports, {
        defineProperty: (target, key, descriptor) => {
            const changed = Reflect.defineProperty(target, key, descriptor);
            if (changed) publishInitial(key);
            return changed;
        },
        deleteProperty: (target, key) => {
            const changed = Reflect.deleteProperty(target, key);
            if (changed) publishInitial(key);
            return changed;
        },
    });
    moduleExports = exportsObject;
    result.initialize(exportsObject);
    result.export('default', exportsObject);

    const require = Object.assign(rawRequire, { resolve });
    const moduleRequire = options?.createRequire ? options.createRequire(location, require) : require;
    return {
        module: {
            id: location.specPath,
            filename,
            dirname: dirname(filename),
            get loaded() { return record.state === ModuleRecordState.Evaluated; },
            require: moduleRequire,
            get exports() { return moduleExports; },
            set exports(value: unknown) {
                const currentRevision = ++revision;
                moduleExports = value;
                result.replace(value);
                result.export('default', value);
                const properties = value === null || value === undefined
                    ? undefined : Object(value) as Record<string, unknown>;
                const keys = properties ? Object.keys(properties) : [];
                if (revision !== currentRevision) return;
                const nextNames = new Set(keys);
                for (const key of publishedNames) {
                    if (nextNames.has(key)) continue;
                    result.export(key, undefined);
                    publishedNames.delete(key);
                }
                for (const key of keys) {
                    if (key === 'default') continue;
                    if (value === exportsObject) {
                        publishInitial(key);
                        if (revision !== currentRevision) return;
                        continue;
                    }
                    const property = properties![key];
                    if (revision !== currentRevision) return;
                    if (result.export(key, property)) publishedNames.add(key);
                }
            },
        },
        exports: exportsObject,
    };
}
