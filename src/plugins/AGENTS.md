# Plugins

Scope: `src/plugins/`. Reading Agent Plugins, the `ai.nimblebrain` extension, the contract
registry, and resolving the plugins an operator configures (ADR-0068, ADR-0076).

## One manifest format

- **A catalog plugin and a system plugin are the same format.** An Agent Plugins 1.0.0
  directory: root `plugin.json`, every server in `mcp.json`, skills in
  `skills/<name>/SKILL.md`. NimbleBrain's fields live only under
  `extensions["ai.nimblebrain"]`, so the directory installs unchanged on other hosts.
- **`manifest.ts` is the one reader of `plugin.json` and the extension.** Code that needs a
  manifest field calls it; never parse `extensions["ai.nimblebrain"]` anywhere else
  (`src/plugins/installed/artifact.ts` reads an installed artifact through it).
  - `parsePluginManifest` is strict, for a plugin the operator configured: the format's
    schemas (vendored in `schemas/` here, never fetched), the format's prose rules
    (one-token `command`, `cwd` inside its root, HTTPS off loopback, `${PLUGIN_ROOT}` /
    `${PLUGIN_DATA}` expanded only in `args`, `env` and `cwd`), and the extension's schema.
    Every problem names the plugin, the file and the field. An unknown top-level manifest
    field is a warning, because the format says report and ignore.
  - `nimblebrainExtension` is lenient, for a manifest a pinned catalog vouches for: it
    drops a malformed field instead of failing the read.
- **The vendored `schemas/agent-plugins-1.0.0-*.json` are the format's, byte for byte.**
  Replace them only with the published versions; never edit them.

## The extension is additive and published

- **`extension.ts` (TypeBox) is the source; the repository's
  `schemas/plugin-extension/v1/plugin-extension.schema.json` is the published form**, served
  at its `$id`, and what the loader validates. Edit the TypeBox, run
  `bun run emit:plugin-extension`; `bun run check:plugin-extension` (in `verify:static`)
  fails on drift.
- **v1 only adds.** Every field is optional and objects are open, so what the catalog emits
  today (`servers` and `conversationStarters`) stays valid. It describes `plugin.json` only;
  an AI Catalog entry's extension has its own schema (`src/catalogs/AGENTS.md`). A rename or removal is a new major directory (`v2/`), never an edit.
- **Each fact has one home.** How a server starts or is reached: `mcp.json`. Its registry
  name: the extension's `servers` (key to name). Its auth and placements: that registry
  entry's `_meta`, or the server's own `ai.nimblebrain/host`, never the extension. Never
  declare a server inside the extension: the format forbids MCP configuration in
  `plugin.json`.
- **`implements[].server` is an `mcp.json` key.** One server implements a contract, serving
  its public and private tools. It is never a key the extension's `servers` alone names:
  such a server is reached through its registry entry at install (a brokered session URL),
  so the kernel has no address for it at boot. The reader refuses any other key.
- **The extension declares capabilities, never trust.** Nothing in it makes a plugin a
  system plugin, sets where a server runs, or switches a kernel feature.

## Installed from a catalog

- **`installed/` is install's half of a plugin (ADR-0077)**: `artifact.ts` fetches an item's
  artifact through the bounded fetch, verifies it against the entry's `digest` (inline `data`
  over its RFC 8785 form, `src/util/jcs.ts`), caches it by digest under `cache/plugins/`, and
  reads it: the manifest through `parsePluginManifest`, each server's `ServerDetail` from
  `ai.nimblebrain/servers/<key>.json`, a `stdio` server refused. A bare connector or skill reads
  as a one-item plugin. `record.ts` is the installed-plugin record and its store.
- **A record lives beside its owner's connectors**: `workspace.json#plugins`, or
  `users/<id>/connectors.json#plugins`, in install order, through `Runtime.getPluginRecords()`.
