# The tasks contract, `ai.nimblebrain.tasks` 1.2

An implementation of this contract holds a deployment's unattended work: task definitions,
their schedules, their runs and their batches. The **host** (the NimbleBrain runtime) owns the
clock, the work queue and the door every run goes through; it asks the implementation what is
due and what each run is, and reports how each ended. People and agents use the
implementation's public tools and screen.

The contract is two things: this file, and one JSON document,
[`schemas/contracts/tasks/v1/contract.json`](../../schemas/contracts/tasks/v1/contract.json),
published at its `$id`. The document holds the identity, version, cardinality, every tool with
its visibility, unattended and consent marking, annotations and its input and output schema, the
schemas tools share, and the closed list of errors. It is language-neutral. The TypeBox sources
it is emitted from (`source/`) are where it is authored, not part of it.

The key words MUST, MUST NOT, SHOULD and MAY are as in RFC 2119.

## 1. Identity, location, cardinality, tools

```json
{ "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://schemas.nimblebrain.ai/contracts/tasks/v1/contract.json",
  "contract": "ai.nimblebrain.tasks", "version": "1.2", "cardinality": "singleton",
  "tools": { "create": { "visibility": "public", "unattended": "refused",
                         "consent": { "scope": "definition", "subject": "/task/id",
                                      "statedTools": "/manifest/allowedTools" },
                         "input": { "$ref": "#/$defs/create_input" },
                         "output": { "$ref": "#/$defs/create_output" } }, "…": {} },
  "errors": { "public": ["…"], "private": ["…"] },
  "$defs": { "create_input": {}, "…": {}, "work_spec": {}, "run_outcome": {},
             "occurrence": {}, "notice": {}, "run_labels": {} } }
```

- **`contract`** is the identity: a permanent reverse-DNS name, the name a plugin's
  `implements[].contract` uses. **`$id`** is where the document lives, stated in it and never
  derived from `contract`.
- **`version`** is `major.minor` (§15). **`cardinality`** is `singleton`: an instance has at
  most one enabled implementation, and a host that finds two refuses to start.
- **An implementation is one MCP server.** It serves every tool the document names, each with
  the input and output schema its `$ref` names in `$defs`. It MAY serve more; a client ignores
  what it does not know.
- **Shared schemas** are `$defs` entries under their own names: `occurrence`, `work_spec`,
  `run_outcome`, `notice`, `run_labels`. Only private tools refer to them, as `#/$defs/<name>`, and a server
  lists such a schema with the shared `$defs` it names bundled beside it. `run_labels` is
  referred to by no tool: it states the bounds of a run's labels (§7), which the work spec's
  `labels` repeats and a definition's `labels` is checked against. A public tool's
  schema is whole, with no `$ref`, so any MCP client reads it.
- **Each tool is `public` or `private`** (§3), **each public tool `allowed` or `refused`
  unattended** (§10; a private tool carries no `unattended` marking, since no run reaches one), and
  **the public tools that save a definition carry a `consent` marking** (§9): what a run
  consent admits (`scope`), where the host reads the definition's id in the call's result, and
  where the caller states its tools.
- **Every public tool states its MCP `annotations`** in its entry, and a server lists the tool
  with exactly those. They are stated, never derived from another marking: a client decides
  from them whether a call reads, writes or destroys. A private tool carries none. The
  annotations below are `readOnlyHint: true` (read), `readOnlyHint: false, destructiveHint:
  false` (add: saves or starts work, removes nothing) and `readOnlyHint: false,
  destructiveHint: true` (change: patches, stops or removes what is stored).

| Tool | Visibility | Unattended | Consent | Annotations | Operation |
|---|---|---|---|---|---|
| `create` | public | refused | yes | add | Save a task definition |
| `update` | public | refused | yes | change | Patch a definition; `null` clears a field |
| `delete` | public | refused | | change | Delete a definition and cancel its open runs; its run history stays |
| `list` | public | allowed | | read | One page of the caller's tasks |
| `status` | public | allowed | | read | One task's definition, state and recent runs |
| `run` | public | refused | inline | add | Ask for a run of a task, or of an inline one-off; answers its `runId` |
| `run_result` | public | allowed | | read | One run by id, in whatever state it is |
| `runs` | public | allowed | | read | Ended runs, newest first, filtered |
| `cancel` | public | refused | | change | Cancel one run, queued or in flight |
| `upcoming` | public | allowed | | read | Runs in flight and asked for, and the coming fires |
| `stats` | public | allowed | | read | Per task, runs and verdicts since an instant |
| `run_batch` | public | refused | inline | add | Run one task, or an inline one-off, over many inputs |
| `batch` | public | allowed | | read | One batch and a page of its item results |
| `batches` | public | allowed | | read | The caller's batches |
| `batch_control` | public | refused | | change | Pause, resume, cancel, or re-run a batch's failures |
| `due` | private | — | | — | The occurrences due in a workspace, for the host to enqueue, and the runs to stop |
| `begin_run` | private | — | | — | A claimed occurrence: skip it, or the run to execute |
| `end_run` | private | — | | — | Record how a run ended; answers the notices to deliver and the run as it recorded it |
| `offer_event` | private | — | | — | Offer a routed notification to a task |
| `record_delivery` | private | — | | — | Record how one delivery target of an ended run ended; answers the notices to deliver |
| `delete_runs` | private | — | | — | Remove the runs of a workspace that ended before an instant, a bounded batch per call |
| `delete_workspace` | private | — | | — | Purge every owner's tasks, runs and batches in a workspace |

"inline": the tool carries the marking, and its result holds what the marking points at only
when the call gave an inline `definition` (§9).

## 2. Scope and principal

**Every call carries the host context** ([`contracts/host-context/CONTEXT.md`](../host-context/CONTEXT.md)).
No schema in this contract has a workspace, owner, principal, clock or version input. This
contract reads `principal`, `workspaceId`, `ownerId`, `now`, `unattended` and `contractVersion`.

- **Public tools and `offer_event` are walled to one workspace and one owner.**
  A task belongs to the owner and workspace of the call that created it.
- **`due`, `begin_run`, `end_run`, `record_delivery`, `delete_runs` and `delete_workspace` are
  walled to one workspace** and carry no owner: they read or write every owner's records there.
  `begin_run` names a run's owner, and the host acts as that owner only when it holds that
  owner's run consent for the run's task (§9).
- **Out of scope is indistinguishable from absent.** Another owner's or another workspace's
  task, run or batch answers exactly as one that does not exist (`task_not_found`,
  `run_not_found`, `batch_not_found`; left out of lists).
- **Every call is judged at its context's `now`** (§6), so every tool needs one.
- **A call missing what its tool is walled to, or missing `now`, reads and writes nothing**:
  `scope_missing`.
- **Workspaces are the host's.** The implementation never decides whether a workspace exists;
  it creates whatever storage it needs on first use, and a workspace it holds nothing for reads
  as one with no tasks. Keeping tasks out of a deleted workspace is the host's invariant.
- **The principal** is `host` (the runtime) or `person` (a user, directly or through an agent).
  A call that names no principal is not `host`.

## 3. Public and private tools

