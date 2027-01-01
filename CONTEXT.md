# CONTEXT — NimbleBrain runtime

The domain model for `nimblebrain/code`: what the nouns mean and the invariants
that hold. This is the *what is true* reference. For *how to work in the repo*
see `AGENTS.md`; for *why a thing is the way it is* see the decision log in
`adr/`; for the codebase map and API reference see `README.md`.

> Authoring rule: this file is present-tense and describes the current system.
> History and rationale live in `adr/` and git, not here.

## What NimbleBrain OSS is — the three golden rules

NimbleBrain is a generic agent runtime with the smallest kernel that does three
things. Everything in the kernel serves one of these; if a capability doesn't,
it belongs in an MCP server, a Synapse app, or upstream MCP — not the runtime.

1. **Manage skills** — discover, compose, and apply `SKILL.md`-format guidance
   into the agent's prompt without busting the prompt cache. *(Domain terms:
   skill, role/channel, skill index, provenance, plugin, catalog, managed
   skill. ADRs 0009–0019, 0068, 0077.)*
2. **Orchestrate over remote MCP servers** — treat every tool/resource provider
   (a directly-addressed server, a gateway-brokered one, a Synapse app) as an
   interchangeable MCP source through one boundary, and keep those connections
   healthy. The runtime connects; it does not acquire, verify, or execute a
   server's code. *(Domain terms: source, connection, brokered connector, task
   augmentation. ADRs 0005, 0020–0032.)*
3. **Provide secure RBAC** — isolate everything behind the workspace boundary,
   private to its owner by default, with no ambient cross-scope authority.
   *(Domain terms below; ADRs 0001–0008.)*

## Domain glossary

### Workspace
The authorization boundary (ADR-0001). A session reaches exactly **one**
workspace plus the caller's identity tools — never a union across workspaces. A
workspace has an opaque, generated id (`ws_<16-hex>`, the only form boot
accepts, ADR-0042), members, and roles
(`admin` | `member`). How a workspace came to exist never changes what it is
(ADR-0039).

An MCP connection is addressed to one workspace by URL: `<publicOrigin>/mcp/<wsId>`
(ADR-0036). Bare `/mcp` names none and is refused. A token from the MCP
authorization server is valid only at the URL its `aud` names exactly. A
first-party credential is bound to no resource: the instance's login session,
or an authorization-server token issued to a client the operator configures as
its own (ADR-0038). A credential's audience says where it may be used; the
client it was issued to says whose app holds it, and only a configured
first-party client gets first-party standing. Either way, **membership of
`<wsId>`, checked per request, authorizes** — the audience only prevents replay.
An MCP request is bound to (identity, workspace); `/mcp/<wsId>` keeps no session (ADR-0048).

REST addresses a workspace the same way: `/v1/workspaces/<wsId>/…` (ADR-0037),
admitted by the same membership check. A route either acts on a workspace and
names it in its path, or acts on the caller or on a primitive its own id
locates (bootstrap, the event stream, a conversation, a file) and names none.
No header, argument, qualified name or default selects a workspace for a request, and a conversation is resumed only at its own workspace's path. The
URL is the only thing that names a workspace: bootstrap returns the caller's
workspaces and no focus (ADR-0044). A kernel tool that acts on the caller or
the org needs no workspace and is called without one (ADR-0043).

A workspace exists because `create` made it. `delete` makes it a tombstone that
every door answers as not found and that an org admin can restore, as it was,
until the retention window passes; then the kernel purges it, each plugin's
records for it and its own. **No write brings one into being**: a writer may create paths
inside a workspace root, and fails naming the workspace when the root is gone.
So a workspace directory on disk is always one a create produced, which is what
lets `list()` treat an unparseable `workspace.json` as corruption rather than as
a tree some writer conjured.

### First workspace
A user who belongs to no workspace gets one at bootstrap, named for them with
them as admin. It is an ordinary workspace — it can be shared, and nothing
marks how it was made (ADR-0039) or makes it the one the user opens. `/` takes
a user in exactly one workspace into it and shows anyone else all of theirs
(ADR-0044).

### Identity provider
What authenticates a request and says who made it, named by `auth.adapter` in
`instance.json`: `dev` (every request is one local developer, an org admin),
`oidc` or `workos`. It is always a choice: with no `instance.json` (and none
passed in) the runtime does not start, and no request is admitted as `dev`
because the file is absent. Every run names its caller and its workspace
(ADR-0040).

### Owner
The authenticated principal a primitive belongs to. Stored as an `<ownerId>`
sub-partition in the path (ADR-0003), which makes owner-privacy structural.

### Visibility
A mutable field on a primitive, `private` (default, fail-closed) or `shared`
(ADR-0004). v1 is private-only; `shared` is groundwork, not yet read. `shared`
never crosses the workspace wall — it means "to this workspace," never beyond.

