# 0089. Events reach a workspace at addresses an admin created, and reach a tool under subscriptions an admin approved

- Status: Proposed
- Date: 2026-12-28
- Serves: orchestrate remote MCP, secure RBAC
- Amends: [ADR-0008](./0008-notifications-are-pulled-and-routed-by-the-operator.md)
  (what the runtime may read of an event, and who a route runs as),
  [ADR-0025](./0025-hook-declarations-come-from-the-operator-trusted-catalog.md)
  (a registration's identity, the shape of a hook declaration, who creates a
  registration, and who may call the tools a hook names)

## Context

A connector has two faces. Its tools are what it can be asked to do: each has an
input schema, a permission, and a caller the workspace allowed. Its events are
what it reports happened, and each is a name and an opaque payload. ADR-0008
holds the runtime to the envelope's standard fields and its own presentation
block, "and never `data`", so that no server's meaning enters the kernel.

The cost is that an event's data cannot go from one connector to another without
a model in between. A route's tool target renders text placeholders from the
presentation block. Its agent target hands a run the presentation and lets the
model fetch the payload with a tool. Neither can turn "a scheduling service
reported a booking for this person" into one deterministic call to the
application that should stop emailing them.

So the reaction is built inside whichever application wants it. That application
receives the scheduling service's webhooks itself and parses them, and the next
application that cares about bookings writes the same adapter again. Each
application comes to know vendors, and which scheduler or CRM a workspace uses
is the workspace's choice.

Three things stand between that and one receiver whose facts any application can
use, and this decision takes all three, because each is half-useful without the
others.

**The host cannot carry a fact from one connector to another's tool.** Doing so
is tool invocation pointed the other way: the host already originates workspace
identity and decides who may call what, and no connector can do either for
another. The intent of "never `data`" is that the kernel holds no meaning. An
evaluator that applies a schema the producer declared and a mapping a workspace
admin approved holds none: every name it touches came from configuration. MCP's
Events extension (`io.modelcontextprotocol/events`, stage Beta, SEP-3415) gives
each event type a `payloadSchema`, and the outbox envelope is already its
`EventOccurrence`, so a typed declaration is the protocol's own shape.

**A receiver gets one address per workspace.** The hooks door (ADR-0025,
`src/hooks/`) mints exactly one registration per `(workspace, connector,
vendor)` when the connection reaches `running`, and hands the URL to the hook's
`registerTool`. The Webhooks settings tab lists those URLs and rotates them. It
cannot create one.

That serves a connector that owns its vendor feed: a campaign platform with one
webhook-URL field gets one URL, created when the connector is installed. It does
not serve a workspace admin who wants events from systems the workspace brings
(a CRM, a scheduler, a billing system, their own code) received by one
connector. With one registration per workspace, every sender shares one URL:

- **Revocation is all or nothing.** The URL is the capability. A URL leaked
  through one sender is rotated for every sender, and each one has to be
  reconfigured.
- **Senders cannot be told apart by credential.** Each sender that signs its
  deliveries signs with its own secret. Two signing senders on one URL cannot
  both verify against the one secret the receiver holds.
- **A URL exists whether or not anyone uses it.** The reconcile mints for every
  declared hook in every workspace that installs the connector. An address
  nobody gave to a vendor is still live, and still a credential an admin has to
  track.

The runtime is the only component that may mint a delivery URL, because a
delivery URL decides which workspace a request belongs to (ADR-0025). So a
second URL that can be revoked on its own is a second registration, and only the
runtime can create it.

The tool a hook names is also a thing only the host should call. A register
tool that anyone can call lets them store a URL the host did not mint, and today
any member's agent can call one.

**The wiring an application needs is written by hand and runs as a person.** A
route runs as the admin who wrote it (ADR-0008). A subscription that is part of
how an application works is then written in every workspace that installs it,
acts with one person's reach, and stops on the day they leave (ADR-0007). The
failure is structural, not measured: nothing ties wiring an application needs to
a person staying.

## Decision

**An event arrives at an address a workspace admin created, and reaches a tool
under a subscription a workspace admin approved. The runtime reads an event's
`data` only through the schema its producer declared and the mapping that
subscription holds, and a subscription a connector declared runs as the
connector, not a person.** No connector calls another, and no event name, field
name or connector name appears in runtime code.

The decision is built in three phases, each useful when it lands.

| Phase | What it adds | Needs |
|---|---|---|
| 1 | Typed event types, and subscriptions a workspace admin writes, with conditions, selections and queued delivery | Nothing else here |
| 2 | Registrations a workspace admin creates on a labelled hook | Nothing else here; a receiver with several senders needs it |
| 3 | Subscriptions a connector declares, and the connector principal they run as | Phase 1 |

