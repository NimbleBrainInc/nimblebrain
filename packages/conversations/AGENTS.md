# Conversations plugin

Scope: `packages/conversations/`. The built-in implementation of the conversations contract
(`contracts/conversations/CONTRACT.md`, `ai.nimblebrain.conversations` 1.0): an Agent Plugin
with one MCP server, on the local filesystem, and its screen. The runtime's default
configuration binds it (`src/config/plugins.ts`), so it is how every instance with chat stores
conversations. How to run it standalone is in `README.md`.

## Boundaries

- **Never import the kernel.** This package imports only `packages/server-sdk` and the types
  emitted beside the contract document, and reads the document
  (`schemas/contracts/conversations/v1/contract.json`, `types.d.ts`). Each handler takes the input its
  schema checked as `Input<T>` (`src/contract.ts`), never `any`. The screen (`ui/`) is
  its own package and imports only its own files and its dependencies. Biome refuses any
  other import that leaves the package. A plugin depends on contracts; the kernel never imports
  a plugin, and a plugin never imports the kernel.
- **The contract document is the interface.** `tools/list` serves each tool's `$defs` schemas
  from the document unchanged, inputs are validated against them, and visibility comes from it.
  Changing a tool's shape is a contract change (`contracts/AGENTS.md`), never an edit here.
- **A system plugin runs as the runtime's OS user, unconfined**: its server can read and
  write whatever that user can. Making a plugin a system plugin is the operator's trust
  decision, so no sandbox is applied here.
- **`plugin.json` and `mcp.json` follow Agent Plugins 1.0.0.** NimbleBrain's declaration is only
  `extensions["ai.nimblebrain"].implements`. Trust (`system`), presence and location are the
  operator's (`nimblebrain.json` `plugins`); nothing here sets them. `src/plugins` resolves this
  directory for `"source": "builtin"`.

## Calls

- **Every call's context is the host context** (`contracts/host-context/CONTEXT.md`), the
  object at `params._meta["ai.nimblebrain/context"]`, read by `packages/server-sdk`. Headers
  never carry it.
- **It is believed only from an authenticated host transport** (`src/main.ts`). stdio: by
  construction, the pipe the host started. HTTP: every request presents
  `Authorization: Bearer $NB_CONVERSATIONS_TOKEN`, the self-hosted host's credential the operator
  issues for this server, or is refused 401 before its body is read. The token is at least 32
  characters or the server refuses to start; it is `host` on every tool, so HTTP mode listens
  on `127.0.0.1` by default and warns on a non-loopback `--host`.
- **One server serves one deployment's host.** Hosting it behind a fleet edge, for several
  tenants, is not supported: it needs its own design (an edge-only credential, the edge
  stripping any client-sent identity headers, a network policy that admits only the edge), and
  one bearer token that is `host` for every tenant is not that design. A transport that verifies
  a dimension itself follows `contracts/host-context/CONTEXT.md` §4.
- **A call whose `contractVersion` this server does not meet** (another major, or a higher
  minor; host-context §8) is refused before any tool runs: a JSON-RPC `-32602` error with
  `data.code` `version_unsupported` (the server SDK's `refuseUnmetVersion`, thrown in `src/server.ts`).
- **Every `tools/call` is decided in one order** (`src/server.ts`): unknown tool (`unknown_tool`), private tool by anyone but `host`
  (`forbidden`), `update` on a call with `unattended: true` (`unattended_refused`), arguments
  against the input schema (`invalid_input`), `now`, workspace and owner present
  (`scope_missing`), then the tool.
- **The clock is the context's `now`** (CONTRACT.md §2a): `create`'s `createdAt`, `update`'s
  `metadata.title` event and `stats`' period. Nothing here reads a clock.
- **Errors are `{ code, error }`** from the contract's lists. The text is this server's own,
  which nothing asserts. A failure with no other contract code is `internal_error`, public or
  private.
- **An I/O failure is `internal_error`, never absence.** Only a path that does not exist
  (ENOENT) reads as absent; any other failure to read storage propagates (`store.ts`,
  `scan.ts`), so a `list` never answers empty, an `events` page never answers empty and a
  `get` never answers `conversation_not_found` for storage it could not read. A conversation
  whose line 1 is not a header (`CorruptConversationError`) still reads as absent to the
  public tools.
- **An unexpected failure's detail goes only to stderr.** `internal_error` carries a fixed
  message; the detail (which can name a path) is logged, since no path crosses the contract
  (CONTRACT.md §8).
- **No output carries a host fact**: no owner, workspace, bound model, `active`, `pending` or
  app name. Every ended run's message carries its `stopReason` (`complete` for a finished
  reply, also when its `run.done` names none). A trailing run with no terminal event is open:
  its message alone carries no `stopReason`, and is stamped with its `run.start`'s `ts`.
  Whether it is still generating is the host's to say; the host's REST door adds `active` and
  `pending`.