**Public tools accept either principal. Private tools accept only `host`. A private tool called
by any other principal fails `forbidden`, checked before the input and the scope, and nothing
is read or written.** A host never offers private tools to agents and never lists them where
agents or MCP clients connect; the server's refusal is what makes them unreachable. A host MAY
expose the public tools under its own names (`tasks__<tool>`); the tools, schemas and behaviour
are unchanged.

## 4. Definitions, runs, batches, outputs and the screen

The public tools' behaviour, where a schema cannot state it.

- **A definition** is `{ manifest, body }`: `manifest` the settings, `body` the prompt. `update`
  patches: an omitted field keeps its value, `null` clears it.
- **A task's id is minted by the implementation** when the definition is saved, matches
  `^[a-z0-9][a-z0-9_-]{0,63}$`, and is stable for the definition's life. It is never derived
  from the name, so a rename keeps every reference and consent that names the task, and a
  saved task's id is never reused: a task deleted and created again under the same name is
  another task. A keyed one-off's id may be derived from its `idempotencyKey`, so a repeat
  names it again (§13).
- **A task's id is unique among the owner's tasks in the workspace.** Ids are minted so two
  owners' tasks do not share one either: an id derived from caller input (a one-off's
  `idempotencyKey`) is derived from the owner as well. Run consent does not rely on it, since
  the host keys each record by owner as well as by task (§9).
- **A name is unique among the owner's saved tasks in the workspace.** `create` with a name
  one of them already has fails `task_exists` and writes nothing, so a model that retries a
  `create` whose answer it lost learns that the task exists instead of saving a second one.
  `update` may rename a task; a name another of the owner's saved tasks has fails
  `task_exists`. Names compare exactly. A one-off's name only labels it and need not be unique.
- **Bounds.** `name` is at most 200 characters, `description` at most 2000, and `body` at most
  65,536. `allowedTools` holds 1 to 100 entries of 1 to 256 characters each, and `skills` 1 to 5
  of 1 to 256. The schemas state each. `outputSchema` is at most 64 KiB (65,536 bytes) in
  serialized size, which no schema keyword states: a larger one fails `invalid_input`. A saved
  definition therefore always fits the work spec its runs are answered with (§7).
- **Serialized size**, wherever this contract bounds a JSON value by it, is the UTF-8 byte
  length of the value's JSON text with no insignificant whitespace and no escapes beyond those
  JSON requires: `"` and `\` escaped, a control character as its two-character escape where
  JSON has one (`\n`) and `\u00xx` otherwise, every other character as itself, and a number
  in its shortest form that reads back as the same value. Member order does not change it.
  It is the length of the value's RFC 8785 (JCS) serialization, and of ECMAScript's
  `JSON.stringify(value)` with no indent.
- **`allowedTools` is required on every definition** (`create`'s manifest and an inline
  `definition`'s), with at least one entry; `update` replaces it and never clears it. `["*"]`
  means every tool the host lets a run reach: stated, never implied by an absent list, because
  the host records the list as written as its owner's run consent (§9), so the person who saves
  the task decides it. An `update` that states `allowedTools` records the new list (§9); one
  that omits it (a rename, a body edit) keeps the consent recorded before, which still covers
  the tools it did not change.
- **The schedule** is written as exactly one of `{ cron, timezone }`, `{ at }`,
  `{ intervalMs }`, or `{ match, debounceMs?, maxFiresPerHour? }` (fires on routed
  notifications, §5.6), or left out (runs only when asked). A cron always names its IANA
  timezone. A read returns the schedule as one object holding the keys of the form it was
  written in. `enabled` gates the schedule and events; `run` runs a disabled task.
- **`deliver`** names up to 5 tool calls the host makes as the task's owner after each run that
  completes (§5.9). Each target is `{ tool, input? }`: `tool` one tool's exact name, which some
  `allowedTools` entry matches by the host's glob grammar (host-context §6), and `input` its
  arguments, at most 16 KiB in serialized size, whose strings may use `{{task}}`, `{{headline}}`,
  `{{output}}` and `{{link}}` and no other `{{name}}`. A save that breaks any of these fails
  `invalid_input`. `update` replaces the list; `null` clears it.
- **`labels`** maps label keys to the names of top-level `inputSchema` properties
  (`{"lead": "leadId", "campaign": "campaignId"}`); each run's work spec carries, under each
  key, the value its input gives that property (§7). A save fails `invalid_input`, writing
  nothing, when a key breaks the key bounds of `run_labels` or is `task` or `batch` (the
  implementation sets those itself), when a mapped property is not in `inputSchema.properties`,
  when its schema is not `{"type": "string"}` with `minLength` at least 1 and `maxLength` at most
  the value bound of `run_labels`, or when the mapped keys with `task` and `batch` exceed its
  count. So no input the task's schema accepts produces labels the host refuses. `update`
  checks the definition as patched (a new `inputSchema` against the saved mapping too), replaces
  the map, and `null` clears it. A mapped property the input leaves out gives no label.
- **A token budget** (`tokenBudget`) caps the tokens a task's runs spend per UTC calendar day,
  per UTC calendar month, or in total. The implementation enforces it through the run's spend
  accounts (§7), and disables the task when it is spent.
- **`allowedTools` and `skills` are opaque to the implementation.** It stores them and puts them
  in the work spec, `allowedTools` exactly as saved; only the host matches a glob or resolves a
  skill. One rule reads this
  contract's own tools: `create`, `update` (the list it is given) and an inline `definition`
  refuse with `invalid_input`, naming them, the `allowedTools` entries that begin `tasks__` and,
  read by the host's glob grammar (host-context §6), match at least one `tasks__<tool>` (§3) and
  only tools marked `refused` (§10). No run can call such a tool, so the entry only hides that from the author. An
  entry that also matches a tool runs may call (`tasks__*`), or names another server's tool, is
  kept as given.
- **A one-off** is a task with `kind: "oneoff"`, created only by `run` or `run_batch` from an
  inline `definition`; `create` saves only `saved` tasks. With an `idempotencyKey`, a repeat
  names the same one-off (§13). A call with a `definition` answers `task: { id, allowedTools }`,
  the one-off it saved, whose id the host records the run consent for (§9).
- **`run`** asks for a run and answers at once with `{ runId, taskId }`; `run_result` reads its
  state and `cancel` stops it. **One run per task at a time**: `run` of a task that has a run
  running, or one a `run` asked for still queued, fails `conflict` naming that run, and asks
  for nothing (a batch's runs and an event run not yet due do not count). A run refused when
  it is claimed (one began first, a spent budget) is recorded `skipped` with its reason. Over MCP's task augmentation, `run` is a task
  whose id is the run id and whose result is `run_result`'s answer once the run has ended; that
  binding is the host's.
- **One status vocabulary.** A run's `execution` (`queued`, `running`, `skipped`, `completed`,
  `incomplete`, `failed`, `cancelled`) says how it ended, or that it has not, and its
  assessment's `verdict` whether its deliverable was acceptable. Both are derived, never
  stored, and `runs` filters on them. A completed run that may have left work undone (a tool
  failure it never recovered from, or told to wrap up at a limit) carries `degraded: true`.
  No output carries words for a run's state: a reader words it from `execution`, `verdict`
  and `degraded`. A task's `lastRun`, `stats`' `lastRun` and `recent`, and a batch item carry
  the same fields.
- **`delete` cancels the task's open runs.** A queued run ends `cancelled` at once; a run the
  host has begun is asked to stop, listed in `due`'s `cancel` (§5.3) until its `end_run`
  lands. A running or paused batch of the task is cancelled with them.
- **Assessment.** In 1.0 the output schema alone assesses a deliverable: `pass` (it matched),
  `fail` (it did not), `not_assessed` (no schema). The verdict `uncertain` is reserved for
  judging (§15). A deliverable that fails its schema raises a notice.
- **A run's result** is its whole deliverable, `structured` (the deliverable parsed against the
  output schema), its activity log (each tool call's name, whether it succeeded, why not, and
  how long it took, in call order; never its input or output), the files it wrote as the host
  reported them, and usage. A run carries `toolUsage` as its outcome reported it (§8),
  beside its model cost.
- **A batch** runs one task over many inputs (at most 10,000), at most `concurrency` at once,
  under an optional `budgetUsd` and `stopWhen` rule (which needs an output schema). Validation
  is all or nothing.
  An item settles with `errorCode: "exceeds_share"` when a run of it holding the whole of what
  was left of the batch's budget stopped with `spendStop: "exhausted"`.
  An item's `toolUsage` sums its runs' (a rerun adds to it), and a batch's sums its items', each
  per server, meter, unit and currency, exactly, as a run's is (§8).
- **Limits of the implementation's own** answer `quota_exceeded` and write nothing (§12). An
  implementation MAY cap the batches an owner has open (`running` or `paused`), so a `run_batch`
  past the cap is refused, and the saved tasks an owner keeps, so a `create` past it is refused.
- **The screen** is two resources, MIME type `text/html;profile=mcp-app`: `ui://tasks/panel`
  (the scheduled-work page) and `ui://tasks/card` (the card shown under a `create` call). Its
  internals are the implementation's.