### The wall
The workspace boundary, enforced **structurally** (the storage path, ADR-0003)
and **at dispatch** (`routeToolCall`, ADR-0005). Reaching another workspace is
**denied, not gated**. The one sanctioned crossing is a personal-connector grant
(ADR-0006), which fails closed with `ConnectorGrantDenied`. ADR-0069 makes that
grant per plugin (see *Plugin grant*).

### Identity door / tool namespacing
A tool name's shape is its scope (ADR-0005). **Workspace tools** are bare
`<source>__<tool>` — the workspace is not in the name, so another one cannot be
addressed. **Personal connectors** carry a reserved `my_` marker
(`my_gmail__send`). **Identity tools** (kernel sources — conversations, files,
tasks) are bare too, owned by the user, outside any workspace. The source
segment alone decides which door a call takes.

**Two senses of "owned" meet here.** A kernel source is *identity*-owned — the
tool is the user's and takes the identity door in every workspace. The data it
reaches is *workspace*-owned — each conversation, file, and task sits in
one workspace's partition (ADR-0003). Identity-owned door, workspace-owned
data; both are true at once, and the wall is the second one.

### Primitive (conversation / file / task)
Workspace-owned, stored at `workspaces/<wsId>/<primitive>/<ownerId>/`
(ADR-0003); conversations at that path inside the conversations plugin's data
directory. The path is authoritative; `workspaceId`/`ownerId` on the record are
denormalised. Private to the owner by default (ADR-0004). **Active use**
(resuming a conversation, running a task, reaching the workspace's tools)
requires **current membership** of the primitive's workspace — checked at session
establishment, so offboarding revokes reach; **reading** your own authored
primitive stays owner-gated (ADR-0007).

### File
A record and a body the files contract's implementation keeps, private to its owner in its
workspace, with an id the implementation mints. Addressed as `files://<id>`, bare: the
workspace comes from the door that reads it and the owner from its identity, so the same URI
resolves for its owner in its workspace and nowhere else (`contracts/files/CONTRACT.md` §4).

### Notification
A fact a connector recorded that nobody asked for, pulled from an outbox the
server declares and held in a workspace-owned inbox at
`workspaces/<wsId>/notifications/` (ADR-0003, ADR-0008). Unlike the other
primitives it has **no owner sub-partition**: it is authored by a connector, not
a user, so any member who can reach that connector's tools can read it. The
runtime stamps `source`, `workspaceId`, `receivedAt` and a per-workspace
monotonic `seq`; a server can set none of them. The runtime reads the envelope
fields it defined and never the server's opaque `data`. *(ADR-0089, proposed,
lets an approved subscription select declared fields of it.)*

### Event type *(proposed, ADR-0089)*
An event name a connector declares with a payload schema, in the shape of MCP's
Events extension (`events/list`), in its catalog entry's `notifications.events`.
A declaration grants nothing. An event whose name has no declared schema is
untyped: logged and matched by name, its `data` selected by nothing. The host
validates a typed event's `data` against its schema as it logs it, for structure
and types only, and an event that fails is delivered to nothing that reads data.

### Subscription *(proposed, ADR-0089)*
A route (ADR-0008) that may also hold equality conditions on an event's data and
selections of single declared fields into a tool's input. Its own record on the
workspace, with who approved it. Checked against the event type's schema and the
tool's input schema when saved. A delivery is one tool call through the
unattended dispatch door, queued on the work queue provider, at least once from
when it is queued for as long as the inbox keeps its event, with a host-minted
idempotency key. Its outcome is a delivery row on the event's inbox record; one
that cannot complete is a dead letter there that an admin can re-drive. A
subscription an admin wrote runs as its author.

### Connector principal *(proposed, ADR-0089)*
Who a subscription that a connector declared runs as: one principal per
connector installed in a workspace, a kind of its own and not a user. It has
standing while its connector is installed. The door derives its call from the
approved subscription, so it reaches only what an admin approved, on workspace
connectors, and never an identity source, a personal connector, a kernel source
or an admin tool.

### Source
Any tool/resource provider behind the MCP boundary. Every source is one
`McpSource` over one transport union (ADR-0022): a remote server over HTTPS, or
one of the kernel's own capabilities — files, skills — served by a real
MCP server on an in-memory linked-pair transport, or a system plugin's server
the runtime starts over stdio (conversations, tasks). The
platform's own capabilities are MCP servers to themselves, so nothing above the
source can tell them apart.

The runtime **connects**; it does not acquire, verify, or execute a server's
code (ADR-0020). A persisted reference is a URL plus how to reach it and who it
speaks as, and discovery is one catalog over a directory of published
`ServerDetail` files — the shape the upstream MCP registry publishes, so
anything that can write files can populate it.

