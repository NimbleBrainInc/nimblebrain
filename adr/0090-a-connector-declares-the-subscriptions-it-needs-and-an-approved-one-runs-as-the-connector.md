# 0090. A connector declares the subscriptions it needs, and an approved one runs as the connector

- Status: Proposed
- Date: 2026-12-28
- Serves: orchestrate remote MCP, secure RBAC
- Amends: [ADR-0008](./0008-notifications-are-pulled-and-routed-by-the-operator.md)
  (a route's principal is its author)
- Builds on: [ADR-0089](./0089-a-subscription-a-workspace-admin-approved-carries-an-events-declared-fields-to-a-tool.md)

## Context

ADR-0089 lets a subscription carry an event's fields to a tool. A workspace
admin writes each one, and it runs as that admin (ADR-0008).

Some subscriptions are part of how an application works. An outbound-email
application is only correct if a booked meeting reaches the tool that stops its
sequence. Left to ADR-0089 alone, a person writes that subscription by hand in
every workspace that installs the application, from documentation. It then acts
with that person's reach, and it stops on the day they leave the workspace
(ADR-0007). The failure is structural, not measured: nothing ties wiring an
application needs to a person staying.

Two rules constrain any answer.

- **A call acts as someone.** A subscription an application brought was chosen
  by no person. Running it as whoever installed or approved it spends one
  member's identity on work they did not author.
- **A server's statement about itself grants nothing.** What reaches other
  connectors' tools and data is decided by the party whose reach it spends, a
  workspace admin, before it takes effect (ADR-0024, ADR-0025).

## Decision

**A connector declares the subscriptions it needs. Each is a request that does
nothing until a workspace admin approves it, and an approved one runs as the
connector's own principal, which is not a person.**

### The declaration

A catalog entry's host block may list `subscriptions`. Each has an id that is
stable across releases, and one end that is the declaring connector's own.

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
  its subscriptions by hand, under ADR-0089.

### The approval

- The approval is stored on the workspace record: who approved it and when, the
  bound source, type, mapping, conditions and ceiling, and the catalog identity
  of the plugin that declared it. Nothing about it is stored in the catalog.
- A condition a declaration carries is part of the request. An admin may remove
  one when approving, and the approval screen shows that they did.
- **A release applies at once only if it narrows**: it removes selections, or
  adds conditions, and changes nothing else. Any other change, a removed
  condition included, waits for approval while the approved subscription keeps
  running.
- When either end is uninstalled the subscription is held, not deleted. It
  resumes only when the connector that returns has the same catalog identity as
  the one approved. Any other server under that name waits for approval.

### The connector principal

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
  `connector`, beside `host` and `person`, in a minor version of that contract.
  A connector principal's call is never stamped `host` or `person`.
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

## Consequences

- Installing an application can bring the wiring it needs, approved once, shown
  for what it reads and where it sends it, and independent of who stays in the
  workspace.
- An application states its destinations as slots, so "which channel" and "which
  CRM" are answered once per workspace by an admin and never by the application.
- A workspace can swap the connector that reports a kind of fact. The admin
  binds the declared subscription to the new source and approves a mapping for
  its shape. The application does not change.
- The runtime gains a second kind of actor. A gap in any place that asks who a
  call is would be a gap in the wall, which is why each is enumerated and
  tested.
- The door's change is what makes "exactly the tools it was approved for" true.
  A principal held to an allow-list by its caller would reach every workspace
  tool the router serves.
- A release that changes a declared subscription in any way but narrowing waits
  for an admin. An application cannot widen its own reach by shipping.
- Binding a slot is a disclosure decision. An unbound slot is silent by design,
  and the host offers no default destination.
- The declaration lives in the catalog's host block, so a server outside a
  catalog brings no subscriptions with it.

## Alternatives considered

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