- **A plugin-supplied server record is its owner's alone.** `Runtime.getConnectorCatalog(owner)`
  reads that owner's records (`installedServerRecords(owner)`) ahead of the connector list, the
  first record naming a server in its install order supplying the `ServerDetail`. Every read
  about an installed connection (display, placements, hooks, admin tools, notifications, broker
  config, minted transport, in-band auth) names the connection's owner; a read with no owner
  is the connector list alone. Never build one owner's view from another's records.
- **The record is written last; every step before it is idempotent.** A connection the plugin
  created is reused and a skill file rewritten in place, so a stopped install finishes on the
  next one. Uninstall removes what the record lists (a connection another record names stays),
  then the record.
- **A connection a plugin creates carries `installedBy` (its address); one its owner adds carries
  `addedBy: "owner"`, stamped by every owner path (`direct-url` install, `manage_workspaces`
  create and update rows).** One with neither predates both marks and is the owner's too. Install reuses a connection only when it carries `installedBy` and either this
  plugin made it or an installed record names it; anything else is refused, whatever its URL.
  Uninstall never removes a connection without it. Never infer provenance from a URL.
- **One install, uninstall or update per owner at a time** (`oneAtATime` in
  `src/tools/plugin-install.ts`), since each decides from the owner's records. Every write to
  `workspace.json` or `users/<id>/connectors.json` that computes a field from its own read holds
  the owner's record chain (`serializePerWorkspace`, `serializePerPerson` in
  `src/workspace/serialize.ts`), and `WorkspaceStore`'s own mutators hold an inner one, so a
  connector, record, hook or member write never loses another.
- **Update moves only the connections this plugin supplies** (it is the first record naming the
  server). When the new record changes the endpoint, transport, scopes, authorization params or
  OAuth client, the connection's OAuth records go, then the ref is rewritten in place: it signs in
  again (`reconnectedConnectors`). Credentials go first so an interruption never stores new settings
  beside old credentials, and the move is judged against the plugin's current record as well as the
  stored ref, so a retry of a stopped update repeats it until the new record lands. A brokered
  connection is left alone (its endpoint is the broker's session). A connection another plugin supplies is not changed.
- **Existing installs are adopted at boot, before any connector starts** (`src/tools/plugin-adopt.ts`,
  called from `Runtime.start` through `adoptExistingInstalls`, under the owner's lifecycle lock). A
  connector qualifies only when it carries no `installedBy` and no `addedBy: "owner"`, carries
  positive evidence of a catalog install (`catalogEvidence`: a `skillsLock` naming a plugin and
  server, a broker's stamp, an `oauthClient`, or provider auth; fields only the catalog install
  path wrote, never an owner path), no record names it, exactly one listing entry names its server (by its lock's or its broker's
  recorded name, else by a name that slugifies to its connection), and that entry's verified
  artifact carries the server at the connector's endpoint (the same remote URL, or for a brokered
  connector the name its broker stamped); every catalog must have a readable listing, or
  adoption waits for the next boot. It writes the managed skills (a bound one in place of the old
  binding's file, whatever else the old binding left removed), then the record, then
  `installedBy` with the lock dropped. Anything else stays a plain connector, logged with its
  claimants: its lock stays as provenance for a later boot, and the skill files its old binding
  materialized are removed, so it carries no catalog skill (nothing else would ever update them),
  unless a committed record names it. Only a connector the boot judged plain on what it read loses
  them (no entry or two name its server, or the claiming artifact was read and lacks it): a boot
  whose listing or artifact read failed removes nothing. A record that names a connector not yet marked is an
  adoption that stopped: it is marked with no fetch, and a skill the record lists that is missing
  is written again from the artifact at the record's digest. Artifacts are fetched only for connectors being adopted, a few at
  a time and a bounded number per boot.
- **Required items are kept by the kernel** (`src/tools/plugin-required.ts`, run by
  `Runtime.reconcileRequiredPlugins`; timed by `scheduleRequiredReconcile` in the same file: with a required catalog, the scheduler job `plugins.required`, keyed per workspace: at boot, on `WorkspaceStore.onCreated`, and on an interval; with none, once at boot).
  Each pass installs or updates, as the workspace's owner, every entry of every readable `required`
  catalog through the one install path, with `kernelConnectorOps` (admitted by policy, past the
  allow-list) in place of a person's ops, and uninstalls a `required` record its catalog no longer
  lists or whose catalog is gone; an unreadable required catalog decides nothing. A record whose
  catalog is required is marked `required` by install itself, whoever installed it, and only an
  uninstall with `asReconcile` removes it. Workspaces only: a personal install of a required item
  is refused. Never add a second way in for required items; the reconcile is the invariant.
- **An item its `available` catalog drops stays installed** and `list_plugins` marks it
  `noLongerOffered`; nothing removes it on its own. `required` and `noLongerOffered` are read
  from the record and the listings, never from an artifact.
- **Starters and the plugin list read records.** `nb__conversation_starters`
  (`src/services/workspace-conversation-starters.ts`) gives each record's starters under the first of
  its connections the workspace has; `list_plugins` (`src/tools/plugin-listing.ts`) lists each
  record as one plugin over its connections, and a connector no record names as a plugin of its own.
  A record with no connection (a skill installed on its own) is a plugin with no server, and a
  plugin's managed skills are the ones its record names: bound to a connection by its key
  (`boundConnectorOf`), else unbound. A bound skill is listed only where its connection's tools
  deliver it: while a workspace's connection is installed, or where a person's is granted. It is
  described only from the overlay its own plugin wrote in its owner's store (provenance
  `plugin:<address>:<skill>`): a connection holds one file per skill name. A person's plugin
  lists its unbound skills wherever its owner is.
  Neither opens an archive. A connection's overlay (the published `skill://` guidance it supersedes)
  is read from the record's bound skills too.
- **Every install from a catalog is a plugin install.** `install` takes an `address`; an entry
  with only an id installs the one listing entry that names its server (`NOT_IN_CATALOG` for none,
  `AMBIGUOUS` for two). Only `direct-url`, on a local install, connects anything else. Nothing
  writes `ConnectorRef.skillsLock`; adoption is its only reader.
- **Plugin uninstall and install carry what the connection reported.** Uninstall merges each
  removed connection's report (`deletedSecretKeys`, `failedSecretKeys`, `retainedSecretKeys`,
  `revokedWorkspaces`, ...) into its result, and install carries each connection's `notice` and
  `warning`, because the shell's dialogs read those fields.