A first end-to-end path (one vendor's fact, through a receiver, to an
application's tool) needs phases 1 and 2. Phase 3 replaces the hand-written
subscription with one the application brings.

### Phase 1: an event type is declared with a payload schema

- A declaration is the Events extension's event descriptor: `name`, `title`,
  `description`, `payloadSchema`. The host reads it from `notifications.events`
  in the catalog's host block, beside the outbox it describes.
- A declaration grants nothing, like the outbox declaration (ADR-0025). A
  subscription is what moves data, and an admin approves each one.
- An event whose name has no declared schema is **untyped**. It is logged, shown
  and matched by name as today, and no condition or mapping may read its data.
- **The host validates a typed event's `data` against its schema as it logs
  it.** An event that fails is logged, marked invalid, shown as such, and
  delivered to no target that reads data. Two rules keep that check from
  becoming a way to stall a source:
  - The host checks structure and types (`type`, `properties`, `required`,
    `items`, `enum`, `const`) and evaluates no `pattern` or `format`, so no
    expression a producer wrote runs on the poll path.
  - A member the schema does not name is allowed, whatever the schema says of
    additional properties, because a type may gain a member before its catalog
    copy does.
- A schema the host cannot read declares nothing, and its type is untyped.
- A type changes by the extension's rule: additive changes in place, a breaking
  change under a new name. A subscription records a digest of the schema it was
  approved against. When the declared schema no longer holds a path the
  subscription reads, at the type it was approved with, the subscription is
  **held** until an admin approves it again.

### Phase 1: an event's record is named by CloudEvents attributes

The inbox stays the workspace's durable record of events, written first
(ADR-0003, ADR-0008). This decision names its fields, and changes neither where
it is stored nor the wire a server speaks.

| Attribute | Value |
|---|---|
| `id` | the producer's `eventId` |
| `source` | the connector in its workspace, a URI reference the host builds; a server cannot set it |
| `type` | the event `name` as declared; the host adds no prefix to a name it does not own |
| `time` | `timestamp` |
| `subject` | the presentation block's `subject`, when the server gave one |
| `data` | the payload |

- These names are what a subscription's pointers address and what an event sent
  to a consumer outside the host carries (ADR-0041's structured-mode envelope,
  applied to a connector's event).
- `id` is unique with `source`, as the inbox's dedupe key is. The outbox
  contract makes `eventId` unique per server. The extension promises it only
  within one subscription, so a host that reads `events/poll` composes `id` from
  the name and `eventId`.
- **Presentation is beside the fact.** A server may still send the
  `ai.nimblebrain/notification` block, and the host keeps it as the event's
  default wording. A subscription's own input wins over it. An event with
  neither reads as its type name. No condition or mapping depends on wording.
- **Typed data is as readable as the inbox is.** `notifications__list` returns
  an event's `data` to any member's agent, framed as untrusted content from a
  third-party server, as it does today. A subscription passes data to no model.
  A producer keeps a payload to what identifies the fact, as the extension asks.

### Phase 1: a subscription is a route with conditions and selections

- **Its own record.** A subscription is stored on the workspace record with the
  admin who approved it and when. Saving one never re-stamps another.
- **One source and one type.** A subscription that holds a condition or a
  selection names exactly one source connector and one event type, with no glob,
  so both can be checked against one schema.
- **A condition** compares one selected scalar with a constant, for equality.
  All of a subscription's conditions must hold.
- **A mapping.** A tool target's input is a JSON value whose leaves are
  constants, strings carrying the presentation placeholders routes already have,
  or a selection `{"$event": "<JSON Pointer>"}`. A selection is replaced by the
  one scalar at that pointer in the record (`/data/person/email`, `/time`,
  `/id`). In an input saved under this grammar, an object whose only member is
  `$event` is always a selection. A route stored before it keeps its input as
  constants (see *What this amends*).
- **Nothing computes.** There are no expressions, conditionals, functions,
  concatenation, iteration, lookups or defaults, and the count of selections and
  conditions is bounded. Logic that needs more belongs in the target tool or in
  an agent task.
- **Checked when saved.** Every pointer into `data` resolves in the declared
  schema to a string, number, integer or boolean; that type is one the target
  tool's input schema accepts at that position; and the tool is installed. A
  subscription that fails any check is not saved.
- **Checked when delivered.** An event marked invalid is delivered to no
  subscription that holds a condition or a selection. An absent value omits its key, or its element in a list, and
  makes a condition false. The mapped input is validated against the tool's
  input schema. A delivery that fails a check is not sent and is a dead letter
  with that reason.
- **An agent target is unchanged.** A run receives presentation only.
- **Written by a workspace admin, in settings, and run as its author**, as
  ADR-0008 decided. No tool a model can reach creates, approves, resumes or
  re-drives a subscription.
- **What approval shows.** The producing connector and type; every field read,
  with the schema's description of it shown as the producer's own text; the
  conditions; the target connector and tool, and where each field lands in its
  input; which of those fields the schema lets an event leave out, since the
  tool is then called without that input; the hourly ceiling; and that whoever
  can read the target's destination will read what is mapped. The host enforces
  nothing past the tool call.

### Phase 1: delivery

- **A delivery is an item on the work queue provider** (ADR-0076), keyed by
  event, subscription and target, as a task's delivery is (ADR-0081). The queue
  is the retry state and nothing more: it forgets a settled item after its own
  retention, and it has no listing and no way to re-open one. An item names its
  event and its subscription and holds no event data, so the mapping is
  evaluated from the inbox record at each attempt.
- **The outcome is a delivery row on the event's inbox record**, the ledger a
  route's deliveries already have. While the inbox keeps the event, an item
  settles only after its row is written. A dead letter is a row that ended
  failed. The row is the one ledger.
- **At least once from when it is queued, for as long as the inbox keeps the
  event, on the attempt ladder routes have.** A tool that answers
  `retryable: false` ends it. An item claimed after its event passed the inbox's
  retention, as one waiting on a held subscription can be, has no record to map
  from and none to write a row on: it makes no call and settles with no row.
- **Matching is best-effort, as ADR-0008 holds everything past the inbox.** An
  event is matched once, after it is logged. A process that stops between the
  inbox write and the queue write leaves that event logged and undelivered, with
  no dead letter.
- **An attempt with no answer may have run.** It is retried, so a target that
  does not honour the key can act twice. A subscription marked `once` records
  such an attempt as a dead letter instead, for a person to re-drive: its
  approver chose a possible miss over a possible repeat.
- **Every call carries an idempotency key** in the request's
  `_meta["ai.nimblebrain/delivery"]`: `{ idempotencyKey, event: { source, id,
  type } }`. The key is opaque, minted by the host, and the same for one event,
  subscription and target across attempts and re-drives. The host owns this key
  on a request: it strips one sent by any caller on every door, so its presence
  proves the call is a delivery. A server is thereby told that a call is a
  delivery of a named event. It is told nothing else about what fired it. The
  block's schema is published with the host's other extensions.
- **A dead letter is kept** as long as its event is, with its reason, because it
  is on the inbox record. Settings lists them by subscription, and an admin
  re-drives one, or all of a subscription's. A re-drive is a new queue item,
  since the queue keeps a settled item's key taken for its own retention; its
  call carries the idempotency key every earlier attempt carried.
- **A subscription starts from when it is approved.** It is not offered events
  logged earlier.
- **No order is promised.** Deliveries in a workspace are made one at a time, in
  the order their events were logged, and a retry can land after a later event,
  so a target is idempotent and compares `time`.
- **A ceiling ends a loop.** Each subscription has deliveries per hour, set by
  its approver. A subscription that reaches it is held and the workspace is
  told, as an event task that passes its fire ceiling is disabled. Deliveries
  that were waiting stay queued until an admin resumes it.
- **A delivery makes the next read due.** A successful delivery to a connector
  that declares an outbox asks for that outbox's next poll at once, through the
  hint the poller already takes and inside the same budget.

### Phase 2: a labelled hook, and the registrations an admin creates on it

A hook whose declared route carries `{label}` is labelled. The reconcile mints
nothing for it: a workspace admin creates, rotates and deletes its
registrations, each with its own URL.

- **The catalog decides that a hook is labelled.** A labelled declaration's
  `route` contains `{label}` exactly once, as a whole path segment
  (`/ingest/inbound/{label}`). A route with a brace anywhere else is malformed
  and the declaration is dropped, never minted as a literal path. The route
  comes from the operator's catalog entry, as every part of a hook declaration
  does (ADR-0025), so the running server cannot turn minting on or off by
  changing what it advertises.
- **A labelled hook names two tools.** Its `registerTool` accepts
  `{vendor, url, label, created}`, and its `unregisterTool` accepts
  `{vendor, label}`. The published host schema gains `unregisterTool` and the
  route's grammar; both are additive.
- **A labelled declaration is verified when a registration is created, not in
  the reconcile.** The reconcile's all-or-nothing check covers the hooks it
  mints for, and a labelled hook is not one, so it is left out of that set. A
  catalog entry that declares a labelled hook ahead of a server that accepts
  `label` then leaves the connector's other hooks provisioning and rotating; the
  tab shows the labelled hook as unavailable, with the reason. A server ships
  the `label` argument first and the catalog declares the hook after.

**A registration.**

- **A connector creates its own hooks; an admin creates labelled ones.**
  - An unlabelled hook is a feed the connector owns, such as a vendor that holds
    one URL. It gets one registration, minted by the reconcile, as today.
  - A labelled hook is a receiver. Every registration on it is one an admin
    created, named, and can delete, up to ten per
    `(workspace, connector, vendor)`.
- **A label is a slug the admin chooses**, held to `HOOK_SLUG_RE` and unique
  within its `(workspace, connector, vendor)`. It is part of the registration's
  key on the workspace record; an unlabelled registration's key is unchanged.
  The cap and the uniqueness are checked inside the one serialized write that
  adds the registration. The label names the registration in the Webhooks tab
  and in the runtime's delivery log line. It is not in the delivery URL, which
  stays an opaque delivery id.
- **Creating, rotating and deleting are admin actions in the Webhooks tab**,
  through `hooks__*` actions that require workspace admin. Listing returns each
  registration's label, and rotation takes one. Each action writes an audit
  event of its own (the action, connector, vendor, label and the admin), which
  the door does not have today.
- **Creation hands the URL over or does not happen.** The host substitutes the
  label into the declared route, runs the checks a route gets today on the
  result (it stays on the connector's server, and is not the MCP endpoint or
  under it), and calls `registerTool` with `created: true`. If that call fails
  the registration is removed and the admin is told. A connector treats
  `created: true` as a new registration and carries over nothing it held under
  that label.
- **Rotation is how a URL is handed over again.** It calls `registerTool` with
  the new URL and `created: false`, re-derives the stored route from the
  declaration as an unlabelled rotation does, and keeps the 24-hour grace. A
  connector that lost its state is recovered by rotating.
- **Deleting a registration deletes it.** The delivery id stops being admitted
  on the next request, with no grace window: a delete is a decision to stop the
  sender. The host then calls `unregisterTool`, inline and under a deadline. A
  failed call is logged and does not restore the registration, because the door
  has already stopped admitting the URL, which is the control.
- **An uninstall revokes every registration of the connector**
  (`revokeHooksForConnector`), an admin's included, and calls no
  `unregisterTool`, since the source is already going. The connector's
  `removing` lifecycle handler is where it clears what it held. A reinstall
  recreates none of an admin's registrations, and the uninstall confirmation
  says how many addresses will stop working.
- **A sender posting to a dead address gets the bare 404**, like every other
  rejection. Rejections are counted and not logged, so the sender's own
  dashboard is where that shows.
- **A declaration that changes kind strands its registrations.** A registration
  with no label under a declaration that now carries `{label}`, or the reverse,
  is refused at the door with the same 404, and the tab offers to delete it.

**The forward.**

- **The forward tells the connector which registration a delivery arrived on,
  through the path.** The route recorded on the registration is the declared
  route with the label substituted. The forward still adds no header
  (`src/hooks/AGENTS.md`). The label comes from the runtime's own record, never
  from the sender.
- **A registration has a rate bucket of its own.** The door's post-token bucket
  is one per `(workspace, connector)` (`src/api/routes/hooks.ts`), sized under
  the fleet edge's ceiling. A labelled registration also gets a bucket keyed by
  `(workspace, connector, vendor, label)`, a quarter of the connector's. After
  admission the registration's bucket is consumed first and the connector's
  second. A request the registration's bucket refuses spends no connector token,
  an admitted request spends one of each, and a request the connector's bucket
  refuses has spent its registration token, which is not returned. One flooding
  address therefore draws at most its own allowance, a quarter, from the
  connector's bucket; it takes four at once to empty it.

**Who may call what.**

- **Every tool a hook declaration names is host-only.** The connector gate gains
  a set of host-only tool names read from the catalog, by name, as `adminTools`
  is read. Those tools are absent from every listing and refused on every door,
  for every principal, admins included, and the gate's admit-all path accounts
  for them. The host reaches them through the connector's port, which passes no
  door. This covers an unlabelled hook's `registerTool` too. A connector's
  lifecycle handlers are withheld the same way today, on the server's own
  marker; these are pinned by the operator's catalog, so a later build of the
  server cannot make one callable.
- **The `hooks__*` actions are the shell's.** They carry
  `ui.visibility: ["app"]` and require workspace admin. This decision relies on
  one rule holding everywhere a tool can be called: a tool an agent may not call
  is reached by no run and by no stored configuration either. Where the
  identity provider makes every credential first-party, a client that names the
  source on the MCP endpoint is treated as the shell; that limit is not changed
  here.
- **The cap is policy, not configuration.** Ten registrations per labelled hook
  per workspace. Each one is a live credential held outside the platform, and a
  bound on them is a bound on what an admin has to track.

### Phase 3: a connector declares the subscriptions it needs

A catalog entry's host block may list `subscriptions`. Each is a request that
does nothing until a workspace admin approves it. Each has an id that is stable
across releases, and one end that is the declaring connector's own.

- **Consuming** names one of the connector's own tools, the inputs it needs
  filled, and what it is for in words. It may suggest an event type name and the
  paths it expects. It names no producer and does not require the suggestion to
  match. The admin chooses the source connector and one of its event types, and
  approves the mapping. The host fills the mapping in advance only when the
  chosen type has the suggested name and every suggested path resolves there
  with a fitting type. It chooses no source for the admin.
- **Offering** names one of the connector's own event types and a **slot**: a
  named destination, with what it is for in words ("where the team hears about
  leads"). Several offerings may share a slot. The connector names no tool, no
  address and no connector.
- **A slot is bound by the admin** to a tool on a connector installed for the
  workspace, with an input of constants and presentation placeholders. Every
  offering of the slot delivers through that binding. An admin may give one
  offering its own mapping instead, with selections. A slot may be bound to more
  than one destination. An offering whose slot is unbound delivers nothing, and
  its events are logged as always.
- A server added by URL has no catalog entry and declares none. An admin writes
  its subscriptions by hand, as phase 1 allows.

**The approval.**

- The approval is stored on the workspace record: who approved it and when, the
  bound source, type, mapping, conditions and ceiling, and the catalog identity
  of the plugin that declared it. Nothing about it is stored in the catalog.
- A condition a declaration carries is part of the request. An admin may remove
  one when approving, and the approval screen shows that they did.
- **A release applies at once only if it adds conditions and changes nothing
  else.** Any other change waits for approval while the approved subscription
  keeps running. That includes a removed condition and a removed selection: an
  input without a value the tool was given before can make the tool act on more,
  and a subscription left with no condition and no selection would be offered
  events marked invalid.
- When either end is uninstalled the subscription is held, not deleted. It
  resumes only when the connector that returns has the same catalog identity as
  the one approved. Any other server under that name waits for approval.

### Phase 3: a declared subscription runs as its connector, not a person

For each connector installed in a workspace the host holds a **connector
principal**. It is a kind of principal, not a user id with a reserved shape.

- **It is not a member.** It has no role and cannot sign in.
- **It has standing in place of membership.** The unattended dispatch door
  admits its call only while its connector is installed in that workspace. After
  an uninstall its deliveries are skipped, as a removed member's are (ADR-0007).
- **The door, not the caller, bounds its reach.** For this kind the door takes a
  subscription and an event, never a tool name, and derives the tool and input
  from the stored approval. It refuses a tool on an identity source, on a
  personal connector, or on one of the kernel's own in-process sources; a tool
  reserved to workspace admins; and one the unattended policy refuses. It uses
  the workspace's credential for the connector it calls.
- **A server sees what it is.** The host context's `principal` gains the value
  `connector`, beside `host` and `person`, in a new major of that contract. The
  first major adds only optional fields, and its readers read a context with any
  other `principal` as no context, so the value cannot arrive in a minor. A
  connector principal's call is never stamped `host` or `person`. A server that
  receives the context and reads only its first major is not called by a
  connector principal: a declared subscription that targets one is refused at
  approval. How a server states which major it reads is that contract's to
  define.
- **It makes one tool call per delivery**, with no model and no run.
- **Every call writes the door's audit line**, naming the principal, the
  subscription and its approver.
- Each place that asks who a call is answers for this kind, and is tested with
  it as the caller: the door's standing check, the router's identity sources,
  the personal-connector grant, the permission gate, the host context stamp, the
  audit line and usage attribution.

A subscription an admin wrote, which no connector declared, runs as its author.
An agent run owned by a connector principal (work a server brings with it on a
schedule) is a separate decision that builds on this principal and adds runs,
budgets and a server-authored procedure.

### What this amends

- **ADR-0008, on `data`.** "Never `data`" becomes: the runtime reads `data` only
  through the producer's declared schema, to validate an event, and at the paths
  an approved subscription names. It holds no server-specific code. A check
  fails the build on a pointer into `data` written anywhere in the runtime or
  the shell outside tests, and the runtime ships no mapping of its own.
- **ADR-0008, on the principal.** "A route's principal is its author" gains one
  case: a subscription a connector declared runs as that connector's principal.
- **ADR-0025.** A registration is no longer exactly one per `(workspace,
  connector, vendor)`: a labelled hook holds up to ten, keyed by label, created
  by an admin. A declaration gains `{label}` in its route and `unregisterTool`.
  Every tool a hook declaration names becomes host-only.
- **ADR-0041 is not amended.** What it decided for the engine's streams stands.
  Its envelope for a consumer outside our code now also describes a connector's
  event, and its attribute names are the record's.
- **Routes carry over as they are.** A stored route runs as a subscription with
  no conditions and no selections, and its input is read as it was saved:
  constants and placeholders. An object in it whose only member is `$event`
  stays the constant it is. It is read as a selection only after an admin saves
  the route under this grammar, where it passes the checks a selection passes
  and is shown for approval. The presentation placeholders keep their meaning.
  An event name a server already emits becomes typed when its catalog entry
  declares a schema for it.
- **The inbox's bounds are unchanged**: its retention, the size cap on an event,
  the events taken per read and the poll budget. A workspace delete removes
  registrations, subscriptions, and the inbox with its delivery rows, with the
  rest of its partition. A queue item left behind names an event and a
  subscription that no longer exist, makes no call when it is claimed, and is
  forgotten after the queue's retention.

### Not decided here

| Left out | Why |
|---|---|
| How a receiver collects a registration's settings and its signing secret | See below |
| Delivering events logged before a subscription existed | An idempotency key does not protect the first delivery of a backlog. Decide it when a subscriber needs history |
| A hop count on events | A server would assert it, so it bounds nothing. The ceiling is the control |
| A second, longer attempt ladder | Re-driving a subscription's dead letters covers an outage. Add a ladder on a measured miss |
| A byte budget per source | The existing caps bound what one source can log. Add it before a source that emits an event per message is subscribed |
| Keeping what a target returned, to change a delivered message in place later | Nothing reads it yet. A delivery's row can hold a reference when a decision needs one |
| Recovering a match lost between the inbox write and the queue write | ADR-0008 keeps everything past the inbox best-effort. The inbox's `seq` gives a matcher a place to resume from. Add it on a measured miss |
| Reading `events/list` and `events/poll` | The descriptor and the occurrence are already the extension's, so reading them from the wire replaces the catalog copy and the outbox resource without changing a subscription |
| An agent run owned by a connector principal (work a server brings on a schedule) | A separate decision that builds on the principal and adds runs, budgets and a server-authored procedure |

**A registration's settings and secret.** This decision gives a registration an address and a name and nothing else. The
rule any answer must keep: a secret reaches a receiver through no tool a model
can call, because a receiver's agent reads payloads written outside the
workspace, and an agent that sets a secret someone outside knows leaves verification
on and makes forgeries read as genuine. Two shapes meet it:

- the receiver's own settings view calls a tool that the catalog pins as
  callable only from an app, by a workspace admin;
- the Webhooks tab renders a form from a tool's input schema and the host relays
  it to a host-only tool.

The first adds a narrowing list to the catalog and no renderer to the shell, and
lets the view show what is set. It is the one to try first, in its own ADR.

## Consequences

- A fact from one connector reaches another connector's tool with no model in
  the path, no code in either naming the other, and no kernel change per vendor
  or per application.
- One receiving connector can hold every vendor's webhook adapter and emit typed
  events. An application exposes a tool that records a kind of fact, and a
  second application that wants the same events adds no adapter.
- A workspace that later installs a vendor's own event-emitting server binds a
  new subscription to it, with its own mapping. The application's tool does not
  change. The subscription does, because that server's names and shape are its
  own.
- The kernel gains a structural validator and a pointer resolver over JSON
  Schema, a mapping evaluator and the delivery block. It gains no new store.
  Validation runs on the poll path, bounded to structure and types, and a
  producer that emits an event its own schema refuses has that event logged and
  delivered nowhere that reads data.
- An admin's approval is what stands between a producer's payload and a target
  tool's input. It bounds which fields reach which tool, not what they say: a
  producer can put anything in a field it declared, as a tool can in a result,
  so a target treats mapped values as untrusted input.
- A subscription written by hand still runs as its author and stops when they
  leave the workspace. Phase 3 addresses that for subscriptions an application
  needs.
- Today a producer needs the outbox resource and a catalog entry. A server that
  speaks only the Events extension becomes a producer when the host reads
  `events/poll`.
- The mapping cannot compute. A reaction that needs a condition on two fields, a
  lookup or a join is a tool on the consuming connector or an agent task.
- Latency stays one poll interval per hop, so this is not the mechanism for a
  sub-second reaction.
- An event logged as a process stops can go unmatched, and no dead letter lists
  it. The inbox still holds it.
- A workspace can take events from any system that can POST to a URL, one
  registration per sender, each revocable without touching the others. No
  address exists for a sender nobody added.
- A third-party receiver gets the same treatment by carrying `{label}` in its
  catalog route and naming its two tools. The runtime holds nothing specific to
  a first-party receiver.
- **Existing register tools stop being callable by an agent or a member.** Any
  hook's `registerTool` becomes host-only. The host's own calls are unaffected,
  since they pass no door. A connector whose own view or documentation has a
  person call its register tool loses that path.
- The runtime release that reads `{label}` ships before any catalog entry
  declares one. An older runtime would mint for such a route as a literal path.
- A catalog that declares a labelled hook withholds the tools it names at once,
  including from a server that does not yet accept `label`.
- A connector that turns an unlabelled hook into a labelled one strands its
  existing registration. The path that breaks nothing is a labelled hook beside
  it under a new vendor slug, with the old one retired later.
- An admin's own agent cannot create, rotate or delete a registration.
- A receiver with senders that sign cannot be completed on this decision alone:
  it needs the settings decision named above.
- The workspace record holds up to ten more registrations per labelled hook, and
  the door's scan on each delivery walks them. The scan stays a scan until a
  measurement asks for an index, as its comment says.
- A quarter of the connector's bucket is a low ceiling for one bursty sender. A
  sender over it is answered `429` with the door's retry hint, and a vendor that
  does not retry loses those deliveries.
- Installing an application can bring the wiring it needs, approved once, shown
  for what it reads and where it sends it, and independent of who stays in the
  workspace.
- An application states its destinations as slots, so "which channel" and "which
  CRM" are answered once per workspace by an admin and never by the application.
- A workspace can swap the connector that reports a kind of fact. The admin
  binds the declared subscription to the new source and approves a mapping for
  its shape. The application does not change.
- The host context gets a second major. A server that receives the context and
  reads only the first cannot be the target of a declared subscription until it
  reads the second.
- The runtime gains a second kind of actor. A gap in any place that asks who a
  call is would be a gap in the wall, which is why each is enumerated and
  tested.
- The door's change is what makes "exactly the tools it was approved for" true.
  A principal held to an allow-list by its caller would reach every workspace
  tool the router serves.
- A release that changes a declared subscription in any way but adding a
  condition waits for an admin. An application cannot widen its own reach by
  shipping.
- Binding a slot is a disclosure decision. An unbound slot is silent by design,
  and the host offers no default destination.
- The declaration lives in the catalog's host block, so a server outside a
  catalog brings no subscriptions with it.

## Alternatives considered

On carrying an event's data:

- **Each application receives and adapts the vendors it cares about** —
  rejected: every application writes every vendor's adapter, applications learn
  vendors, and inbound integration breaks the rule outbound integration keeps.
- **Named text values added to a notification for routes to paste** — rejected:
  strings with no types, no condition and no schema, added because the runtime
  may not read `data`.
- **A separate broker service** — rejected: the need is durability and
  per-subscriber retry at low volume, which the inbox and the work queue give,
  and a service that triggers work for a tenant must carry workspace identity,
  which only the runtime originates (ADR-0008). Revisit for sub-second reactions
  or a consumer that is not the host.
- **CloudEvents on the wire from an MCP server** — rejected: the Events
  extension defines that wire, CloudEvents has no MCP binding, and a third-party
  server would need something of ours to take part.
- **Storing the inbox as CloudEvents** — rejected: a storage migration that buys
  nothing the attribute names do not.
- **No validation by the host, only a check of each selected value at
  delivery** — rejected: an event that does not match its declared type should
  be marked when it is logged, where a person reading the inbox sees it, and not
  only when a subscription happens to select a field.
- **An expression language in the mapping** — rejected: an approval must show
  exactly which field reaches which input, and a computed value cannot be read
  off a screen.
- **Selecting an object or a list whole** — rejected: fitting one schema inside
  another is not decidable by a check an admin can follow, and a scalar per line
  is what the approval lists.
- **Handing event data to an agent target** — rejected: a run fetches a payload
  through a tool whose server frames it.
- **A vocabulary of event kinds owned by the host** — rejected: the kernel would
  hold application meaning. The host matches the names servers declare.

On registrations:

- **Read "labelled" from the register tool's schema alone**: rejected. The
  running server would decide whether the reconcile mints, which is the control
  ADR-0025 keeps with the operator's catalog. A mismatch would also fail the
  connector's whole declaration set while a catalog and a pinned server
  disagree.
- **A `multi: true` flag on the declaration**: rejected. The `{label}` segment
  already says it, in the one field that needs it.
- **A register tool stays callable, restricted to admins**: rejected. An admin's
  agent can call an admin tool, and nobody but the host has a URL the host
  minted to give it.
- **Host-only on the server's own marker, as lifecycle handlers are**: rejected
  for these tools. A hook declaration is the operator's, so its names are too.
- **A settings form in this decision**: deferred, as above. It is a way for a
  connector to get an interface in the shell, and it deserves the comparison
  with the connector's own view.
- **One connection of the receiver per sender**: rejected. A workspace holds one
  connection per server, and a sender is not a connection: it has no credential
  of the receiver's.
- **One URL per workspace, with the receiver sorting senders by header**:
  rejected. It cannot revoke one sender without the rest, and cannot hold a
  secret per signing sender. Both need a credential per sender, and the
  credential is the URL.
- **One event endpoint behind a router, such as a cloud event bus routing
  CloudEvents**: rejected. Senders post their own body formats and cannot be
  made to send CloudEvents attributes, so something must translate each format,
  and the runtime never reads a body. Each sender still needs its own credential
  to bind a delivery to a workspace, which returns to one registration per
  sender.
- **Tenant-mintable delivery URLs, or a connector minting its own**: rejected,
  for ADR-0025's reason. A URL decides which workspace a request belongs to, so
  only the runtime mints one, and only for a hook an operator-trusted catalog
  entry declared.
- **Per-registration signing secrets in the runtime's credential store, applied
  as a header on the forward**: rejected. The secret would reach the connector
  only on a forward, and a connector that re-verifies a stored delivery after
  its settings are corrected needs it on a call of its own. The receiver is the
  only reader of the secret, so it holds it.
- **One rate bucket per registration and none per connector**: rejected. Ten
  registrations would together exceed the edge's ceiling, which the forwards
  share with the agent's own calls to that connector.
- **A tenth of the connector's bucket per registration**: rejected. It isolates
  completely and leaves a sender twelve deliveries a minute.
- **A grace window on delete**: rejected. A delete that keeps a URL working for
  a day does not do what an admin who deletes a leaked URL asked for. Rotation
  is the action that keeps the grace.

On declared subscriptions and their principal:

- **A declared subscription runs as the admin who approved it** — rejected: it
  spends one person's reach on work the application needs and stops when they
  leave.
- **It runs as whoever installed the connector** — rejected for the same reason,
  and the installer may be no admin.
- **A consuming declaration requires an event type name** — rejected: the name
  becomes a join key every producer must emit, so a server with its own names
  cannot take the slot. A suggestion fills the mapping in advance and binds
  nothing.
- **A consuming declaration names the producing connector** — rejected for
  ADR-0058's reason: a server that names its peers works with one of them.
- **An offering names the tool or the channel** — rejected: the application
  would hold a workspace's addresses and a vendor's tool names.
- **A server subscribes itself with a tool call** — rejected: workspace state
  chosen by a server with no review, and nothing registered when the server is
  down at install.
- **The principal is a reserved user id** — rejected: every gate that takes a
  user id would admit it by accident or refuse it by accident.
- **The caller passes the door an allow-list** — rejected: the bound would be
  the caller's discipline. The door derives the call from the approval.
- **Declarations read from the server's handshake** — deferred: a declaration is
  a request, so the wire is a legitimate source for it. The catalog is the one
  reader that exists.
- **Three ADRs, one per phase** — rejected: each phase leans on the others to be
  worth building, and they share one review of who may create what.

Sources: [MCP Events extension, stage Beta](https://github.com/modelcontextprotocol/experimental-ext-triggers-events/blob/main/specification/beta/events/events.mdx)
(`events/list` gives each event type a `payloadSchema`),
[SEP-3415](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/seps/3415-events-extension.md),
[CloudEvents 1.0](https://github.com/cloudevents/spec/blob/main/cloudevents/spec.md),
[JSON Pointer (RFC 6901)](https://www.rfc-editor.org/rfc/rfc6901).
