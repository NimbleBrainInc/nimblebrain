# Datasets

Scope: the kernel's side of the datasets contract (`src/datasets/`). The contract is
`contracts/datasets/CONTRACT.md`; its §5 (loading: the host's side) is what this code
implements. The built-in implementation is `packages/datasets/` (`packages/datasets/AGENTS.md`).

## The plugin owns no file; the kernel brings each one in

- **The loader runs around every person's call to a tool the document marks `loads`**
  (`createDatasetsLoader`, given to `startBoundServers` by contract). The binding reads the URIs
  at the marked pointers (`src/plugins/loads.ts`) from the arguments as they are sent, and
  hands them to the loader with the call's `send`. The kernel names no tool: which tools load,
  and where their arguments name files, is the document's.
- **The files contract decides who may read a file, on every call.** `resolve` as `host`, in the
  call's own workspace and owner, before anything else: a held body is never a grant. An absent
  file (deleted, or another owner's) is answered `file_not_found` here and nothing is sent.
- **Only a `files://<id>` URI is resolved.** Any other string at a marked pointer is sent as it
  is, for the implementation's schema to refuse; so is a call with no workspace or owner.
- **A body moves by two URLs and never through memory**: the files download URL is streamed to
  the upload URL `begin_load` answered, through `src/files/transfer.ts` (the SSRF-guarded fetch,
  redirects refused, the binding's own destinations), then `complete_load`.
- **Calls for one file of one owner that arrive together share one load**, keyed by workspace,
  owner and file id. Each still resolves for itself. A shared load is not tied to any one
  caller's signal: what it brings in serves the others.
- **The host answers a failed load itself, naming the URI** (§5): `unsupported_type` and
  `too_large` from `begin_load` under the same code, with the implementation's text; every other
  failure `load_failed`, with the host's own text. `load_not_found` from `complete_load`, and
  `not_loaded` from the call, repeat the whole sequence once for the call. `not_loaded` never
  reaches a caller.
- **Neither URL reaches a log, an error or an answer.** A failure is logged with the file's URI,
  the step and a `TransferError`'s message or a contract code, which name no URL. Never log an
  answer of `begin_load` or `resolve`.

## A table too large to show is shown as a preview

The datasets tools are proxied, so nothing surfaces them when a table arrives. The text that
shows the table says it can be queried (ADR-0085).

- **The bound is `TABLE_PREVIEW_BYTES`** (`contract.ts`), in force only while a datasets
  implementation is bound. With none, a table is text like any file.
- **`files__read`**: the runtime passes the bound to the files server it starts
  (`filesServerEnv`), and that server writes the preview and its note, with the row count.
  The files contract is unchanged: an implementation may set its own text bound and word its
  `content`.
- **An attachment**: `attachmentParts` asks `read` for no more than the bound
  (`Runtime.getTablePreviewBytes`) and appends `tablePreviewNote`, with no row count, since
  `read` answers the host none.
- **The advice names the capability** ("a tool that queries datasets") and the file's URI,
  never a tool or a plugin: another implementation may be bound under other names.

## On and off

- **Datasets are on while a plugin implements the contract and files are on.** A binding whose
  contract marks `loads` is left out, with its plugin, while nothing implements the files
  contract (`withoutUnloadable`, at boot). A binding that marks `loads` with no loader refuses
  the boot.
- **The source is `datasets`** (`CONTRACT_SOURCE_NAMES`), an identity source: its tools are
  reached bare through the identity door, are proxied (found with `nb__search`) like every
  identity tool outside `DIRECT_KERNEL_TOOLS`, and the name is reserved.
- **A deleted workspace takes no datasets call** (the binding's call guard), and its purge calls
  `delete_workspace` as it does every binding's (`src/workspace/AGENTS.md`).
