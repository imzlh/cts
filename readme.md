# cts

CTS is the module loader used by `cno-cli` and `circu.js`. It resolves module
identities, transforms source, prepares QuickJS module graphs, and evaluates
JavaScript, TypeScript, JSON, WASM, text, and byte payloads.

JavaScript and TypeScript share one module pipeline. File extensions and
package conditions select resolution and language processing, not separate
CJS and ESM execution modes. Every source module can use imports, exports,
`require`, `module`, and `exports` through module-local host bindings.

CTS does not install Web, Deno, Node, or Bun compatibility APIs. The host
application owns those APIs, command workflows, dependency installation,
lifecycle scripts, and persistent lock updates.

## Architecture

```text
model/        identities, payloads, requests, and numeric module states
graph/        records, staged transactions, and the QuickJS module driver
load/         source-provider contracts, resolver adapter, and inline sources
extensions/   runtime-scoped protocols, transforms, and conditions
resolve/      files, packages, registries, import maps, and recorded pack edges
source/       OXC/Sucrase transforms and identity-keyed compiled artifacts
compile/      one compiler for all source modules and payload adapters
runtime/      V4Runtime composition and optional engine-hook installation
api/          public loader exports
```

`V4Runtime` accepts a `SourceLoader`. It does not create a package resolver,
install compatibility globals, or take over engine hooks automatically.
`ResolverSourceLoader` adapts `ModuleResolver` to that contract;
`LoaderExtensions` adds custom protocols and synchronous transform middleware.
`installEngineHooksV4()` connects one runtime to the current QuickJS context.

Static dependency graphs are compiled in staged native transactions and
published only after validation. Dynamic imports and `require` use the same
module identities and records. Synchronous loading rejects unresolved
top-level-await evaluation instead of exposing an incomplete result.

## Embedding

The public entry is `src/api/index.ts`. The simplest resolver-backed setup is:

```ts
import { createConfig, createStandaloneLoader } from './src/api/index';

const loader = createStandaloneLoader(createConfig({ cacheDir: '/tmp/cts-cache' }));
try {
    const exports = await loader.runtime.evaluateEntry('/work/app.ts', '/work/<entry>');
    console.log(exports);
} finally {
    loader.dispose();
}
```

Dispose only when all work owned by the loaded application has finished.
Entry evaluation can complete before timers, workers, or later dynamic imports.
The factory installs engine hooks and owns its resolver, extensions, and
runtime; disposal is idempotent and does not close another runtime's shared
connection pools. It opens resolution locks read-only and never runs install
scripts or persists lock updates.

For a custom source service, construct `V4Runtime` directly with a `SourceLoader`
and install engine hooks only when the host needs native import dispatch.
Provider and extension contracts, numeric payload/state enums, graph types,
transformers, and compiled-artifact storage are exported alongside the runtime.
There is no legacy `TypeScriptRuntime` or `ParseDriver` API.

## Standalone Entry

The bundled `main.ts` is deliberately small:

```sh
cts app.ts script-argument --script-option
cts run --cache-dir /tmp/cts-cache app.ts
cts eval 'export const answer: number = 42'
cts --eval 'console.log("hello")'
cts --help
cts --version
```

Only loader options before the entry or code are interpreted. `--` ends option
parsing, and the native `os.args` array remains unchanged. Local entries read
nearby import-map and TypeScript configuration; remote entries use the current
directory as their configuration context.

The default resolution lock is `<cacheDir>/cts.lock`; `--lock-dir` selects an
existing lock directory. `--no-lock` uses in-memory state, and `--frozen`
requires recorded resolutions. Source downloads and compiled artifacts may
populate the cache, but the entry never writes the resolution lock. It keeps
the loader alive until native exit so later imports remain available.

There are no `cache`, `task`, project-script, setup, or compatibility commands.
Use the host application's workflows, such as `cno cache` and `cno task`.
Native workers launched through this entry require a string `__cts_entry`
in their worker data; they do not parse the parent process's arguments.

## Resolution And Caches

Built-in resolution handles `file:`, `npm:`, `jsr:`, HTTP(S), `node:`, `data:`,
and setup-managed Bun identities. Import maps, path aliases, package
`exports`/`imports`, request conditions, and canonical identity are preserved.
Node and Bun implementations remain host-provided sources, not CTS APIs.

`cts.lock` records authoritative resolved state. `cno cache` owns persistent
updates and optional `node_modules` materialization. Compiled artifacts include
an identity/source/transform key and a native ABI fingerprint; unavailable or
incompatible artifacts fall back to source preparation.

JSPACK containers retain source payloads and typed graph edges under canonical
`pack:` identities. They load lazily without extracting every module and never
resolve a missing edge against the original filesystem or network. Node and
Bun edges remain external to the container.

OXC is the optional native transform and import scanner; Sucrase is the
fallback. Both feed the same loader contracts. Parser and decorator conformance
tests belong to their transformer projects, not to application CLI tests.

## Development

CTS expects sibling `circu.js` declarations and the `http` package. A CNO
polyfill checkout is not required to build the standalone bundles.

```sh
pnpm install --frozen-lockfile
pnpm run type-check
pnpm run build
pnpm run min-build
```

Type checking prepares the pinned Deno declarations under
`node_modules/.cache/cno-types/`. Bundles run on `circu.js` and retain its
`import.meta.use()` primitives. The root CMake build separately integrates the
loader into the final `cno` application.
