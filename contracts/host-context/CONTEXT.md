# The host context, version 1

Every contract a NimbleBrain host consumes (`contracts/<name>/CONTRACT.md`) is called with the
same authenticated context: who is calling, the scope the call is walled to, the host's clock
when it sent the call, and the version of the contract the host consumes. This file is its
normative rule, and states the conventions every contract's private tools share: one input
rule (§9) and one workspace purge (§10). Its shape is one JSON Schema,
[`schemas/host-context/v1/host-context.schema.json`](../../schemas/host-context/v1/host-context.schema.json),
published at its `$id`. A contract says which dimensions its tools need and what it answers
when one is missing; how the context reaches a server, and when a server may believe it, is
here, once, for every contract.

The key words MUST, MUST NOT, SHOULD and MAY are as in RFC 2119.

## 1. Where it is and what it holds

**The context is the object at `params._meta["ai.nimblebrain/context"]` of a request.**

```json
{ "principal": "person", "workspaceId": "ws_0123456789abcdef", "ownerId": "user_1",
  "conversationId": "conv_0123456789abcdef", "now": "2026-01-01T12:00:00.000Z",
  "contractVersion": "1.0" }
```

| Field | Required | Meaning |
|---|---|---|
| `principal` | yes | `host`, the host's own code; or `person`, a user directly or through an agent or an app |
| `workspaceId` | no | the workspace the call is walled to |
| `ownerId` | no | the verified identity whose records the call reads and writes |
| `conversationId` | no | the conversation the call is made inside, during a chat turn |
| `runId` | no | the unattended run the call is made inside, during a run (§5) |
| `now` | no | the host's clock when it sent the request: an RFC 3339 instant in UTC, `Z` only, fractional seconds allowed (§2) |
| `unattended` | no | `true` when the call is made inside an unattended run, with no person present (§7) |
| `contractVersion` | no | the version of the server's contract the host binds it under, `major.minor` (§8) |

- **A value that fails the schema is no context.** The call then names no principal and has no
  scope, and the server answers as its contract says for that.
- **A call whose context names no principal is not `host`.** Neither is a call with no context.
- **Readers ignore fields they do not know.** Version 1 only adds optional fields (§11).

## 2. The host stamps it

- **The host stamps the context on every request it sends to a plugin server, and overwrites
  any value a caller supplied.** No tool argument and no caller's `_meta` sets it.
- **Only the host's own code presents `host`.** An agent's tool call, an MCP App's `tools/call`
  through the host's bridge, and a request at a door where MCP clients connect all present
  `person`, whatever they name.
- **Each dimension is the host's verified fact**: the workspace from the route the request came
  through, the owner from the signed-in identity, the conversation from the turn that made the
  call, the run from the run that made the call or that the host's own call is made for. A
  dimension the host cannot verify is left out, never guessed or defaulted.
- **The host stamps `contractVersion` on every request** to a server it binds to a contract
  (§8), the same value on every request to that server.
- **The host stamps `now`, its clock when it sends the request, on every request.** One
  instant per request, so every decision a call makes is taken on one clock, the host's, and
  a test or a replay can state it.
- **The host MAY stamp `params._meta.traceparent`** beside the context: the W3C Trace Context
  `traceparent` of the host's span the request is made in (the MCP `_meta` key for trace
  context). An implementation MAY read it to join its own spans to the host's trace, and MUST
  NOT read authority or scope from it: it is correlation only, outside the context object and
  outside its schema. A request without it is no different.
- **The host bounds every call it makes with a deadline**, and cancels a call past it, or one
  its caller gave up on, with `notifications/cancelled`. A cancelled call may still have
  completed, so the host treats it as one whose outcome it does not know; an implementation
  SHOULD stop the work it can when it sees the cancel.

**The clock rule.** A contract adopts it by stating so and pointing here; it then holds for
every tool of that contract:

- **Every instant the implementation records, and every period it computes, is the call's
  `now`**: a record's creation and update times, an expiry it issues, a window or a budget
  period it judges, a default `since` it reads from. An instant the call names as an argument
  (a horizon, a past instant) is that argument; nothing else is read from a clock.
