# JSPACK v5

This document describes the `.jspack` container written by
`src/pack/writer.ts` and read by `src/pack/session.ts` and
`src/resolve/protocols/pack.ts`. JSPACK is a resolved, offline module graph;
it is a build artifact, not a package manager lockfile.

## Container layout

```text
offset  size  field
0       4     magic `JSPK`
4       2     little-endian u16 version (`5`)
6       4     little-endian u32 manifest length
10      32    SHA-256 of the manifest bytes
42      N     manifest JSON (UTF-8)
42+N    M     blob bytes
```

`HEADER_LEN` is 42 bytes and `MAX_MANIFEST_LEN` is 64 MiB. The digest covers
the exact serialized manifest bytes. The manifest's `blobLength` must equal
the bytes following the manifest; this detects truncation and trailing data.
Readers reject versions 1–4 and any unknown version.

## Manifest

```ts
interface PackManifest {
  entry: string;                         // a `pack:` module id
  modules: Record<string, PackModuleEntry>;
  edges: Record<string, PackEdge[]>;     // parent id -> ordered occurrences
  blobLength: number;
}

interface PackModuleEntry {
  payloadKind: 0 | 1 | 2 | 3 | 4;        // JavaScript, JSON, WASM, text, bytes
  source: { offset: number; length: number; digest?: string };
  artifact?: {
    offset: number; length: number; digest?: string; fingerprint: string;
  };
  lang?: string;                         // JavaScript language override
}

interface PackEdge {
  occurrence: number;                     // strictly increasing per parent
  operation: 0 | 1 | 2;                   // static import, dynamic import, require
  specifier: string;
  attributes: Record<string, string>;
  conditions: string[];                   // sorted, unique effective conditions
  policyVersion: number;
  target: string;                         // packed id, `node:`, or `bun:`
  specifierStart?: number;
  specifierEnd?: number;
}
```

Module identity is the manifest key. A module entry deliberately has no
`localPath`, CJS/ESM `format`, or `sourceOnly` flag. JavaScript and TypeScript
are one QuickJS module kind; `payloadKind` describes only the payload adapter.
`artifact` is optional QuickJS bytecode and is used only when its fingerprint
matches the running engine. Otherwise the embedded source is loaded.

All ranges address the blob and carry SHA-256 digests after encoding. Source
bytes are the bytes embedded in the pack (the writer strips source-map URL
annotations before embedding). A source range is present for every module;
non-JavaScript payloads have no compiler artifact. `lang` is valid only for a
JavaScript payload.

The current writer accepts a `PackBuildContext` containing configuration,
a resolver, and an optional OXC scanner. It runs an independent full-graph
dependency scan without constructing a runtime, compiler, or parse worker.
It writes source payloads only and omits `artifact`; execution compiles those
payloads through the unified loader. Packing does not populate a warm bytecode
cache. Original file snapshots and sanitized JavaScript snapshots remain
separate, so text and byte views preserve every original byte. The writer
rejects files changed after their snapshots were captured.

## Typed edges and offline behavior

Edges are occurrence-preserving records. The resolver matches parent id,
specifier, operation, attributes, effective conditions, policy version, and
the optional occurrence. Repeated imports are not collapsed. `require.resolve`
and `import.meta.resolve` are inspection operations and are not serialized as
executable edges.

The pack writer runs a full graph scan. A non-literal runtime request is an
unknown edge and causes packing to fail closed; it must never be represented
by an empty or fabricated specifier. At runtime a missing, ambiguous, or
malformed edge is an error. Pack resolution never falls through to the host
filesystem, npm, network protocols, or newly registered loader extensions.
Only public Node builtins and runtime-provided `bun:` targets may remain outside
`modules`. Private Node implementation paths and traversal paths are rejected
when encoding, decoding, or resolving a recorded edge.

## Validation and integrity

On decode, the reader verifies the header digest before parsing JSON, rejects
duplicate object keys, validates every range and digest, and requires
canonical ids and typed edge metadata. Module ranges must be disjoint or
byte-identical; partial overlap and compiler-artifact aliasing are rejected.
Edge buckets must reference an existing parent, use strictly increasing
occurrences, and target an embedded module or an allowed runtime builtin.

Digest verification is lazy and performed once per range when source or an
artifact is read. The writer verifies supplied digests against the bytes it is
about to write and writes the completed header before streaming the blob to an
atomic destination.

## Loading

`PackSession.open()` maps and validates the container once. `PackBlobStore`
returns zero-copy views of source and payload ranges; matching bytecode is
also loaded as a zero-copy view. `PackHandler` resolves only manifest edges,
so relocation and worker loading use the same canonical graph and remain
offline and deterministic.

A resolver binds one container for its lifetime. Reinstalling the same session
is safe; loading another container requires a new resolver and runtime so module
identities, resolution caches and source views cannot mix across containers.
