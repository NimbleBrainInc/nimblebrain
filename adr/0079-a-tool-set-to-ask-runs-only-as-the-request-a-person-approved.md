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

A call that waits for a person is already stored: it is a tool call in the
conversation. Only the host can append to a conversation, and `expectedSeq` lets an
append land only if nothing else was written first.

## Decision

**A tool's policy may be `ask`. In chat, the agent's call does not run. The person
approves or declines it there, the decision is an event in the conversation, and an
approval sends that stored call once.**

- **Asking.** The call returns `approval_pending` and the agent ends its turn. It is
  treated as a held call (ADR-0053). The check is last, after every other gate.
- **The card** shows the stored call: connector, tool and arguments. Vendor text is
  untrusted.
- **Deciding.** Approve and decline are app-only, so an agent cannot call them. Only
  the conversation's owner can. Approval trusts every first-party client.
- **Once.** The decision event is appended on the `expectedSeq` it was judged at, and
  only while no decision for that call exists. On `seq_conflict` the host reads again
  and decides again. It never blindly re-sends the append. The event lands before
  the call is sent.
- **Sending.** The gates and the arguments are checked again. The call is sent with
  no recovery and no resend after a 401. The result is an event in the conversation,
  as any tool result is. A decision with no result, not still running, reads as
  "may have happened" and is not sent again.
- **Everywhere else refuses.** An unattended run, an outside MCP client, a view and
  REST get `approval_required` for an `ask` tool.

There is no separate store, retention, expiry or cleanup. The request, the decision
and the result live and are deleted with the conversation. The decision and a change
to a tool's policy also emit an audit event through the sink that exists.

**Rollback.** A runtime that does not know `ask` reads an unknown value as `allow`.
So `ask` is stored as `disallow` in `tools`, with `ask` in a separate `approval` map.
An older runtime refuses the tool. Writes to the permissions file are serialized.

## Consequences

- Any connector gets approval with no vendor change.
- It guards against a model that acts without asking, not a hostile connector.
- Deleting the conversation deletes the decision. The audit event may remain.
- The default conversations plugin does not flush an append to disk. A machine crash
  just after a decision can lose it, and the person could approve again.
- Once depends on the conversations implementation judging `expectedSeq` across every
  writer. The default plugin does that within one process, and one process owns its
  data directory. Two on one directory can each store a decision, and both send.
- A tool its vendor adds starts as `allow`.

## Not decided here

Approvals for unattended runs, default policies, form elicitation (#2234), and a
durable history of policy changes (#2374).

## To settle before building

- Where an external agent runtime's call arguments are stored, so its calls can be
  approved. Until then they are refused.
- That an older runtime ignores the new event when it replays a conversation.

## Alternatives considered

- **A separate request store.** It copies what the conversation holds, and then needs
  its own retention, expiry and cleanup.
- **The model repeats the call after approval.** The arguments can change.
- **A skill asks, or the vendor confirms.** Nothing enforces the first, and not every
  vendor does the second.
