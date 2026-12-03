import { isHostWasmImportModule } from '../wasm-imports';
import {
    CompileError,
    instantiateWasmModule,
    loadWasmSource,
} from './wasm-instance';

export interface PreparedWasmPayload {
    readonly source: string;
    readonly bindings: Readonly<Record<string, unknown>>;
}

export function prepareWasmPayload(
    source: string | Uint8Array | ArrayBuffer,
    filename: string,
): PreparedWasmPayload {
    if (typeof source === 'string') throw new CompileError(`WASM payload must be binary: ${filename}`);
    const nativeModule = loadWasmSource(source);
    const modules = [...new Set(nativeModule.imports()
        .map(descriptor => descriptor.module)
        .filter(name => !isHostWasmImportModule(name)))];
    const exportNames = nativeModule.exports().map(descriptor => descriptor.name);
    const imports = modules.map((name, index) =>
        `import * as __cts_wasm_import_${index} from ${JSON.stringify(name)};`);
    const namespaces = modules.map((_name, index) => `__cts_wasm_import_${index}`);
    const code = [
        ...imports,
        `const __cts_wasm_exports = __cts_wasm_instantiate([${namespaces.join(',')}]);`,
    ];
    exportNames.forEach((name, index) => {
        const binding = `__cts_wasm_export_${index}`;
        code.push(`const ${binding} = __cts_wasm_exports[${JSON.stringify(name)}];`);
        code.push(`export { ${binding} as ${JSON.stringify(name)} };`);
    });
    if (!exportNames.includes('default')) code.push('export default __cts_wasm_exports;');
    return {
        source: code.join('\n'),
        bindings: {
            __cts_wasm_instantiate: (namespaces: readonly Record<string, unknown>[]) => {
                const imports = new Map(modules.map((name, index) => [name, namespaces[index]!]));
                return instantiateWasmModule(nativeModule, filename, {
                    require: name => imports.get(name) ?? null,
                }).exports;
            },
        },
    };
}
