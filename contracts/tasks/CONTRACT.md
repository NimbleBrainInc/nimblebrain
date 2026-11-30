# The tasks contract, `ai.nimblebrain.tasks` 1.0

An implementation of this contract holds a deployment's unattended work: task definitions,
their schedules, their runs and their batches. The **host** (the NimbleBrain runtime) owns the
clock, the work queue and the door every run goes through; it asks the implementation what is
due and what each run is, and reports how each ended. People and agents use the
implementation's public tools and screen.

The contract is two things: this file, and one JSON document,
[`schemas/contracts/tasks/v1/contract.json`](../../schemas/contracts/tasks/v1/contract.json),
published at its `$id`. The document holds the identity, version, cardinality, every tool with
its visibility, unattended and grant marking, annotations and its input and output schema, the
schemas tools share, and the closed list of errors. It is language-neutral. The TypeBox sources
it is emitted from (`source/`) are where it is authored, not part of it.

The key words MUST, MUST NOT, SHOULD and MAY are as in RFC 2119.

## 1. Identity, location, cardinality, tools

```json
{ "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://schemas.nimblebrain.ai/contracts/tasks/v1/contract.json",
  "contract": "ai.nimblebrain.tasks", "version": "1.0", "cardinality": "singleton",
  "tools": { "create": { "visibility": "public", "unattended": "refused",
                         "grant": { "scope": "definition", "subject": "/task/id",
                                    "revision": "/task/revision",
                                    "tools": "/task/allowedTools",
                                    "statedTools": "/manifest/allowedTools" },
                         "input": { "$ref": "#/$defs/create_input" },
                         "output": { "$ref": "#/$defs/create_output" } }, "…": {} },
  "errors": { "public": ["…"], "private": ["…"] },
  "$defs": { "create_input": {}, "…": {}, "work_spec": {}, "run_outcome": {},
             "occurrence": {}, "notice": {} } }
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
  `run_outcome`, `notice`. Only private tools refer to them, as `#/$defs/<name>`, and a server
  lists such a schema with the shared `$defs` it names bundled beside it. A public tool's
  schema is whole, with no `$ref`, so any MCP client reads it.
- **Each tool is `public` or `private`** (§3), **`allowed` or `refused` unattended** (§10), and
  **the public tools that save a definition carry a `grant` marking** (§9): what a run grant
  admits (`scope`), where the host reads what it binds in the call's result, and where the
  caller states its tools.
- **Every public tool states its MCP `annotations`** in its entry, and a server lists the tool
  with exactly those. They are stated, never derived from another marking: a client decides
  from them whether a call reads, writes or destroys. A private tool carries none. The
  annotations below are `readOnlyHint: true` (read), `readOnlyHint: false, destructiveHint:
  false` (add: saves or starts work, removes nothing) and `readOnlyHint: false,
  destructiveHint: true` (change: patches, stops or removes what is stored).

| Tool | Visibility | Unattended | Grant | Annotations | Operation |
|---|---|---|---|---|---|
| `create` | public | refused | yes | add | Save a task definition |
| `update` | public | refused | yes | change | Patch a definition; `null` clears a field |
| `delete` | public | refused | | change | Delete a definition and its grant, and cancel its open runs; its run history stays |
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
| `due` | private | refused | | — | The occurrences due in a workspace, for the host to enqueue, and the runs to stop |
| `begin_run` | private | refused | | — | A claimed occurrence: skip it, or the run to execute |
| `end_run` | private | refused | | — | Record how a run ended; answers the notices to deliver |
| `store_grant` | private | refused | | — | Store the run grant the host issued for a task |
| `offer_event` | private | refused | | — | Offer a routed notification to a task |
| `delete_workspace` | private | refused | | — | Purge every owner's tasks, runs and batches in a workspace |

"inline": the tool carries the marking, and its result holds what the marking points at only
when the call gave an inline `definition` (§9).

## 2. Scope and principal

**Every call carries the host context** ([`contracts/host-context/CONTEXT.md`](../host-context/CONTEXT.md)).
No schema in this contract has a workspace, owner, principal or clock input. This contract
reads `principal`, `workspaceId`, `ownerId`, `now` and `unattended`.