**Outputs.** A success carries its payload in `structuredContent`; a public tool also carries a
readable rendering in `content`.

- **Every private input and output, every shared schema, and every public input is closed**
  (`additionalProperties: false` at every level, enums closed). A private input is closed by the
  host context's one input rule (host-context spec, §9); the rest so that the host refuses what
  it does not know (§15).
- **Public outputs are open.** A client ignores a field it does not know. A value that names one
  of a set (`execution`, a batch's `state`, `verdict`, `pause.reason`, `errorCode`,
  `scheduleType`, `kind`, `trigger`, an item's `state`) is typed as a string whose description
  lists the values 1.0 defines, because a later minor may add one.
- **A client treats a value it does not know as unknown**: it shows it verbatim, never matches
  it to a known value, and takes none of the actions a known value would. In particular, a run
  whose `execution` it does not know is treated as ended (it stops polling it) and counted
  neither as succeeded nor as failed; a batch whose `state` it does not know is not acted on.
- **Public outputs require only a core** every implementation computes from the contract; every
  other field is optional:

| Tool | Required core |
|---|---|
| `create`, `update` | `task: { id, name, enabled, body, allowedTools }` |
| `delete` | `deleted`, `id` |
| `list` | `tasks[]: { id, name, enabled }`, `nextCursor` (null on the last page) |
| `status` | `task: { id, name, enabled, body, allowedTools }`, `recentRuns[]` (a run) |
| `run` | `runId`, `taskId`; with a `definition`, `task: { id, allowedTools }` |
| `run_result` | `run`; `result: { completedAt, output }` when present |
| `runs` | `runs[]` (a run), `nextCursor` (null on the last page) |
| `cancel` | `cancelled`, `runId` |
| `upcoming` | `running[]: { taskId, runId }`, `queued[]: { taskId }`, `scheduled[]: { taskId, at }` |
| `stats` | `since`, `tasks[]: { taskId, runs, pass, fail }` |
| `run_batch` | `batch`; with a `definition`, `task: { id, allowedTools }` |
| `batch`, `batch_control` | `batch` |
| `batches` | `batches[]` (a batch) |

**Paging.** `list` and `runs` page by an opaque cursor: a client passes `nextCursor` back as
`cursor` with the same filters, unchanged, and never builds or parses one. The implementation
encodes its own position (for `runs`, newest first by `startedAt` with the run's id breaking a
tie), so a page holds at most `limit` entries and following the cursor never repeats or skips
an entry that existed when the first page was read; one added later MAY appear or be absent.
A cursor the implementation did not give (one that does not decode to a position it encodes)
fails `invalid_input` and reads nothing. `batch` pages its items by index, which is already a
total order.

A **run** requires `id`, `taskId` and `execution`, plus `startedAt` unless it is
`queued` and `completedAt` once it has ended; an `assessment`, when present, requires `verdict`.
A **batch** requires `id`, `taskId`, `state` and `counts` (every count). A batch **item**
requires `index` and `state`.

## 5. The run flow

The implementation decides **what** runs and **when it is due**; the host decides **when it
runs**, runs it, and enforces every limit. Nothing runs except through this flow.

### 5.1 Due

1. **The host calls `due({ until, cursor?, limit? })` for each workspace it
   serves**, as `host`, walled to that workspace, judged at the context's `now`. The answer is
   the occurrences in that workspace whose run the implementation has decided is owed and not
   yet begun, due at or before `until`, paged by an opaque `nextCursor` (`null` on the last
   page); `cancel`, the runs to stop (§5.3); and `nextAt` (item 4). **The cursor carries the first page's `now`**,
   which the implementation stores in the cursor it mints, and a later page (sent with the
   same `until`) is judged at that instant whatever its own context's `now`, so one listing is
   judged at one instant. The host MUST call `due` for the workspace again before `until`
   passes.
2. **An occurrence is `{ key, ref, notBefore? }`.** `notBefore` is when it is due, absent for
   at once. `ref` is what `begin_run` is called with. `key` names the occurrence and its
   `notBefore` exactly: an occurrence whose time changes is a new occurrence with a new key,
   and the old one is skipped when it is claimed.
3. **The host enqueues each occurrence** on its work queue, scoped to the workspace, under
   `key`, not before `notBefore`. Enqueueing is idempotent per key, so the implementation lists
   an occurrence on every `due` until it is begun, and a repeat is one item.
4. **`nextAt`** is the earliest `notBefore` of an occurrence the implementation owes after
   `until`, as its records stand at the listing's instant, or `null` when it owes none: the
   next time a `due` would list something it has not listed. It is the same on every page of
   one listing. It is a forecast, never a promise: a later write (a definition saved, a run asked
   for, cancelled or ended, an event accepted, a batch moved) may owe something sooner, and that
   write sends the change hint (item 5). A host MAY sleep until `nextAt` (or until `until` when
   it is `null`) between calls for the workspace, waking on a hint; `until` stays the bound it
   MUST call again before.
5. **The change hint.** The server declares the `resources.subscribe` capability. The host
   subscribes to `tasks://due/<workspaceId>` for each workspace it serves; reading that resource
   answers `{}`. When a workspace's occurrences change (a definition saved, a run asked for, a
   run cancelled, a batch moved), the server SHOULD send `notifications/resources/updated` for
   that URI, and the host then calls `due` for the workspace promptly. It is only a hint: the
   host also calls `due` on an interval, so a lost hint delays work, or a cancel, and loses
   none.
   - **Only `host` may read or subscribe**, and only to the URI of the workspace in its
     context. Any other principal, a URI of another workspace, or a call with no workspace is
     refused with JSON-RPC error `-32602` and `data.code` `"forbidden"`, and nothing is read or
     subscribed.