- **A call without `now` reads and writes nothing**: it fails `scope_missing`, the contract's
  code for a missing context. The implementation never falls back to its own clock for it.
- **The one exception is a decision taken outside any call**: a timer, a sweep, a request
  that is not a tool call (serving a transfer URL). No request carries a `now` for it, so it
  runs on the implementation's own clock, and the contract names each such decision, so its
  clock is never a guess. An instant such a decision is judged against was issued on the same
  clock, so one comparison never mixes two clocks.

## 3. A server believes it only from the host

**A server MUST believe the context only from an authenticated host transport**, and MUST NOT
accept it from anyone else:

- **stdio**: by construction. The host started the process and alone holds its pipe, so every
  request on it is the host's.
- **HTTP**: by a credential the operator issues to the host for that server, presented on
  every request. A request without it is refused before any tool runs, and its `_meta` is
  never read.

## 4. Transport-verified dimensions win

A transport MAY verify a dimension itself, before the request reaches the server: an edge in
front of a fleet of servers authenticates the host and sets `x-tenant-id` and `x-workspace-id`,
and admits nothing else to the server.

- **A verified value wins.** Where the context omits a dimension the transport verified, the
  server uses the verified value.
- **A context that contradicts a verified dimension is refused** before any tool runs: a
  JSON-RPC error, code `-32602`, with `data.code` `"context_mismatch"`. Nothing is read or
  written.
