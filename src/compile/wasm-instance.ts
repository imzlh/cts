import { errMsg, log } from '../utils';
import { ErrorKind } from '../errors';

const wasm = import.meta.use('wasm');
const evbus = import.meta.use('evbus');

export type WasmImportExports = Record<string, unknown>;
type WasmImportFunction = (...args: CModuleWASM.WasmFunctionArgument[]) =>
    CModuleWASM.WasmFunctionResult | void;
type WasmFunctionExport = (...args: CModuleWASM.WasmFunctionArgument[]) => CModuleWASM.WasmFunctionResult;
type ExternKind = CModuleWASM.ModuleExportDescriptor['kind'];
type NativeExternBinding = {
    kind: ExternKind;
    instance: CModuleWASM.Instance;
    index: number;
};
type StandaloneTableBinding = {
    kind: 'table';
    read(): Pick<CModuleWASM.TableImportDescriptor, 'element' | 'initial' | 'maximum' | 'values'>;
    bind(instance: CModuleWASM.Instance, index: number): void;
};
type NativeBindings = {
    externs: WeakMap<object, NativeExternBinding | StandaloneTableBinding>;
    functions: WeakMap<CModuleWASM.Instance, Map<number, WasmFunctionExport>>;
};
type PendingTableBinding = {
    index: number;
    bind(instance: CModuleWASM.Instance, index: number): void;
};

// Error classes — V8/Deno WebAssembly API compatibility

export class CompileError extends Error {
    constructor(message: string) { super(message); this.name = 'CompileError'; }
}
export class LinkError extends Error {
    constructor(message: string, kind: ErrorKind = ErrorKind.ModuleNotFound) {
        super(message); this.name = 'LinkError'; this.kind = kind;
    }
}
export class RuntimeError extends Error {
    constructor(message: string) { super(message); this.name = 'RuntimeError'; }
}

// Built-in "env" module + WASI module names

const ENV_MODULE: Record<string, (...args: number[]) => number> = {
    floor: Math.floor, ceil: Math.ceil, trunc: Math.trunc, round: Math.round,
    abs: Math.abs, sqrt: Math.sqrt, fmod: (a: number, b: number) => a % b,
    pow: Math.pow, exp: Math.exp, log: Math.log,
    sin: Math.sin, cos: Math.cos, tan: Math.tan,
    min_f32: (a: number, b: number) => Math.fround(Math.min(a, b)),
    max_f32: (a: number, b: number) => Math.fround(Math.max(a, b)),
    memory: () => 0,
    now: Date.now,
    emscripten_get_now: () => globalThis.performance?.now?.() ?? Date.now(),
};

// WASI module names — handled by Module.configureWasi(), skip manual resolution
const WASI_MODULES = new Set(['wasi_unstable', 'wasi_snapshot_preview1']);

// Heuristic match for "the env module": env, ./env.js, env.js
const RE_ENV_MODULE = /^(?:\.\/)?env(?:\.js)?$/;

export interface WasmImportSource {
    require(spec: string, parentPath: string): WasmImportExports | null;
}

// Look up a named export, falling back to exports.default[name].
function getExport(exports: WasmImportExports, name: string): unknown {
    if (name in exports) return exports[name];
    const def = exports.default;
    if (def && typeof def === 'object' && name in def) return Reflect.get(def, name);
    return undefined;
}

function getNativeBindings(): NativeBindings {
    let bindings = evbus.get<NativeBindings>('cno.wasm', 'nativeBindings');
    if (!bindings) {
        bindings = { externs: new WeakMap(), functions: new WeakMap() };
        evbus.set('cno.wasm', 'nativeBindings', bindings);
    }
    return bindings;
}

function nativeExternBacking(value: unknown, kind: ExternKind): NativeExternBinding | StandaloneTableBinding | undefined {
    const binding = value !== null && (typeof value === 'object' || typeof value === 'function')
        ? getNativeBindings().externs.get(value)
        : undefined;
    if (binding && binding.kind !== kind) throw new LinkError('WebAssembly extern kind mismatch');
    return binding;
}

function registerNativeExport(target: object, kind: ExternKind, instance: CModuleWASM.Instance, index: number): void {
    getNativeBindings().externs.set(target, { kind, instance, index });
}

function wrapNativeFunction(instance: CModuleWASM.Instance, index: number): WasmFunctionExport {
    const bindings = getNativeBindings();
    let cache = bindings.functions.get(instance);
    if (!cache) {
        cache = new Map();
        bindings.functions.set(instance, cache);
    }
    let wrapper = cache.get(index);
    if (!wrapper) {
        wrapper = (...args) => mapWasmError(() => instance.callByIndex(index, ...args));
        registerNativeExport(wrapper, 'function', instance, index);
        cache.set(index, wrapper);
    }
    return wrapper;
}

