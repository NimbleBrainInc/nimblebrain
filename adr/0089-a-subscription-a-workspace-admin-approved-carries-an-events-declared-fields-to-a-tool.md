# 0089. A subscription a workspace admin approved carries an event's declared fields to a tool

- Status: Proposed
- Date: 2026-12-28
- Serves: orchestrate remote MCP, secure RBAC
- Amends: [ADR-0008](./0008-notifications-are-pulled-and-routed-by-the-operator.md)
  (what the runtime may read of an event)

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

Carrying a fact from the connector that reported it to the tool that should act
on it is tool invocation pointed the other way. The host already originates
workspace identity and decides who may call what, and no connector can do either
for another.

The intent of "never `data`" is that the kernel holds no meaning. An evaluator
that applies a schema the producer declared and a mapping a workspace admin
approved holds none: every name it touches came from configuration. MCP's Events
extension (`io.modelcontextprotocol/events`, Beta) gives each event type a
`payloadSchema`, and the outbox envelope is already its `EventOccurrence`, so a
typed declaration is the protocol's own shape.

## Decision

**A subscription a workspace admin approved may select fields of an event's
`data` into a tool's input. The runtime reads `data` only at the paths that
subscription names, each declared by the producer's schema.** No connector calls
another, and no event name, field name or connector name appears in runtime
code.

### An event type is declared with a payload schema

- A declaration is the Events extension's event descriptor: `name`, `title`,
  `description`, `payloadSchema`. The host reads it from `notifications.events`
  in the catalog's host block, beside the outbox it describes.
- A declaration grants nothing, like the outbox declaration (ADR-0025). A
  subscription is what moves data, and an admin approves each one.
- An event whose name has no declared schema is **untyped**. It is logged, shown
  and matched by name as today, and no condition or mapping may read its data.
- **The host does not validate an event against its schema.** It checks each
  selected value when it delivers. Running a producer's whole schema on every
  logged event would put producer-written patterns on the poll path and would
  stall a source whose server added a field ahead of its catalog copy.
- A type changes by the extension's rule: additive changes in place, a breaking
  change under a new name. A subscription records a digest of the schema it was
  approved against. When the declared schema no longer holds a path the
  subscription reads, at the type it was approved with, the subscription is
  **held** until an admin approves it again.

### An event's record is named by CloudEvents attributes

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

### A subscription is a route with conditions and selections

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
  `/id`). An object whose only member is `$event` is always a selection.
- **Nothing computes.** There are no expressions, conditionals, functions,
  concatenation, iteration, lookups or defaults, and the count of selections and
  conditions is bounded. Logic that needs more belongs in the target tool or in
  an agent task.
- **Checked when saved.** Every pointer into `data` resolves in the declared
  schema to a string, number, integer or boolean; that type is one the target
  tool's input schema accepts at that position; and the tool is installed. A
  schema the host cannot resolve a pointer in declares nothing for it. A
  subscription that fails any check is not saved.
- **Checked when delivered.** A selected value must have the type it was
  approved with. An absent value omits its key, or its element in a list, and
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
  input; the hourly ceiling; and that whoever can read the target's destination
  will read what is mapped. The host enforces nothing past the tool call.

### Delivery

- **A delivery is an item on the work queue provider** (ADR-0076), keyed by
  event, subscription and target, as a task's delivery is (ADR-0081). A dead
  letter is an item that ended failed. There is no second ledger.
- **At least once, on the attempt ladder routes have.** A tool that answers
  `retryable: false` ends it.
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
- **A dead letter is kept** for the inbox's retention with its reason. Settings
  lists them by subscription, and an admin re-drives one, or all of a
  subscription's, under the same key.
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

### What this amends, and what it leaves

- **ADR-0008.** "Never `data`" becomes: the runtime reads `data` only at the
  paths an approved subscription names, each resolved in the producer's declared
  schema, and holds no server-specific code. A check fails the build on a
  pointer into `data` written anywhere in the runtime or the shell outside
  tests, and the runtime ships no mapping of its own.
- **ADR-0041 is not amended.** What it decided for the engine's streams stands.
  Its envelope for a consumer outside our code now also describes a connector's
  event, and its attribute names are the record's.
- **Routes carry over as they are.** A stored route is a subscription with no
  conditions and no selections. The presentation placeholders keep their
  meaning. An event name a server already emits becomes typed when its catalog
  entry declares a schema for it.
- **The inbox's bounds are unchanged**: its retention, the size cap on an event,
  the events taken per read and the poll budget. A workspace delete removes
  subscriptions and queued deliveries with the rest of its partition.

Not decided here, each for a stated reason:

| Left out | Why |
|---|---|
| A connector declaring subscriptions, and a principal that is not a person | A separate decision, ADR-0090. It amends a different rule of ADR-0008 |
| A workspace admin creating hook registrations | A rule of the hooks door that amends ADR-0025, useful with no subscriptions at all |
| Delivering events logged before a subscription existed | An idempotency key does not protect the first delivery of a backlog. Decide it when a subscriber needs history |
| A hop count on events | A server would assert it, so it bounds nothing. The ceiling is the control |
| A second, longer attempt ladder | Re-driving a subscription's dead letters covers an outage. Add a ladder on a measured miss |
| A byte budget per source | The existing caps bound what one source can log. Add it before a source that emits an event per message is subscribed |
| Keeping what a target returned, to change a delivered message in place later | Nothing reads it yet. A delivery is a queue item, which can hold a reference when a decision needs one |
| Reading `events/list` and `events/poll` | The descriptor and the occurrence are already the extension's, so reading them from the wire replaces the catalog copy and the outbox resource without changing a subscription |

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
- The kernel gains a pointer resolver over JSON Schema, a mapping evaluator and
  the delivery block. It gains no validator on the poll path and no new store.
- An admin's approval is what stands between a producer's payload and a target
  tool's input. It bounds which fields reach which tool, not what they say: a
  producer can put anything in a field it declared, as a tool can in a result,
  so a target treats mapped values as untrusted input.
- A subscription written by hand still runs as its author and stops when they
  leave the workspace. ADR-0090 addresses that for subscriptions an application
  needs.
- Today a producer needs the outbox resource and a catalog entry. A server that
  speaks only the Events extension becomes a producer when the host reads
  `events/poll`.
- The mapping cannot compute. A reaction that needs a condition on two fields, a
  lookup or a join is a tool on the consuming connector or an agent task.
- Latency stays one poll interval per hop, so this is not the mechanism for a
  sub-second reaction.

## Alternatives considered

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
- **Validating every event against its schema as it is logged** — rejected: see
  the declaration rules above.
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

Sources: [MCP Events extension](https://github.com/modelcontextprotocol/experimental-ext-triggers-events),
[CloudEvents 1.0](https://github.com/cloudevents/spec/blob/main/cloudevents/spec.md),
[JSON Pointer (RFC 6901)](https://www.rfc-editor.org/rfc/rfc6901).
