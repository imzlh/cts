export interface ModuleResolveContext {
    parentURL?: string;
    conditions?: string[];
    importAttributes?: Record<string, unknown>;
}

export interface ModuleResolveResult {
    url: string;
    format?: string | null;
    shortCircuit?: boolean;
}

export interface ModuleLoadContext {
    format?: string | null;
    conditions?: string[];
    importAttributes?: Record<string, unknown>;
}

export interface ModuleLoadResult {
    format?: string | null;
    source?: string | Uint8Array | ArrayBuffer | null;
    shortCircuit?: boolean;
}

type ModuleHook<Context, Result> = (
    specifier: string,
    context: Context,
    next: (specifier: string, context?: Context) => Result,
) => Result;

export type ModuleResolveHook = ModuleHook<ModuleResolveContext, ModuleResolveResult>;
export type ModuleLoadHook = ModuleHook<ModuleLoadContext, ModuleLoadResult>;

export interface SynchronousModuleHooks {
    resolve?: ModuleResolveHook;
    load?: ModuleLoadHook;
}

const registrations: SynchronousModuleHooks[] = [];

/** Process-wide synchronous hooks installed through node:module.registerHooks(). */
export function registerModuleHooks(hooks: SynchronousModuleHooks): { deregister(): void } {
    const registration: SynchronousModuleHooks = {
        resolve: typeof hooks?.resolve === 'function' ? hooks.resolve : undefined,
        load: typeof hooks?.load === 'function' ? hooks.load : undefined,
    };
    registrations.push(registration);

    return {
        deregister(): void {
            const index = registrations.indexOf(registration);
            if (index !== -1) registrations.splice(index, 1);
        },
    };
}

export function hasModuleResolveHooks(): boolean {
    return registrations.some((registration) => registration.resolve !== undefined);
}

export function hasModuleLoadHooks(): boolean {
    return registrations.some((registration) => registration.load !== undefined);
}

/** Snapshot the chain before invoking hooks; newest registration runs first. */
function runModuleHooks<Context, Result extends { shortCircuit?: boolean }>(
    select: (registration: SynchronousModuleHooks) => ModuleHook<Context, Result> | undefined,
    operation: 'resolve' | 'load',
    specifier: string,
    context: Context,
    terminal: (specifier: string, context: Context) => Result,
): Result {
    // No hooks installed (the common CLI run) — skip building the chain.
    if (registrations.length === 0) return terminal(specifier, context);

    let next: (specifier: string, context?: Context) => Result =
        (nextSpecifier, nextContext) => terminal(nextSpecifier, nextContext ?? context);

    for (const registration of registrations) {
        const hook = select(registration);
        if (!hook) continue;
        const downstream = next;
        next = (nextSpecifier, nextContext) => {
            const current = nextContext ?? context;
            let continued = false;
            const result = hook(nextSpecifier, current, (specifier, context) => {
                continued = true;
                return downstream(specifier, context ?? current);
            });
            if (!continued && result?.shortCircuit !== true) {
                throw Object.assign(
                    new TypeError(`Module ${operation} hook must call next() or return shortCircuit: true`),
                    { code: 'ERR_INVALID_RETURN_PROPERTY_VALUE' },
                );
            }
            return result;
        };
    }
    return next(specifier, context);
}

export function runModuleResolveHooks(
    specifier: string,
    context: ModuleResolveContext,
    terminal: (specifier: string, context: ModuleResolveContext) => ModuleResolveResult,
): ModuleResolveResult {
    return runModuleHooks((registration) => registration.resolve, 'resolve', specifier, context, terminal);
}

export function runModuleLoadHooks(
    url: string,
    context: ModuleLoadContext,
    terminal: (url: string, context: ModuleLoadContext) => ModuleLoadResult,
): ModuleLoadResult {
    return runModuleHooks((registration) => registration.load, 'load', url, context, terminal);
}
