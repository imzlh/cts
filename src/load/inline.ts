import {
    SourceCacheMode,
    type SourceLoader,
    type SourceLocation,
    type SourceResolveOptions,
    type SourceSnapshot,
    type TransformInput,
} from './providers';
import { descriptorConflict, ModuleGraphError } from '../model/module';

const engine = import.meta.use('engine');
const crypto = import.meta.use('crypto');

type InlineSource = string | Uint8Array | ArrayBuffer;

interface InlineEntry {
    readonly source: string | Uint8Array;
    readonly descriptor: SourceSnapshot['descriptor'];
    registrations: number;
}

function copySource(source: InlineSource): string | Uint8Array {
    if (typeof source === 'string') return source;
    if (source instanceof Uint8Array) return source.slice();
    return new Uint8Array(source.slice(0));
}

function snapshot(entry: InlineEntry): SourceSnapshot {
    return {
        source: typeof entry.source === 'string' ? entry.source : entry.source.slice(),
        descriptor: entry.descriptor,
        cacheMode: SourceCacheMode.Runtime,
    };
}

export class InlineSourceLoader implements SourceLoader {
    private readonly entries = new Map<string, InlineEntry>();

    constructor(private readonly inner: SourceLoader) {}

    get cacheKey(): string | undefined { return this.inner.cacheKey; }

    register(location: SourceLocation, source: InlineSource): () => void {
        const bytes = typeof source === 'string'
            ? engine.encodeString(source)
            : source instanceof Uint8Array ? source : new Uint8Array(source);
        const entry: InlineEntry = {
            source: copySource(source),
            descriptor: Object.freeze({
                payloadKind: location.payloadKind,
                sourceDigest: crypto.hexEncode(crypto.sha256(bytes)),
                ...(location.lang === undefined ? {} : { lang: location.lang }),
            }),
            registrations: 1,
        };
        const unregister = (registered: InlineEntry): (() => void) => {
            let active = true;
            return () => {
                if (!active) return;
                active = false;
                if (--registered.registrations === 0 && this.entries.get(location.specPath) === registered) {
                    this.entries.delete(location.specPath);
                }
            };
        };
        const existing = this.entries.get(location.specPath);
        if (existing) {
            const conflict = descriptorConflict(existing.descriptor, entry.descriptor);
            if (conflict) {
                throw new ModuleGraphError(
                    'ERR_MODULE_IDENTITY_CONFLICT',
                    `Inline source '${location.specPath}' conflicts: ${conflict}`,
                );
            }
            existing.registrations++;
            return unregister(existing);
        }
        this.entries.set(location.specPath, entry);
        return unregister(entry);
    }

    resolve(specifier: string, parent: string, options?: SourceResolveOptions): SourceLocation {
        return this.inner.resolve(specifier, parent, options);
    }

    resolveAsync(specifier: string, parent: string, options?: SourceResolveOptions): Promise<SourceLocation> {
        return this.inner.resolveAsync(specifier, parent, options);
    }

    loadSync(location: SourceLocation): SourceSnapshot {
        const entry = this.entries.get(location.specPath);
        return entry ? snapshot(entry) : this.inner.loadSync(location);
    }

    async load(location: SourceLocation): Promise<SourceSnapshot> {
        const entry = this.entries.get(location.specPath);
        return entry ? snapshot(entry) : this.inner.load(location);
    }

    transform(input: TransformInput, location: SourceLocation): TransformInput {
        return this.inner.transform(input, location);
    }
}