- **A plugin's skills are managed** (`src/skills/managed-skills.ts`): a bound one in the owner's
  `connector-skills/<serverName>/`, any other in `plugin-skills/<address>/`, each marked by
  provenance `plugin:<address>:<skill>`. The skill tools refuse to write any file in either
  store and offer `skills__copy`.
- **A bound skill goes where its connection's tools go.** A workspace's reaches every run in the
  workspace. A person's reaches only its owner's runs, in a workspace the connection is granted to,
  named and bound under the `my_` marker those tools carry
  (`Runtime.loadConnectorSkillCandidates`, `src/orchestrator/AGENTS.md`). The file on disk is the
  same for both owners (`<serverName>__` patterns); the marker is applied when a run reads it.

## Defaults ship in the box

- **The default plugins are configuration, in `src/config/plugins.ts` (`DEFAULT_PLUGINS`)**: the
  built-in conversations plugin (chat), the built-in tasks plugin (scheduled and unattended
  work), the built-in files plugin (files and attachments) and the built-in datasets plugin (SQL
  over the tables files hold), each a system plugin. `withDefaultPlugins` lays the operator's `plugins` block over
  them: an entry of a default's name replaces it, and `false` turns it off. With no block the
  instance runs the defaults exactly as an explicit entry would.
- **A system plugin's skills join the core pool** while it is enabled: every
  `<root>/skills/<name>/SKILL.md` (`loadSystemPluginSkills`), marked vendored. The tasks plugin's
  authoring guide (`task-authoring`, bound to `tasks__*`) arrives this way; the plugin also serves
  the same body as its server instructions for MCP clients that load no skills.
