# Tasks plugin

Scope: `packages/tasks/`. An implementation of the tasks contract
(`contracts/tasks/CONTRACT.md`, `ai.nimblebrain.tasks` 1.0): an Agent Plugin with one MCP
server, on the local filesystem, its screen and its skill. The runtime binds it by default as
a system plugin (`src/config/plugins.ts`), starts its server over stdio, and runs its due work
through its run worker (`src/runtime/AGENTS.md`, "The run worker"). How to run it standalone is
in `README.md`.

## Boundaries

- **Never import the kernel.** This package imports only `packages/server-sdk` and the types
  emitted beside the contract document, and reads the document
  (`schemas/contracts/tasks/v1/contract.json`, `types.d.ts`). Each handler takes the input its
  schema checked as `Input<T>` (`src/contract.ts`), never `any`. The screen (`ui/`) is its own
  package. Biome refuses any other import that leaves the package.
- **The contract document is the interface.** `tools/list` serves each tool's schemas from the
  document unchanged, inputs are validated against them (formats asserted), and visibility,
  unattended and grant marking come from it. Private answers are checked against their closed
  schemas before they leave (`server.ts`). Changing a tool's shape is a contract change.
- **`plugin.json` and `mcp.json` follow Agent Plugins 1.0.0**; NimbleBrain's declaration is only
  `extensions["ai.nimblebrain"].implements`. Trust, presence and location are the operator's.
- **The authoring guide is `skills/task-authoring/SKILL.md`**, in the format's skills layout. A
  host that loads a plugin's skills reads it (NimbleBrain binds it to `tasks__*`), and the server
  serves its body, without the frontmatter, as its `instructions`, so an MCP client that loads
  no skills learns the same order of calls. A change to how the tools are used is a change to
  that file. Every JSON example in it is a call the contract accepts (each cron with its
  `timezone`), which `test/unit/plugins/tasks-skill-examples.test.ts` checks against the
  contract's `create` input.

## Calls

- **The context is the host context**, read by `packages/server-sdk`, believed only from an
  authenticated host transport (`src/main.ts`): stdio by construction; HTTP by
  `Authorization: Bearer $NB_TASKS_TOKEN` (at least 32 characters, `host` on every tool, so
  HTTP listens on loopback and warns otherwise).
