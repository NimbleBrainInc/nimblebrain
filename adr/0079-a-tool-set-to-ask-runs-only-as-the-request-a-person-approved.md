# 0079. A tool set to ask runs only as the request a person approved

- Status: Proposed
- Date: 2026-12-02
- Serves: secure RBAC; orchestrate remote MCP
- Amends (on acceptance): [ADR-0031](./0031-the-consent-model-reads-no-tool-annotation.md) (a third policy state; it still reads no annotation)
- Related: [ADR-0070](./0070-a-models-request-to-use-a-personal-plugin-returns-at-once-and-the-answer-is-the-persons-next-message.md) (asking without waiting), [ADR-0076](./0076-the-kernel-runs-apps-through-declared-interfaces-and-knows-none-by-name.md) (governance is the kernel's)

## Context

A tool is on or off. An operator who wants an agent to prepare an action and a
person to decide it has no setting for that. A skill that says "ask first" is
guidance, and the model can skip it.

Most connectors are run by their vendor, so the check cannot depend on vendor
code. Some servers ask for confirmation themselves (form elicitation). Many do
not, and an annotation is only a server's claim about itself.

Run consent does not answer this. It says which tools a piece of work may use.
It says nothing about one call with one set of arguments.

## Decision

**A workspace admin, or a personal connector's owner, may set a tool to `ask`.
An agent's call to it does not run. The kernel stores the exact call, a person
decides it in a first-party client, and an approval sends that call at most once.**

This guards against a model that acts without asking. It is not a defense against
a hostile connector, which already holds its own credential.

This decision covers chat. An unattended run or an outside MCP client is refused
with `approval_required`. An inbox for those, recommended and default policies,
and form elicitation (#2234) are later decisions.

### The gate

- One resolved-policy method answers `allow`, `ask` or `disallow`. Every reader
  uses it: each door, tool listings and settings. A door that cannot store a
  request refuses the call.
- `disallow` keeps its place. `ask` is checked last, after validation, guidance
  holds and the admin gate, so a person never decides a call that could not run.
- A view's call to an `ask` tool is refused. A view proves a first-party
  credential, not a click, and a model can cause a view to open.
- REST refuses a connector tool set to `ask`. Every first-party client shares that
  door, so a call there is not proof that a person decided it.
- Prompts, resource reads and host-owned calls (lifecycle, webhook setup, account
  lookup, contract calls) are outside tool policy and stay so.
- `ConfirmationGate` is not used. It waits in memory, and its default approves.

### The request

- It holds the workspace, conversation, requester, policy owner, connection
  identity, tool, arguments and expiry. Arguments are stored as prepared for
  dispatch, so what is shown is what is sent.
- A call that carries resource arguments is refused: their content is read at
  send time and could differ from what was approved.
- The call returns `approval_pending` and the agent ends its turn (ADR-0070). It
  follows the rules of a held call (ADR-0053): not a success, no view, no
  `afterToolCall`, no supervisor strike.
- The card is drawn from the stored request, never from the model's words. It
  shows the connector, every argument, and the account when it is known. Vendor
  text is untrusted.
- A new kernel provider holds requests, with a conformance suite: compare-and-set
  claim, expiry, retention, and deletion by workspace and by person. A claim
  whose process is gone becomes `unknown`.
- The provider drops its copy of the arguments when the request settles. The
  conversation may keep the call, as it does for any tool.

### The decision

- Approve and decline are app-only kernel actions. Agents and other servers'
  views are refused them. Approval trusts every first-party client, including an
  operator's own (ADR-0038). `dev` proves no person. Under `oidc` every accepted
  credential is first-party, so it is only as strong as who holds one.
- Only the requester decides, in the request's workspace, within 24 hours. There
  is no "always allow".
- Approval establishes a principal outside a run, so it passes the gates a run
  would (ADR-0021). It claims the request durably, then rechecks membership, the
  personal grant (ADR-0069), policy, the admin gate, the connection and the
  tool's current schema. Any difference refuses it.
- Permission to send is kernel state for that one dispatch, never an argument.

### The send

Ordinary dispatch may repeat a call after a lost connection, so an approved call
uses a single-attempt, inline dispatch with its own typed result. Recovery is off,
and so is the transport's resend after a 401, real or inferred from an answer's
text. The kernel reconnects or refreshes the sign-in before the send, never after.
It reports one of:

- `refused`: the kernel stopped before calling the MCP client.
- `succeeded` or `failed`: the server answered with a result or a JSON-RPC error.
  `input_required` is `failed`.
- `unknown`: everything else, such as a timeout, a connection error, a 401 or a
  task answer. The call may have happened, and the kernel never retries it.

A tool listed as task-required cannot be set to `ask`.

The person's next message says only which request was decided. The agent reads the
outcome with a read-only tool, so vendor output never becomes the person's words.

### The record

The workspace log is best effort: a failed write is dropped and the action still
runs. So it is a copy, and the request itself is the record.

- **A decision is durable before its effect.** The claim is flushed to disk before
  the send; the filesystem provider does not use `writeJsonAtomic` for it, which
  does not flush. If the claim cannot be stored, nothing is sent.
- **A claim reads as `sending` while its send runs.** If the send ended and its
  outcome could not be stored, or its process is gone, it reads as `unknown`. A
  live process retries storing the outcome. A `multiProcess` provider settles
  another process's claim only after its lease expires.
- **A settled request keeps** its id, workspace, conversation, run, requester,
  decider, the client when the credential names one, connection, tool, each
  state's time, the outcome, and a keyed digest of the arguments with the key's
  id. A plain digest of short arguments can be guessed, so the key is one the
  kernel generates for this and keeps in the credential store; without it the
  digest is omitted. The arguments, and any vendor text, are not kept.
- **A person's change to a tool's policy is recorded**: who, when, the connector
  and tool, and the old and new value. The record is stored before the change and
  marked applied after; if it cannot be stored, the change is refused.
  `PermissionStore` does this, given the actor, and serializes writes per owner. At
  boot an unmarked record becomes `unverified`, with the value then stored.
- **Removing a connector or purging a workspace is never blocked.** It is recorded
  with the person or the system as actor; a record that cannot be stored is counted
  and logged. Grants, and changes an older runtime makes, are not recorded.
- **Records are kept 365 days** by default, under one operator setting. Purging a
  workspace removes its records. Removing a person removes their pending
  requests and keeps settled records, which name them only by id.
- **The request id** is on every record, event, log line and trace of the request.

### Observability

- Named audit events for the request, the decision, the outcome and a policy change
  go through the workspace sink and `log`. Both are copies that can lose a line.
  They carry ids, the tool and the state, and never arguments, vendor text, names
  or email addresses. A failed record write logs at `error`, `unknown` at `warn`.
- Counters: requests by state, time to decide, failed record writes, and requests
  waiting. Labels are bounded: never an id, a tool the vendor named, or an argument.
- An operator alerts on a failed record write and on `unknown`.

The records show what the kernel did. They do not prove that nobody with access to
the disk changed them.

### Rollback

A runtime that does not know `ask` reads an unknown value as `allow`. So `ask` is
always stored per tool as `disallow` in `tools`, with `ask` in a separate
`approval` map. The pair means `ask`; otherwise `tools` decides. A write sets
both halves together: setting `allow` or `disallow` removes that tool's `approval`
entry and keeps other tools'. An older runtime
refuses the tool. If it rewrites the record it drops the map, and the tool stays
`disallow` unless a person there allows it.

A later default must be written the same way, or wait until no supported rollback
reaches a runtime that cannot read it.

## Consequences

- Any connector gets approval, with no vendor change and no vendor code in the
  kernel.
- A view, or a client calling over REST, cannot use a tool set to `ask`.
- The kernel may say `unknown` when nothing was sent, which is the safe direction.
- A tool added or renamed by its vendor starts as `allow`.
- Removing a connector deletes its policy, so a reinstall starts without `ask`.
- A vendor's log names the connected account. The kernel's audit names the approver.
- A tool that can run any action shows only its arguments, which may be unclear.
- Approval does not narrow what the credential may do at the vendor.
- "At most once" is the kernel's promise. A vendor may still act twice.
- Each action costs a click. A person who approves without reading defeats it.

## Must be tested

Two approvals of one request; a crash before and after the claim; a lost connection,
a timeout and a 401, each sent once; `ask` changed to `disallow`; a changed schema, connection, grant, policy or
membership; expiry; another member deciding; every door and view; a model calling
approve; a failed write before and after the send, and before a policy change; a connector
removed while the store fails; no argument in any record, log or label; resource arguments; a rollback; hostile vendor text in the card.

## Alternatives considered

- **The vendor confirms.** Not every vendor does, and the operator cannot set it.
- **A skill asks.** Nothing enforces it.
- **The call waits.** Holds a run open and pins it to one replica (ADR-0070).
- **The model repeats the call after approval.** The arguments can change, and
  matching them makes the model's retry the thing being trusted.
- **An approval plugin.** A plugin would hold other connectors' calls, and one
  that is unbound would leave them unguarded.
- **Run consent.** It is granted ahead of time and knows no arguments.