- **Binding another implementation of a singleton contract turns the default off.** Two
  enabled implementations refuse boot, so an operator writes `"conversations": false` beside
  their own plugin's entry.

## System is an operator decision

- **Only `nimblebrain.json` `plugins.<name>.system` makes a system plugin**
  (`src/config/plugins.ts`). No manifest field can.
- **Only a system plugin's `stdio` servers are started**; any other plugin's servers are
  reached by URL (ADR-0076, the one exception to ADR-0068's remote-only rule). An operator's
  `servers.<key>.url` reaches a server where it already runs instead.

## Contracts and the kernel

- **`contracts.ts` reads `schemas/contracts/<name>/v<major>/contract.json` and names no
  contract in code.** Matched by the document's `contract` name. Version: same major, minor
  at least the document's. Cardinality: a `singleton` has at most one enabled
  implementation. A document under a `v<major>` its version does not state is refused.
- **A binding carries the contract's markings**, projected from the document: its private tools
  (`visibility`), the tools no run reaches (every private tool, which carries no `unattended` marking, and each
  public tool marked `unattended: "refused"`; the reader refuses a document that marks a private
  tool or leaves a public one unmarked),
  the public tools that write (annotated `readOnlyHint: false`, announced to the caller's views
  after a successful call),
  the tools whose success records run consent with the scope and pointers each is read at
  (`consents`, from a `consent` marking; refused at load on any other than a public tool
  refused unattended, or with no scope), and
  the version the kernel consumes (`hostVersion`, stamped as the host context's
  `contractVersion` on every request to the server). Which tools carry which marking is the contract's decision, never the
  plugin's.
- **A binding carries the contract's `loads` too**: each public tool whose arguments name files,
  with the JSON Pointers they are read at (a `*` segment matches every element of an array;
  `loads.ts`). The reader refuses the marking on a private tool.
- **The kernel never names a plugin.** A kernel feature that needs a capability names the
  contract and asks for its binding; nothing here branches on a plugin's name.
- **`checkConfiguredPlugins` is the boot hook.** It resolves the defaults with the operator's
  block over them. With every plugin turned off it reads nothing (not even the contract
  documents). Otherwise it validates, logs the resolved set, and throws naming every error.
  It starts nothing; the runtime starts the bound servers from what it returns.

## Binding a contract's server

- **`bound-servers.ts` starts every binding's server and holds it by contract.** The kernel
  looks a server up by contract id (`BoundServer` per contract), never by plugin name. A
  stdio server is started from `mcp.json` with `${PLUGIN_DATA}` at
  `<workDir>/plugin-data/<name>` (created before the start), the SDK's minimal environment
  plus the server's own `env`, then the host configuration the kernel passes that contract's
  server (`ServerEnvironments`, keyed by contract id), never the runtime's. Those variables are
  a launch convention between the host and the implementation it starts, not part of the MCP
  contract. The files binding passes `NB_FILES_MAX_FILE_BYTES`, the operator's
  `files.maxFileSize` (`filesServerEnv`, `src/files/contract.ts`); the files server takes
  `--max-file-bytes` over it, and it over its own 25 MiB default. A binding whose server the operator placed
  at a `url` is refused at boot until the kernel holds a host credential for it.
- **The kernel holds every answer to the contract, whoever implements it**
  (`contract-answers.ts`). `BoundServer.call` checks a tool's `structuredContent` against
  `tools.<tool>.output` in the document the binding was made under, compiled once per document
  and keyed by tool, never by plugin; a tool the document gives no output passes as it is. An
  answer outside its schema throws `AnswerInvalidError` (`answer_invalid`), which its caller
  handles as a failed call, and is logged with the contract, the tool and the first schema
  error (its place and rule), never the answer. A check the schema cannot state (a `seq` that
  must advance, a URI that must match the one asked) is the caller's, through `refuseAnswer`,
  with the same code and log. Never cast an answer before it has passed here: a server in
  another language never ran our SDK's checks.
- **Every kernel call has a deadline, never infinite** (`contract-calls.ts`).
  `BoundServer.call(tool, args, scope, { signal, deadlineMs })`: the caller names the
  deadline for the kind of call it makes, else `CONTRACT_CALL_DEADLINE_MS` (15 s, a record's
  read or write: the chat path, files `resolve`/`list`/`delete`/`begin_upload`, an event
  offer). Kinds that do more name their own: tasks `due` 60 s with the `tasks.due` job's
  signal, `begin_run` and `end_run` 60 s (the claim job's deadline; `begin_run` takes the
  worker's stop signal, `end_run` none, so a stopped run still reports), `delete_runs` 60 s
  with the `runs.retention` job's signal, files
  `complete_upload` and `read` 60 s (`FILES_BYTES_DEADLINE_MS`: work grows with a file's
  bytes), `delete_workspace` 5 min. Past the deadline or the signal the SDK sends
  `notifications/cancelled` and the call throws `ContractCallTimeoutError` or
  `ContractCallAbortedError`: plain errors with a `code`, never a `ContractToolError`, so a
  caller treats the call as one that may have landed (a conversations append is looked for,
  an intake step is `unavailable`, the worker retries). Never call a bound server's client
  directly to escape the deadline.
- **A server that stops answering is restarted.** `TIMEOUTS_BEFORE_RESTART` (3) kernel calls
  in a row past their deadline on one connection, with none answered between, close that
  connection; the supervisor restarts it like any exit, with its backoff and strike count. A
  caller's signal aborted with a deadline's reason (the scheduler's `DeadlineExceededError`,
  an `AbortSignal.timeout`) is a deadline passed: it counts, and the call throws
  `ContractCallTimeoutError` with outcome `timeout`. Any other abort (a stop, a cancel), a
  tool error or a refusal never counts, and any answer resets the count.
- **Every kernel call is one `contract.call` span**, parented to the caller's, with
  `contract.id`, `contract.tool`, `contract.principal` (`host`), `contract.outcome` and
  `contract.duration_ms`, plus the verified request identity; never arguments, answers, or the
  host scope's owner or workspace. It is counted in `nb_contract_calls_total{contract,tool,outcome}`
  and `nb_contract_call_duration_seconds{contract,tool}` (`src/api/metrics.ts`); a tool error
  is the server's answer, so it leaves the span's status unset.
- **A bound server's stderr is its log** (`stderr-lines.ts`): piped, read line by line, each
  line logged `info` with `source` (the kernel's name for the server), outside any request or
  trace. A line is cut at `STDERR_LINE_MAX` and the rest dropped, so at most one partial line
  is held. Never inherit it raw.
- **One connection per bound server, one `McpSource` (mode `plugin`).** Agents (the
  ToolRouter), the `/mcp/<wsId>` door and the app bridge reach the server through that
  source; the kernel's contract client (`BoundServer.call`) uses the same connection. Every
  bound server's source is a platform source, so its tools, resources and placements reach
  the shell the way an in-process app's do, and shutdown stops it once with them.
- **A bound server's screen is placed from its own metadata.** The server answers its
  handshake (`initialize`, or `server/discover` on the 2026-07-28 revision) with
  `_meta["ai.nimblebrain/host"]` (`schemas/host/v1/host.schema.json`); `McpSource` keeps that
  block for a plugin's server, and `getPlacements()` returns its placements through
  `sanitizePlacements`, the check every connector's placements pass. No placement is
  hard-coded in the kernel.
- **An overlay sees each person's call as it passes** (`ResultOverlays`, by contract, passed to
  `startBoundServers`), which is where the runtime records a files `create` made in a run and
  reports a tasks `create` (`automation.created`); the kernel's own `host` calls never reach
  one. An overlay that changes a result renders the text content again from it. Host facts a
  contract's outputs leave out (whether a reply is generating, a conversation's bound model)
  are not overlaid on what agents and the `/mcp` door read: the REST door adds them in its own
  answer (`src/conversation/AGENTS.md`).
- **The kernel announces its own writes.** A write through the contract store fires the
  source's `notifications/resources/list_changed` to its subscribers for the owner, as an
  in-process app's server would, so the owner's views refresh.
- **The source name is the kernel's, keyed by contract** (`CONTRACT_SOURCE_NAMES` in
  `src/tools/identity-sources.ts`, beside the identity-source names it routes). So
  `conversations__*` is the namespace whichever plugin implements the contract; the
  implementation's `mcp.json` key only says which server to launch. The contract document
  carries no host name: how a host exposes the public tools is the host's (`CONTRACT.md` §5).
  `ai.nimblebrain.tasks` is `tasks`, `ai.nimblebrain.files` is `files`,
  `ai.nimblebrain.datasets` is `datasets`.