- **Every `tools/call` is decided in one order** (`src/server.ts`): `unknown_tool`, `forbidden`
  (private tool, principal not `host`), `unattended_refused` (public tool marked refused, call
  with `unattended: true`), `invalid_input`, `scope_missing` (public tools, `offer_event` and
  `store_grant` need a workspace and an owner; the other private tools a workspace; every tool
  the context's `now`), then the tool. A private tool called by the host with
  `unattended: true` runs: the contract has no private code for it.
- **Errors are `{ code, error }`**; `code` is the contract's, and the text is this server's own
  (`LEADS` in `src/contract.ts`), which nothing asserts.
  An unexpected failure answers `internal_error` (private) or a JSON-RPC internal error
  (public) with a fixed message; its detail goes only to stderr.

## The clock rule

No call reads a clock. Every instant a call decides on or records is the call's context
`now` (`Caller.now`, `src/public.ts`; a call without one is `scope_missing`) or an argument:
`due`'s `until`, an outcome's `startedAt`/`endedAt`, an event's `receivedAt`, a read's
`since`. `createdAt`/`updatedAt`/`requestedAt`, `upcoming`'s window and `stats`' default
`since` use the call's `now`. A later `due` page is judged at the first page's `now`, which
its cursor carries. A schedule check that needs no clock (an unknown timezone, a cron that
matches no date) is decided at write time, and so is a once at or before the call's `now`. A
once's lateness is decided only on the `due` that would produce it: whether the host was
down at its time is knowable only there. Retention is the one decision outside any call: it
runs on this process's own timer and clock (`startRetention`, `src/server.ts`; see Storage).

## How the run flow is kept (`src/flow.ts`)

- **Occurrences.** A timed schedule's next occurrence is the definition's `nextRunAt`. Saving or
  changing a schedule clears it, and the next `due` anchors it on its `now` (a cron's next fire
  after `now`, an interval at `now`, a once at its `at`). Its ref and key are
  `s:<definition uid>:<epoch ms>`: a moved time is a new key, and a claim of the old one
  answers skip. Every other run (`run`, a batch item, a pending event occurrence) is a queued
  run record; its ref is `r:<run id>`, its key that plus `@<notBefore ms>`.
- **`due`** anchors, retires a once not yet listed whose `notBefore` is more than
  `ONCE_GRACE_MS` (1 h) before its `now` (recorded skipped: missed; never listed), and lists
  occurrences at or before `until`, ordered by (`notBefore`, key),
  paged by a cursor that encodes that position and the first page's `now`. `cancel` is every begun run asked to stop whose
  `end_run` has not landed, whole on every page. `nextAt` is the earliest occurrence it owes
  after `until`, the same on every page. It writes only when it anchors or retires an
  occurrence (a schedule placed, a once marked listed or missed); otherwise the store's
  unchanged-state check writes nothing.
- **Fencing** (`state.fences`, per ref): the highest token and what it was answered. The same
  token repeats the answer (a run's task id, grant and work spec are read back from the answer blob); a
  lower one is `token_stale`; a higher one after a run was answered marks that run
  interrupted, provisionally, and answers skip with `interrupted: { runId, token }`, the token
  that received its work. Every later claim answers the same `interrupted` until that run's
  `end_run` lands, so a second takeover never strands it. `end_run` is accepted from
  the run's token only, first-wins: an ended run answers its stored notices.
- **Revisions and grants pending** (`src/records.ts`): a call that states `allowedTools`
  (`create`, `update` with them, an inline `run` or `run_batch`) raises the definition's
  `revision`, answered as `task.revision`, and records `pendingInstance` (this process's
  `Tx.instance`). `store_grant` stores a grant only for the current revision (another is
  `grant_stale`; the same grant again is a no-op) and records `grantRevision`. Pending
  (`grantPending`) is keyed to the latest save, never counted: this process recorded it and
  `grantRevision` is not `revision`. While pending, `due` lists none of its work and `begin_run`
  of its work answers skip `grant_pending`, recording and disabling nothing. A save made while the task had work a `due`
  may have listed (a queued run, a placed `nextRunAt`) bumps `generation`, which every ref
  carries as `~<n>`, so that work is listed again under a new key after the grant lands (the
  host's queue settled the old key on the skip), and a claim of an older generation skips
  without ending anything. A marker left by an earlier process is not pending.
- **Only a grant for the current revision runs**: not pending, `begin_run` answers skip
  `grant_missing` with no grant, `grant_invalid` with one for an earlier revision; either records
  the run skipped and disables the definition with a notice (a scheduled
  one moves `nextRunAt` on, a batch run pauses its batch). That is the crash backstop: a
  restart between a save and its `store_grant`.
- **What a claim checks**: scheduled: the occurrence is still `nextRunAt`, the task enabled,
  not already running, its budget not spent. A once listed by a `due` (`onceListed`) is never
  judged late again: it runs however long the host's queue held it; requested: the run still
  queued, the task still there, an event run's task still enabled with an event schedule, no
  other non-batch run of the task running, the budget not spent. A refusal is recorded skipped
  (a scheduled one moves `nextRunAt` on); a batch run refused for its budget or a deleted task
  pauses its batch.
- **The work spec** carries the prompt, input, events as `notes` (JSON arrays of their
  presentation, packed into at most 8 notes), the output schema, `allowedTools`, `skills`, the
  definition's limits, model, thinking effort, spend accounts (`task-budget:<uid>@<window>:<unit>`
  per token cap, `task-batch:<batch id>` in USD), `exclusiveKey: task:<uid>` (none for a batch
  run) and the trigger. No prompt text wraps any of it.
- **`end_run`** derives the record from the outcome (`src/runs.ts`): its start (the outcome's,
  except an `interrupted` close keeps the `begin_run`'s context `now`, since that host never saw the run), status, execution,
  unrecovered tool failures, the output-schema verdict; then the task's state: run count,
  budget window usage, last run, the failure streak (backoff, auto-disable, the one run-failed
  notice per stretch), a once retired, the next occurrence; then the batch's item.
- **Grants**: the host stores them with `store_grant` after a person's successful `create`,
  `update`, or inline `run` or `run_batch` that states `allowedTools`, which answer `task: { id,
  allowedTools }` at the document's pointers (`grantSubject`, `src/public.ts`). `store_grant`
  replaces the stored grant of the caller's own task (another owner's is `task_not_found`),
  ends its wait (above) and raises the change hint, so the host claims the work it held. No public call reads or writes a grant; `delete` drops it with the definition. It
  leaves the plugin only in `begin_run`'s run answer, beside the run's `taskId`; views are built
  field by field (`src/views.ts`) and notices carry ids only.
- **The change hint** `tasks://due/<workspaceId>`: the store raises a change after any
  committed call that alters what `due` answers (a definition saved or deleted, a run asked
  for or cancelled, a batch moved, an event accepted, a run ended), and the transport sends
  `notifications/resources/updated` for that URI: HTTP through the handler's listen bus,
  stdio through the connection's server (only to a subscribed URI on a 2025-era connection).
  Reading or subscribing is the host's alone, for its own workspace (`hintRefusal`); a
  `subscriptions/listen` is checked at the entry (`src/main.ts`), before the SDK's listen
  router, which has no hook. A stateless 2025-era HTTP connection cannot receive the hint.

## Storage (`src/store.ts`)

- **Layout:** `<data>/workspaces/<workspaceId>/state.json` (definitions with their grants,
  open runs, fences, batches and their items, idempotency keys, and the ended-runs log's file
  and committed length), `runs-<n>.jsonl` (ended runs, one record per line),
  `blobs/<name>.json` (write-once: a run's input, the answer `begin_run` gave, a run's result,
  a batch's inputs).
- **`state.json` is the only commit point.** A call changes the workspace in memory; then its
  blobs are written, its ended runs appended to the log, and `state.json` replaced atomically
  (fsynced, renamed) with the log's new length. An append is committed by that replace and by
  nothing else, so the log never holds more or less than the state says. A call that throws
  evicts the workspace from memory.
- **A call that changed nothing writes nothing.** The commit compares the state's
  serialization with the one last committed or loaded; equal, with no blob, ended run or
  compaction, it writes no file and makes no directory, so the host's `due` poll costs no
  fsync. Mutators change plain objects across modules, so a dirty flag would rely on every
  site setting it; the comparison can only over-detect (a reordered key), never miss.
- **Loading cuts the log to its committed length** before anything reads or appends: an
  append whose commit never landed, or a torn tail, is gone, and the host's retry records the
  call once. Compaction (retention) writes the log whole to the next generation's file, which
  the replace naming it commits; log files the state does not name, and blobs no record names,
  are removed on load.
- **One process owns a data directory.** All I/O is synchronous, so one process's calls never
  interleave; two processes on one directory are not serialized. The workspace id is the only
  path segment taken from a call.
- **Retention** (`--retention-days`, default 180) runs on its own hourly timer, on this
  process's clock, over every workspace the store holds (`startRetention`, `retain` in
  `src/flow.ts`): ended runs and their blobs, fences and keys; skip fences and event dedup
  entries as old; one-offs with no runs left last saved (`updatedAt`) before the cutoff. Never an
  open run, a run of a running or paused batch, or a one-off a batch names. Batches are kept.
- **Owner-keyed state never reaches a prototype.** `state.tasks` is keyed by the caller's owner
  id, so it is read with `own` and written with `setOwn` (`src/records.ts`): an owner named
  `__proto__` or `constructor` is a record like any other.

## The screen

`ui://tasks/panel` and `ui://tasks/card` (`text/html;profile=mcp-app`) serve the built
`ui/dist/index.html` (`--screen` names another), the card marked with
`<meta name="nb-tasks-view" content="card">`; a placeholder page when it is not built. `ui/`
is its own package, installed, built, tested and typechecked with the platform app UIs, and
built in the image (the Dockerfile). The handshake carries `_meta["ai.nimblebrain/host"]` with
the sidebar placement (`HOST_META`), through the server SDK's `declareHostMeta`.

## Behaviour worth knowing

- **Judging is not here** (CONTRACT.md §15): no criteria, judge, `assess`, `judges`, person's
  verdict or `onPoorResult`. A deliverable that fails its output schema reads `Poor result` and
  raises a notice.
- **Ids are minted** (`task_<16 hex>`, a one-off `oneoff_<hex>`, its hex from its idempotency
  key's hash when it has one), never derived from the name. A saved task's name is unique per
  owner (`savedTaskNamed`): `create` and a rename to a taken name answer `task_exists`, so a
  model retrying a lost `create` saves one task.
- **`allowedTools` is required** on every definition (`["*"]` is every tool) and an update
  replaces it, never clears it: the grant signs the list as saved.
- **Limits of its own** answer `quota_exceeded`: 1,000 saved tasks per owner
  (`MAX_SAVED_TASKS`) and 20 open (running or paused) batches per owner (`MAX_OPEN_BATCHES`).
- **`delete` cancels the task's open runs**: its running or paused batches are cancelled, a
  queued run ends cancelled, a begun one is asked to stop (listed in `due`'s `cancel`).
- **A cursor it did not give** (`list`, `runs`) answers `invalid_input`.
- **`run` answers at once** with `{ runId, taskId }` (and `task` for an inline definition); the
  run is queued and followed with `run_result`. No queue position, no synchronous wait, no MCP
  Tasks handle.
- **`run` refuses a task that already has a run** (`activeRunOf`, `src/records.ts`): one
  outside a batch running, or a `run` still queued, is `conflict` naming it, so the caller
  learns at once. The claim's `Already running` skip stays as the backstop for what the
  call cannot see (a scheduled or event run that begins first).
- **Instants are the host's.** A schedule is placed on the next `due`, not at write time. An
  `at` at or before the call's `now` is refused at write (`invalid_input`): the host's clock
  has passed it. A later `at` is judged on the `due` that
  would produce it: within its grace it is listed and runs, past it it is missed. A once
  produced in time runs however long the queue holds it; only one first seen past its grace
  (the host was down) is missed.
- **Budget windows are UTC calendar days and months.** A spent window refuses every claim
  (recorded skipped), whatever triggered it.
- **`grant_invalid` and `membership_revoked` disable the definition at once** with a notice; the
  owner's next `update` that states `allowedTools` re-stamps it and `enabled: true` turns it
  back on. The screen's switch states the task's tools when it turns one on, and its editor
  always saves them, with "All tools" an explicit choice (`["*"]`), never an empty field.
- **Every auto-disable raises a notice** (failure streak, budget, grant, fire ceiling).
- **The fire ceiling is judged when an event arrives**, on the offer's context `now`, and refuses that event
  (`denied`, `event_fire_ceiling`).
- **Event runs carry their events as `notes`** (data); the host frames them.
- **Writes do not validate what only the host knows**: a model reference, `allowedTools` globs,
  and skill names. The host's unattended rule keeps a run from the tools that author or start
  work. The one check on `allowedTools` reads this contract's own tools (`unrunnableTools`,
  `src/public.ts`): `create`, `update` (only the list it is given, so a task saved earlier can
  still be paused) and an inline definition refuse an entry that names only `tasks__<tool>`
  tools marked refused unattended, since a run could never call one and the host drops it.
- **A run's failures keep their reasons**: `toolFailures` (on the run view and `stats`'
  `recent`) is each tool in `unrecoveredToolFailures` with its last failed call's
  `errorReason`, so the screen can say why a run needs the person without reading its result.
- **Unrecovered tool failures are judged per tool name**, since the outcome carries no call
  input: a failed call is recovered by any later success of the same tool (a `bad_input` call
  by the next call that is not itself `bad_input`).
- **Batch runs leave the task's schedule alone**: they count toward its runs and token budget,
  never its last run, next occurrence or failure streak. A batch's default concurrency is 2.
- **`delete` of an absent task answers `deleted: false`**; `cancel` of an unknown run is
  `run_not_found`, of an ended one `cancelled: false`.
- **Retention is the server's flag** (`--retention-days`, default 180), judged on its own
  clock; the built-in binding runs the default.

## Tests

- `test/integration/tasks-plugin-default.test.ts` boots the runtime with its defaults and
  drives the plugin through the kernel: grants, run now, schedules, cancel, events, batches,
  notices, forged authority, unattended refusal, the public-only runner at `/mcp/<wsId>`, and
  workspace delete; `test/integration/tasks-off.test.ts` covers tasks off and chat off.
- `test/integration/tasks-plugin-conformance.test.ts` runs the contract's runner
  (`contracts/tasks/runner/conformance.ts`) against `bin/nb-tasks --http` in full mode (every
  case passes) and public-only mode (only `no private tool is listed` fails, which holds a
  host's door, not an implementation), and checks the credential, the address, stdio and the
  handshake placement.
- `test/unit/plugins/tasks-plugin.test.ts`: the store's commit point and recovery, the
  failure policy, once schedules, budget windows, a batch's budget stops, retention on its own
  timer and its guards, internal failures. Its `call` plays the host: it stores a grant after
  each successful definition-saving call, as the kernel does.
- `test/unit/plugins/server-sdk-handshake.test.ts` guards `declareHostMeta` against an MCP SDK
  that renames the members it wraps.
