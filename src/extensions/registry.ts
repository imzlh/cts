import { ModuleOperation } from '../types';
import { SourceCacheMode, type SourceLocation, type SourceProvider, type SourceRequest, type SourceSnapshot, type TransformHook, type TransformInput } from '../load/providers';

export enum ExtensionErrorCode {
    Closed = 1,
    InvalidScheme = 2,
    ReservedScheme = 3,
    DuplicateScheme = 4,
    IdentityMismatch = 5,
    InvalidSource = 6,
    AsyncHookInSyncLoad = 7,
}

export class ExtensionError extends Error {
    constructor(readonly code: ExtensionErrorCode, message: string) {
        super(message);
        this.name = 'ExtensionError';
    }
}

export interface LoaderExtension extends SourceProvider {
    readonly resolveAsync?: (request: SourceRequest) => Promise<SourceLocation | null>;
}

export interface Disposable {
    dispose(): void;
}

const RESERVED_SCHEMES = new Set([
    'file', 'http', 'https', 'npm', 'jsr', 'node', 'data', 'blob', 'pack', 'ctsview', 'bun',
]);
const PACK_SCHEMES = new Set(['pack', 'ctsview']);

function schemeOf(specifier: string): string | null {
    const colon = specifier.indexOf(':');
    if (/^[A-Za-z]:[/\\]/.test(specifier)) return null;
    if (colon < 1 || !/^[A-Za-z][A-Za-z0-9+.-]*$/.test(specifier.slice(0, colon))) return null;
    return specifier.slice(0, colon).toLowerCase();
}

function extensionScheme(request: SourceRequest, protocols: Map<string, LoaderExtension>): string | null {
    const scheme = schemeOf(request.specifier);
    if (scheme !== null) return scheme;
    const parentScheme = schemeOf(request.parent);
    if (parentScheme === null || !protocols.has(parentScheme)) return null;
    return parentScheme;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
    return value !== null && (typeof value === 'object' || typeof value === 'function') &&
        typeof Reflect.get(value, 'then') === 'function';
}

function freezeLocation(scheme: string, location: SourceLocation): SourceLocation {
    if (schemeOf(location.specPath) !== scheme ||
        !Number.isInteger(location.payloadKind) || location.payloadKind < 0 || location.payloadKind > 4) {
        throw new ExtensionError(ExtensionErrorCode.IdentityMismatch,
            `Protocol "${scheme}:" returned an invalid module identity`);
    }
    return Object.freeze({
        specPath: location.specPath,
        payloadKind: location.payloadKind,
        ...(location.url === undefined ? {} : { url: location.url }),
        ...(location.localPath === undefined ? {} : { localPath: location.localPath }),
        ...(location.lang === undefined ? {} : { lang: location.lang }),
    });
}

function freezeSnapshot(location: SourceLocation, snapshot: SourceSnapshot): SourceSnapshot {
    if (snapshot === null || typeof snapshot !== 'object' ||
        !(typeof snapshot.source === 'string' || snapshot.source instanceof Uint8Array || snapshot.source instanceof ArrayBuffer) ||
        snapshot.descriptor === null || typeof snapshot.descriptor !== 'object' ||
        snapshot.descriptor.payloadKind !== location.payloadKind ||
        typeof snapshot.descriptor.sourceDigest !== 'string' || snapshot.descriptor.sourceDigest.length === 0) {
        throw new ExtensionError(ExtensionErrorCode.InvalidSource, 'Source provider returned an empty digest');
    }
    if (snapshot.cacheMode !== SourceCacheMode.None && snapshot.cacheMode !== SourceCacheMode.Runtime &&
        snapshot.cacheMode !== SourceCacheMode.Persistent) {
        throw new ExtensionError(ExtensionErrorCode.InvalidSource, 'Source provider returned an invalid cache mode');
    }
    return Object.freeze({
        source: snapshot.source,
        descriptor: Object.freeze({ ...snapshot.descriptor }),
        cacheMode: snapshot.cacheMode,
    });
}

