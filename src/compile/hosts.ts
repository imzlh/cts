import type { ModuleRecord, ModuleResultCapability } from '../graph/record';
import type { ModuleHostFacade, ModuleHostOptions, ModuleRequire, SourceLocation } from '../load/providers';
import { ModuleRecordState } from '../model/module';
import { dirname } from '../utils/path';

const engine = import.meta.use('engine');

export interface ModuleHosts {
    readonly module: ModuleHostFacade;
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
    let publishingInitial = true;

    const publishProperty = (key: string, descriptor: PropertyDescriptor | undefined, receiver: object): void => {
        if (descriptor?.enumerable !== true) {
            if (publishedNames.delete(key)) result.export(key, undefined);
            return;
        }
        const getter = descriptor.get;
        const published = getter === undefined
            ? result.export(key, descriptor.value)
            : result.exportGetter(key, () => Reflect.apply(getter, receiver, []));
        if (published) publishedNames.add(key);
    };
    const publishInitial = (key: string | symbol): void => {
        if (typeof key !== 'string' || key === 'default' || !publishingInitial) return;
        const currentRevision = revision;
        const publication = {};
        pendingPublications.set(key, publication);
        try {
            const descriptor = Reflect.getOwnPropertyDescriptor(initialExports, key);
            if (revision !== currentRevision || pendingPublications.get(key) !== publication) return;
            publishProperty(key, descriptor, exportsObject);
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
    result.initialize(exportsObject);
    result.export('default', exportsObject);

    function replace(value: unknown, getter?: () => unknown): void {
        const currentRevision = ++revision;
        publishingInitial = value === exportsObject;
        result.replace(value, getter);
        if (getter) {
            result.exportGetter('default', getter);
            for (const key of publishedNames) result.export(key, undefined);
            publishedNames.clear();
            return;
        }
        const namespace = engine.isModuleNamespaceObject(value);
        if (!namespace) result.export('default', value);
        const properties = value !== null && (typeof value === 'object' || typeof value === 'function')
            ? value as Record<string, unknown> : undefined;
        const keys = properties ? Object.keys(properties) : [];
        if (revision !== currentRevision) return;
        const descriptors = namespace ? keys.map(key => [key,
            engine.getModuleNamespaceExportDescriptor(properties!, key),
        ] as const) : undefined;
        if (namespace) result.export('default', value);
        const nextNames = new Set(keys);
        for (const key of publishedNames) {
            if (nextNames.has(key)) continue;
            result.export(key, undefined);
            publishedNames.delete(key);
        }
        if (descriptors) {
            for (const [key, descriptor] of descriptors) {
                if (key !== 'default') publishProperty(key, descriptor, properties!);
            }
            return;
        }
        for (const key of keys) {
            if (key === 'default') continue;
            if (value === exportsObject) {
                publishInitial(key);
            } else {
                const descriptor = Reflect.getOwnPropertyDescriptor(properties!, key);
                if (revision !== currentRevision) return;
                publishProperty(key, descriptor, properties!);
            }
            if (revision !== currentRevision) return;
        }
    }

    const require = Object.assign(rawRequire, { resolve });
    const module: ModuleHostFacade = new Proxy<ModuleHostFacade>({
        id: options?.moduleId?.(location) ?? location.specPath,
        filename,
        dirname: dirname(filename),
        get loaded() { return record.state === ModuleRecordState.Evaluated; },
        require,
        exports: exportsObject,
    }, {
        defineProperty: (target, key, descriptor) => {
            if (!Reflect.defineProperty(target, key, descriptor)) return false;
            if (key !== 'exports') return true;
            if ('value' in descriptor) {
                replace(descriptor.value);
            } else if ('get' in descriptor || 'set' in descriptor) {
                const getter = Reflect.getOwnPropertyDescriptor(target, key)!.get;
                replace(undefined, getter && (() => Reflect.apply(getter, module, [])));
            } else if ('writable' in descriptor && target.exports === undefined) {
                replace(undefined);
            }
            return true;
        },
        deleteProperty: (target, key) => {
            if (!Reflect.deleteProperty(target, key)) return false;
            if (key === 'exports') replace(undefined);
            return true;
        },
    });
    module.require = options?.createRequire ? options.createRequire(location, require, module) : require;
    return {
        module,
        exports: exportsObject,
    };
}
