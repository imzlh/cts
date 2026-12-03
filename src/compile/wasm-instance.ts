import { errMsg, log } from '../utils';
import { ErrorKind } from '../errors';

const wasm = import.meta.use('wasm');

export type WasmImportExports = Record<string, unknown>;
type WasmImportFunction = (...args: CModuleWASM.WasmFunctionArgument[]) =>
    CModuleWASM.WasmFunctionResult | void;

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

function getObjectField(value: unknown, key: PropertyKey): unknown {
    return value && typeof value === 'object' ? Reflect.get(value, key) : undefined;
}

/* Export wrappers carry their defining native instance and kind-relative
 * extern index so a wasm->wasm import links as a live provider instead of a
 * same-size stand-in: state stays shared and calls never round-trip JS. */
const NATIVE_INSTANCE = Symbol('cts.wasm.nativeInstance');
const NATIVE_EXTERN_INDEX = Symbol('cts.wasm.nativeExternIndex');
const FUNCREF_CALLABLE = Symbol('cts.wasm.funcrefCallable');

function nativeExternBacking(value: unknown): { instance: CModuleWASM.Instance; index: number } | null {
    const isTagged = value !== null
        && (typeof value === 'object' || typeof value === 'function')
        && Reflect.has(value, NATIVE_INSTANCE)
        && Reflect.has(value, NATIVE_EXTERN_INDEX);
    if (isTagged) {
        const instance = Reflect.get(value, NATIVE_INSTANCE) as CModuleWASM.Instance;
        const index = Reflect.get(value, NATIVE_EXTERN_INDEX) as number;
        if (instance && Number.isInteger(index) && index >= 0) return { instance, index };
    }
    return null;
}

function tagNativeExport(target: object, instance: CModuleWASM.Instance, index: number): void {
    Object.defineProperty(target, NATIVE_INSTANCE, { value: instance });
    Object.defineProperty(target, NATIVE_EXTERN_INDEX, { value: index });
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

    let resolveErr: unknown = null;
    try {
        const exports = importSource.require(modName, parentPath);
        if (exports) {
            const fn = getExport(exports, fnName);
            const backing = nativeExternBacking(fn);
            if (backing) {
                const { instance, index } = backing;
                log.debug('wasm', () =>
                    `function import "${modName}::${fnName}" resolved (live provider, sourceIndex=${index})`);
                return {
                    module: modName,
                    name: fnName,
                    /* The closure stays a correct fallback if the provider
                     * binding is ever unavailable; native linkage is the fast path. */
                    func: (...args: CModuleWASM.WasmFunctionArgument[]) =>
                        instance.callByIndex(index, ...args),
                    provider: instance,
                    sourceIndex: index,
                };
            }
            if (typeof fn === 'function') {
                log.debug('wasm', () =>
                    `function import "${modName}::${fnName}" resolved (JavaScript trampoline)`);
                return { module: modName, name: fnName, func: fn as WasmImportFunction };
            }
            if (fn !== undefined) return { module: modName, name: fnName, func: () => fn as CModuleWASM.WasmFunctionArgument };
        }
    } catch (e) {
        resolveErr = e;
        const stack = e instanceof Error && typeof e.stack === 'string' ? e.stack : '';
        log.debug('wasm', () => `import resolve "${modName}" failed: ${errMsg(e)}\n${stack}`);
    }

    if (RE_ENV_MODULE.test(modName)) {
        const fn = ENV_MODULE[fnName];
        if (fn) return { module: modName, name: fnName, func: (...args) => fn(...args.map(Number)) };
    }

    if (resolveErr) {
        log.warn('wasm', () => `unresolved ${modName}::${fnName}: ${errMsg(resolveErr)}`);
    }
    return null;
}

function resolveTableImport(
    imp: CModuleWASM.ModuleImportDescriptor,
    parentPath: string,
    importSource: WasmImportSource,
): CModuleWASM.TableImportDescriptor | null {
    const { module: modName, name: fieldName } = imp;
    try {
        const exports = importSource.require(modName, parentPath);
        if (exports) {
            const table = getExport(exports, fieldName);
            const length = getObjectField(table, 'length');
            if (typeof length === 'number') {
                let rawElement = getObjectField(table, 'element');
                if (rawElement === undefined) rawElement = getObjectField(getObjectField(table, 'type'), 'element');
                const element = rawElement === 'anyfunc' || rawElement === 'funcref' ? 'funcref' as const : 'externref' as const;
                const backing = nativeExternBacking(table);
                log.debug('wasm', () => `table import "${modName}::${fieldName}" resolved (element=${element}, initial=${length}${backing ? ', live provider' : ''})`);
                return backing
                    ? { module: modName, name: fieldName, element, initial: length, provider: backing.instance, sourceIndex: backing.index }
                    : { module: modName, name: fieldName, element, initial: length };
            }
            log.debug('wasm', () => `table import "${modName}::${fieldName}" not found in exports: keys=${JSON.stringify(Object.keys(exports))}`);
        }
    } catch (e) {
        log.debug('wasm', () => `table import "${modName}::${fieldName}" resolve failed: ${errMsg(e)}`);
    }
    return null;
}