- **`context_mismatch` is one of this spec's two errors, outside every contract's error list**
  (the other is `version_unsupported`, §8). It is a refusal by the transport, before any tool
  runs (each contract's errors leave those to the transport), and it means the same in every
  contract: the host's word and the transport's disagree, so neither is believed.
- **The tenant is never in the context.** One deployment's host has no tenant to state; a
  server serving several tenants learns the tenant only from its transport, and walls every
  call by that tenant in addition to the contract's own scope.

## 5. Why `conversationId` and `runId` are here

The conversation a call is made inside is a fact of the request, like its workspace: the host
knows it from the turn that made the call, and no caller can supply it. It is not a fact of
any one contract. The conversations contract reads it to resolve an omitted `id`; any other
contract MAY read it (to attribute a write to the turn that made it, or to tell that a turn is
live) and otherwise ignores it. It is optional because most calls are not made inside a chat,
and it grants nothing: a server walls by workspace and owner whether or not it is present.

`runId` is the same fact for an unattended run: the run a call is made inside, or that a
`host` call is made for, known to the host from the run, never supplied by a caller. The files contract reads it to
attribute a file to the run that wrote it; any other contract MAY read it and otherwise ignores
it. It grants nothing, and is independent of `unattended` (§7): the flag walls, the id
attributes.

## 6. Run consent

A run that no person starts (a scheduled task, a requested run picked up later) still acts
for a person. **Run consent** is the host's own record that a person, in a workspace, set up
one piece of work under a contract, with the tools it may call, to run as them unattended.
The host keeps it in its own store; it never crosses the contract.

- **A contract marks the tools whose success records consent** with a `consent` entry in the
  tool's entry of its document: `{ "scope": <string>, "subject": <pointer>, "statedTools":
  <pointer> }`. `scope` names what the consent admits; version 1 defines `definition`, runs of
  the one definition `subject` names, and reserves every other value. The others are JSON
  Pointers (RFC 6901): `subject` into the call's result (`structuredContent`), the id of what
  the consent admits runs of, a string; `statedTools` into the call's arguments, where the
  caller states the tool globs those runs may call, an array of strings. Only a public tool
  marked `unattended: "refused"` may carry it. A host reads the scope from the marking and
  refuses to bind a server to a document whose marking names a scope it does not know.
- **The host records consent after the call succeeds, never before**: what it names (an id the
  implementation mints) exists only once the call has answered. It records only for a
  `person` call to a consent-marked tool, with a workspace and an owner, made outside any
  unattended run, that answered without `isError`. It never records for a `host` call, for
  another tool, or for a call a run makes (those tools are refused there), so no run can
  obtain authority for another run.
- **It records only when the arguments state the tools and the result names the subject.**
  The arguments MUST hold a non-empty array of strings at `statedTools` and the result a
  non-empty string at `subject`; otherwise the host records nothing. A call that states no
  tools changed nothing consent covers, so the record kept before still covers its subject.
- **The record is `(contract, workspaceId, ownerId, subject) → { tools }`**: the contract's
  name, the call's workspace, the call's owner (the caller the host stamped), the subject the
  result named, and the tools the arguments stated. A later record for the same key replaces
  it. The owner is part of the key, so two owners who name the same subject hold two records
  and neither replaces the other's: a subject need be unique only among one owner's work.
- **The host writes the record before it releases the call's answer to its caller**, so a
  caller that saw the work saved finds its consent recorded. If the write fails, the host
  still releases the answer, since the work is saved either way, and logs the failure: the
  work's runs keep the record written before, or end without consent if there is none, until
  a later save writes one.
- **At run time the host looks the record up by the contract, the run's workspace, and the
  owner and subject the implementation names for the run.** No record admits nothing: the run
  ends without starting, and the contract says how. The run acts as that owner, if they are a
  member of the workspace now. Membership is checked at every run, so a record needs no
  expiry.
- **A tool is callable in the run only when it is in both lists**: it matches a glob in the
  record and a glob in the tool list the implementation gives for the run, so the
  implementation can narrow what a run may call and never widen it. A glob's only wildcard is
  `*`, which matches any run of characters (none included); every other character matches
  itself, and a glob matches the whole tool name, never a part of it. The host's own discovery
  tools (`nb__search`, `nb__manage_tools`, `nb__call_tool`, `nb__use_skill`), by which a run
  finds, loads and calls the tools and skills it may use, are outside both lists. A tool
  called through `nb__call_tool` is matched by its own name: every run reaches them, and neither
  list grants or withholds them.
- **What consent binds, and what it does not.** A run acts only as a person who stated consent
  while present, in this workspace and under this contract, and only within the tools that
  person stated for that subject: an implementation can reach only the (owner, subject) pairs
  someone recorded while present, and cannot run as someone who never consented, run in
  another workspace or under another contract, or widen what a run may call. The
  implementation chooses which recorded owner and subject a run is.
  Consent does not bind the rest of the work (a prompt, an input): an implementation is
  trusted with what a run is asked to do, within those tools, as that owner.

## 7. Unattended calls

Each public tool of a contract is marked `unattended: "allowed"` or `"refused"` in its
document: whether a call made inside an unattended run may reach it. A run fires as its owner
with no person present and often reads untrusted content, so a tool that would let such content
outlive the run (authoring or starting more runs) is `refused`.

**A private tool is never reachable from a run**, and so carries no `unattended` marking: a
field that could hold only one value would be one more way to get it wrong. Every call a run
makes is `person`, which a private tool refuses `forbidden` before anything else, and the host
never offers a private tool to anyone.

- **The host stamps `unattended: true` on every `person` call a run makes**, and refuses a
  `refused` tool itself before calling the server: it never offers one to the run.
- **A `host` call never carries `unattended`**, even one the host makes for a run (to take in
  or serve a run's file, to record what it wrote). It MAY carry the run's `runId` (§5), which
  attributes and grants nothing, so a private tool answers it as any `host` call.
- **A server refuses a `refused` tool on a call that carries `unattended: true`**, with the
  error its contract names, and changes nothing. The host's refusal keeps the tool out of
  view; the server's is the boundary, as for private tools.
- `unattended` grants nothing: a call without it is walled exactly as one with it.

## 8. The contract version

A contract's version is `major.minor` (`contracts/VERSIONING.md`). The host needs a version of
each contract it consumes and binds a server only when the server's version meets it: the same
major, and a minor at least as high. **`contractVersion` is the version the host needs, stamped
on every request to the server it binds**, private and public alike. It is the context's, not
any tool's: no input of any contract carries a version.

- **A server judges a call's input against its own version; `contractVersion` bounds only what
  it answers.** An input field a later minor added is accepted or refused by the server's own
  schema, whatever the call states.
- **A server answers nothing `contractVersion` does not define.** An output field, a value of a
  set or a tool a later minor added is left out of the answer, or refused as the server refuses
  a tool it does not have. A server whose version equals `contractVersion` answers as it always
  does.
- **An error code a later minor added is answered as the earlier code that minor names for
  it.** A minor that adds an error code states, beside it, the code of an earlier minor that
  covers the same failure (`contracts/VERSIONING.md` §2); a server answers that earlier code to
  a call whose `contractVersion` is below the minor that added the new one.
- **A call without `contractVersion` is answered as at the server's major's first minor**
  (`<major>.0`), so a reader of any minor of that major reads the answer. The reason is the
  markings: the host takes each tool's `unattended` and `consent` marking from its own copy of
  the document, never from the server. A host that states no version may hold only the
  `<major>.0` document, so a public tool a later minor added has no marking it knows, and it
  could neither refuse the tool to a run nor record the consent the tool's call grants. Hiding
  the tool keeps every run fenced by markings the host holds.
- **A server refuses a call whose `contractVersion` it does not meet** (another major than its
  own, or a minor above its own) before any tool runs: a JSON-RPC error, code `-32602`, with
  `data.code` `"version_unsupported"`. Nothing is read or written. A host never sends one,
  since it binds only a server that meets the version it needs; the refusal guards against a
  host bound to the wrong server.
- **The check covers `tools/call` only.** A resource read or subscription is answered at the
  server's own version: a host reads only the resources its own version names.
- **Its place in the order:** `context_mismatch` (§4) first, since the transport refuses it
  before the request reaches the contract; then `version_unsupported`; then the contract's own
  steps, `unknown_tool` and `forbidden` among them. A call at a version the server does not
  meet is refused the same whoever makes it and whichever tool it names.
- **`version_unsupported` is this spec's, outside every contract's error list**, like
  `context_mismatch` (§4), and means the same in every contract.

## 9. Private inputs are closed

**Every private input is closed: an object a private input defines refuses a field it does not
define** (`additionalProperties: false` at every level of the input), and a call that names one
fails the contract's `invalid_input`, writing nothing. The one exception is a value the contract
defines as the writer's own data, open on purpose (the conversations contract's stored event);
the contract says so where it defines it.

A field a later minor adds to a private input is therefore refused by a server of an earlier
minor, never silently ignored: a host that needs the field needs that minor, and binds no
server below it (§8). So a guard or an instruction in a private input means the same to every
server that accepts it.

## 10. Workspace purge

When the host deletes a workspace for good, it removes what every contract holds for it.
**Any contract whose records are walled to a workspace serves a private tool,
`delete_workspace({})`**, and the host calls it on every server bound to such a contract:

- **It is walled to the workspace, with no owner.** The host calls it as `host`, with a
  workspace and no owner; it removes every owner's records in that workspace, and any storage
  the implementation holds for it. An owner in the context is ignored.
- **It is idempotent.** A repeat removes nothing more and answers zero counts. A host that did
  not receive an answer calls it again.
- **It answers `{ removed: { <kind>: integer } }`**: for each kind of record the contract names
  in its output schema, how many this call removed, at least 0. Counts, never ids, so the
  answer is bounded whatever the workspace held. The contract names the kinds and what each
  counts; a kind it does not count (an open upload, a cursor) is removed and not counted.
- **A later call in that workspace makes its storage again.** Keeping records out of a deleted
  workspace is the host's invariant: it stamps only a workspace it verified exists.
- **The host's own records go with it.** The host removes what it keeps beside the contracts
  for the workspace (the run consents of §6, its credentials, its record of the workspace) in
  the same purge, after every contract's `delete_workspace` has answered.

## 11. Versioning and conformance

- The schema's URL names the major (`…/host-context/v1/…`). Version 1 only adds optional
  fields, served in place. A change to a field's meaning, a newly required field, or a new
  place for the context is a new major beside this one.
- A reader in any language is checked against the schema: every context the schema accepts it
  reads, and every value the schema refuses it reads as no context. The TypeScript reader is
  `packages/server-sdk` and the Python reader `packages/server-sdk-py`; their tests hold each
  to the schema with the same fixtures.