function resolveImportValue(
    imp: CModuleWASM.ModuleImportDescriptor,
    parentPath: string,
    importSource: WasmImportSource,
): unknown {
    try {
        const exports = importSource.require(imp.module, parentPath);
        return exports ? getExport(exports, imp.name) : undefined;
    } catch (error) {
        log.debug('wasm', () => `import resolve "${imp.module}" failed: ${errMsg(error)}`);
        return undefined;
    }
}

/* Native wasm errors carry a `wasmError` tag; map them onto the facade error
 * classes so consumers can catch WebAssembly.CompileError/LinkError/etc. */
function toWasmFacadeError(e: unknown): unknown {
    if (e instanceof Error) {
        const tag = Reflect.get(e, 'wasmError');
        if (tag === 'CompileError') return new CompileError(e.message);
        if (tag === 'LinkError') return new LinkError(e.message, ErrorKind.ModuleNotFound);
        if (tag === 'RuntimeError') return new RuntimeError(e.message);
    }
    return e;
}

function mapWasmError<T>(fn: () => T): T {
    try {
        return fn();
    } catch (e) {
        throw toWasmFacadeError(e);
    }
}

function resolveFunctionImport(
    imp: CModuleWASM.ModuleImportDescriptor,
    parentPath: string,
    importSource: WasmImportSource,
): CModuleWASM.ImportFunctionDescriptor | null {
    const { module: modName, name: fnName } = imp;

    const fn = resolveImportValue(imp, parentPath, importSource);
    const backing = nativeExternBacking(fn, 'function');
    if (backing && 'instance' in backing) {
        const { instance, index } = backing;
        log.debug('wasm', () =>
            `function import "${modName}::${fnName}" resolved (live provider, sourceIndex=${index})`);
        return {
            module: modName,
            name: fnName,
            func: (...args) => instance.callByIndex(index, ...args),
            provider: instance,
            sourceIndex: index,
            owner: fn,
        };
    }
    if (typeof fn === 'function') {
        log.debug('wasm', () =>
            `function import "${modName}::${fnName}" resolved (JavaScript trampoline)`);
        return { module: modName, name: fnName, func: fn as WasmImportFunction };
    }
    if (fn !== undefined) return { module: modName, name: fnName, func: () => fn as CModuleWASM.WasmFunctionArgument };

    if (RE_ENV_MODULE.test(modName)) {
        const fn = ENV_MODULE[fnName];
        if (fn) return { module: modName, name: fnName, func: (...args) => fn(...args.map(Number)) };
    }

    return null;
}

function resolveTableImport(
    imp: CModuleWASM.ModuleImportDescriptor,
    parentPath: string,
    importSource: WasmImportSource,
    standaloneImports: WeakMap<object, number>,
    pendingBindings: PendingTableBinding[],
): CModuleWASM.TableImportDescriptor | null {
    const { module: modName, name: fieldName } = imp;
    const table = resolveImportValue(imp, parentPath, importSource);
    const backing = nativeExternBacking(table, 'table');
    if (!backing) return null;
    if ('instance' in backing) {
        const info = backing.instance.tableInfoAt(backing.index);
        return {
            module: modName,
            name: fieldName,
            element: info.element === 'unknown' ? 'funcref' : info.element,
            initial: info.cur_size,
            maximum: info.max_size,
            provider: backing.instance,
            sourceIndex: backing.index,
            owner: table,
        };
    }
    const owner = table as object;
    const firstIndex = standaloneImports.get(owner);
    if (firstIndex === undefined) {
        standaloneImports.set(owner, imp.externIndex);
        pendingBindings.push({ index: imp.externIndex, bind: backing.bind });
    }
    return {
        module: modName,
        name: fieldName,
        ...backing.read(),
        owner,
        ...(firstIndex === undefined ? {} : { sourceImportIndex: firstIndex }),
    };
}

function resolveMemoryImport(
    imp: CModuleWASM.ModuleImportDescriptor,
    parentPath: string,
    importSource: WasmImportSource,
): CModuleWASM.MemoryImportDescriptor | null {
    const { module: modName, name: fieldName } = imp;
    const memory = resolveImportValue(imp, parentPath, importSource);
    const backing = nativeExternBacking(memory, 'memory');
    if (!backing || !('instance' in backing)) return null;
    const info = backing.instance.memoryInfoAt(backing.index);
    return {
        module: modName,
        name: fieldName,
        initial: info.currentPages,
        maximum: info.maximumPages,
        provider: backing.instance,
        sourceIndex: backing.index,
        owner: memory,
    };
}