function remove<T>(items: T[], item: T): void {
    const index = items.indexOf(item);
    if (index !== -1) items.splice(index, 1);
}

/** Runtime-scoped protocol and transform registrations. */
export class LoaderExtensions {
    private readonly protocols = new Map<string, LoaderExtension>();
    private readonly transforms: { readonly hook: TransformHook }[] = [];
    private readonly conditions = new Set<string>();
    private epoch = 0;
    private closed = false;

    /** Process-local cache epoch. It is never serialized into a lock or pack. */
    get cacheEpoch(): number { return this.epoch; }

    get activeConditions(): readonly string[] {
        return Object.freeze([...this.conditions].sort());
    }

    registerProtocol(schemeInput: string, extension: LoaderExtension): Disposable {
        this.assertOpen();
        const scheme = schemeInput.toLowerCase();
        if (!/^[a-z][a-z0-9+.-]*$/.test(scheme)) {
            throw new ExtensionError(ExtensionErrorCode.InvalidScheme, `Invalid protocol scheme "${schemeInput}"`);
        }
        if (RESERVED_SCHEMES.has(scheme)) {
            throw new ExtensionError(ExtensionErrorCode.ReservedScheme, `Protocol "${scheme}:" is reserved`);
        }
        if (this.protocols.has(scheme)) {
            throw new ExtensionError(ExtensionErrorCode.DuplicateScheme, `Protocol "${scheme}:" is already registered`);
        }
        const value: LoaderExtension = Object.freeze({
            ...(extension.resolve === undefined ? {} : { resolve: extension.resolve }),
            ...(extension.resolveAsync === undefined ? {} : { resolveAsync: extension.resolveAsync }),
            ...(extension.load === undefined ? {} : { load: extension.load }),
            ...(extension.loadAsync === undefined ? {} : { loadAsync: extension.loadAsync }),
        });
        if (!value.resolve && !value.resolveAsync) {
            throw new TypeError(`Protocol "${scheme}:" must provide a resolver`);
        }
        this.protocols.set(scheme, value);
        this.epoch++;
        return this.disposable(() => {
            if (this.protocols.get(scheme) === value) this.protocols.delete(scheme);
        });
    }

    registerTransformer(hook: TransformHook): Disposable {
        this.assertOpen();
        const registration = { hook };
        this.transforms.unshift(registration);
        this.epoch++;
        return this.disposable(() => remove(this.transforms, registration));
    }

    registerCondition(condition: string): Disposable {
        this.assertOpen();
        if (!/^[A-Za-z0-9._-]+$/.test(condition)) throw new TypeError(`Invalid condition "${condition}"`);
        if (this.conditions.has(condition)) throw new TypeError(`Condition "${condition}" is already registered`);
        this.conditions.add(condition);
        this.epoch++;
        return this.disposable(() => this.conditions.delete(condition));
    }

    resolve(request: SourceRequest, fallback: (request: SourceRequest) => SourceLocation): SourceLocation {
        this.assertOpen();
        const scheme = extensionScheme(request, this.protocols);
        if (!scheme || RESERVED_SCHEMES.has(scheme) || PACK_SCHEMES.has(schemeOf(request.parent) ?? '')) {
            return fallback(request);
        }
        const extension = this.protocols.get(scheme);
        if (extension?.resolveAsync && !extension.resolve) {
            throw new ExtensionError(ExtensionErrorCode.AsyncHookInSyncLoad,
                `Protocol "${scheme}:" only supports asynchronous resolution`);
        }
        const location = extension?.resolve?.(request);
        if (isThenable(location)) {
            throw new ExtensionError(ExtensionErrorCode.AsyncHookInSyncLoad,
                `Protocol "${scheme}:" returned a Promise from synchronous resolution`);
        }
        return location === null || location === undefined
            ? fallback(request)
            : freezeLocation(scheme, location);
    }