- **The host context is stamped in one place: the transport's `send`.** Every request to a
  bound server passes it, after every other `_meta` merge, and it overwrites
  `params._meta["ai.nimblebrain/context"]` (`contracts/host-context/CONTEXT.md`). Never set
  the context anywhere else, and never build a second transport to a bound server.
- **The send stamps `now`, the host's clock read once per request** (`stamped`), on every
  request, host or person, replacing any value a caller supplied. A contract decision
  assigned to the call's `now` is taken on it, so no caller can move a plugin's clock.
- **The send stamps `contractVersion`**, the binding's `hostVersion`, on every request, host
  or person (host-context §8). No input carries a version.
- **The send stamps `params._meta.traceparent`**, the active span's W3C trace context (the MCP
  `_meta` key), beside the host context on every request made inside a span, so a server
  can join the trace (host-context §2). Correlation, never authority.
- **The principal comes from the call path, not from data.** `host` only inside
  `BoundServer.call` and `BoundServer.watch`, whose scope lives in a module-private
  `AsyncLocalStorage` nothing exports (a host scope may name the turn's conversation or the
  run it is made for); every other request presents `person`, with the workspace, signed-in
  identity, turn conversation and run id from the request context. Do not export
  that scope or add a second way to present `host`.
- **The send stamps `unattended`.** A `person` request made inside an unattended run
  (`RequestContext.unattended`) carries `unattended: true`; a value a caller put in `_meta` is
  overwritten. No run consent travels in the context.