The transport arm is also a trust boundary: in-memory means the bytes never left
the process, which is what host-owned `_meta` markers are conditioned on
(ADR-0014, ADR-0024).

### Platform app
One of the kernel's own capabilities, expressed as a source:
files, usage, skills, instructions, hooks, notifications, compose. Each is an in-process MCP server the runtime hosts
rather than connects to — there is no URL, no credential, and no connection
to supervise, so none of what the *Connection* entry below describes applies
to one.

An app is one unit — its tools, the code behind them, and its UI — and it
lives in one directory, `src/platform/<app>/`. `createPlatformSources` starts
the set. Being a source is the whole of its interface: the registry, the
prompt, and `/mcp` cannot tell it from a remote server, which is what keeps
the kernel small enough to have only one extension mechanism.

### Connection
The supervised link to a remote source, carrying the
`(serverName, workspaceId, principalId, ref)` tuple. Two disjoint loops watch it
(ADR-0028): **process liveness** (`HealthMonitor` — is the transport up? restart
it, indefinitely, because an outage self-heals) and **credential liveness**
(`ConnectionRevalidator` — did the upstream authorization lapse? flip to
reauth-required and stop, because only a human can fix it). Neither loop
concludes anything about the other's question.

A connection's secret is named, never inlined: persisted state carries a
credential reference resolved through one store (ADR-0027).

A connection records **state, not the handle**. The `McpSource` lives in the
workspace's registry, addressed by the `(workspaceId, serverName)` the
connection is already keyed on, and a consumer that needs it resolves it there
each time. `running` therefore means one thing — the credential is good and a
source is registered — and a reconnect, which replaces the source object
wholesale, cannot leave a second reference pointing at the predecessor.

### Brokered connector
A connector whose auth *and* hosted MCP session come from a third party.
`ManagedConnectorProvider` is the seam, and it owns the **auth-and-session broker
role only — never invocation** (ADR-0026); the session it returns is an ordinary
remote source. `dcr` and `static` are runtime-native and stay outside the seam.

### Task augmentation
How a long-running tool call is made without holding a socket open: the
2026-07-28 tasks extension, and only that (ADR-0046). The server decides per call
whether to answer with a task; the runtime polls it and can cancel (ADR-0029). A
2025-era connection never carries a task: `/mcp` serves only 2026-07-28
(ADR-0048), and the runtime calls a 2025-era connector's tools inline or refuses
one that requires a task. The retry policy inverts with it: an inline
call is re-issued once on a transport error, and a task call is **never**
retried — it has already created server-side state, so replaying it would
duplicate the side effect.

### Task *(proposed, ADR-0045)*
The unattended primitive: a definition (what to do, optional schemas and
acceptance criteria, limits, and an **optional** trigger) and its **runs**. A
scheduled task has a trigger; a one-off is a task run once with none; a
batch is one task run over many inputs. A run's outcome has two parts:
*execution* (how it ended) and *assessment* (whether the deliverable is
acceptable). Not the same word as *task augmentation*: that is how a run travels
over MCP, not what a run is.

### Skill
A unit of guidance in the Agent Skills format. The file is the standard,
unmodified, with the runtime's own configuration nested under
`metadata.nimblebrain` and validated by one schema (ADR-0009). A skill comes off
the filesystem, from an MCP server's `skills/list` under the MCP Skills
Extension (a peer, not a lesser kind; its body fetched when needed and verified
against the listed digest — ADR-0011), or from a curated connector overlay
(ADR-0013). A connector's curated guidance is a skill in that connector's plugin,
bound to the server it names (ADR-0068); installed, it is a *managed skill*.

### Role / channel
A skill's declared `loading-strategy`, and the prompt channel that follows from
it (ADR-0010). `always` composes into the system prompt every turn. `dynamic`
reaches the model by tool-affinity (selected once at turn start), by an explicit
trigger phrase (matched per message, the deterministic must-fire channel), or —
carrying neither — by the skill index. The sets are disjoint by construction, so a
skill is never in two channels, and one predicate answers "how would this skill
load?" for every read surface.

### Skill index
The model-facing index of activatable skills: name and description only, sorted
and deduplicated (ADR-0015). It lists what **can** be activated and never what
**is** loaded, so its bytes move only on install and authoring events and the
cached prompt prefix holds.

### Provenance
Who authored a skill. `chat`, `admin`, `connector`, and `import` are audit facts
written to disk. `vendored` is not: it is the trust marker for platform-shipped
skills, stamped in memory at load on the platform's own source-tree directories
and absent from the on-disk schema, so a file cannot forge it (ADR-0012).

