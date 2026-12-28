# 0091. A workspace admin creates the registrations of a labelled hook

- Status: Proposed
- Date: 2026-12-28
- Serves: orchestrate remote MCP, secure RBAC
- Amends: [ADR-0025](./0025-hook-declarations-come-from-the-operator-trusted-catalog.md)
  (a registration's identity, the shape of a hook declaration, who creates a
  registration, and who may call the tools a hook names)

## Context

The hooks door (ADR-0025, `src/hooks/`) gives a connector inbound delivery URLs.
A connector declares a hook in its catalog entry; when the connection reaches
`running`, the runtime mints exactly one registration per
`(workspace, connector, vendor)` and hands the URL to the hook's `registerTool`
(`provisionHooks`). The Webhooks settings tab lists those URLs and rotates them.
It cannot create one.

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

## Decision

**A hook whose declared route carries `{label}` is labelled. The reconcile mints
nothing for it: a workspace admin creates, rotates and deletes its
registrations, each with its own URL. Only the host calls the tools a hook
declaration names.**

### The declaration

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

### A registration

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

### The forward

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
  second, and a refusal spends nothing. One flooding address therefore spends
  its own allowance and none of the connector's; it takes four at once to empty
  the connector's bucket.

### Who may call what

- **Every tool a hook declaration names is host-only.** The connector gate gains
  a set of host-only tool names read from the catalog, by name, as `adminTools`
  is read. Those tools are absent from every listing and refused on every door,
  for every principal, admins included, and the gate's admit-all path accounts
  for them. The host reaches them through the connector's port, which passes no
  door. This covers an unlabelled hook's `registerTool` too. A connector's
  lifecycle handlers are withheld the same way today, on the server's own
  marker; these are pinned by the operator's catalog, so a later build of the
  server cannot make one callable.
- **The `hooks__*` actions are the shell's, and are refused to unattended
  dispatch by name.** They carry `ui.visibility: ["app"]`, which keeps them out
  of every listing a model sees. That is not a boundary on its own: an unattended
  dispatch has no listing, so the unattended policy names them, as it names the
  connector-management action. Where the identity provider makes every
  credential first-party, a client that names the source on the MCP endpoint is
  treated as the shell; that limit is the provider's and is not changed here.
- **The cap is policy, not configuration.** Ten registrations per labelled hook
  per workspace. Each one is a live credential held outside the platform, and a
  bound on them is a bound on what an admin has to track.

### Not decided here

**How a receiver collects a registration's settings and its signing secret.**
This decision gives a registration an address and a name and nothing else. The
rule any answer must keep: a secret reaches a receiver through no tool a model
can call, because a receiver's agent reads payloads written outside the
workspace, and an agent that sets a secret an attacker knows leaves verification
on and makes forgeries read as genuine. Two shapes meet it:

- the receiver's own settings view calls a tool that the catalog pins as
  callable only from an app, by a workspace admin;
- the Webhooks tab renders a form from a tool's input schema and the host relays
  it to a host-only tool.

The first adds a narrowing list to the catalog and no renderer to the shell, and
lets the view show what is set. It is the one to try first, in its own ADR.

The rules that make the door safe are unchanged: the runtime never parses a
delivery body, every rejection is the same bare 404, a delivery id is 256 bits
of randomness and the whole capability, and nothing mints or rotates a URL from a
tool the model can reach.

## Consequences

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

## Alternatives considered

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