- **The same transport records run consent, after the call** (`stamped` with
  `ConsentRecording`, host-context §6). A `person` `tools/call` to a consent-marked tool, with
  a workspace and an owner and outside any run (`consentCall`), is remembered by request id
  and is in flight in the runtime's consent ledger (`src/runtime/run-consent.ts`) from its
  send. Its answer, when it succeeded, reaches the caller only once the host has written the
  record (`consentRecord`: the arguments state a non-empty array of non-empty strings at
  `statedTools`, and the result holds a non-empty string at `subject`; the record is
  `(contract, workspaceId, ownerId, subject) → { tools: stated }`) in the `RunConsents`
  provider. The stated tools are recorded, never the result's, so a server cannot widen them. A
  call that states no tools (a rename) or a result naming no subject (a run by id) records
  nothing and leaves the record before. The owner is the call's stamped caller and part of the
  key, so two owners who name one subject hold two records. Writes are not ordered: a record is a replace, and a
  run reaches only tools in both its record and its work, so a reordered save can only leave a
  run narrower than its owner stated. A failed write is logged and the answer still delivered;
  a cancelled or timed-out call stops holding runs at once but stays pending, so a success the
  server sent before it saw the cancel still records; a closed connection settles and drops
  its pending calls. Binding refuses a marking whose scope
  `KNOWN_CONSENT_SCOPES` lacks (`bindConsent`). It keys on the document's markings and never
  names a contract or a plugin. A host call, any other tool, and an unattended call never
  record one, so no run obtains authority for another.
- **Refused-unattended tools are refused by the source** (`refusedUnattended`): a call made
  inside an unattended run to one answers `unattended_refused` before the server sees it, and
  `Runtime.listRunTools` leaves them out of a run's tools (`Runtime.isUnattendedRefused`, which
  the unattended dispatch asks too). The server's own refusal is the boundary.