    async resolveAsync(request: SourceRequest, fallback: (request: SourceRequest) => SourceLocation | Promise<SourceLocation>): Promise<SourceLocation> {
        this.assertOpen();
        const scheme = extensionScheme(request, this.protocols);
        if (!scheme || RESERVED_SCHEMES.has(scheme) || PACK_SCHEMES.has(schemeOf(request.parent) ?? '')) {
            return await fallback(request);
        }
        const extension = this.protocols.get(scheme);
        const location = extension?.resolveAsync
            ? await extension.resolveAsync(request)
            : extension?.resolve
                ? extension.resolve(request)
                : await fallback(request);
        return location === null || location === undefined
            ? await fallback(request)
            : freezeLocation(scheme, location);
    }

    loadSync(location: SourceLocation, fallback: () => SourceSnapshot): SourceSnapshot {
        this.assertOpen();
        const scheme = schemeOf(location.specPath);
        if (!scheme || RESERVED_SCHEMES.has(scheme)) return freezeSnapshot(location, fallback());
        const extension = this.protocols.get(scheme);
        if (extension?.loadAsync && !extension.load) {
            throw new ExtensionError(ExtensionErrorCode.AsyncHookInSyncLoad,
                `Protocol "${scheme}:" only supports asynchronous loading`);
        }
        const load = extension?.load;
        if (!load) return freezeSnapshot(location, fallback());
        const snapshot = load(location);
        if (isThenable(snapshot)) {
            throw new ExtensionError(ExtensionErrorCode.AsyncHookInSyncLoad,
                `Protocol "${scheme}:" returned a Promise from synchronous loading`);
        }
        return freezeSnapshot(location, snapshot);
    }

    async load(location: SourceLocation, fallback: () => SourceSnapshot | Promise<SourceSnapshot>): Promise<SourceSnapshot> {
        this.assertOpen();
        const scheme = schemeOf(location.specPath);
        if (!scheme || RESERVED_SCHEMES.has(scheme)) return freezeSnapshot(location, await fallback());
        const extension = this.protocols.get(scheme);
        const snapshot = extension?.loadAsync
            ? await extension.loadAsync(location)
            : extension?.load
                ? extension.load(location)
                : await fallback();
        return freezeSnapshot(location, snapshot);
    }

    transform(input: TransformInput, location: SourceLocation, fallback: (input: TransformInput) => TransformInput): TransformInput {
        this.assertOpen();
        const scheme = schemeOf(location.specPath);
        if (scheme !== null && PACK_SCHEMES.has(scheme)) return fallback(input);
        const transforms = [...this.transforms];
        let index = transforms.length - 1;
        const dispatch = (current: TransformInput): TransformInput => {
            if (index < 0) return fallback(current);
            const { hook } = transforms[index--]!;
            return hook(current, location, next => dispatch(next ?? current));
        };
        return dispatch(input);
    }

    dispose(): void {
        if (this.closed) return;
        this.closed = true;
        this.protocols.clear();
        this.transforms.length = 0;
        this.conditions.clear();
        this.epoch++;
    }

    private disposable(removeRegistration: () => void): Disposable {
        let active = true;
        return { dispose: () => {
            if (!active) return;
            active = false;
            if (this.closed) return;
            removeRegistration();
            this.epoch++;
        } };
    }

    private assertOpen(): void {
        if (this.closed) throw new ExtensionError(ExtensionErrorCode.Closed, 'Loader extension registry is disposed');
    }
}

export function sourceRequest(
    specifier: string,
    parent: string,
    operation: ModuleOperation,
    attributes: Readonly<Record<string, string>> = {},
    conditions: readonly string[] = [],
    occurrence?: number,
): SourceRequest {
    return Object.freeze({
        specifier,
        parent,
        operation,
        ...(occurrence === undefined ? {} : { occurrence }),
        attributes: Object.freeze({ ...attributes }),
        conditions: Object.freeze([...conditions]),
    });
}