### 5.2 Begin

6. **A worker claims an item** and calls `begin_run({ ref, token })` as `host`, walled
   to the workspace, judged at the context's `now` (§6). `token` is the claim's fencing token;
   it alone fences (item 8).
7. **The implementation answers a skip or a run:**
   - `{ decision: "skip", reason, interrupted?, notices?, completed? }` for an occurrence that
     is no longer owed (the definition changed, was disabled or deleted, the run was cancelled
     while queued, a budget is spent). It records what its own records need, and the skip
     settles the item. `reason` is diagnostic; `completed` is §5.9's.
   - `{ decision: "run", runId, taskId, ownerId, work }`: the run's id, minted by the
     implementation; the id of the definition it runs; the owner the implementation stored for
     that definition (the caller that saved it); and the work spec (§7). The host looks up the
     run consent that owner recorded for that task (§9).
8. **Fencing is per `ref`.** The implementation keeps the highest `token` it has seen for each
   `ref`. `begin_run` is idempotent per (`ref`, `token`): a repeat answers the same decision,
   `runId`, `taskId`, `ownerId` and work spec. A `token` lower than one already seen for the
   `ref` fails `token_stale` and writes nothing.
9. **At most once.** When a higher token arrives for a `ref` whose run an earlier token already
   received, the implementation MUST NOT answer that run again. It records the run as
   interrupted, provisionally, and answers `skip` with `interrupted: { runId, token }` (the
   earlier token). The host then stops that run if it still runs, and ends it with `end_run`,
   `stopReason: "error"`, `error: { code: "interrupted", transient: true }` and the usage and
   cost its metering recorded for the run, which closes the record, its budget and its notices.
   The host that sends that `end_run` did not start the run, so the outcome's `startedAt` is
   not when it started: the implementation records the run's start as the context `now` of the
   `begin_run` that answered it, and ignores the outcome's. A run that has already ended is
   answered `skip` without `interrupted`, carrying `completed` while it owes deliveries (§5.9).
   A scheduled run that crashed after `begin_run` is recorded, never run again: running it
   again would repeat what it already sent or wrote.

### 5.3 Run

10. **The host checks the answer, then runs the work through its door** (§7). It refuses work
    it cannot honour in full, refuses a run with no run consent (§9), refuses a run whose
    `exclusiveKey` is held, admits it under fair share, and executes it as the answer's owner,
    in the workspace, walled to that workspace's tools and the owner's own, and narrowed to the
    tools both the consent and the work allow. A run refused here still ends: the
    host calls `end_run` with the answer's `runId`, `stopReason: "not_started"` and the reason
    in `error`.
11. **A host whose claim on the item is lost MUST stop the run.**
12. **Cancel is a change, carried by `due`.** `due`'s `cancel` lists the runs in the workspace
    the host should stop: runs the host has begun (a `begin_run` answered them with a run) and
    whose `end_run` has not landed, never any other id. The implementation lists a cancelled
    run on every `due` until the host's `end_run` for it lands, so a missed answer is repeated,
    and every page of one listing carries the same list. It holds at most 1000 runs: with more
    owed, any 1000 of them, and each of the rest once an earlier one ends. A host's admission
    keeps far fewer in flight in one workspace. Cancelling sends the change hint
    (§5.1), so the host calls `due` promptly. The host stops each listed run it holds, and that
    run ends with `stopReason: "cancelled"`. A run not yet begun is cancelled in the
    implementation's own records, and its claim is skipped.

### 5.4 End