function resolveMemoryImport(
    imp: CModuleWASM.ModuleImportDescriptor,
    parentPath: string,
    importSource: WasmImportSource,
): CModuleWASM.MemoryImportDescriptor | null {
    const { module: modName, name: fieldName } = imp;
    try {
        const exports = importSource.require(modName, parentPath);
        if (exports) {
            const mem = getExport(exports, fieldName);
            const buffer = getObjectField(mem, 'buffer');
            if (buffer instanceof ArrayBuffer) {
                const initial = Math.ceil(buffer.byteLength / 65536);
                const backing = nativeExternBacking(mem);
                return backing
                    ? { module: modName, name: fieldName, initial, provider: backing.instance, sourceIndex: backing.index }
                    : { module: modName, name: fieldName, initial };
            }
        }
    } catch (e) {
        log.debug('wasm', () => `memory import "${modName}::${fieldName}" resolve failed: ${errMsg(e)}`);
    }
    return null;
}

function resolveGlobalImport(
    imp: CModuleWASM.ModuleImportDescriptor,
    parentPath: string,
    importSource: WasmImportSource,
): CModuleWASM.GlobalImportDescriptor | null {
    const { module: modName, name: fieldName } = imp;
    try {
        const exports = importSource.require(modName, parentPath);
        if (exports) {
            const g = getExport(exports, fieldName);
            if (g && typeof g === 'object') {
                const value = getObjectField(g, 'value');
                const valueOf = getObjectField(g, 'valueOf');
                const raw = value ?? (typeof valueOf === 'function' ? Reflect.apply(valueOf, g, []) : 0);
                const vtype = typeof raw;
                const backing = nativeExternBacking(g);
                const rawMutable = getObjectField(getObjectField(g, 'type'), 'mutable');
                const mutable = typeof rawMutable === 'boolean' ? rawMutable : true;
                if (vtype !== 'number' && vtype !== 'bigint') {
                    return { module: modName, name: fieldName, value: 0, type: 'i32' as const, mutable, ...backing && { provider: backing.instance, sourceIndex: backing.index } };
                }
                const type = vtype === 'bigint' ? 'i64' as const
                    : Number.isInteger(raw) ? 'i32' as const : 'f64' as const;
                return { module: modName, name: fieldName, value: raw, type, mutable, ...backing && { provider: backing.instance, sourceIndex: backing.index } };
            }
        }
    } catch (e) {
        log.debug('wasm', () => `global import "${modName}::${fieldName}" resolve failed: ${errMsg(e)}`);
    }
    return null;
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
                const resolved = resolveTableImport(imp, specPath, importSource);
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
    const inst = mapWasmError(() => wmod.instantiate());

    const exp = wmod.exports();
    const ns = Object.create(null) as Record<string, unknown>;

    /* Function wrappers are created once so a table slot and the namespace can
     * share one identity, like the JS API's Table.get() === exports.fn. */
    const fnWrappers = new Map<number, (...args: CModuleWASM.WasmFunctionArgument[]) => CModuleWASM.WasmFunctionResult>();
    for (const e of exp) {
        if (e.kind !== 'function') continue;
        fnWrappers.set(e.externIndex, (...args: CModuleWASM.WasmFunctionArgument[]) =>
            mapWasmError(() => inst.call(e.name, ...args)));
    }

    for (const e of exp) {
        switch (e.kind) {
            case 'function': {
                const fn = fnWrappers.get(e.externIndex)!;
                tagNativeExport(fn, inst, e.externIndex);
                ns[e.name] = fn;
                break;
            }
            case 'memory': {
                const mem = {
                    get buffer(): ArrayBuffer { return inst.memoryBuffer(); },
                    grow(delta: number): number { return inst.growMemory(delta); },
                    get type(): { minimum: number; maximum?: number } {
                        const buf = inst.memoryBuffer();
                        return { minimum: Math.ceil(buf.byteLength / 65536) };
                    },
                };
                Object.defineProperty(mem, Symbol.toStringTag, { value: 'WebAssembly.Memory' });
                tagNativeExport(mem, inst, e.externIndex);
                ns[e.name] = mem;
                break;
            }
            case 'table': {
                const tableInfo = inst.tableInfo(e.name);
                const isFuncref = tableInfo.element === 'funcref' || tableInfo.element === 'unknown';
                const funcrefCache = new Map<number, CModuleWASM.WasmTableValue>();
                const makeFuncrefCallable = (owner: CModuleWASM.Instance, index: number): CModuleWASM.WasmTableValue => {
                    const cached = funcrefCache.get(index);
                    if (typeof cached === 'function' && Reflect.has(cached, FUNCREF_CALLABLE)) {
                        const tag = Reflect.get(cached, FUNCREF_CALLABLE) as { owner: CModuleWASM.Instance };
                        if (tag.owner === owner) return cached;
                    }
                    const callable = ((...args: CModuleWASM.WasmFunctionArgument[]) =>
                        mapWasmError(() => owner.callByIndex(index, ...args))) as CModuleWASM.WasmTableValue;
                    Object.defineProperty(callable, FUNCREF_CALLABLE, { value: { owner, index } });
                    funcrefCache.set(index, callable);
                    return callable;
                };
                const tbl = {
                    get length(): number { return inst.tableSize(e.name); },
                    get type(): { element: 'funcref' | 'externref'; minimum: number; maximum?: number } {
                        const info = inst.tableInfo(e.name);
                        const element = info.element === 'unknown'
                            ? 'funcref' as const
                            : info.element as 'funcref' | 'externref';
                        return {
                            element,
                            minimum: info.cur_size,
                            maximum: info.max_size > 0 ? info.max_size : undefined,
                        };
                    },
                    get(i: number): CModuleWASM.WasmTableValue {
                        const raw = inst.tableGet(e.name, i);
                        /* funcref slots come back as {owner, index}; return the
                         * shared function wrapper when the slot points at one of
                         * this instance's own exports (Table.get() === exports.fn),
                         * else a stable callable invoking the defining instance. */
                        if (isFuncref && raw !== null && raw !== undefined && typeof raw === 'object'
                            && 'owner' in raw && 'index' in raw) {
                            const ref = raw as { owner: CModuleWASM.Instance; index: number };
                            if (ref.owner === inst) {
                                const wrapper = fnWrappers.get(ref.index);
                                if (wrapper) return wrapper as CModuleWASM.WasmTableValue;
                            }
                            return makeFuncrefCallable(ref.owner, ref.index);
                        }
                        return raw;
                    },
                    set(i: number, v: CModuleWASM.WasmTableValue): void {
                        /* Accept our own function wrappers and funcref callables
                         * back (convert to the owning instance's index). Only
                         * funcref tables convert: an externref table stores the
                         * callable as a plain externref value. */
                        let target: { instance: CModuleWASM.Instance; index: number } | null = null;
                        if (isFuncref && typeof v === 'function') {
                            target = nativeExternBacking(v);
                            if (!target && Reflect.has(v, FUNCREF_CALLABLE)) {
                                const tag = Reflect.get(v, FUNCREF_CALLABLE) as { owner: CModuleWASM.Instance; index: number };
                                target = { instance: tag.owner, index: tag.index };
                            }
                        }
                        /* C coerces any other non-null value to function index 0,
                         * silently aliasing the slot; mirror the facade and reject. */
                        if (isFuncref && target === null && v !== null) {
                            throw new TypeError('Argument 1 must be null or a WebAssembly function');
                        }
                        if (target) {
                            if (target.instance !== inst) {
                                throw new TypeError('Argument 1 must be null or a WebAssembly function');
                            }
                            inst.tableSet(e.name, i, target.index);
                            return;
                        }
                        inst.tableSet(e.name, i, v);
                    },
                    grow(d: number): number { return inst.tableGrow(e.name, d); },
                };
                Object.defineProperty(tbl, Symbol.toStringTag, { value: 'WebAssembly.Table' });
                tagNativeExport(tbl, inst, e.externIndex);
                ns[e.name] = tbl;
                break;
            }
            case 'global': {
                const gl = {
                    get value(): CModuleWASM.WasmGlobalValue { return inst.getGlobal(e.name); },
                    set value(v: CModuleWASM.WasmGlobalValue) { inst.setGlobal(e.name, v); },
                    valueOf(): CModuleWASM.WasmGlobalValue { return inst.getGlobal(e.name); },
                    get type(): { value: 'i32' | 'i64' | 'f32' | 'f64'; mutable: boolean } {
                        const info = inst.globalInfo(e.name);
                        const vt = (info.type === 'externref' || info.type === 'funcref'
                            || info.type === 'v128' || info.type === 'unknown')
                            ? 'i32' as const
                            : info.type;
                        return { value: vt, mutable: info.mutable };
                    },
                };
                Object.defineProperty(gl, Symbol.toStringTag, { value: 'WebAssembly.Global' });
                tagNativeExport(gl, inst, e.externIndex);
                ns[e.name] = gl;
                break;
            }
        }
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