### Plugin *(ADR-0068 and ADR-0077; install, uninstall and update from a catalog are built)*
The unit of install, and the only thing the runtime installs from a catalog: an
Agent Plugins directory that bundles servers and skills. `name@catalog`
addresses one (`linear@nimblebrain`). A single skill or connector a catalog
lists installs as a one-item plugin with a generated manifest, so there is one
install path; the person sees a skill or a connector. A plugin's servers are
remote; one that names a `stdio` server is not installable. A workspace or a
person owns a plugin (ADR-0069). Not plugins: a person's own authored skills and
connectors added by URL, which are theirs, and system plugins, which share the
format and reader but are bound by the operator.

### Catalog *(ADR-0077; built)*
`{source, policy, sha256?}` in the operator's configuration: `source` an AI
Catalog listing URL or a mounted path, `policy` `required` or `available`
(*Catalog policy*), `sha256` a pin of the listing, which a `required` catalog
must carry. An entry lists a plugin, skill or connector with what Browse shows
and gates on (`extensions["ai.nimblebrain"]`: `iconUrl`, `category`, `servers`
with each server's auth, `nimblebrainOnly`). Browse reads listings, never
artifacts. An entry selects what installs (its `url`, `digest` or inline
`data`), so the catalog source is trusted for selection; what an install
produces comes only from the artifact verified against that digest. That is why
a `required` catalog must be pinned. Catalogs sit side by side, with no
precedence between them. A path source reads a listing the operator mounts;
it is how a deployment offers servers a public catalog cannot carry, each
listed as a bare connector whose inline record carries its setup.

### Installed plugin record *(ADR-0077; built)*
One per install per owner, beside the owner's connectors: `name@catalog`, the
digest of the artifact fetched, and exactly what it produced (connectors, each
with its server record; skills; conversation starters). It is written last, and
every install step before it converges when run again. A plugin's server records
are its owner's alone: what an owner's connection reads (display, placements,
hooks, admin tools) comes from that owner's records, never another owner's.
Uninstall removes what it lists; a connection that two installed plugins name
stays until the last is removed, its `ServerDetail` re-read from the next
remaining plugin in install order. Update replaces the digest and what the
plugin owns. Readers of installed state (conversation starters, the plugin
list, a connection's managed skills) read records; nothing scans artifacts. A
connector a catalog installed before records existed (one carrying a field only
a catalog install wrote, and neither a plugin's `installedBy` nor its owner's
`addedBy` mark) is adopted at boot when exactly one listing entry names its
server and that entry's verified artifact contains it at the connector's
endpoint; otherwise it stays a plain connector with no catalog skill (the
skills its old binding materialized go), as does any connector its owner added.
A plain connector reads its server's record, read-only, from the one listing
entry that serves it at its endpoint.
Every install from a catalog writes a record: an install by id installs the one
listing entry that names the server, and nothing installs from a connector list.
The pin of what is installed is the record's digest, never one compiled into
the image or set for the whole deployment.

### Managed skill *(ADR-0077)*
A skill an installed plugin produced, marked with its plugin and read-only; one
that names none of the plugin's servers loads as `plugin:<name>@<catalog>:<skill>`.
Update replaces it and uninstall removes it. A person who wants to change one
makes their own copy, which no plugin touches.

### App
A view a plugin's server places (`ui://`, MCP Apps). A plugin is what is
installed; an app is what is opened, and not every plugin has one (ADR-0068).
Distinct from a *platform app*, which is one of the kernel's own sources.

### Plugin grant *(ADR-0069)*
A personal plugin acts in a workspace only while its owner grants it there. A
grant names one personal plugin and one workspace, and covers the plugin's
connectors and its skills; without it, neither reaches the workspace. No
workspace is granted by default, the first one included; installing from inside
a workspace grants it there. Only the owner grants, from a first-party client,
and a model can only ask: its request returns at once, the person answers in
the client, and the model learns the answer as their next message (ADR-0070). A grant never composes the
plugin into the workspace's registry, so other members gain nothing. It ends
when its owner revokes it, leaves the workspace, or removes the plugin.
It is stored per connection (ADR-0006): a plugin is granted where every
connection it has is, so two plugins that share their only connection are
granted together. A plugin with no connection is granted on its own install record.

### System plugin *(ADR-0076)*
A plugin the operator lists as `system` in the instance's configuration: it holds
records the kernel relies on, such as conversations, and sees data from other plugins by
design, so a tenant cannot add, remove or replace one. It is an Agent Plugin like any
other, and implements each contract with one MCP server named in its `mcp.json`: the
server's **public tools** and screen serve people and agents, and its **private tools**
serve the kernel. The server refuses a private tool to any principal but `host` (the
runtime itself), and the runtime never offers private tools to agents. The built-in
conversations, tasks and files plugins are system plugins, run by default.

### Catalog policy *(ADR-0076; built)*
How far a catalog's items reach, set by the operator when attaching the catalog:
`required` installs every item in it in every workspace, including workspaces created
later, and a workspace cannot remove one; `available` offers them to install. Policy
decides presence, not authorization: a plugin that needs each person to sign in still
asks each person. The kernel reconciles every workspace to its required plugins, so an
item dropped from a `required` catalog, or the catalog itself, is uninstalled
everywhere; an item dropped from an `available` catalog stays installed, shown as no
longer offered (ADR-0077). Required applies to workspaces: a person does not
install a required item for themselves, and a workspace's record of one is
marked required, so no person uninstalls it. A catalog cannot implement a kernel contract or make a plugin a system plugin.

### Contract *(ADR-0076)*
The versioned, language-neutral interface between the kernel and whatever implements a
capability it consumes: a permanent reverse-DNS name (`ai.nimblebrain.conversations`), a
`major.minor` version, a cardinality (`singleton` or `additive`), its tools with their
visibility (public or private), whether an unattended run may call each (`allowed` or
`refused`) and whether its success records run consent (and where the host reads what it records), JSON Schemas per tool, error codes (one JSON document per
version, at the URL its `$id` states), the rule that every
call carries a scope and a principal (`host` or `person`), and a conformance runner over
MCP. The scope and principal are the **host context**, one spec shared by every contract
(`contracts/host-context/CONTEXT.md`): the host stamps it at
`params._meta["ai.nimblebrain/context"]` on every request, and a server believes it only
from an authenticated host transport. A
plugin declares the contracts it `implements` and `requires`; the kernel names
contracts, never plugins. Chat is on exactly when an enabled plugin implements the
conversations contract; the default configuration binds the built-in one. Scheduled and
unattended work is on exactly when an enabled plugin implements the tasks contract
(`ai.nimblebrain.tasks`); the default configuration binds the built-in one, and the kernel's run
worker runs what it says is due. Files are on exactly when an enabled plugin implements the files contract
(`ai.nimblebrain.files`); the default configuration binds the built-in one (`packages/files`).
The implementation owns every agent-facing file tool, the records, visibility, text
extraction and the bytes and their storage, and the kernel owns upload intake and serving. Bytes
move between them by short-lived URLs the implementation issues: the kernel streams an upload to
the URL `begin_upload` answers, and serves a file from the URL `resolve` answers once it finds
the file.

### Run consent *(ADR-0076, tasks contract)*
The host's own record that an owner, in a workspace, set up one piece of work under a
contract, with the tools it may call, to run as them unattended: `(contract, workspace,
owner, subject) → { tools }`, kept in the kernel's `RunConsents` provider. The host writes it
after a person's successful call, outside any run, to a tool its contract marks with
`consent`, from the subject the result names and the tools the arguments state, before it
releases the answer. At run time it looks the record up by the owner and subject the
implementation names for the run: none ends the run `consent_missing`; otherwise the run acts
as that owner, if still a member, and
reaches only tools matching both the record and the work. It never crosses the contract and
does not bind the run's prompt. Distinct from a personal connector's grant and from the model
gateway's per-run grant (ADR-0063).

### Provider *(ADR-0076)*
Infrastructure the kernel uses and no agent calls: the work queue, pub/sub, leases.
Configured behind a kernel interface, local by default and replaceable for
scale. Distinct from a plugin, which is a capability agents and people use. The work queue
is built (`src/providers/queue/`). File bytes are not a provider: the files implementation
owns them.

### Worker pool *(ADR-0082)*
The tenant's nimblebrain-agent workers, which execute every hosted run over ACP.
The runtime decides and records the run (the door, the conversation log, the tool
router, the usage ledger); a worker executes it, holding the run's session and
connection only, no provider key and no tool of its own. The runtime chooses the
worker for each connection and keeps every request of it there; a worker draining
or at its session cap refuses a new connection, and the runtime tries the next.

## Decisions

The decision log is `adr/`. A proposed ADR is a draft and changes in place until
it is accepted; a new ADR amends or supersedes only an accepted one.

Foundational (secure RBAC):

- [0001](adr/0001-workspace-is-the-boundary-not-identity.md) — the workspace is the boundary, not the identity
- [0002](adr/0002-files-resolve-by-bare-id.md) — files resolve by bare id via a workspace locator
- [0003](adr/0003-primitives-are-workspace-owned-and-path-authoritative.md) — primitives are workspace-owned and path-authoritative
- [0004](adr/0004-private-by-default-visibility-is-a-field.md) — private by default; visibility is a mutable field
- [0005](adr/0005-no-cross-workspace-reach-tool-shape-is-scope.md) — no cross-workspace reach; a tool name's shape is its scope
- [0006](adr/0006-personal-connector-use-requires-a-grant.md) — personal-connector use in a shared workspace requires a grant (amended by 0069)
- [0007](adr/0007-offboarding-revokes-active-use.md) — offboarding revokes active use; ownership is necessary, not sufficient
- [0008](adr/0008-notifications-are-pulled-and-routed-by-the-operator.md) — notifications are pulled into a workspace inbox and routed by the operator (amended by 0089)
- [0036](adr/0036-an-mcp-connection-is-addressed-to-one-workspace-by-url.md) — an MCP connection is addressed to one workspace by URL; a token is valid only for its resource; membership authorizes (amended by 0048)
- [0037](adr/0037-a-workspace-is-addressed-by-url-on-every-surface.md) — a workspace is addressed by URL on every surface; a route is workspace-scoped or identity-scoped, and its path says which (amended by 0044)
- [0038](adr/0038-a-credential-is-first-party-by-the-client-it-was-issued-to.md) — a credential's audience says where it may be used; the client it was issued to says whose app holds it; only a configured first-party client gets first-party standing
- [0039](adr/0039-the-first-workspace-is-an-ordinary-workspace.md) — the workspace provisioned for a user is an ordinary workspace (id retention superseded by 0042, the landing preference by 0044)
- [0040](adr/0040-the-identity-provider-is-chosen-never-defaulted.md) — `instance.json` names the identity provider, `dev` included; with none, the server does not start
- [0042](adr/0042-a-workspace-id-is-generated-and-boot-refuses-any-other.md) — a workspace id is generated to one grammar; boot refuses a workspace directory with any other
- [0043](adr/0043-a-tool-that-acts-on-the-caller-or-the-org-needs-no-workspace.md) — a kernel tool that acts on the caller or the org declares that it needs no workspace
- [0044](adr/0044-the-url-is-the-only-thing-that-names-a-workspace.md) — the URL is the only thing that names a workspace; the server chooses none
- [0069](adr/0069-a-plugin-belongs-to-a-workspace-or-a-person-and-a-personal-plugin-acts-only-where-its-owner-grants-it.md) — a plugin belongs to a workspace or a person; a personal plugin acts in a workspace only while its owner grants it there, and the grant covers its connectors and skills (amended by 0070)
- [0070](adr/0070-a-models-request-to-use-a-personal-plugin-returns-at-once-and-the-answer-is-the-persons-next-message.md) — a model's request to use a personal plugin returns at once; the person answers in the client, and the model learns the answer as their next message
- [0075](adr/0075-stored-records-go-through-domain-stores-that-a-configured-storage-provider-supplies.md) — *(superseded by 0076)* every record goes through a domain store that names no medium, and one configured storage provider (files by default) serves a deployment's records; blobs are a separate store
- [0076](adr/0076-the-kernel-runs-apps-through-declared-interfaces-and-knows-none-by-name.md) — the kernel owns boot, identity and scope, the door, governance and hosting, and names no plugin; capabilities are Agent Plugins behind versioned contracts, system plugins are the operator's, infrastructure is configured providers; supersedes 0075 (related: 0077)

Manage skills:

- [0009](adr/0009-skills-are-the-agent-skills-standard-plus-a-nested-runtime-block.md) — a skill is the Agent Skills standard plus one nested runtime block
- [0010](adr/0010-role-decides-the-channel.md) — a skill's role decides its prompt channel (amended by 0053)
- [0011](adr/0011-a-server-published-skill-is-a-peer-of-a-filesystem-skill.md) — a server-published skill is a peer of a filesystem skill
- [0012](adr/0012-vendored-provenance-is-loader-stamped.md) — vendored provenance is loader-stamped, never on disk
- [0013](adr/0013-connector-overlays-are-curated-pinned-and-reconciled-at-boot.md) — connector overlays: one curated repo, pinned, content-addressed, reconciled at boot (amended by 0053; the overlay repo superseded by 0068)
- [0014](adr/0014-skill-markers-are-host-owned-meta.md) — skill activation and suppression markers are host-owned `_meta`
- [0015](adr/0015-the-catalog-lists-what-can-be-activated.md) — the catalog (the skill index) lists what can be activated, never what is loaded
- [0016](adr/0016-a-curated-overlay-binds-by-the-connectors-derived-identity.md) — *(superseded by 0068)* a curated overlay binds by the connector's derived identity
- [0017](adr/0017-the-trigger-matcher-is-the-must-fire-channel.md) — the trigger matcher is the must-fire channel, not a relevance hint
- [0018](adr/0018-skill-channels-and-the-cache-breakpoints.md) — no system-prompt section depends on the turn's tool set
- [0019](adr/0019-the-most-local-skill-wins-a-shared-name.md) — the most local skill wins a shared name: user, workspace, platform and org, server-published, overlay
- [0034](adr/0034-a-skills-scope-names-where-it-is-stored.md) — a skill's scope names where it is stored; its name prefix names who published it
- [0053](adr/0053-a-bound-skill-reaches-the-model-before-its-tools-first-call.md) — a skill bound to a tool reaches the model before that tool's first call; the engine holds the call until it does
- [0055](adr/0055-guidance-for-one-app-is-a-skill-bound-to-its-tools.md) — guidance for one app is a skill bound to its tools
- [0072](adr/0072-a-person-turns-their-own-skill-off-in-one-workspace-on-their-own-record.md) — a person's own skill applies in every workspace unless they turn it off in one; the off is stored on their record and dropped where the user tier is collected (proposed)
- [0068](adr/0068-a-plugin-is-the-unit-of-install-and-a-catalog-vouches-for-it.md) — a plugin is the unit of install, a catalog vouches for it, and the runtime reconciles what is installed (amended by 0077)
- [0077](adr/0077-everything-installed-from-a-catalog-is-a-plugin-and-its-record-says-what-it-owns.md) — everything installed from a catalog is a plugin with a record of what it produced; a catalog is an AI Catalog listing, `{source, policy, sha256?}`, the only thing Browse reads; pins live on installed records

Orchestrate over remote MCP:

- [0020](adr/0020-the-runtime-connects-it-does-not-acquire.md) — the runtime orchestrates over remote MCP; it does not acquire or execute a server's code
- [0021](adr/0021-one-run-start-door.md) — one run-start door; delegation is not a kernel capability
- [0022](adr/0022-one-source-type-over-one-transport-union.md) — every source is one `McpSource` over one transport union
- [0023](adr/0023-client-capability-advertisement.md) — the client advertises `extensions` and nothing it does not serve; `tasks` only as the 2026 extension (amended by 0046, 0050)
- [0024](adr/0024-private-extensions-live-under-one-reverse-dns-namespace.md) — private extensions live under `ai.nimblebrain/*`, and reuse the spec's schemas (amended by 0055)
- [0025](adr/0025-hook-declarations-come-from-the-operator-trusted-catalog.md) — hook declarations come from operator-trusted catalog metadata (amended by 0089)
- [0026](adr/0026-a-brokered-provider-owns-auth-and-session-only.md) — a brokered provider owns auth-and-session only, never invocation
- [0027](adr/0027-persisted-state-names-the-credential-not-the-value.md) — persisted state names *what* credential it needs, never *where* the value lives
- [0028](adr/0028-two-disjoint-health-loops.md) — two disjoint health loops: process liveness and credential liveness
- [0029](adr/0029-long-running-tools-are-task-augmented-and-never-retried.md) — long-running tools are task-augmented; task calls never retry (amended by 0046)
- [0030](adr/0030-a-resource-update-is-a-hint-on-a-poll.md) — a resource update is a latency hint on a reader that already polls; nothing else subscribes
- [0031](adr/0031-the-consent-model-reads-no-tool-annotation.md) — consent and tool policy read no annotation; no annotation relaxes either
- [0032](adr/0032-persisted-connector-state-carries-one-brokered-block.md) — a brokered install persists one block, `{ provider, connectorId, providerRef }`; the auth kind is an open string
- [0033](adr/0033-an-events-family-names-its-subject.md) — an event's family names its subject; process liveness is a connector fact
- [0035](adr/0035-the-secrets-backend-is-configuration-and-a-sealed-value-opens-or-refuses.md) — the secrets backend is configuration; a value that claims to be sealed opens or refuses
- [0041](adr/0041-event-streams-send-typed-payloads-and-cloudevents-is-for-an-outside-consumer.md) — event streams send `event: <type>` and the typed payload; CloudEvents is for an outside consumer
- [0045](adr/0045-a-task-is-the-unattended-primitive-and-its-trigger-is-optional.md) — a task is the unattended primitive; its trigger is optional; a run's outcome separates execution from assessment
- [0046](adr/0046-task-augmentation-is-the-2026-tasks-extension-only.md) — task augmentation is the 2026-07-28 tasks extension, inbound, outbound and app to host; the 2025-11-25 tasks utility is not spoken (amended by 0048)
- [0047](adr/0047-the-door-decides-a-run-and-an-execution-provider-runs-it.md) — *(superseded by 0056 and 0057)* the door decides a run and an execution provider runs it
- [0048](adr/0048-mcp-serves-2026-07-28-only.md) — `/mcp/<wsId>` serves 2026-07-28 only, per request, with no session; the runtime as a client still falls back to 2025-11-25 for a connector
- [0049](adr/0049-the-agent-reads-a-connectors-records-as-resources.md) — a connector's resource templates are named in its prompt entry, bounded; a non-skill `read_resource` returns up to the tool-result limit (amended by 0055)
- [0050](adr/0050-a-servers-url-request-reaches-a-person-or-comes-back-as-a-link.md) — an inline `/mcp/<wsId>` call carries the outside client's capabilities to the connector and relays its input requests back, each elicitation naming the connector; the connector's `requestState` travels sealed to the caller, workspace, tool and arguments; tasks and the runtime's own turns claim nothing
- [0052](adr/0052-a-view-opens-what-it-names-by-uri.md) — a view or the agent opens a place by URI (`ai.nimblebrain/open`) and the host finds who shows it: a kernel scheme, an app's `ui://` root, or the one app whose resource template matches; opening one's own connector settings is a separate parameterless request
- [0056](adr/0056-an-agent-runtime-executes-what-the-door-decided.md) — the door decides a run and an agent runtime executes it, narrowing and never widening; which runtime is installation configuration; no agent runs as a child of the runtime; an external agent reaches tools only through a per-run projection of the router (amended by 0057) (amended by 0082)
- [0057](adr/0057-an-external-agent-runs-out-of-process-on-credentials-only-the-runtime-mints.md) — an external agent runs out of process in a pool of long-lived workers, one session per turn, or as a durable job when a run must survive a restart; its tools travel on its ACP connection, through the run's projection, with no listener and no tool credential; the runtime mints each turn a model credential, and the installation's model gateway holds the keys and the meter (amended by 0082)
- [0078](adr/0078-the-kernel-ages-out-ended-runs-by-a-cutoff-it-passes-to-the-tasks-contract.md) — the operator owns how long ended runs are kept, the kernel passes the bound tasks implementation a cutoff, and it removes nothing by age on its own; conversations and files are kept until a call removes them
- [0079](adr/0079-a-tool-set-to-ask-runs-only-as-the-request-a-person-approved.md) — an agent's call to a tool set to `ask` waits in its conversation; the person's decision is an event there, and an approval sends that call once (proposed)
- [0080](adr/0080-an-agent-that-does-not-promote-tools-gets-a-fixed-list-and-calls-the-rest-through-the-call-tool.md) — *(superseded by 0088: no runtime promotes, so every run gets the fixed list)* a runtime that does not promote gets a fixed list (the kernel tools and `nb__call_tool`) and calls every other tool through `nb__call_tool`, which is unwrapped before any check; the first call to an unread tool is held and returns its schema; a read is a host fact on `tool.done`, replayed while the tool is unchanged
- [0082](adr/0082-the-runtime-decides-and-records-every-run-and-a-worker-pool-runs-every-turn.md) — the runtime decides and records every run, and a worker pool runs every turn: nimblebrain-agent is the one engine, the runtime routes each ACP connection to one worker it chooses, and the in-process engine is removed once a worker holds every term it holds (amended by 0086, 0088)
- [0085](adr/0085-a-dataset-is-a-view-over-files-and-a-plugin-answers-it-with-sql.md) — a dataset is a view over files, and a plugin answers it with SQL
- [0086](adr/0086-the-native-engine-is-removed-once-every-installation-runs-a-worker-and-the-ledger-keeps-the-agents-report.md) — the native engine is removed once every installation runs a worker; the ledger keeps the agent's report of each call; a budgeted run is held by its gateway or refused (amends 0082; amended by 0088)
- [0087](adr/0087-a-tool-names-a-declarative-view-and-the-host-draws-it-with-a-renderer-it-owns.md) — a tool names a declarative view (the A2UI MCP extension) and a renderer the host owns draws it in a sandboxed frame; the model gets the result's text and nothing the view is drawn from
- [0088](adr/0088-the-runtime-never-calls-a-model-and-its-own-model-work-runs-on-the-worker.md) — the runtime never calls a model: the door's own model work (titles, folds between turns) is an internal run on the default runtime for every runtime, and the native engine is removed in four steps (amends 0082, 0086; proposed)
- [0089](adr/0089-events-reach-a-workspace-at-addresses-an-admin-created-and-a-tool-under-subscriptions-an-admin-approved.md) — an event arrives at an address a workspace admin created and reaches a tool under a subscription a workspace admin approved: event types declare a payload schema the host validates on logging; a subscription holds equality conditions and scalar selections into a tool's input, delivered as a queued call with a host-minted idempotency key and dead letters; a hook whose catalog route carries `{label}` gets up to ten admin-created registrations, and every tool a hook names is host-only; a connector declares the subscriptions it needs, and an approved one runs as the connector's principal (amends 0008, 0025; proposed)