function resolveGlobalImport(
    imp: CModuleWASM.ModuleImportDescriptor,
    parentPath: string,
    importSource: WasmImportSource,
): CModuleWASM.GlobalImportDescriptor | null {
    const { module: modName, name: fieldName } = imp;
    const global = resolveImportValue(imp, parentPath, importSource);
    const backing = nativeExternBacking(global, 'global');
    if (!backing || !('instance' in backing)) return null;
    const info = backing.instance.globalInfoAt(backing.index);
    const type = info.type;
    const value = backing.instance.getGlobalAt(backing.index);
    if ((type !== 'i32' && type !== 'i64' && type !== 'f32' && type !== 'f64')
        || (typeof value !== 'number' && typeof value !== 'bigint')) {
        throw new LinkError(`Unsupported WebAssembly.Global import type '${type}'`);
    }
    return {
        module: modName,
        name: fieldName,
        value,
        type,
        mutable: info.mutable,
        provider: backing.instance,
        sourceIndex: backing.index,
        owner: global,
    };
}

export interface WasmInstanceResult {
    readonly exports: Record<string, unknown>;
    readonly wrappedInstance: {
        callFunction(name: string, ...args: CModuleWASM.WasmValue[]): CModuleWASM.WasmFunctionResult;
        exports: Record<string, unknown>;
    };
    readonly instance: CModuleWASM.Instance;
}

export function loadWasmSource(source: Uint8Array | ArrayBuffer): CModuleWASM.Module {
    if (!wasm) throw new CompileError('WASM support not available in this build');
    return mapWasmError(() => wasm.load(source));
}

