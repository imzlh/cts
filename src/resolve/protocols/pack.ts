import { ModuleOperation, type ModuleInfo } from '../../types';
import type { ProtocolHandler } from './base';
import type { Flow } from '../../flow';
import { findPackEdge, payloadFileKind, type PackEdge, type PackEdgeQuery, type PackModuleEntry, type ValidatedPackManifest } from '../../pack/format';
import { err, ErrorKind } from '../../errors';

interface RequestProfile {
    readonly attributes: Readonly<Record<string, string>>;
    readonly conditions: readonly string[];
    readonly policyVersion: number;
}

type RequestProfileFor = (attr?: Record<string, unknown>) => RequestProfile;

function operationFor(attr?: Record<string, unknown>): ModuleOperation {
    switch (attr?.operation) {
        case ModuleOperation.DynamicImport: return ModuleOperation.DynamicImport;
        case ModuleOperation.Require: return ModuleOperation.Require;
        default: return ModuleOperation.StaticImport;
    }
}

// Manifest-only resolution for an installed v5 PackSession. No miss may escape
// into host resolution, and only a recorded typed edge can select another module.
export class PackHandler implements ProtocolHandler {
    readonly protocols = ['pack', 'ctsview'];

    constructor(
        private readonly manifest: ValidatedPackManifest,
        private readonly profileForRequest: RequestProfileFor = () => ({
            attributes: Object.freeze({}),
            conditions: Object.freeze(['default', 'import', 'module-sync', 'node', 'node-addons']),
            policyVersion: 1,
        }),
    ) {}

    *resolve(spec: string, parent: string, attr?: Record<string, unknown>): Flow<ModuleInfo> {
        if (!parent.startsWith('pack:')) {
            const direct = this.ownModule(spec);
            if (direct) return this.toInfo(spec, direct);
            const view = this.viewInfo(spec);
            if (view) return view;
            throw this.missing(spec, parent);
        }

        const target = this.resolveEdge(spec, parent, attr).target;
        const entry = this.ownModule(target);
        if (entry) return this.toInfo(target, entry);
        if (target.startsWith('node:') || target === 'bun' || target.startsWith('bun:')) {
            throw err(ErrorKind.ModuleNotFound,
                `Cannot resolve "${spec}" from "${parent}" inside this .jspack: target "${target}" ` +
                `must be dispatched by the runtime's builtin handler.`);
        }
        throw this.missing(spec, parent);
    }

    /** Select an edge without resolving its target; the resolver dispatches builtin targets. */
    resolveEdge(spec: string, parent: string, attr?: Record<string, unknown>): Readonly<PackEdge> {
        const profile = this.profileForRequest(attr);
        const query: PackEdgeQuery = {
            specifier: spec,
            operation: operationFor(attr),
            attributes: profile.attributes,
            conditions: profile.conditions,
            policyVersion: profile.policyVersion,
        };
        const occurrence = attr?.occurrence;
        const hasOccurrence = typeof occurrence === 'number' && Number.isSafeInteger(occurrence) && occurrence >= 0;
        const edge = findPackEdge(
            this.manifest,
            parent,
            query,
            hasOccurrence ? occurrence : undefined
        );
        if (!edge) throw this.missing(spec, parent);
        return edge;
    }

    localPath(specPath: string): string {
        const info = this.getModuleInfo(specPath);
        if (info) return info.localPath;
        throw err(ErrorKind.ModuleNotFound, `Pack manifest is missing module "${specPath}"`);
    }

    /** Recover full ModuleInfo for load/init hooks. */
    getModuleInfo(specPath: string): ModuleInfo | null {
        const direct = this.ownModule(specPath);
        if (direct) return this.toInfo(specPath, direct);
        return this.viewInfo(specPath);
    }

    private toInfo(specPath: string, entry: PackModuleEntry): ModuleInfo {
        return {
            specPath,
            localPath: specPath,
            fileKind: payloadFileKind(entry.payloadKind),
            lang: entry.lang,
        };
    }

    private viewInfo(specPath: string): ModuleInfo | null {
        if (!specPath.startsWith('ctsview:')) return null;
        const slash = specPath.indexOf('/', 'ctsview:'.length);
        if (slash === -1) return null;
        const fileKind = specPath.slice('ctsview:'.length, slash);
        let base: string;
        try {
            base = decodeURIComponent(specPath.slice(slash + 1));
        } catch {
            return null;
        }
        const entry = this.ownModule(base);
        if (!entry) return null;
        if (fileKind !== 'text' && fileKind !== 'binary' && fileKind !== 'json') return null;
        return {
            specPath,
            localPath: base,
            fileKind,
            moduleId: specPath,
        };
    }

    private ownModule(specPath: string): PackModuleEntry | undefined {
        return Object.prototype.hasOwnProperty.call(this.manifest.modules, specPath)
            ? this.manifest.modules[specPath]
            : undefined;
    }

    private missing(spec: string, parent: string): Error {
        return err(ErrorKind.ModuleNotFound,
            `Cannot resolve "${spec}" from "${parent}" inside this .jspack — no matching typed edge was recorded.`);
    }
}
