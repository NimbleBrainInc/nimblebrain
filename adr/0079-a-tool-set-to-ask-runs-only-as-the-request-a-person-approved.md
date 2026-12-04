# 0079. A tool set to ask runs only as the request a person approved

- Status: Proposed
- Date: 2026-12-02
- Serves: secure RBAC; orchestrate remote MCP
- Amends (on acceptance): [ADR-0031](./0031-the-consent-model-reads-no-tool-annotation.md) (a third policy state; it still reads no annotation)
- Related: [ADR-0070](./0070-a-models-request-to-use-a-personal-plugin-returns-at-once-and-the-answer-is-the-persons-next-message.md) (asking without waiting)

## Context

A tool is on or off. A skill that says "ask first" is guidance a model can skip,
and most connectors are run by their vendor, so the check cannot depend on vendor
code.

A conversation is already an append-only log that only the host can write, and
`expectedSeq` lets an append land only if nothing else was written first. The tool
call stored there cannot be what a person approves: a provider's tool-call id can
repeat, and the model's arguments are checked and may be rewritten before they are
sent.

## Decision

**A tool's policy may be `ask`. In chat, the agent's call does not run. The person
approves or declines it there. The request, the decision and the result are events in
the conversation, and an approval sends the requested call once.**

- **Asking.** The router checks `ask` after its other gates, so a person is asked only
  about a call that would run. The host appends a request event: its own id, the run,
  the tool-call id, the connector it routed to, the tool, and the arguments as they
  would be sent. The call returns
  `approval_pending`. It does not run and is not a tool failure, and unlike a held call
  (ADR-0053) it stays visible.
- **Stopping.** The model gets one more reply, to say it is waiting. No tool call in that
  reply runs, and the run ends. Other calls made beside the request follow their own
  policies. The engine acts on a host-owned marker no connector can set, and the loop guard and
  after-call hook do not judge the pending result.
- **The card** shows the request event: connector, tool and arguments. Vendor text is
  untrusted. The request, decision and result are the host's own `ai.nimblebrain.`
  prefixed event types, so the conversations contract needs no minor. The shell reads the
  card through the host, as it reads the chat; it never calls `events`.
- **Deciding.** Approve and decline are the kernel's own app-only tools, so an agent
  cannot call them. Only the conversation's owner can, so an admin's `ask` guards against
  the model, not the member. Approval trusts every first-party client. A decision
  holds the conversation's turn lock while it is stored. While a turn runs it is
  refused, and the person tries again.
- **Once.** The decision event is appended on the `expectedSeq` it was judged at, over
  every page of the conversation, and only while that request has no decision. On
  `seq_conflict` or a lost answer the host reads again and decides again. Any other
  error wrote nothing and ends the attempt. It never blindly re-sends the append. The
  event lands before the call is sent.
- **Sending.** The send runs as the conversation's owner, a person, not unattended. The
  gates are checked again: the tool's policy, the connector admin gate, membership, and a
  personal plugin's grant (ADR-0069). The connector must be the one requested, and the
  arguments are sent as they are. The call was inside the run's tool set when asked and
  cannot change, so no narrowing is lost. No model is called, so no run budget applies;
  the send is audited as the owner's, through the same sink as the decision. One `tools/call` may reach the network, counted below recovery, the SDK's resend
  after a 401 or 403, and redirects. A transport fetch that resends on its own does not
  do so for this call. Anything thrown after it left reads as "may have
  happened", a server's error included: it may have acted first. The turn lock is not
  held while sending, so the chat stays usable.
- **The result** is an event, appended as any other is. It is bounded and holds no binary
  content, as a tool result does. Every decided request replays in that call's own
  tool result: the outcome in host words, then the connector's reply. So a decided call
  never reads as pending, and a connector's words never gain a person's authority. A decision with no result, not
  still running, reads as "may have happened" and is not sent again. Running means a send
  in this process: another process, or this one after a restart, reads "may have happened"
  until a result lands.
- **Telling the agent.** After a decision the client starts the person's next message,
  naming the request, as in ADR-0070. The host writes its text from the stored events:
  the outcome in fixed words once the send has ended, with no connector text, because compaction keeps
  a person's message verbatim as their instruction.
- **Everywhere else refuses.** An unattended run, an outside MCP client, a view and
  REST get `approval_required` for an `ask` tool. A run consent (ADR-0076) never
  satisfies `ask`.

There is no separate store, retention, expiry or cleanup. The request, the decision
and the result live and are deleted with the conversation. The decision and a change
to a tool's policy also emit an audit event through the sink that exists.

**Rollback.** A runtime that does not know `ask` reads an unknown value as `allow`.
So `ask` is stored as `disallow` in `tools` and `ask` in a separate `approval` map, and
applies only when both are there. An older runtime refuses the tool, and one that edits
the connector drops `approval`, so the tool stays off. Writes to the permissions file are serialized.

## Consequences

- Any connector gets approval with no vendor change.
- It guards against a model that acts without asking, not a hostile connector.
- Deleting the conversation deletes the decision. The audit event may remain.
- The default conversations plugin does not flush an append to disk. A machine crash
  just after a decision can lose it, and the person could approve again.
- Once depends on the conversations implementation judging `expectedSeq` across every
  writer. The default plugin does that within one process, and one process owns its
  data directory. Two on one directory can each store a decision, and both send.
- A conversation compacted after the request keeps the outcome the person's message
  states, and may lose the connector's reply.
- A resource named by URI in the arguments is read when the call is sent.
- A tool its vendor adds starts as `allow`.

## Not decided here

Approvals for unattended runs, default policies (including one raised by
`destructiveHint`, as ADR-0031 anticipates), form elicitation (#2234), and a
durable history of policy changes (#2374).

## To settle before building

- An external agent runtime's calls are refused at first. They can be added by appending
  the same request event after that runtime's own gate.
- A real downgrade. An older runtime's replay ignores the new events; its store and UI
  were not exercised.

## Alternatives considered

- **A separate request store.** It copies what the conversation holds, and then needs
  its own retention, expiry and cleanup.
- **Send the stored tool call.** Its id can repeat and its arguments are the model's, so
  the wrong call could be sent.
- **Put the connector's reply in the person's message.** It would carry their authority.
- **The model repeats the call after approval.** The arguments can change. Even if the
  host accepted only a repeat equal to the approved request, the call would run only if
  the model chose to repeat it exactly, so an approval could fail to act, and it would
  cost a model turn.
- **Keep the approval with run consent.** A run consent is the kernel's record of a tool
  set across runs; an approval covers one call and lives and is deleted with its
  conversation, so the conversation holds it.
- **A skill asks, or the vendor confirms.** Nothing enforces the first, and not every
  vendor does the second.
