# Contracts

Each directory here is the spec and tooling for one language-neutral contract the kernel
consumes (ADR-0076): its normative `CONTRACT.md`, the authoring sources of its document, and a
conformance runner that speaks only MCP. `scripts/` holds the one emitter that writes every
contract's document, and `host-context/` the call context they share. A contract
version is one JSON document, emitted to the published tree at
`schemas/contracts/<short-name>/v<major>/contract.json` (`schemas/AGENTS.md`).

- **A contract depends on nothing in `src/`.** Its sources and its runner live in its own
  directory, and the runner and anything an implementation loads read only the published
  document. Biome refuses a `src/` import from any file here.
- **JSON is the published form; TypeBox is authoring source.** The document under `schemas/`
  is the contract and is committed. Its sources live in `source/`: `contract.ts` for the
  identity, version, cardinality, each tool's visibility, each public tool's unattended and consent marking and
  MCP annotations, and the errors; `public.ts` and `private.ts` for the schemas; `index.ts` joining them, with any
  schemas tools share, as one `ContractSource` (`scripts/contract-source.ts`). Never edit the emitted document by hand.
- **Every tool states `visibility`; every public tool states `unattended`.** `unattended`
  (`allowed` or `refused`) says whether a call made inside an unattended run may reach it; the
  host reads it from the document, never from a list of its own. A private tool carries none:
  it is never reachable from a run, and the emitter refuses the marking on one. A `consent`
  marking (`{ scope, subject, statedTools }`: a scope name and JSON Pointers) marks a tool
  after whose successful person call the host records run consent in its own store, reading
  the subject from the result and the tools from the arguments (host-context §6); only ever a
  public tool refused to unattended runs. The emitter checks the marking names a scope, and
  that its pointers name a string (`subject`) in the tool's output and an array
  (`statedTools`) in its input. Every public tool states its MCP `annotations` (`readOnlyHint`, and `destructiveHint`
  beside `readOnlyHint: false`): they are what an implementation lists for the tool and what
  the host reads to tell a write, never derived from another marking. A private tool carries
  none. The emitter refuses anything else. A public tool whose arguments name files states
  `loads`: JSON Pointers into its arguments, where a `*` segment matches every element of an
  array. The host brings each file in before it sends the call (`datasets/CONTRACT.md` §5); the
  emitter checks that every pointer names a `files://` URI.
- **The document's `$id` is stated in `source/`, never derived from its `contract` field.**
  `contract` is the identity (the name `implements[].contract` uses); the `$id` is where the
  document lives. The document is a valid JSON Schema 2020-12 document and compiles whole.
- **A tool's schemas are `$defs` entries** named `<tool>_input` and `<tool>_output`, and the
  tool points at them with `$ref`. A schema several private tools share is a `$defs` entry under
  its own name (`work_spec`), which a private tool's schema refers to as `#/$defs/<name>` and
  which refers to nothing itself. That pointer resolves in the document and in a tool schema
  listed with the `$defs` it names bundled beside it (the SDK's `contractSchema`). A public
  tool's schema holds no `$ref`, and no tool's schema nests `$defs`, so every MCP client reads
  a public schema whole; the emitter refuses either. Underscores keep each key a plain identifier, so codegen can name a type after it.
- **One emitter writes every contract.** `scripts/emit-contracts.ts` lists each contract's
  `source/index.ts`; a new contract adds its line there. Edit a source, run
  `bun run emit:contracts`, commit the document and its types. `bun run check:contracts` (in
  `verify:static`) runs the emitter with `--check` and fails on a missing or stale file.
- **Each document's TypeScript types are emitted beside it**, as `types.d.ts`
  (`scripts/emit-types.ts`): a type per `$defs` entry, named in PascalCase after its key, and a
  `Tools` map of each tool's input and output. They are written from the published JSON, not
  the TypeBox sources, so they say what every reader of the document reads, and a shared schema
  a tool names by `$ref` stays a named type. The emitter throws on a keyword that would shape a
  value it does not read, so a new keyword is a decision there. Each plugin imports its
  contract's types (`Input<T>` in its `src/contract.ts`), and its handlers take the input its
  schema checked as that type.
- **Versioning is one rule for every contract: `VERSIONING.md`.** `major.minor`; same major
  compatible; a minor only adds and is served in place; anything else (a change to a tool's
  `visibility`, `unattended`, `consent`, `annotations` or `loads` among it) is a new major directory. Each
  `CONTRACT.md` points at it and lists only what a minor of that contract may add beyond it. A
  change to the emitted document is a contract change: decide which it is before landing it.
- **1.0 is the first published version of every contract** (`VERSIONING.md` §1); a document's `version` states the minor it is at, and only a minor moves it within `v1/`.
- **The call context is one shared spec, not each contract's.** `host-context/CONTEXT.md` is
  the normative rule for how a host stamps scope and principal on every request
  (`params._meta["ai.nimblebrain/context"]`) and when a server believes it; its schema is
  authored at `schemas/host-context/v1/host-context.schema.json`. A contract points at it and
  says only which dimensions its tools read and what each answers when one is missing.
- **Transport is not contract.** Credentials and how a runner reaches a server are runner
  options, never schema fields; scope and principal reach every server as the host context.

| Contract | Spec | Document | Runner |
|---|---|---|---|
| `ai.nimblebrain.conversations` | `conversations/CONTRACT.md` | `schemas/contracts/conversations/v1/contract.json` | `conversations/runner/conformance.ts` |
| `ai.nimblebrain.tasks` | `tasks/CONTRACT.md` | `schemas/contracts/tasks/v1/contract.json` | `tasks/runner/conformance.ts` |
| `ai.nimblebrain.files` | `files/CONTRACT.md` | `schemas/contracts/files/v1/contract.json` | `files/runner/conformance.ts` |
| `ai.nimblebrain.datasets` | `datasets/CONTRACT.md` | `schemas/contracts/datasets/v1/contract.json` | `datasets/runner/conformance.ts` |

**A draft contract is its `CONTRACT.md` alone**, marked draft in its title: no sources, no
document and no line in `SOURCES`, so nothing consumes it and it may change freely. Its
document is published at 1.0 with its first implementation.