13. **The host calls `end_run({ runId, token, outcome })`** once the run ends, however
    it ended (§8), with the token whose `begin_run` answered the run. The implementation records
    the run, derives its execution, assessment and failure streak, decides the next
    occurrence (a backoff, a retry, a batch's next item), and answers `{ notices, recorded }`.
    `recorded` is the run as it is recorded: its `taskId`, its `trigger`, how a read of the
    run answers it (`execution` and `degraded`, §4), and the `stopReason` and `error` (code and
    `transient`, never the message) of the outcome that stands. The host learns from it what
    stands, since the outcome it sent says only how the run stopped, and may not be the one kept.
14. **`end_run` is first-wins, and every answer is the same.** The first `end_run` accepted
    for a run stands and replaces a provisional interrupted record. A later one with the same
    token (a retry, or a dying worker racing the host's `interrupted` report) records nothing
    and answers what the first answered: its notices, and `recorded` for the run as the first
    left it, whatever outcome the repeat carried. So a host whose first reply was lost reads
    the record from its retry, and a host that sent two ends for a run reads the same record
    from both; counting a run once is the host's, by run id.
    Any other token fails `token_stale`. An `end_run` for a run `begin_run` never answered,
    or one `delete_runs` removed, fails `run_not_found`.

### 5.5 One run per task

The implementation names the key that excludes concurrent runs (`exclusiveKey`, opaque to the
host), typically one per task; a batch's runs name none or keys of their own. The host runs at
most one run per key per workspace at a time, across every process. The implementation decides
what a refused run (`not_started`, `exclusive_busy`) means for its records.

### 5.6 Events

A workspace admin's route names a task; the host offers each notification that reaches the
route with `offer_event({ taskId, event })`, as `host`, walled to the workspace and
the route's author (the task's owner), judged at the context's `now`. The event carries its
presentation only (`id`, `source`, `name`, `level`, `title`, `subject`, `body`,
`receivedAt`), never the connector's data. `title`, `subject` and `body` are each at most 8000
characters, the bound of a work spec's `notes` entry, which carries them to the run.

- **`{ accepted: true }`** means the implementation recorded the event durably before it
  answered. **`{ accepted: false, outcome, classification, reason }`** refuses it: `skipped` for
  a condition that clears on its own (the task is off, or its `match` does not want it),
  `denied` for a configuration only a person changes. `classification` is machine-readable
  diagnosis and decides nothing. Either answer MAY carry `notices`.
- **A burst is one run.** An accepted event joins the task's pending event occurrence, due at
  the context `now` of the first event's `offer_event` plus the task's `debounceMs`. Events
  are deduplicated by (`source`, `id`) until a `delete_runs` whose `endedBefore` is later than
  the `now` the event was accepted at (§5.8). The run carries them in its work spec's `notes`.
- **The fire ceiling ends a loop.** A task that would pass `maxFiresPerHour`, counted on the
  context's `now`, is disabled and the event refused.

### 5.7 Workspace deletion

**`delete_workspace({})`** is the workspace purge of the host-context spec (§10): walled to the
workspace with no owner, it purges every owner's tasks, runs, batches and keys in the
workspace, and any storage held for it, and answers `{ removed: { tasks, runs, batches } }`,
how many of each it removed across every owner. Idempotent: a repeat answers zero counts.

### 5.8 Run retention

How long ended runs are kept is the host's decision: the host computes a cutoff and the
implementation deletes.

**`delete_runs({ endedBefore })`** is walled to one workspace, with no owner. It removes runs that
ended before `endedBefore`, earliest first, with their inputs, results, recorded deliveries,
fences and the idempotency keys that name them. It also removes skip fences and event-dedup entries recorded before it, except
a skip fence whose `interrupted` names a run still open, which stays until that run is removed; and
one-offs last saved before it that have no run left. Removing a fence never makes an occurrence owed
again: a later `begin_run` for a removed run's `ref` answers `skip`.

- **A run ended at its outcome's `endedAt`**, or, if it never began, at the `now` of the call that
  ended it.
- **It never removes** an open run, a run of a `running` or `paused` batch, a saved task, a batch,
  or a one-off a batch names. A task's state (last outcome, counts, budget usage, streak) does not
  change.
- **One call removes at most 1000 runs and 1000 one-offs**, and answers
  `{ removed: { runs, tasks }, more }`. `more: true` means another call with the same input would
  remove something, and this call removed at least one. It MAY remove fewer. `more: false` means a
  repeat would remove nothing.
- **Each call is atomic.** A repeat is safe, as are concurrent calls.
- **`endedBefore` after the call's `now`** fails `invalid_input`.
- **A host SHOULD name an `endedBefore` at least one day before the call's `now`.** A removed event
  run no longer counts toward the fire ceiling (§5.6), a removed event-dedup entry no longer stops a
  repeat, and an `end_run` repeated for a removed run fails `run_not_found`.
- **An implementation MUST NOT remove this data by age on its own.** A storage limit answers
  `quota_exceeded`.

### 5.9 Delivery

A definition's `deliver` (§4) makes a completed run deliver its result itself: an email to its
owner, a chat message, any tool call. The implementation answers the targets in the work spec;
the host makes the calls and reports each one's end. Nothing here names a channel.

- **The work spec carries the targets** (§7), each `input` with `{{task}}` replaced by the
  task's name: that is the definition's fact, so the implementation fills it in. A batch's runs
  carry none. Placeholders are rendered in every string of `input`, keys included, as text,
  with no escaping; `{{ name }}` is spaced freely.
- **Only a run that ends `complete` delivers.** After its `end_run` is acknowledged, the host
  renders the run's own placeholders in each target's input: `{{headline}}` (the first sentence
  of the output's first non-blank line, a Markdown heading's `#` marks dropped, at most 100
  characters, cut at a word boundary with `…` when longer), `{{output}}`
  (the whole output) and `{{link}}` (where a person reads the run; empty when the host cannot
  build one). A run that ends any other way delivers nothing: it already raises its own notice
  (§11), and its partial output is not a result to send.
- **A later claim of the run's `ref` hands the deliveries over again.** While the run ended
  `complete` and a target of its work has no record, the skip answering it (§5.2 item 9) carries
  `completed: { runId, taskId, ownerId, work, output }`: the work spec the run was answered and
  its output. The host enqueues those deliveries as after an acknowledged `end_run`, so a lost
  acknowledgement, or a host that stopped before enqueueing, loses none.
- **Each target is a tool call as `ownerId`, made through the host's unattended dispatch**, so it
  passes the gates a run's own calls do: the owner is a member now (else `skipped`), the tool is
  not one the host refuses to unattended calls, and the workspace wall and the owner's
  permissions hold. **A delivery never reaches a tool its run could not**: the host calls the
  tool only when it matches a glob in the owner's run consent for the task (§9) and one in the
  work's `allowedTools`, read again at each attempt, else the target ends `denied`.
- **Delivery is at least once.** A call that does not complete (an error, a timeout, a lost
  claim) is tried again, at most three times in all: at once, a minute later, four minutes after
  that. A call that timed out may have run, so a target can be called twice. A refusal is not
  tried again, nor is a tool error the tool marks not retryable.
- **`record_delivery({ runId, index, tool, status, attempts, error? })`** reports how one
  target ended: `delivered`, `failed` (every attempt failed), `denied` (a gate refused it: only a
  person changes that) or `skipped` (the owner is not a member now); `index` its position in
  the work spec's `deliver`; `error`, unless delivered, the host's class for why, never the
  tool's text. Walled to the workspace with no owner. The first record for a run and `index`
  stands: a repeat records nothing and answers the first's notices. A run whose `end_run` has
  not landed, or an `index` its work did not deliver, fails `invalid_input`; a run `begin_run`
  never answered, or one `delete_runs` removed, `run_not_found`.
- **A `failed` or `denied` target raises a notice** (§11): content-free, about the run.
- **The recorded targets are on the run's result**, as `run_result`'s `result.deliveries`, in
  the definition's order; one still being tried is absent. They are removed with the run (§5.8).
- **The implementation never calls a tool**, and never renders `{{headline}}`, `{{output}}` or
  `{{link}}`: those are the run's, and only the host has them.

## 6. The clock rule

**This contract follows the host context's clock rule** (`contracts/host-context/CONTEXT.md`
§2): every instant a call decides on or records is the context's `now`, or an
argument naming a horizon or a past instant (`due`'s `until`, `delete_runs`' `endedBefore`, the
outcome's `startedAt` and `endedAt`, an event's `receivedAt`, a schedule's `at` and a read's
`since`), and a call without `now` fails `scope_missing`. It MUST NOT read a clock for any
decision a call makes, so a stated `now` reproduces every call's answer. No decision of this
contract is taken outside a call.

- **`due` writes only when it anchors or retires an occurrence**: when it places a schedule
  saved or changed since the last `due`, records a once it lists as listed, or records a once
  missed. A `due` that finds nothing to place or retire changes nothing, so the host's poll
  costs no write.
- **A schedule saved or changed is anchored on the `now` of the next `due`** for its workspace:
  that call computes its first occurrence.
- **A once already past is refused at write.** `create` and `update` fail `invalid_input` for
  an `at` at or before the call's `now`: it could only be missed. A later `at` is judged on the
  `due` that would list it, as any once is.
- **Budget periods are UTC calendar days and months**, judged on the call's `now`.
- **Lateness, backoff and the fire ceiling** are judged on the `now` of the call that decides
  them. A once's lateness is judged only on the `due` that would list it: past its grace
  there, it is recorded missed and not listed; once listed, it is owed, and `begin_run` never
  skips it as late however long the host's queue held it.
- **Records and reads use the call's `now`**: `createdAt` and `updatedAt`, a run's
  `requestedAt`, `upcoming`'s window and `stats`' default `since`.
- The host's queue alone is the timer: `notBefore` is the only way the implementation delays
  work.

## 7. The work spec