- **`pluginRequestAnswer` is opaque.** A user message carries its event's value verbatim
  whenever the event has one; the projection never reads it.
- **A run with no model response shows only once it ended without completing** (its
  terminator's stop reason, or `interrupted` when a later turn cut it off): an assistant
  message with no text that carries the reason, stamped with the event that ended it. A
  trailing open one shows nothing.
- **Bounds.** An `events` page stops at `EVENTS_PAGE_BYTES` of serialized events and always
  carries at least one when one remains. `get` keeps the newest messages under
  `DEFAULT_GET_CHAR_CAP` (`messages`) or `FULL_GET_CHAR_CAP` (`full`) and says what it
  dropped. `search` stops at `limit`, so it states no `totalMatches`.
- **A user message shows the person's own text.** Text parts the host marked `attached`
  (an attachment's text, for the model) are left out of its content, the `list` preview and
  `search`; its `files` carry the attachments.

## Storage

- **Layout:** `<data>/workspaces/<workspaceId>/conversations/<ownerId>/<conversationId>.jsonl`,
  line 1 the header `create` wrote, every later line one event as `append_events` received it
  (`src/store.ts`). The runtime gives the plugin `<workDir>/plugin-data/conversations` as its
  data directory.
- **Line 1 is `{ id, createdAt, updatedAt, title, lastModel, ownerId }`.** No model: the
  host keeps the model it binds a conversation to (as an event of its own type).
- **An id is unique within its workspace.** `create` refuses an id any owner's partition of the
  workspace holds (`conversation_exists`); creates of one id in one workspace are serialized.
  The id grammar is read from the document (`$defs/conversation_id`).
- **The path is the scope.** A call opens only its scope's owner partition of its scope's
  workspace. Scope ids must each be one path segment, or the call has no scope. Scope ids are
  case-sensitive, but on a case-insensitive filesystem (macOS by default) two ids that differ
  only in case name one directory and share its conversations: a known limit, not enforced
  here. A file whose header names another owner or id reads as absent.
- **The plugin never decides whether a workspace exists; the host does.** Every dimension of
  the host context is a fact the host verified, so a workspace it stamps exists: `create` makes
  `conversations/<ownerId>/` (and the workspace directory above it) on first use, and a
  workspace with no storage reads as one with no conversations.
- **`delete_workspace` purges, walled to the workspace alone** (no owner needed; `scopeOf` in `server.ts`), and answers how many conversations it removed (`removed.conversations`). It removes every owner's conversations and the workspace's
  `conversations/` directory, then the workspace directory if nothing else is in it (a data
  directory shared with other content keeps it). A `create` after a
  purge simply makes the storage again. That is correct: the host is the authority on which
  workspaces exist, and it keeps conversations out of a deleted workspace by never stamping
  one.
- **`create` publishes the header and its first events as one file** (`publishNew` in
  `src/store.ts`): written whole to a temporary sibling, fsynced, linked to its name (which
  refuses an existing id) and the directory fsynced, so across a crash or a partial write a
  conversation exists with all of them or not at all. A temporary file a crash leaves ends in
  no `.jsonl`, so no read takes it for a conversation, and a purge removes it.
- **`expectedSeq` is judged inside the conversation's serialized write**: `append` compares it
  with the scan's event count and throws `SeqConflictError` (`seq_conflict`) before writing.
- **`seq` is position:** the place of an event among the lines after line 1 that are objects
  with a string `ts` and `type`. Lines are only appended, so a `seq` never changes and has no
  gaps. A torn line is no event; the next append starts on a new line.
- **A projection never makes a raw operation fail.** Projections read only the contract's event
  vocabulary (`$defs/event_<type>`) and ignore any other type; each field is read as the shape
  its entry gives and anything else is skipped. An event the summary cannot fold still counts for `seq`;
  `events`, `append_events`, `delete` and `delete_workspace` never depend on a projection, and
  a public read leaves out what it could not project.
- **One process owns a data directory.** Writes to one conversation are serialized in-process;
  a batch is one append. Two processes writing one directory are not serialized, and a crash
  mid-append can leave the batch's complete lines written and a torn last line.
- **Lists read headers through a scan cache** (`src/scan.ts`) that resumes each file where the
  last read stopped, so a list during a long turn reads only what was appended.
- **Cursors are positions:** the last row's sort key and id, base64url. The next page is every
  row after that position in (sort key, id) order, so a conversation created between pages
  never shifts another.

## The screen

- `ui://conversations/browser` (`text/html;profile=mcp-app`) serves the built HTML at
  `--screen <file>`, by default `ui/dist/index.html` in this directory, and a placeholder page
  that says how to build it when that file is absent.
- **The screen's source is `ui/`**: its own Vite package (React, `@nimblebrain/synapse`,
  single-file build), installed, built and typechecked with the platform app UIs
  (`install:platform-apps`, `build:platform-apps`, `check:platform-apps` glob `packages/*/ui`)
  and built into the image beside them.
- **The server places its own screen.** Its handshake result (`initialize`, and
  `server/discover` on the 2026-07-28 revision) carries `_meta["ai.nimblebrain/host"]`
  (`HOST_META` in `src/server.ts`, `schemas/host/v1/host.schema.json`) with the sidebar
  placement, through the server SDK's `declareHostMeta`. A host shows the screen from that metadata; nothing in the host names it.

## Tests

- `test/integration/conversations-plugin-conformance.test.ts` runs the contract's runner against
  `bin/nb-conversations --http` in full mode and public-only mode, with the host context in
  `_meta`, and checks the 401 and stdio. Full mode
  passes every case; public-only fails only `no private tool is listed`, which holds a host's
  agent-facing door, not an implementation.
- `test/integration/conversations-plugin-default.test.ts` boots a runtime with no `plugins`
  block, which binds this plugin: turns stored through it, the runner's public-only mode at the
  runtime's `/mcp/<wsId>` passing every case, the screen listed and served there and placed in
  the sidebar from the handshake, `active` and the bound model at the REST door only, and
  every event the kernel stored matching the vocabulary.
- `test/unit/plugins/conversations-plugin-internal-error.test.ts` holds real I/O failures to
  `internal_error`; `conversations-plugin-bounds.test.ts` the `events` and `full` bounds.
- `test/unit/plugins/conversations-plugin-create-atomic.test.ts` fails a `create` write after
  the header and checks no conversation appears.
- `test/unit/plugins/conversations-plugin-payloads.test.ts` appends schema-valid payloads no
  projection expects and checks every raw operation and public read still answers.
- `test/unit/plugins/builtin-conversations.test.ts` resolves this directory as a builtin system
  plugin and checks its contract binding.
- `test/helpers/conversation-store.ts` drives the kernel's contract store over this plugin's
  tool dispatch (`callTool`) in process, for tests that need the runtime's store without a
  server.