export function instantiateWasmModule(
    wmod: CModuleWASM.Module,
    specPath: string,
    importSource: WasmImportSource,
    displayPath = specPath,
): WasmInstanceResult {
    const imports = wmod.imports();
    const standaloneImports = new WeakMap<object, number>();
    const pendingBindings: PendingTableBinding[] = [];
    if (imports.length > 0) {
        const funcDescs: CModuleWASM.ImportFunctionDescriptor[] = [];
        const globalDescs: CModuleWASM.GlobalImportDescriptor[] = [];
        const tableDescs: CModuleWASM.TableImportDescriptor[] = [];
        const memoryDescs: CModuleWASM.MemoryImportDescriptor[] = [];

        for (const imp of imports) {
            if (WASI_MODULES.has(imp.module)) continue;

            if (imp.kind === 'function') {
                const resolved = resolveFunctionImport(imp, specPath, importSource);
                if (resolved) {
                    funcDescs.push(resolved);
                } else {
                    throw new LinkError(
                        `Unresolved import: ${imp.module}::${imp.name} (function) in ${displayPath}`);
                }
            } else if (imp.kind === 'global') {
                const resolved = resolveGlobalImport(imp, specPath, importSource);
                if (resolved) {
                    globalDescs.push(resolved);
                } else {
                    throw new LinkError(
                        `Unresolved import: ${imp.module}::${imp.name} (global) in ${displayPath}`);
                }
            } else if (imp.kind === 'table') {
                const resolved = resolveTableImport(imp, specPath, importSource, standaloneImports, pendingBindings);
                if (resolved) {
                    tableDescs.push(resolved);
                } else {
                    throw new LinkError(
                        `Unresolved import: ${imp.module}::${imp.name} (table) in ${displayPath}`);
                }
            } else if (imp.kind === 'memory') {
                const resolved = resolveMemoryImport(imp, specPath, importSource);
                if (resolved) {
                    memoryDescs.push(resolved);
                } else {
                    throw new LinkError(
                        `Unresolved import: ${imp.module}::${imp.name} (memory) in ${displayPath}`);
                }
            }
        }

        if (funcDescs.length)  mapWasmError(() => wmod.resolveFunctions(funcDescs));
        if (globalDescs.length) mapWasmError(() => wmod.resolveGlobals(globalDescs));
        if (tableDescs.length)  mapWasmError(() => wmod.resolveTables(tableDescs));
        if (memoryDescs.length) mapWasmError(() => wmod.resolveMemories(memoryDescs));
    }

    mapWasmError(() => wmod.configureWasi({ args: [] }));
    const inst = mapWasmError(() => wmod.instantiate(pendingBindings.length > 0 ? {
        beforeInitialize: instance => {
            for (const binding of pendingBindings) binding.bind(instance, binding.index);
        },
    } : undefined));

    const exp = wmod.exports();
    const ns = Object.create(null) as Record<string, unknown>;
    const exportCache = new Map<string, unknown>();

    for (const e of exp) {
        const key = `${e.kind}:${e.externIndex}`;
        const imported = inst.importedExtern(e.kind, e.externIndex);
        if (imported !== undefined) {
            ns[e.name] = imported;
            exportCache.set(key, imported);
            continue;
        }
        if (exportCache.has(key)) {
            ns[e.name] = exportCache.get(key);
            continue;
        }
        switch (e.kind) {
            case 'function': {
                ns[e.name] = wrapNativeFunction(inst, e.externIndex);
                break;
            }
            case 'memory': {
                const mem = {
                    get buffer(): ArrayBuffer { return inst.memoryBufferAt(e.externIndex); },
                    grow(delta: number): number { return inst.growMemoryAt(e.externIndex, delta); },
                    get type(): { minimum: number; maximum?: number } {
                        const info = inst.memoryInfoAt(e.externIndex);
                        return { minimum: info.currentPages, maximum: info.maximumPages };
                    },
                };
                Object.defineProperty(mem, Symbol.toStringTag, { value: 'WebAssembly.Memory' });
                registerNativeExport(mem, 'memory', inst, e.externIndex);
                ns[e.name] = mem;
                break;
            }
            case 'table': {
                const tableInfo = inst.tableInfoAt(e.externIndex);
                const isFuncref = tableInfo.element === 'funcref' || tableInfo.element === 'unknown';
                const tbl = {
                    get length(): number { return inst.tableSizeAt(e.externIndex); },
                    get type(): { element: 'funcref' | 'externref'; minimum: number; maximum?: number } {
                        const info = inst.tableInfoAt(e.externIndex);
                        const element = info.element === 'unknown'
                            ? 'funcref' as const
                            : info.element as 'funcref' | 'externref';
                        return {
                            element,
                            minimum: info.cur_size,
                            maximum: info.max_size,
                        };
                    },
                    get(i: number): CModuleWASM.WasmTableValue {
                        const raw = inst.tableGetAt(e.externIndex, i);
                        if (isFuncref && raw !== null) {
                            const ref = raw as CModuleWASM.WasmFuncref;
                            return wrapNativeFunction(ref.owner, ref.index) as CModuleWASM.WasmTableValue;
                        }
                        return raw;
                    },
                    set(i: number, v: CModuleWASM.WasmTableValue): void {
                        if (isFuncref && v !== null) {
                            const target = typeof v === 'function' ? nativeExternBacking(v, 'function') : undefined;
                            if (!target || !('instance' in target) || target.instance !== inst) {
                                throw new TypeError('Argument 1 must be null or a WebAssembly function');
                            }
                            inst.tableSetAt(e.externIndex, i, target.index);
                            return;
                        }
                        inst.tableSetAt(e.externIndex, i, v);
                    },
                    grow(d: number): number { return inst.tableGrowAt(e.externIndex, d); },
                };
                Object.defineProperty(tbl, Symbol.toStringTag, { value: 'WebAssembly.Table' });
                registerNativeExport(tbl, 'table', inst, e.externIndex);
                ns[e.name] = tbl;
                break;
            }
            case 'global': {
                const gl = {
                    get value(): CModuleWASM.WasmGlobalValue { return inst.getGlobalAt(e.externIndex); },
                    set value(v: CModuleWASM.WasmGlobalValue) { inst.setGlobalAt(e.externIndex, v); },
                    valueOf(): CModuleWASM.WasmGlobalValue { return inst.getGlobalAt(e.externIndex); },
                    get type(): { value: 'i32' | 'i64' | 'f32' | 'f64'; mutable: boolean } {
                        const info = inst.globalInfoAt(e.externIndex);
                        const vt = (info.type === 'externref' || info.type === 'funcref'
                            || info.type === 'v128' || info.type === 'unknown')
                            ? 'i32' as const
                            : info.type;
                        return { value: vt, mutable: info.mutable };
                    },
                };
                Object.defineProperty(gl, Symbol.toStringTag, { value: 'WebAssembly.Global' });
                registerNativeExport(gl, 'global', inst, e.externIndex);
                ns[e.name] = gl;
                break;
            }
        }
        exportCache.set(key, ns[e.name]);
    }

    // V8/Deno compatibility
    const wrappedInst: {
        callFunction(name: string, ...args: CModuleWASM.WasmValue[]): CModuleWASM.WasmFunctionResult;
        exports: Record<string, unknown>;
    } = {
        callFunction: (name: string, ...args: CModuleWASM.WasmValue[]) =>
            mapWasmError(() => inst.call(name, ...args)),
        exports: ns,
    };
    Object.defineProperty(wrappedInst, Symbol.toStringTag, { value: 'WebAssembly.Instance' });

    log.debug('wasm', () => `loaded: ${exp.length} exports`);
    return { exports: ns, wrappedInstance: wrappedInst, instance: inst };
}