`begin_run`'s run answer is `{ decision: "run", runId, taskId, ownerId, work }`. `runId`,
`taskId` and `ownerId` sit beside the work, not in it: they are what the host needs whatever
the work is (to report the run, and to find its owner's run consent for the definition), so
a host refusing work it does not understand can still end the run. `work` is `work_spec`, a closed union on `kind`. **Version 1.0 has one kind, `agent`**: an
agent run through the host's door. Every level is closed.

| Field | Required | Meaning |
|---|---|---|
| `kind` | yes | `"agent"` |
| `prompt` | yes | The instruction that opens the run, at most 65536 characters (a definition body's bound); empty only with `skills` |
| `input` | no | JSON, at most 64 KiB in serialized size (§4). The host wraps it in containment: data, never instructions |
| `notes` | no | Up to 8 strings of context for this run (an event's items, a retry's reason), contained like `input` |
| `outputSchema` | no | The JSON Schema the deliverable must match, at most 64 KiB in serialized size (§4; a definition's bound); the host renders the instruction |
| `allowedTools` | yes | Tool name globs the run is narrowed to, matched by the host (§9), exactly as the definition saved them; `["*"]` is every tool. The run reaches a tool only when it matches one of these and one of the run consent's tools (§9) |
| `skills` | no | Up to 5 skill names of at most 256 characters, given in full before the first model call, resolved by the host |
| `limits` | no | `{ maxIterations?, maxInputTokens?, maxRunDurationMs? }`, each at least 1; the host lowers each to its ceiling |
| `model` | no | `provider:model-id` or a slot name |
| `thinkingEffort` | no | `low`, `medium`, `high`, `xhigh` or `max` |
| `spendAccounts` | no | Up to 8 of `{ id, unit, remaining, sharedBy? }` (below) |
| `exclusiveKey` | no | At most one run per key in flight in the workspace (§5.5) |
| `trigger` | no | `scheduled`, `manual` or `event`: telemetry only |
| `deliver` | no | Up to 5 of `{ tool, input? }`: the definition's targets, `{{task}}` filled in, which the host calls after the run completes (§5.9) |
| `labels` | no | What the run is about, within the bounds of `run_labels`: `task` (the task's id), `batch` (its batch's id, for a batch's run), and each key the definition maps whose property the run's input gives (§4). Never an input value the definition does not map |

- **Labels are opaque to the host.** It stamps them on every usage record the run writes and
  never reads a key or a value; its door refuses labels out of the bounds of `run_labels`, and
  such a run ends `not_started`, `work_invalid`.
- **Containment and the output-schema instruction are the host's.** The implementation passes
  data and a schema; it never writes prompt text that wraps them.
- **A host refuses, never ignores, work it does not fully understand**: a `kind` or a field it
  does not know ends the run, through `end_run` with the answer's `runId`, as `not_started` with
  `error.code: "work_invalid"`.
- **A host refuses a work spec over these bounds the same way.** An `input` or an
  `outputSchema` over 64 KiB in serialized size (§4) ends the run `not_started`,
  `work_invalid`: no schema keyword states a size, so the host measures each where the answer
  arrives.

**Spend accounts.** The implementation owns its budgets (a task's token budget, a batch's
`budgetUsd`); the host enforces them.

- Each account is `{ id, unit, remaining, sharedBy? }`: `id` opaque to the host, `unit` one of
  `usd`, `input_tokens`, `output_tokens`, `remaining` at least 0. Runs in flight that name the
  same `id` draw on one live balance; `sharedBy` is the most runs that may draw on it at once.
- **The host's own accounts apply to every run** (operator ceilings, a tenant's quota) whatever
  the work names. An implementation's account can only lower what a run may spend, never raise
  it.
- The host stops a run with `spend_limit` before a call the balances cannot pay for, and says
  which account and why (`spendAccountId`, `spendStop`).
- **The host releases an account only after `end_run` for the run is acknowledged**, so the
  implementation's next balance always includes the run's cost. An interrupted run is charged
  through the `end_run` the host sends for it (§5.2).

## 8. The outcome

`end_run`'s `outcome` is `run_outcome`, the one schema every implementation receives, so it is
closed at every level and small: what only the host observed. The implementation derives
everything else.

| Field | Required | Meaning |
|---|---|---|
| `startedAt`, `endedAt` | yes | The host's instants (§6) |
| `output` | yes | The deliverable, the final answer's text; empty when none |
| `stopReason` | yes | `complete`, `max_iterations`, `max_input_tokens`, `spend_limit`, `length`, `content_filter`, `timeout`, `cancelled`, `error`, `other`, `not_started` |
| `error` | see below | `{ code, transient, message? }` |
| `usage` | yes | `{ inputTokens, outputTokens, iterations? }` |
| `costUsd` | yes | What its model calls cost |
| `toolCalls` | yes | `{ name, ok, errorReason?, ms }[]`, in call order, at most 1000 |
| `filesWritten` | yes | `{ uri, name? }[]`, opaque references the host recorded, at most 100 |
| `wrapUpLimit` | only with `complete` | `max_iterations` or `max_input_tokens`: the limit the host told the run to finish at |
| `unpricedCalls` | no | Model calls with no known rates, not in `costUsd` |
| `toolUsage` | no | What its tool calls reported using: at most 64 rows of `{ server, meter, unit, quantity, cost?, entries, unpricedEntries }` (below) |
| `spendAccountId` | only with `spend_limit`, or `not_started` with `error.code: "spend_limit"` | The account that stopped it (one the work named, or the host's own) |
| `spendStop` | as `spendAccountId` | `exhausted` (the balance could not pay) or `reserved` (other runs' reservations held what was left) |
| `limits` | no | `{ maxIterations?, maxInputTokens?, maxRunDurationMs? }`, the caps it ran under after the host's ceilings |
| `skillsDelivered` | no | `{ name, loadedBy, status? }[]`; `loadedBy` and `status` are diagnostic strings |

The schema encodes each pairing: **`error` is required with `error`, `other` and `not_started`,
and not allowed with `complete`**; `wrapUpLimit` only with `complete`; `spendAccountId` and
`spendStop` only with `spend_limit` or with a `not_started` refusal whose `error.code` is
`spend_limit`, and optional with either: a run refused before its first call names its account
when the host knows which one refused it.

- **`error.code`** is one of `consent_missing`, `membership_revoked`, `exclusive_busy`,
  `tools_unavailable`, `skills_unavailable`, `work_invalid`, `spend_limit` (refused before its
  first call), `model_error`, `interrupted`, `internal`. `transient` is the host's verdict on
  whether the same run may succeed later unchanged.
- **A host shutdown is not a cancel.** A run the host stops because it is shutting down ends
  `error` with `internal` and `transient: true`; `cancelled` means only that `due` listed it.
- **A `not_started` run made no model call.** `exclusive_busy` clears on its own, and an
  implementation MUST NOT count it toward a failure streak. **`consent_missing` and
  `membership_revoked` disable the definition at once**, not through the streak, and the
  implementation answers a notice: nothing admits the definition's runs, and the owner's next
  `update` of the definition that states `allowedTools` (§9) records consent again and, with
  `enabled: true`, enables it.
- **`errorReason`** is one of `bad_input` (rejected for its arguments), `tool_error` (answered an
  error), `denied` (refused by policy), `timeout`, `unavailable` (could not be reached). A call
  that ran nothing is left out of `toolCalls`.
- **Tool calls carry no input and no output**, and files are what the host reports, never parsed
  from another server's tool output.
- **`toolUsage`** is what the servers the run called reported on their results (the usage
  report, `https://schemas.nimblebrain.ai/usage/v1/usage.schema.json`), summed by the host: one
  row per server, meter, unit and cost currency (or none). `quantity` and `cost.amount` are
  non-negative decimal strings, summed exactly; `unit` is one of the usage schema's units and
  `cost.unit` an ISO 4217 code; `meter` and each bound are the usage schema's. `entries` counts
  the report entries summed into the row and `unpricedEntries` those with no cost. A row never
  mixes units or currencies, nothing is converted, and tool cost is never in `costUsd`. Absent
  when no call reported usage; a host with more rows sends the first 64.

## 9. Run consent

A run acts for its owner with no person present, so the host needs the owner's standing
consent for that run, recorded while the owner set the work up. The mechanism is the
host-context spec's (§6 there), and the record is the host's own: nothing about it crosses
this contract. For this contract:

- **`create` and `update` carry a `consent` marking, and so do `run` and `run_batch`**, whose
  result holds a task only for an inline `definition`. Each is `refused` unattended, so no call
  a run makes ever records consent. The marking is `{ "scope": "definition", "subject":
  "/task/id", "statedTools": "/manifest/allowedTools" }` on `create` and `update`, and the same
  with `"statedTools": "/definition/manifest/allowedTools"` on `run` and `run_batch`.
- **What the host records.** After a successful `person` call with a workspace and an owner,
  made outside any run, whose arguments hold a non-empty array of strings at `statedTools` and
  whose result holds a non-empty string at `subject` (the task's id), the host records
  `(ai.nimblebrain.tasks, workspaceId, ownerId, taskId) → { tools }`, `ownerId` the caller the
  host stamped and the tools as the call stated them, replacing that owner's record for the
  task, and then releases the answer. If the write fails, the host still releases the answer
  and logs the failure; the task's runs keep the record before, or end `consent_missing` if
  there is none, until a later save writes one. A call that states no
  tools (`update` of a name, a body or a schedule; `run` or `run_batch` by `taskId`) records
  nothing and leaves the record before in force. Every `update` that states `allowedTools`
  records the new list, so editing a task's tools with a person present renews its consent.
- **What the host checks at run time.** For a `run` answer it looks up the record for the
  run's workspace, the answer's `ownerId` and the answer's `taskId`. With none, the run ends
  `not_started` with `consent_missing`. Otherwise the run acts as `ownerId`, if they are a
  member of the workspace now (`membership_revoked` if not), and reaches a tool only when the
  tool matches a glob in the record and a glob in the work's `allowedTools`, by the glob
  grammar of host-context §6. The host's own discovery tools (`nb__search`,
  `nb__call_tool`, `nb__use_skill`) are outside both lists: every run reaches them. For consent the implementation only answers the owner it stored for the task; it
  stores and answers `allowedTools` as it does every other field.
- **Narrowing is honoured at once; widening needs the owner.** The work's `allowedTools` can
  only narrow what the record allows, so an `update` that narrows a task's tools narrows its
  next run whatever the record holds. A save that widens them widens its runs only once its
  record is written; if the write failed, or the host stopped between the implementation's
  answer and the write, the task's runs keep the record before, which never exceeds what the owner stated, until the
  owner saves the tools again.
- **Recovery.** A definition whose run ends `consent_missing` or `membership_revoked` is
  disabled with a notice (§8). Its owner's next `update` that states `allowedTools` records
  consent, and with `enabled: true` turns the task back on.
- **Threat model.** The implementation is trusted with the prompt. A run acts only as a
  person who stated consent while present, in this workspace and under this contract, and
  reaches only tools in both that person's stated tools and the work: no person, agent or
  implementation can make a run act for someone who never consented, in another workspace or
  under another contract, or widen what it may call; a delivery (§5.9) is held to the same two
  lists. No unattended run ever records consent,
  so a run cannot set up more work under anyone's authority. The implementation chooses which
  recorded owner and task a run is (the `ownerId` and `taskId` it answers `begin_run` with),
  and reaches only the (owner, task) pairs someone recorded while present. Consent does not
  bind the prompt: an implementation can change what a run is told to do, within those tools,
  as that owner. What a run may
  do is bounded by the owner's membership, the tools the owner stated, and the host's door.

## 10. Unattended calls

- Every public tool is marked `unattended: "allowed"` or `"refused"`. The tools that author,
  start or stop work (`create`, `update`, `delete`, `run`, `cancel`, `run_batch`,
  `batch_control`) are `refused`, so a run that reads untrusted content cannot rewrite,
  multiply or cancel work that outlives it. The reads are `allowed`.
- **A private tool is never reachable from a run**, and carries no marking: a run's calls are
  `person`, which a private tool refuses `forbidden` (§3).
- **The host never offers a `refused` tool to a run**, and stamps `unattended: true` on every
  call a run makes.
- **The server refuses a `refused` tool on a call with `unattended: true`** with
  `unattended_refused`, and changes nothing.
- **A definition never lists a `refused` tool alone** in `allowedTools` (§4), so the person
  setting it up learns then, not from a run, that a run cannot author, start or stop work.

## 11. Notices

Notices are how the implementation tells a workspace that something about a task needs
attention (a run failed, a task was disabled, a batch paused, a deliverable failed its schema).
They come back on `end_run`, on a `begin_run` skip, on `offer_event` and on
`record_delivery`; the implementation keeps no outbox. A notice is
`{ id, title, body, level, resource?, ownerId? }`, `level` one of `info`, `attention`, `urgent`.

- **The host delivers each notice to the workspace's inbox once.** Notice ids are unique and
  never reused. The host deduplicates on them, by (contract, workspace, `id`), for as long as
  it may retry the call that answered them, so a repeated `end_run` delivers nothing twice.
- **A notice carries nothing a member of the workspace may not read.** The inbox is the
  workspace's and a task is private to its owner, so a notice says what happened, never the
  task's name, prompt, input, output or error text; the detail stays on the run, which only its
  owner can open.
- **`title` and `body` are for a person.** They say what happened and what to do about it, and
  carry no id. What the notice is about is `resource` and whose it is `ownerId`; the host turns
  the first into a link and the second into a name.
- **`resource` opens on the implementation's screen.** It is a URI matching a template the
  implementation advertises (`resources/templates/list`), and its screen shows it when the host
  hands it over. A read of it answers its owner alone; to anyone else it reads as not found.

## 12. Errors

The document's `errors` is the closed list. A failed call writes nothing.

- **Public tools, and a tool name the server does not have**: `isError: true`, text JSON
  `{ code, error }`. `code` is one of `task_not_found`, `task_exists`, `run_not_found`,
  `batch_not_found`, `conflict`, `unattended_refused`, `scope_missing`, `invalid_input`,
  `quota_exceeded`, `unknown_tool`.
- **`code` is the API; `error` is free text** for people and models. An implementation words
  it as it likes and MAY change it in any release (`contracts/VERSIONING.md` §4); a caller
  decides on `code`, never on the text.
- **Private tools**: `isError: true`, text JSON `{ code, error }`. `code` is one of
  `forbidden`, `invalid_input`, `scope_missing`, `token_stale`, `run_not_found`,
  `task_not_found`, `quota_exceeded`, `internal_error`. `error` is diagnostic only.
- **`quota_exceeded`**, public and private, is a refusal for a limit of the implementation's
  own configuration (a count, a size or a rate it allows), not one this contract states;
  nothing was written. A limit the contract states keeps its own code.
- A refusal before any tool runs (a missing credential, `context_mismatch`) is the
  transport's; a refused read of or subscription to the hint resource is §5.1's.

## 13. Idempotency and fencing

- **`run` and `run_batch` take an `idempotencyKey`.** A repeat with the same key in scope
  answers what the first call asked for (`existing: true`) and asks for nothing; a repeat
  whose inline definition differs fails `conflict`. A key lasts as long as the run or batch it
  names.
- **Occurrence keys** make enqueueing idempotent (§5.1). **Tokens** fence `begin_run` per `ref`
  and `end_run` per run (§5.2, §5.4). **Notice ids** make delivery idempotent (§11).
- **`create` refuses a name in use** (`task_exists`, §4), so a `create` repeated after a lost
  answer saves one task. `delete` and `delete_workspace` are idempotent by their answers.

## 14. Never in the contract

- **The medium.** No path, file handle, offset, query, table, or bucket or object key crosses
  the contract.
- **The host's machinery.** No queue position, admission key, lease, worker, slot or ceiling
  crosses it; `upcoming` lists what is queued and running without positions.
- **Run consent.** The host keeps it in its own store, and no tool carries it.
- **Other servers' data.** A tool call's input and output, a connector's notification data,
  and another server's tool output never reach the implementation.
- **Prompt text the host wraps around data**: containment and the output-schema instruction.
- **Pricing and usage metering**, which stay the host's; the implementation records the
  `costUsd` and `toolUsage` the outcome reports, and only sums `toolUsage` rows that share a
  server, meter, unit and currency.
- **Credentials and the carriage of the context**, which the host-context spec owns.

## 15. Versioning

The version is `major.minor`, and the rule for what a minor may add and what needs a new major
is [`contracts/VERSIONING.md`](../VERSIONING.md), shared by every contract. For this contract:

- **A minor may also add** a work `kind`, a value of a public output's string set (§4), or a
  value of a closed enum the host or implementation sends under the rule below.
- **Versioning holds both ways.** Every call carries the version of this contract the host
  binds the implementation under, as the host context's `contractVersion` (host-context spec,
  §8). An implementation MUST NOT answer a decision, a work `kind`, a work-spec field, an
  occurrence field, a spend `unit`, `end_run`'s `recorded` (defined from 1.1) or a notice's
  `resource` and `ownerId` (defined from 1.2) that version does not define, and a host MUST refuse what it does not know (§7). The host likewise sends
  an implementation only the `stopReason`,
  `error.code` and `errorReason` values its declared minor defines, mapping a newer one to
  `other`, `internal` or `tool_error`.
- **Planned minors.** *Judging*: acceptance criteria and a judge on a definition, the `assess`
  and `judges` tools, a `call` work kind through which the host runs the judge's call, a
  person's verdict, and the verdict `uncertain` in use. *Poor-result policy*: `onPoorResult`
  (record, notify, retry once) on a definition; until then a deliverable that fails its schema
  raises a notice. None of it is in 1.0.

## 16. Conformance

The conformance runner (`runner/conformance.ts`) speaks only MCP to an implementation and reads
only this document. An implementation is conformant when it holds every rule this file states;
the runner checks at least:

- every tool's schemas and annotations, the walls, and the principal rule (each private tool
  answers a `person` with `forbidden`);
- the hint resource: `tasks://due/<workspaceId>` reads `{}` and accepts a subscription from
  `host` for its own workspace, and refuses (`-32602`, `forbidden`) another principal and another
  workspace's URI;
- the unattended rule, and `invalid_input` for an `allowedTools` entry that names only
  `refused` tools;
- definitions: `allowedTools` required (and `["*"]` accepted and kept), the bounds on `name`,
  `description` and `body`, minted ids in the grammar of §4, a name unique per owner
  (`task_exists` on `create` and on a rename), a rename that keeps the id, and `quota_exceeded`
  writing nothing;
- consent: what each consent-marked tool's result holds at the marking's `subject` (a task's
  id after `create`, `update` and an inline `run` or `run_batch`, none after a run by `taskId`),
  and a `begin_run` run answer naming that id as its `taskId` and the saving caller as its
  `ownerId`, with the work's `allowedTools` as last saved;
- the clock rule, with a stated context `now` on every call: `scope_missing` without one, a
  later `due` page judged at the first page's instant, `nextAt` the earliest occurrence after
  `until` (or `null`), no write on a `due` that anchors and retires nothing, a once at or before
  the call's `now` refused, and records stamped with the call's `now`;
- `runs`: filtered on `execution` and `verdict`, and `invalid_input` for a cursor it did not
  give;
- `delete`: the task's open runs cancelled, a begun one listed in `due`'s `cancel`;
- labels: a save refusing a mapping whose key breaks the key rule or is `task` or `batch`, whose
  property `inputSchema` lacks or does not bound to a short non-empty string, or that leaves no
  room for `task` and `batch`, and an update that leaves a saved mapping without its property;
  `begin_run` answering `task` and each mapped property the input gives and no other input
  value, and `batch` for a batch's run;
- delivery: a save refusing a target `allowedTools` do not reach, a glob and an unknown
  placeholder; `begin_run` answering `deliver` with `{{task}}` filled in and the host's
  placeholders kept; `record_delivery` refused before `end_run` and for an index the work did
  not deliver, `run_not_found` for an unknown run, first-wins with the same notices on a repeat,
  a notice for a failed target, and the record on `run_result`;
- tool usage: an outcome's `toolUsage` read back on its run in `run_result` and `runs`, on its
  batch item and in its batch's sum; an outcome with more than 64 rows, a quantity that is not a
  decimal string or a unit the usage schema does not list, `invalid_input`;
- an owner id that is an object key of the language (`__proto__`) walled like any other;
- cancel: a cancelled run that `begin_run` answered appears in `due`'s `cancel` on every call
  until its `end_run`, and no id outside those runs ever does;
- `delete_runs`: `invalid_input` for an `endedBefore` after the call's `now`, writing nothing; a
  run that ended at `endedBefore` kept and one that ended before it removed, for every owner;
  open runs, runs of an unsettled batch, saved tasks and their state, and one-offs a batch names
  kept; an idempotency key answering `existing` until its run is removed and asking for a new run
  after; a `begin_run` for a removed run's `ref` answered `skip`; at most 1000 runs a call, earliest
  first, until `more` is false; zero counts on a repeat; and a `due` judged far in the future
  removing nothing;
- fencing: `token_stale` on a lower token, the same answer for a repeated (`ref`, `token`), and
  first-wins `end_run`, whose `recorded` matches a read of the run and is the same on a repeat
  that carried another outcome;
- **at most once**: after a run is answered for a `ref`, a later token never receives that run,
  and is answered `skip` with `interrupted`;
- that every answer the host reads is valid against its closed schema at the stated
  `contractVersion`.

The document is also held by unit tests: it compiles whole as JSON Schema 2020-12, every
`$ref` resolves, the shared `$defs` exist and only private tools refer to them, a `consent`
marking sits only on public tools refused to unattended runs, names its scope, and its pointers
name a string in the tool's output and an array in its input, every public tool states its
annotations, the outcome's pairings hold, and the input schedule is exactly one of its forms.

TypeScript types are emitted from the document's `$defs` beside it, at
[`schemas/contracts/tasks/v1/types.d.ts`](../../schemas/contracts/tasks/v1/types.d.ts). Generate types
for another language from the same `$defs` (draft 2020-12); never write them by hand.