- **A change hint is watched as `host`** (`BoundServer.watch`): a `subscriptions/listen` of its
  own on a 2026-07-28 connection (one per workspace, since the server answers a subscription
  only for the workspace in its context), `resources/subscribe` on a 2025-era one. The source's
  own listen stream carries no contract URI. A restarted server holds no subscription, so the
  watcher watches again when `BoundServer.connection()` changes, and learns of the change from
  `BoundServer.onReconnected`, raised on every new connection after the first, whatever
  restarted it (the supervisor, a call's lazy restart, an agent call's recovery).
- **A purge calls `delete_workspace({})` on every binding whose contract marks it private**
  (`BoundServer.privateTools`), never on a binding named in code, and reads its
  `{ removed: { <kind>: integer } }` answer (host-context §10, `src/workspace/AGENTS.md`).
- **Private tools are hidden by the source** (`hiddenTools`, from the binding's
  `privateTools`): left out of `tools/list` and so of every agent listing and the door, and
  refused by `execute` and `startToolAsTask`. That is tidiness; the server's `forbidden` is
  the boundary.
- **Lifecycle.** The bound servers start together, so boot waits for the slowest, not the
  sum. A server that does not start refuses the boot, naming the contract, plugin
  and server, and the ones that started are stopped. One that exits is restarted by its
  supervisor (a `source.crashed` through the sink its source is given) after
  `restartDelayMs`: 500 ms doubling to 30 s per exit or failed restart in a row, the count
  reset only when the connection that exited had stayed up `STABLE_UPTIME_MS`, at most
  `MAX_SUPERVISED_RESTARTS` in a row, each logged. Sooner, the next call that needs it
  restarts it (the kernel's own call, or an agent's through
  `McpSource` recovery); a call in flight when it exited is not retried. Shutdown settles
  queued writes, then stops it; a stopped server is never restarted, and a supervised restart
  still waiting finds it stopped and does nothing; a stop that lands during a restart wins
  (`McpSource` does not start it, or stops the connection it just made).
- **A contract that moves bytes by URL is fetched through the SSRF-guarded fetch**
  (`createSsrfGuardedFetch`, `src/tools/ssrf-guarded-fetch.ts`) with redirects refused, against
  the binding's authorised destinations: its own server's origin, a per-binding
  `transferOrigins` list in host configuration, and loopback for a stdio binding
  (`contracts/files/CONTRACT.md` §7, §10): `BoundServer.transferDestinations`, with the
  plugin's `transferOrigins` (`nimblebrain.json`, each an http or https origin, normalised at
  boot). The runtime binds only a server it starts over stdio, so today that is loopback and
  the listed origins. The client is `src/files/transfer.ts` (`src/files/AGENTS.md`).
- **The host's part of a call is a conductor on the source** (`McpSource` mode `plugin`,
  `conductors`, by bare tool name): it runs around the call's send, after the source's own
  refusals, with the arguments as they are sent, and a tool that has one never runs as a task.
  The binding makes one for each tool the contract marks `loads` (`bindLoads`): it reads the
  URIs at the pointers and hands them, with `send`, to the contract's loader (`CallLoaders`, by
  contract, passed to `startBoundServers`; the datasets loader is `src/datasets/loader.ts`). A
  binding that marks `loads` with no loader refuses the boot: its calls would reach the server
  without their files. Only a person's call passes a conductor; the kernel's own `host` calls
  do not.
- **A binding that loads files is offered only while files are on** (`withoutUnloadable`,
  applied to the resolved set at boot): with nothing implementing the files contract it is left
  out, and so is a plugin with no other binding, whose server is not started and whose skills
  are not loaded.
- **A contract can refuse calls the host knows to refuse** (`CallGuard`, by contract, passed to
  `startBoundServers`): checked on the kernel's own call and, through the source's
  `refuseCall`, on every person call. The files and datasets bindings refuse every call but
  `delete_workspace` for a tombstoned workspace.
