# CTS Maintainer Guide

CTS is an embeddable TypeScript/JavaScript loader and module graph targeting
`4.0.0`. Read the root `AGENTS.md` for repository rules and
`../docs/cts-v4.md` for the full module contract. Keep maintainer documentation
and TODOs in English.

## Ownership

| Path | Responsibility |
| --- | --- |
| `main.ts` | Small standalone run/eval entry; native arguments stay unchanged |
| `src/api/` | Public loader, graph, provider and extension API |
| `src/runtime/v4.ts` | Runtime, canonical locations, entry and import.meta |
| `src/runtime/standalone.ts` | Resolver-backed loader composition and owned disposal |
| `src/runtime/hooks-v4.ts` | Engine hook lease and dynamic-import adapter |
| `src/runtime/event-mux.ts`, `resources.ts` | Event coordination and resource ownership |
| `src/model/`, `src/graph/` | Numeric enums, records, transactions and native driver |
| `src/load/`, `src/extensions/` | Source providers, Node hook adapter and scoped registrations |
| `src/compile/unified.ts`, `hosts.ts` | One compiler and per-record lexical hosts |
| `src/compile/wasm-*` | WASM payload conversion and instance handling |
| `src/resolve/` | Protocol/package resolution, canonical identity and package materialization primitives |
| `src/source/` | OXC/Sucrase transform, source-map composition and artifact cache |
| `src/import-scanner.ts`, `scan.ts` | Ordered typed dependency occurrences |
| `src/lock.ts`, `types.ts`, `config.ts` | Resolution state, request/configuration types and configuration |
| `src/pack/` | JSPACK format, integrity, identity, reader and lazy session |
| `deps/sucrase/` | Fallback parser/transformer; syntax changes belong here or in ext-oxc |

The host application owns `../src/loader/` composition, dependency scans,
cache/install workflows, lifecycle scripts and pack writing. Tasks and shell/bin
handling live in `../src/tasks/`. Node/Web/Deno/Bun APIs live in `../cno/`.
Do not add a CTS task runner, pack builder, parse worker tree or compatibility
implementation, including forwarding wrappers to those application owners.

## Module Contract

- Every JavaScript/TypeScript payload is strict QuickJS module code. Do not
  classify CJS versus ESM, infer a format from syntax, or restore wrapper eval.
  Top-level return and wrapper `this === exports` are unsupported.
- `specPath` is canonical identity; `localPath` is readable source and can differ.
  Preserve URL query/hash, payload-view identity and local parent context.
  Language and numeric payload kind describe source, not CJS/ESM mode.
- Numeric `ModuleOperation` values are stable: static import `0`, dynamic import
  `1`, require `2`. Keep operations, occurrences, attributes, conditions and
  policy versions in request caches, locks and pack edges.
- `require`, `module`, `exports`, `__filename` and `__dirname` are private lexical
  host bindings. Source declarations shadow them normally; an unset binding has
  TDZ semantics. Never inject a mutable current-module global.
- `exports` retains its initial proxy. Lexical `module.exports` reads that proxy
  until assigned, then reads the exact replacement, including `undefined`.
  It must not become the require namespace projection.
- After evaluation, require returns the open namespace if there was no explicit
  replacement, otherwise the exact replacement. Static exports and the result
  slot remain independent; static names take precedence over runtime publication.
- Runtime-created names appear in their source namespace, direct named imports
  and explicit named forwards. They do not propagate through `export *`.
  Preserve shared native cells and stable namespace identity.
- Sync require never re-enters a body or runs a nested event loop. A synchronous
  cycle may read an initialized result slot. An unresolved TLA graph throws
  `ERR_REQUIRE_ASYNC_MODULE`; async import shares the evaluation promise.

## Graph, Cache And Lifecycle

- Stage native modules and graph records together. Bind hosts, dependencies and
  import.meta before commit. Link/publication failure rolls back staged state
  while preserving published dependencies. Source preparation for precache
  rolls back without publishing or fixing entry metadata prematurely.
- Async import can prefetch async providers; synchronous paths reject async-only
  providers. Unknown runtime edges stay explicit, and packs reject uncovered
  requests instead of guessing a target.
- Lock results are authoritative resolution state. Inspection must not poison
  execution caches. Never compensate for a lock hit with ad-hoc path checks.
- Artifacts require persistent source, identity/digest, payload/language,
  transform/compiler revision, host bindings and native ABI. Restore maps too.
  Mismatches miss; failed restores invalidate and retry from source. Cache disable
  skips artifact access. Hook changes cannot reuse stale persistent keys.
- Maps from loader transforms compose with language-transform maps. Register
  maps under canonical module identity so cold and warm diagnostics agree.
- JSPACK v5 retains source and typed edges. Validate ranges/digests and reject
  unsupported versions. Missing edges cannot escape to files, packages, network,
  extensions or Node hooks. Source remains the fallback for unavailable artifacts.
- Runtime disposal is idempotent, rejects future loading and releases only its
  hook lease/resources. It must not detach a replacement or close shared pools.
  Entry evaluation finishing is not disposal; process exit owns global cleanup.

## Builtin Boundaries

- Reserve `bun` and case-insensitive `bun:*` before maps, locks, packs or package
  resolution. `bun:index` canonicalizes to `bun`; safe subpaths use setup-managed
  `<cacheDir>/bun/x.ts` or `x/index.ts`. Missing names fail closed.
- Bare Bun default import and require return the Bun object; its public namespace
  hides `default`. Set the hidden-name policy before linking. Do not publish the
  lazy global until the owning module has evaluated.
- Packs retain builtin edges without embedding Node/Bun implementation source.
  Relocated runs and workers use the current setup-managed cache.
- Only the tiny Bun injector enters the application blob. Do not register Bun
  implementations as Node builtins or add `bun` to all package conditions.
- Cross-realm coordination uses evbus values/events; no new global/Symbol slots
  or native-module state bags. Sandbox bridge functions cannot depend on absent
  sandbox intrinsics such as Map, Set, JSON or RegExp.

## Maintenance

Keep imports before native bindings, then implementation. Prefer numeric enums,
native primitives, meaningful abstractions, concise comments and explicit
ownership. Review parser progress, native value lifetimes and rollback paths.
Use a few behavior/ownership tests when needed; do not add tests for every edit.
Source-only review and documentation changes need no build or test run. Respect
the user's requested validation scope and resource limits.