- **Public tools, `offer_event` and `store_grant` are walled to one workspace and one owner.**
  A task belongs to the owner and workspace of the call that created it.
- **`due`, `begin_run`, `end_run` and `delete_workspace` are walled to one
  workspace** and carry no owner: they read or write every owner's records there. The host
  learns a run's owner from the grant it verifies (§9), never from the implementation.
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
  from the name, so a rename keeps every reference and grant that names the task, and it is
  never reused: a task deleted and created again under the same name is another task.
- **A name is unique among the owner's saved tasks in the workspace.** `create` with a name
  one of them already has fails `task_exists` and writes nothing, so a model that retries a
  `create` whose answer it lost learns that the task exists instead of saving a second one.
  `update` may rename a task; a name another of the owner's saved tasks has fails
  `task_exists`. Names compare exactly. A one-off's name only labels it and need not be unique.
- **Bounds.** `name` is at most 200 characters, `description` at most 2000, and `body` at most
  65,536. `allowedTools` holds 1 to 100 entries of 1 to 256 characters each, so a run grant
  over any list the contract accepts fits its own bound (§9). The schemas state each.
- **`allowedTools` is required on every definition** (`create`'s manifest and an inline
  `definition`'s), with at least one entry; `update` replaces it and never clears it. `["*"]`
  means every tool the host lets a run reach: stated, never implied by an absent list, because
  the run grant signs the list as written (§9), so the person who saves the task decides it.
  An `update` that states `allowedTools` re-stamps the task's grant over that list and leaves
  the task pending until it is stored (§9); one that omits it (a rename, a body edit) keeps the
  grant it has, which still covers the tools it did not change.
- **The schedule** is written as exactly one of `{ cron, timezone }`, `{ at }`,
  `{ intervalMs }`, or `{ match, debounceMs?, maxFiresPerHour? }` (fires on routed
  notifications, §5.6), or left out (runs only when asked). A cron always names its IANA
  timezone. A read returns the schedule as one object holding the keys of the form it was
  written in. `enabled` gates the schedule and events; `run` runs a disabled task.
- **A token budget** (`tokenBudget`) caps the tokens a task's runs spend per UTC calendar day,
  per UTC calendar month, or in total. The implementation enforces it through the run's spend
  accounts (§7), and disables the task when it is spent.
- **`allowedTools` and `skills` are opaque to the implementation.** It stores them and puts them
  in the work spec, `allowedTools` exactly as saved; only the host matches a glob or resolves a
  skill. One rule reads this
  contract's own tools: `create`, `update` (the list it is given) and an inline `definition`
  refuse with `invalid_input`, naming them, the `allowedTools` entries that begin `tasks__` and,
  with `*` matching any characters, match at least one `tasks__<tool>` (§3) and only tools marked
  `refused` (§10). No run can call such a tool, so the entry only hides that from the author. An
  entry that also matches a tool runs may call (`tasks__*`), or names another server's tool, is
  kept as given.
- **A one-off** is a task with `kind: "oneoff"`, created only by `run` or `run_batch` from an
  inline `definition`; `create` saves only `saved` tasks. With an `idempotencyKey`, a repeat
  names the same one-off (§13). A call with a `definition` answers `task: { id, allowedTools }`,
  the one-off it saved, which is what its run grant binds (§9).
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
  reported them, and usage.
- **A batch** runs one task over many inputs (at most 10,000), at most `concurrency` at once,
  under an optional `budgetUsd` and `stopWhen` rule (which needs an output schema). Validation
  is all or nothing.
  An item settles with `errorCode: "exceeds_share"` when a run of it holding the whole of what
  was left of the batch's budget stopped with `spendStop: "exhausted"`.
- **Limits of the implementation's own** answer `quota_exceeded` and write nothing (§12). An
  implementation MAY cap the batches an owner has open (`running` or `paused`), so a `run_batch`
  past the cap is refused, and the saved tasks an owner keeps, so a `create` past it is refused.
- **The screen** is two resources, MIME type `text/html;profile=mcp-app`: `ui://tasks/panel`
  (the scheduled-work page) and `ui://tasks/card` (the card shown under a `create` call). Its
  internals are the implementation's.

**Outputs.** A success carries its payload in `structuredContent`; a public tool also carries a
readable rendering in `content`.

- **Every private input and output, every shared schema, and every public input is closed**
  (`additionalProperties: false` at every level, enums closed). The host refuses what it does
  not know (§15).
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
| `create`, `update` | `task: { id, name, enabled, body, revision, allowedTools }` |
| `delete` | `deleted`, `id` |
| `list` | `tasks[]: { id, name, enabled }`, `nextCursor` (null on the last page) |
| `status` | `task: { id, name, enabled, body, revision, allowedTools }`, `recentRuns[]` (a run) |
| `run` | `runId`, `taskId`; with a `definition`, `task: { id, revision, allowedTools }` |
| `run_result` | `run`; `result: { completedAt, output }` when present |
| `runs` | `runs[]` (a run), `nextCursor` (null on the last page) |
| `cancel` | `cancelled`, `runId` |
| `upcoming` | `running[]: { taskId, runId }`, `queued[]: { taskId }`, `scheduled[]: { taskId, at }` |
| `stats` | `since`, `tasks[]: { taskId, runs, pass, fail }` |
| `run_batch` | `batch`; with a `definition`, `task: { id, revision, allowedTools }` |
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

1. **The host calls `due({ version, until, cursor?, limit? })` for each workspace it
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

6. **A worker claims an item** and calls `begin_run({ version, ref, token })` as `host`, walled
   to the workspace, judged at the context's `now` (§6). `token` is the claim's fencing token;
   it alone fences (item 8).
7. **The implementation answers a skip or a run:**
   - `{ decision: "skip", reason, interrupted?, notices? }` for an occurrence that is no longer
     owed (the definition changed, was disabled or deleted, the run was cancelled while queued,
     a budget is spent). It records what its own records need, and the skip settles the item.
     `reason` is diagnostic, except three values (§9). **`grant_pending`**: the definition
     waits for the grant of its latest save, or was saved with its tools after this occurrence
     was listed. The implementation records nothing and disables nothing, and lists the work
     again, under a new key, once the grant is stored. **`grant_missing`**: the definition has
     no stored grant and is not pending. **`grant_invalid`**: the grant it holds was issued for
     an earlier revision and it is not pending. For either of the last two the implementation
     records the run skipped, disables the definition and answers a notice.
   - `{ decision: "run", runId, taskId, grant, work }`: the run's id, minted by the
     implementation; the id of the definition it runs; that definition's stored grant (§9); and
     the work spec (§7).
8. **Fencing is per `ref`.** The implementation keeps the highest `token` it has seen for each
   `ref`. `begin_run` is idempotent per (`ref`, `token`): a repeat answers the same decision,
   `runId`, `taskId`, `grant` and work spec. A `token` lower than one already seen for the
   `ref` fails `token_stale` and writes nothing.
9. **At most once.** When a higher token arrives for a `ref` whose run an earlier token already
   received, the implementation MUST NOT answer that run again. It records the run as
   interrupted, provisionally, and answers `skip` with `interrupted: { runId, token }` (the
   earlier token). The host then stops that run if it still runs, and ends it with `end_run`,
   `stopReason: "error"`, `error: { code: "interrupted", transient: true }` and the usage and
   cost its metering recorded for the run, which closes the record, its budget and its notices.
   The host that sends that `end_run` did not start the run, so the outcome's `startedAt` is
   not when it started: the implementation records the run's start as the context `now` of the
   `begin_run` that answered it, and ignores the outcome's.
   A scheduled run that crashed after `begin_run` is recorded, never run again: running it
   again would repeat what it already sent or wrote.

### 5.3 Run

10. **The host checks the answer, then runs the work through its door** (§7). It refuses work
    it cannot honour in full, refuses a run its grant does not cover (§9), refuses a run whose
    `exclusiveKey` is held, admits it under fair share, and executes it as the grant's owner,
    in the workspace, walled to that workspace's tools and the owner's own. A run refused here still ends: the
    host calls `end_run` with the answer's `runId`, `stopReason: "not_started"` and the reason
    in `error`.
11. **A host whose claim on the item is lost MUST stop the run.**
12. **Cancel is a change, carried by `due`.** `due`'s `cancel` lists the runs in the workspace
    the host should stop: runs the host has begun (a `begin_run` answered them with a run) and
    whose `end_run` has not landed, never any other id. The implementation lists a cancelled
    run on every `due` until the host's `end_run` for it lands, so a missed answer is repeated,
    and every page of one listing carries the whole list. The list has no fixed cap: it is
    bounded by the runs the host has in flight in the workspace, which the host's own admission
    bounds, so it is never longer than the host can hold. Cancelling sends the change hint
    (§5.1), so the host calls `due` promptly. The host stops each listed run it holds, and that
    run ends with `stopReason: "cancelled"`. A run not yet begun is cancelled in the
    implementation's own records, and its claim is skipped.

### 5.4 End

13. **The host calls `end_run({ version, runId, token, outcome })`** once the run ends, however
    it ended (§8), with the token whose `begin_run` answered the run. The implementation records
    the run, derives its execution, assessment and failure streak, decides the next
    occurrence (a backoff, a retry, a batch's next item), and answers `{ notices }`.
14. **`end_run` is first-wins.** The first `end_run` accepted for a run stands and replaces a
    provisional interrupted record. A later one with the same token (a retry, or a dying worker
    racing the host's `interrupted` report) records nothing and answers the first's notices.
    Any other token fails `token_stale`. An `end_run` for a run `begin_run` never answered
    fails `run_not_found`.

### 5.5 One run per task

The implementation names the key that excludes concurrent runs (`exclusiveKey`, opaque to the
host), typically one per task; a batch's runs name none or keys of their own. The host runs at
most one run per key per workspace at a time, across every process. The implementation decides
what a refused run (`not_started`, `exclusive_busy`) means for its records.

### 5.6 Events

A workspace admin's route names a task; the host offers each notification that reaches the
route with `offer_event({ version, taskId, event })`, as `host`, walled to the workspace and
the route's author (the task's owner), judged at the context's `now`. The event carries its
presentation only (`id`, `source`, `name`, `level`, `title`, `subject`, `body`,
`receivedAt`), never the connector's data.

- **`{ accepted: true }`** means the implementation recorded the event durably before it
  answered. **`{ accepted: false, outcome, classification, reason }`** refuses it: `skipped` for
  a condition that clears on its own (the task is off, or its `match` does not want it),
  `denied` for a configuration only a person changes. `classification` is machine-readable
  diagnosis and decides nothing. Either answer MAY carry `notices`.
- **A burst is one run.** An accepted event joins the task's pending event occurrence, due at
  the context `now` of the first event's `offer_event` plus the task's `debounceMs`. Events
  are deduplicated by (`source`, `id`) for at least the run-retention period. The run carries
  them in its work spec's `notes`.
- **The fire ceiling ends a loop.** A task that would pass `maxFiresPerHour`, counted on the
  context's `now`, is disabled and the event refused.

### 5.7 Workspace deletion

**`delete_workspace({ version })`** purges every owner's tasks, grants, runs, batches and keys
in the workspace, and any storage held for it. Idempotent.

## 6. The clock rule

**This contract follows the host context's clock rule** (`contracts/host-context/CONTEXT.md`
§2): every instant a call decides on or records is the context's `now`, or an
argument naming a horizon or a past instant (`due`'s `until`, the outcome's `startedAt` and
`endedAt`, an event's `receivedAt`, a schedule's `at` and a read's `since`), and a call without
`now` fails `scope_missing`. It MUST NOT read a clock for any decision a call makes, so a
stated `now` reproduces every call's answer.

- **Retention is a decision outside any call** (host-context §2's exception): the implementation
  runs it on its own timer and clock. It removes the data of runs that ended longer ago than
  its configured retention period (their records, results and the idempotency keys that name
  them) and one-offs whose definition and newest run are older. It never removes an open run,
  a run of a batch that is not settled, or a one-off a batch names. The period is the
  implementation's configuration, and is days long, so a skew between its clock and the host's
  moves a removal by no more than that skew.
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

`begin_run`'s run answer is `{ decision: "run", runId, taskId, grant, work }`. `runId`,
`taskId` and `grant` sit beside the work, not in it: they are what the host needs whatever the
work is (to report the run, to know whose it is and which definition its grant must name), so
a host refusing work it does not understand can still end the run. `work` is `work_spec`, a closed union on `kind`. **Version 1.0 has one kind, `agent`**: an
agent run through the host's door. Every level is closed.

| Field | Required | Meaning |
|---|---|---|
| `kind` | yes | `"agent"` |
| `prompt` | yes | The instruction that opens the run; empty only with `skills` |
| `input` | no | JSON, at most 64 KiB serialized. The host wraps it in containment: data, never instructions |
| `notes` | no | Up to 8 strings of context for this run (an event's items, a retry's reason), contained like `input` |
| `outputSchema` | no | The JSON Schema the deliverable must match; the host renders the instruction |
| `allowedTools` | yes | Tool name globs the run is narrowed to, matched by the host, exactly as the definition saved them; `["*"]` is every tool. The host runs the work only when this list equals its grant's `tools` (§9) |
| `skills` | no | Up to 5 skill names, given in full before the first model call, resolved by the host |
| `limits` | no | `{ maxIterations?, maxInputTokens?, maxRunDurationMs? }`, each at least 1; the host lowers each to its ceiling |
| `model` | no | `provider:model-id` or a slot name |
| `thinkingEffort` | no | `low`, `medium`, `high`, `xhigh` or `max` |
| `spendAccounts` | no | Up to 8 of `{ id, unit, remaining, sharedBy? }` (below) |
| `exclusiveKey` | no | At most one run per key in flight in the workspace (§5.5) |
| `trigger` | no | `scheduled`, `manual` or `event`: telemetry only |

- **Containment and the output-schema instruction are the host's.** The implementation passes
  data and a schema; it never writes prompt text that wraps them.
- **A host refuses, never ignores, work it does not fully understand**: a `kind` or a field it
  does not know ends the run, through `end_run` with the answer's `runId`, as `not_started` with
  `error.code: "work_invalid"`.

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
| `spendAccountId` | only with `spend_limit`, or `not_started` with `error.code: "spend_limit"` | The account that stopped it (one the work named, or the host's own) |
| `spendStop` | as `spendAccountId` | `exhausted` (the balance could not pay) or `reserved` (other runs' reservations held what was left) |
| `limits` | no | `{ maxIterations?, maxInputTokens?, maxRunDurationMs? }`, the caps it ran under after the host's ceilings |
| `skillsDelivered` | no | `{ name, loadedBy, status? }[]`; `loadedBy` and `status` are diagnostic strings |

The schema encodes each pairing: **`error` is required with `error`, `other` and `not_started`,
and not allowed with `complete`**; `wrapUpLimit` only with `complete`; `spendAccountId` and
`spendStop` only with `spend_limit` or with a `not_started` refusal whose `error.code` is
`spend_limit`, and optional with either: a run refused before its first call names its account
when the host knows which one refused it.

- **`error.code`** is one of `grant_invalid`, `membership_revoked`, `exclusive_busy`,
  `tools_unavailable`, `skills_unavailable`, `work_invalid`, `spend_limit` (refused before its
  first call), `model_error`, `interrupted`, `internal`. `transient` is the host's verdict on
  whether the same run may succeed later unchanged.
- **A host shutdown is not a cancel.** A run the host stops because it is shutting down ends
  `error` with `internal` and `transient: true`; `cancelled` means only that `due` listed it.
- **A `not_started` run made no model call.** `exclusive_busy` clears on its own, and an
  implementation MUST NOT count it toward a failure streak. **`grant_invalid` and
  `membership_revoked` disable the definition at once**, not through the streak, and the
  implementation answers a notice: the grant no longer admits runs, and the owner's next
  `update` of the definition that states `allowedTools` (§9) re-stamps it and, with
  `enabled: true`, enables it.
- **`errorReason`** is one of `bad_input` (rejected for its arguments), `tool_error` (answered an
  error), `denied` (refused by policy), `timeout`, `unavailable` (could not be reached). A call
  that ran nothing is left out of `toolCalls`.
- **Tool calls carry no input and no output**, and files are what the host reports, never parsed
  from another server's tool output.

## 9. Run grants

A run acts for its owner with no person present, so the host needs the owner's standing
authority for that run, recorded while the owner set the work up. The mechanism is the
host-context spec's (§6 there); for this contract:

- **`create` and `update` carry a `grant` marking, and so do `run` and `run_batch`**, whose
  result holds a task only for an inline `definition`. Each is `refused` unattended, so no call
  a run makes ever causes a grant. The marking is `{ "scope": "definition", "subject":
  "/task/id", "revision": "/task/revision", "tools": "/task/allowedTools", "statedTools":
  "/manifest/allowedTools" }` on `create` and `update`, and the same with `"statedTools":
  "/definition/manifest/allowedTools"` on `run` and `run_batch`.
- **A definition has a revision.** The implementation raises it on every successful call that
  states `allowedTools` and answers the task (`create`, an `update` that states them, an inline
  `run` or `run_batch`, a repeat included), and on nothing else; a rename keeps it. Every task
  output carries it as `revision` (0 for a definition no such call has saved). It names the
  save a grant is issued for.
- **The host issues a grant only when the call's arguments state tools**, and only after the
  call succeeds, because only the result names the task (an id the implementation mints).
  After a successful `person` call with a workspace and an owner, the host issues a grant when,
  and only when, all of these hold: the arguments hold a non-empty array of strings at
  `statedTools`; the result's `structuredContent` holds a non-empty string at `subject` (the
  task's id), a non-negative integer at `revision`, and at `tools` an array equal to the stated
  one as a set. Otherwise it issues nothing. So a call that states no tools (`update` of a
  name, a body or a schedule; `run` or `run_batch` by `taskId`) never gets a grant, whatever its
  result reports, and keeps the grant stored before, which still covers the tools that call did
  not change; and an implementation cannot widen the tools the person stated, because a result
  naming other tools gets no grant.
- **The claims** the host signs are `{ contract, workspaceId, ownerId, grantScope, subject,
  revision, tools }`: `ai.nimblebrain.tasks`, the call's workspace and owner, the marking's
  `scope` as `grantScope`, the task's id, the revision the result named, and its tool list as a
  set. The format is the host's and opaque to the implementation.
- **`grantScope`** is `definition` in 1.0: the grant admits runs of the one definition its
  subject names. The host reads it from the marking, never from a constant of its own, and
  refuses to bind an implementation of a document whose marking names a scope it does not
  know. Every other value is reserved for a later version.
- **Every `update` that states `allowedTools` re-stamps**: the host issues a new grant over the
  list as stated, so editing a task's tools with a person present renews its authority. Saving
  a task with its tools is how its owner recovers it after `grant_missing`, `grant_invalid`, or
  a change of the host's signing key.
- **The host stores it with `store_grant({ version, subject, revision, grant })`**, as `host`,
  walled to the call's workspace and owner, with the revision it read from the result and
  signed. The implementation stores the grant for the owner's task whose id is `subject` only
  when `revision` is that task's current revision, replacing the grant stored before, and
  answers `{ stored: true }` once it is durable. Any other `revision` fails `grant_stale` and
  stores nothing: a later save superseded that grant, and the host does not retry it. The same
  grant for the same revision again changes nothing. A `subject` that names no task of that
  owner fails `task_not_found`. `delete` drops the grant with the definition.
- **The host issues grants for one task in order.** It serializes issuance per (contract,
  workspace, owner, subject): a grant is signed and stored only after the one before it for
  the same subject has been stored or refused. The answer to the call reaches its caller after
  its `store_grant` is answered.
- **A failed `store_grant`** that reached no answer (the implementation restarted) is sent once
  more; one the implementation refused (`task_not_found`, `grant_stale`) is not. If the second
  attempt fails, the host logs it and delivers the call's answer anyway: the definition is
  saved and stays pending, so its work does not run, until a later save that states its tools
  stores that save's grant, or until the implementation restarts, after which it is skipped
  `grant_missing` or `grant_invalid` and disabled with a notice telling its owner to save it
  with its tools.
- **Pending is keyed to the latest save, never counted.** A definition is **pending** while the
  grant it holds was not issued for its current revision and that revision was saved by the
  running implementation. While it is pending, `due` lists none of its occurrences (scheduled,
  requested, batch or event), and `begin_run` of an occurrence of it, listed before the save,
  answers `skip` with `reason: "grant_pending"`, recording nothing and disabling nothing. A later
  save supersedes an earlier one's grant: only the grant for the current revision ends the
  wait, so a grant stored late for an earlier save never releases work saved with other tools,
  and a lost issuance is recovered by the next save. `store_grant` of the current revision
  raises the change hint (§5.1), and the next `due` lists the work under keys it has not listed
  before, since the queue settled the old ones on the skip. So a run queued when an `update`
  changes the task's tools runs once, with the new tools and the new grant. Pending is the
  implementation's own state, held only by the process that recorded the save: an
  implementation that restarts holds no pending definitions, since the host's issuance for them
  was lost with the connection.
- **It returns the stored grant verbatim in `begin_run`'s run answer**, beside the run's
  `taskId`, and nowhere else: no public output, notice, log or error carries it. A grant is at
  most 262,144 characters, and the host MUST issue grants within that bound for every
  `allowedTools` list the contract accepts (§4).
- **Only a grant for the current revision runs.** `begin_run` of a definition that is not
  pending answers `run` only when the grant it holds was issued for its current revision, so the
  grant's tools are the work's. With no grant it answers `skip` with `reason: "grant_missing"`;
  with a grant for an earlier revision, `reason: "grant_invalid"`. Either disables the
  definition and answers a notice (§5.2): the backstop for a host or an implementation that
  stopped between a save and its `store_grant`. The owner's next `update` that states
  `allowedTools` stores a grant, and with `enabled: true` turns the task back on.
- **The host MUST refuse any run whose work the grant does not cover.** Before admitting a run
  it checks the grant's signature against its signing key; that it names this contract and the
  call's workspace; that its `grantScope` is one it knows; that its `subject` is the answer's
  `taskId`; that its `tools` equal the work's `allowedTools` as a set; and that its owner is a
  member of the workspace now. The run acts as the grant's owner. A failed check ends the run
  `not_started` with `grant_invalid` (`membership_revoked` for the membership check), and the
  implementation disables the definition (§8). When the host's signing key changes, every
  stored grant fails `grant_invalid` until an `update` that states its tools re-stamps its
  definition. A grant has no expiry: membership is checked at every run.
- **Threat model.** The implementation is trusted with every grant it holds. A grant stops
  forgery (no person, agent or implementation can mint one for another owner, workspace or
  contract) and self-propagation (no unattended run ever causes one, so a run cannot set up more
  work under anyone's authority). It binds one task and the tools its owner stated: a grant
  cannot admit a run of another task, or of its own task with tools its owner did not state,
  and the host issues one only over tools the call stated, so an implementation can neither
  reuse one task's authority for another nor widen what a run may call. It does not bind the
  prompt: an implementation that holds a grant can change what the task's runs are told to do,
  within those tools, as its owner. What a run may do is bounded by the owner's membership, the
  tools the owner stated, and the host's door.

## 10. Unattended calls

- Every tool is marked `unattended: "allowed"` or `"refused"`. The tools that author, start or
  stop work (`create`, `update`, `delete`, `run`, `cancel`, `run_batch`, `batch_control`) are
  `refused`, so a run that reads untrusted content cannot rewrite, multiply or cancel work that
  outlives it. The reads are `allowed`. Every private tool is `refused`.
- **The host never offers a `refused` tool to a run**, and stamps `unattended: true` on every
  call a run makes.
- **The server refuses a `refused` tool on a call with `unattended: true`** with
  `unattended_refused`, and changes nothing.
- **A definition never lists a `refused` tool alone** in `allowedTools` (§4), so the person
  setting it up learns then, not from a run, that a run cannot author, start or stop work.

## 11. Notices

Notices are how the implementation tells a workspace that something about a task needs
attention (a run failed, a task was disabled, a batch paused, a deliverable failed its schema).
They come back on `end_run`, on a `begin_run` skip, and on `offer_event`; the implementation
keeps no outbox. A notice is `{ id, title, body, level }`, `level` one of `info`, `attention`,
`urgent`.

- **The host delivers each notice to the workspace's inbox once.** Notice ids are unique and
  never reused. The host deduplicates on them, by (contract, workspace, `id`), for as long as
  it may retry the call that answered them, so a repeated `end_run` delivers nothing twice.
- **A notice carries nothing a member of the workspace may not read.** The inbox is the
  workspace's and a task is private to its owner, so a notice names the run and the owner by id
  and says what happened, never the task's name, prompt, input, output or error text; the
  detail stays on the run, which only its owner can open.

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
  `task_not_found`, `quota_exceeded`, `grant_stale`, `internal_error`. `error` is diagnostic only.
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
  answer saves one task. `store_grant` is idempotent: the same grant for the same revision again changes nothing.
  `delete` and `delete_workspace` are idempotent by their answers.

## 14. Never in the contract

- **The medium.** No path, file handle, offset, query, table, or bucket or object key crosses
  the contract.
- **The host's machinery.** No queue position, admission key, lease, worker, slot or ceiling
  crosses it; `upcoming` lists what is queued and running without positions.
- **The grant's contents**, and the grant anywhere but `store_grant`'s input and `begin_run`'s
  run answer.
- **Other servers' data.** A tool call's input and output, a connector's notification data,
  and another server's tool output never reach the implementation.
- **Prompt text the host wraps around data**: containment and the output-schema instruction.
- **Pricing and usage metering**, which stay the host's; the implementation records the
  `costUsd` the outcome reports.
- **Credentials and the carriage of the context**, which the host-context spec owns.

## 15. Versioning

The version is `major.minor`, and the rule for what a minor may add and what needs a new major
is [`contracts/VERSIONING.md`](../VERSIONING.md), shared by every contract. For this contract:

- **A minor may also add** a work `kind`, a value of a public output's string set (§4), or a
  value of a closed enum the host or implementation sends under the rule below.
- **Versioning holds both ways.** Every private input carries the host's `version` of this
  contract. An implementation MUST NOT answer a decision, a work `kind`, a work-spec field, an
  occurrence field or a spend `unit` that version does not define, and a host MUST refuse what
  it does not know (§7). The host likewise sends an implementation only the `stopReason`,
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
- grants: what each grant-marked tool's result holds at the marking's pointers (a task after
  `create`, `update` and an inline `run` or `run_batch`, none after a run by `taskId`), the
  result's `tools` equal to the stated list, `store_grant` storing a grant that `begin_run` then
  answers verbatim beside the run's `taskId`, revisions rising with each save that states tools,
  `grant_stale` for a grant of a superseded revision (which releases nothing) and a repeated
  store changing nothing, an `update` that states no tools leaving the grant it had in force, `task_not_found` for another owner's task, a definition saved with its tools
  not listed until its `store_grant` lands and not disabled meanwhile, and a run queued before
  an `update` of its tools skipped `grant_pending` and then run under a new key with the new
  tools and grant (`grant_missing` needs the implementation restarted, which the runner cannot
  do; the implementation's own tests hold it);
- that a grant never appears outside `begin_run`'s run answer;
- the clock rule, with a stated context `now` on every call: `scope_missing` without one, a
  later `due` page judged at the first page's instant, `nextAt` the earliest occurrence after
  `until` (or `null`), no write on a `due` that anchors and retires nothing, a once at or before
  the call's `now` refused, and records stamped with the call's `now`;
- `runs`: filtered on `execution` and `verdict`, and `invalid_input` for a cursor it did not
  give;
- `delete`: the task's open runs cancelled, a begun one listed in `due`'s `cancel`;
- an owner id that is an object key of the language (`__proto__`) walled like any other;
- cancel: a cancelled run that `begin_run` answered appears in `due`'s `cancel` on every call
  until its `end_run`, and no id outside those runs ever does;
- fencing: `token_stale` on a lower token, the same answer for a repeated (`ref`, `token`), and
  first-wins `end_run`;
- **at most once**: after a run is answered for a `ref`, a later token never receives that run,
  and is answered `skip` with `interrupted`;
- that every answer the host reads is valid against its closed schema at the stated `version`.

The document is also held by unit tests: it compiles whole as JSON Schema 2020-12, every
`$ref` resolves, the shared `$defs` exist and only private tools refer to them, a `grant`
marking sits only on public tools refused to unattended runs, names its scope, and its pointers
name a string, an integer and an array in the tool's output and an array in its input, every public tool states its
annotations, the outcome's pairings hold, and the input schedule is exactly one of its forms.

TypeScript types are emitted from the document's `$defs` beside it, at
[`schemas/contracts/tasks/v1/types.d.ts`](../../schemas/contracts/tasks/v1/types.d.ts). Generate types
for another language from the same `$defs` (draft 2020-12); never write them by hand.