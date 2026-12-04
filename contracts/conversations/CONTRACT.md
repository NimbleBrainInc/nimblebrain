# The conversations contract, `ai.nimblebrain.conversations` 1.0

An implementation of this contract stores a deployment's chat history and serves it to the
people and agents that read it. The **host** (the NimbleBrain runtime) persists every chat turn
through it and serves its tools and screen to the web shell, to MCP clients and to agents.

The contract is two things: this file, and one JSON document,
[`schemas/contracts/conversations/v1/contract.json`](../../schemas/contracts/conversations/v1/contract.json),
published at its `$id`. The document holds the identity, version, cardinality, every tool with
its visibility and its input and output schema, the closed list of errors, the conversation id
grammar (`$defs/conversation_id`) and the event vocabulary (`$defs/event` and each
`$defs/event_<type>`, §4). It is
language-neutral: an implementation or a client in any language is written from it. The
TypeBox sources it is emitted from (`source/`) are where it is authored, not part of it.

The key words MUST, MUST NOT, SHOULD and MAY are as in RFC 2119.

## 1. Identity, location, cardinality, tools

```json
{ "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://schemas.nimblebrain.ai/contracts/conversations/v1/contract.json",
  "contract": "ai.nimblebrain.conversations", "version": "1.0", "cardinality": "singleton",
  "tools": { "list": { "visibility": "public", "unattended": "allowed",
                       "input": { "$ref": "#/$defs/list_input" },
                       "output": { "$ref": "#/$defs/list_output" } }, "…": {} },
  "errors": { "public": ["…"], "private": ["…"] },
  "$defs": { "list_input": {}, "list_output": {}, "…": {} } }
```

- **`contract`** is the contract's identity: a permanent reverse-DNS name, the same name a
  plugin's `implements[].contract` uses. A contract is matched by this name, never by a URL.
- **`$id` is where the document lives.** It is stated in the document, never derived from
  `contract`. Under NimbleBrain's domain a contract is served at
  `https://schemas.nimblebrain.ai/contracts/<short-name>/v<major>/contract.json`; a third
  party's contract lives on its own domain in the same shape.
- **`version`** is `major.minor` (§9).
- **`cardinality`** is `singleton`: an instance has at most one enabled implementation. A host
  that finds two refuses to start.
- **An implementation is one MCP server.** It serves every tool the document names, each
  with the input and output schema its `$ref` names in `$defs` (`<tool>_input`,
  `<tool>_output`), and the screen (§5). A server lists the definition itself as the tool's
  `inputSchema` and `outputSchema`, not the `$ref`. It MAY serve more than the contract names; a client ignores what it does not
  know.
- **Each tool is `public` or `private`** (§3), **and each public tool `allowed` or `refused`
  unattended**: whether a call made inside an unattended run may reach it (host-context spec,
  §7). The reads are `allowed`. `update` is `refused`, so a run that reads untrusted content
  cannot rewrite the titles a person sees. A private tool carries no `unattended` marking: it
  is never reachable from a run, whose calls are `person` and refused `forbidden` (§3).
- **Every public tool states its MCP `annotations`** in its entry, and a server lists the tool
  with exactly those. They are stated, never derived from another marking: a client decides
  from them whether a call reads or writes. A private tool carries none; no agent sees it.

| Tool | Visibility | Unattended | Annotations | Operation |
|---|---|---|---|---|
| `list` | public | allowed | `readOnlyHint: true` | One page of the caller's conversations, newest first |
| `get` | public | allowed | `readOnlyHint: true` | One conversation: its metadata and, by `expand`, its messages |
| `search` | public | allowed | `readOnlyHint: true` | The caller's conversations whose title or message text match a query |
| `update` | public | refused | `readOnlyHint: false`, `destructiveHint: true` | Retitle a conversation, replacing its title |
| `stats` | public | allowed | `readOnlyHint: true` | Token usage over a period |
| `export` | public | allowed | `readOnlyHint: true` | A conversation as Markdown or JSON |
| `create` | private | — | — | Create a conversation, with its first events in the same step |
| `events` | private | — | — | One page of a conversation's stored events, in order |
| `append_events` | private | — | — | Append events to a conversation, optionally only on an expected last `seq` |
| `delete` | private | — | — | Delete a conversation |
| `delete_workspace` | private | — | — | Delete every owner's conversations in a workspace |

## 2. Scope and principal

**Every call carries an authenticated context: a scope and a principal.** It is the host
context ([`contracts/host-context/CONTEXT.md`](../host-context/CONTEXT.md)), which says how the
host stamps it, where it travels and when a server may believe it. A value a caller types into
a tool's arguments cannot set or change it, and no schema in this contract has a workspace,
owner, principal, clock or version input. This contract reads `workspaceId`, `ownerId`,
`conversationId`, `principal`, `now`, `unattended` and `contractVersion` from it.

**Scope** walls every call to one workspace and one owner. The owner is the verified identity
whose conversations are read and written.

1. **Out of scope is indistinguishable from absent.** A conversation in another workspace, or
   another owner's, answers exactly as one that does not exist: `get`, `update` and `export`
   fail `conversation_not_found`, `events` answers an empty page, `list` and `search` leave it
   out, `delete` answers `false`, `append_events` fails `conversation_not_found`. No answer
   reveals that another scope's conversation exists.
2. **A call with no scope reads and writes nothing.** A call that reaches the server with no
   workspace, with no owner on any tool but `delete_workspace`, or with no `now` (§2a), fails
   `scope_missing`. A transport MAY refuse such a request before any tool runs; that refusal is
   the transport's and outside the contract's errors.
3. **`delete_workspace` is the one call that crosses owners**: it is the workspace purge of
   the host-context spec (§10), walled to the workspace alone; it removes every owner's
   conversations there, and needs no owner (one present is ignored). The host makes it as
   `host` with a workspace and no owner.
4. **A call MAY carry the conversation it is made inside.** Inside a chat, the context names
   the current conversation; an omitted `id` (or `"current"`) on `get`, `update` and `export`
   means that one. Outside a chat there is none, and the call fails
   `no_current_conversation`.

**The principal** says who is calling:

- **`host`**: the runtime itself, saving and reading the history it depends on.
- **`person`**: a user, directly or through an agent acting for them.

A call that names no principal is not `host`.

**Unattended calls.** A call whose context carries `unattended: true` is made inside an
unattended run. It fails `unattended_refused` on `update`, the one public tool marked
`refused`, and changes nothing; the host never offers `update` to a run (host-context spec,
§7). Every other public tool answers it as any `person` call.

### 2a. The clock

**This contract follows the host context's clock rule** (`contracts/host-context/CONTEXT.md`
§2): every instant the implementation records or computes is the call's `now`, and a call
without `now` fails `scope_missing`. It takes no decision outside a call, so the rule's
exception names nothing here.

- `create` records the conversation's `createdAt` (and `updatedAt`) as `now`.
- `update` records its `metadata.title` event with `ts` = `now`.
- `stats` computes its period on `now`: `until` is `now`, `since` is `now` less 1, 7 or 30 days.
- An event `append_events` stores keeps the `ts` its writer gave it: that is the writer's
  record, not an instant the implementation decides.

## 3. Public and private tools

**Public tools accept either principal. Private tools accept only `host`. A private tool called
by any other principal fails `forbidden`, and nothing is read or written.** The server enforces
this on every call; it is the boundary that keeps people and agents from rewriting what the
host records. The principal is checked before the input and the scope, so a `forbidden`
answer reveals nothing about either.

- **The host sets the principal on every call and discards any a caller supplied**, and a
  server believes the context only from an authenticated host transport (the host-context
  spec, §2–3). So only the host's own code presents `host`.
- **A host never offers private tools to agents and never lists them where agents or MCP
  clients connect.** That keeps them out of view; the server's refusal is what makes them
  unreachable.
- **Every private input is closed** (the host-context spec's one input rule, §9): a field it
  does not define fails `invalid_input` and nothing is written. A stored event (`$defs/event`)
  is the one open value in a private input: it is the writer's own data (§4).

A host's own door for MCP clients (`/mcp/<wsId>`) is the host, not a plugin server: it takes
the workspace from its URL and the owner from the signed-in identity, and every call through
it presents `person` to the server behind it.

## 4. Records and ordering

**Events.** An event is an object with a string `ts` and a string `type` (`$defs/event`), plus
the fields its type defines. `events` returns each one as written, except that it MAY reorder
object keys. `append_events` refuses a batch that is not a list of such objects
(`invalid_input`) and writes nothing; it checks no type's fields.

**The event vocabulary** is the set of types the projections (§4, Projections) read, each a
`$defs` entry named `event_<type>` with the type's dots as underscores: `user.message`,
`run.start`, `llm.response`, `aux.usage`, `tool.start`, `tool.done`, `skills.loaded`,
`run.done`, `run.error`, `metadata.title`. It is the agreement between the host, which writes
events, and the implementation, which projects them.

- **An entry is open and lists only the fields a projection reads.** A writer MAY store more;
  a reader ignores a field it does not know.
- **An event whose `type` is in the vocabulary matches its entry.** The host writes it so.
  `update`'s `metadata.title` event is the one event the implementation writes, and it
  matches `event_metadata_title`.
- **The vocabulary's names are unprefixed `<noun>.<verb>`** (exactly one dot, lowercase
  letters and underscores), and a minor only ever adds names of that form: every unprefixed
  name is reserved to the vocabulary.
- **A writer's own types MUST carry a reverse-DNS prefix** under a domain the writer controls:
  `<reverse-dns>.<name>`, such as `com.example.note.pinned`. A writer MUST NOT store an
  unprefixed type the vocabulary does not name, since a later minor MAY define it and a
  reader of that minor would project it. The vocabulary never takes a prefixed name, so a
  prefixed type keeps the writer's meaning in every later minor. The implementation does not
  check this rule: an unprefixed type it does not know may be a later minor's, so
  `append_events` stores it.
- **A reader ignores an event whose `type` is not in the vocabulary**: it counts for `seq` and
  `updatedAt` and changes no projection otherwise. A writer stores its own types freely.
- **A projection never makes a raw operation fail.** An event of a vocabulary type that does
  not match its entry is read as far as it matches; what cannot be read is left out of the
  projection, and `events`, `append_events`, `delete` and `delete_workspace` never depend on a
  projection.
- **A new type in the vocabulary, or a new field in an entry, is a minor** (§9).

1. The implementation assigns `seq`: per conversation, starting at 1, increasing by 1, with no
   gaps. Order never comes from a caller's clock or lock.
2. `append_events` is all or none and returns the last event's `seq`. An empty batch writes
   nothing and returns the current last `seq` (0 when there is none).
3. Concurrent appends to one conversation are serialized; two batches never interleave.
4. **`expectedSeq` makes an append conditional.** With it, `append_events` appends only when
   the conversation's last `seq` equals `expectedSeq`, judged in the same serialized step as
   the write, so no other append lands between the check and the batch. Otherwise it fails
   `seq_conflict` and writes nothing; an empty batch is judged the same way. A batch appended
   on `expectedSeq` takes `seq` `expectedSeq + 1` onward and no other: it lands right after
   the `seq` its writer read, or not at all. Without `expectedSeq` an append lands after
   whatever is stored. A conversation out of scope fails `conversation_not_found`, as without
   it. `create`'s events (§4, Writes) take `seq` 1 onward the same way.
5. `events` returns events in `seq` order, consecutive from `afterSeq + 1` (default 0), at
   most `limit` (default 1000, maximum 5000), and none after `throughSeq` when it is given.
   It MAY answer fewer than `limit` to bound a page's size, and never answers none while an
   event exists after `afterSeq` (and through `throughSeq`): a reader pages by the last `seq`
   it received until a page is empty or reaches its bound. Every page reports the
   conversation's last `seq` as `lastSeq`; a reader that wants a snapshot passes the first
   page's `lastSeq` as `throughSeq` on later pages.
6. `list` orders newest first, by last activity (`sortBy: "updated"`, the default) or by
   creation (`"created"`), ties broken by id.

**Ids.** A conversation id matches `$defs/conversation_id` (`^conv_[0-9a-f]{16}$`); a host or
client that checks one reads the pattern from the document. **An id is unique within its
workspace, across owners.** `create` mints one when it names none, and refuses a named id
already stored in the workspace for any owner (`conversation_exists`); `create` is private, so
that answer reveals nothing to a person. Every other tool still finds a conversation only in
its caller's owner scope (§2).

**Cursors.** `list` pages by `nextCursor`, `null` on the last page. A cursor is opaque: a
client passes it back unchanged and never builds or parses one. A cursor is stable under
inserts: following it from a page never repeats a conversation already returned and never
skips one that existed when the first page was read and whose sort key has not changed since.
A conversation created after the first page MAY appear on later pages or be absent. Under
`sortBy: "updated"` a conversation whose activity changes between pages MAY move: it can be
repeated or skipped. `"created"` keys never change.

**Projections.** `get`, `update` and `list` answer a conversation with its title (the last
`metadata.title` event), last model (the last `llm.response`'s `model`) and last activity (the
last event's `ts`), projected from its events. A row's `messageCount` counts user messages plus
runs with at least one `llm.response`. Token totals sum every `llm.response` and `aux.usage`.
Cost is never stored or returned; the host prices it.

**Messages.** `get` and `export` project one message per `user.message`, and one assistant
message per run (`run.start` and the events carrying its `runId`) that has an `llm.response`
or ended without completing:

- **A run ends** at its `run.done` or `run.error`, or is **interrupted** when a later
  `user.message` or `run.start` comes first.
- **Every assistant message of an ended run carries `stopReason`**, how its run ended: the
  `run.done`'s `stopReason` verbatim, with `complete` for a finished reply and for a
  `run.done` whose `stopReason` is absent or not a non-empty string; `error` for `run.error`;
  `interrupted` for an interrupted run.
- **A run with no end that is the conversation's last is open.** Its message is the only
  assistant message with no `stopReason`, so a reader tells it from an ended one by that
  absence alone. Its `timestamp` is its `run.start`'s `ts`. Whether an open run is still
  generating is the host's to know (§8); the implementation never calls an open run
  interrupted.
- **`pluginRequestAnswer` is opaque.** A user message carries its `user.message`'s
  `pluginRequestAnswer` verbatim whenever the event has one, and no projection reads it: it
  is the writer's record of which prompt of its own the message answers, and its shape is
  the writer's.
- **Results carry no host fact.** No output names the caller's workspace or owner, the model a
  host binds a conversation to, whether a reply is generating now, or how a host names a
  server. A host that shows those adds them in its own answers.

**Totals are optional.** `list`'s `totalCount` and `search`'s `totalMatches` MAY be omitted;
when present, each counts every conversation that matches, which MAY exceed the page.

**Search** matches by the implementation's own text matching, against the title and the text
of messages a person sees. It SHOULD include a case-insensitive substring match.

**Size bounds.** `get` with `expand: "messages"` answers at most `limit` trailing messages and
`expand: "full"` all of them, each under a size bound of the implementation's own (a larger
one for `full`). A bound keeps the newest messages and drops older ones first; when it drops
any, the answer carries `truncated: true` and `droppedOlderMessages`.

**Workspaces are the host's.** The implementation never decides whether a workspace exists;
the host does. Every dimension of the host context is a fact the host verified, so a workspace
the host stamps exists, and the implementation creates whatever storage it needs for it on
first use. A workspace it holds nothing for reads as one with no conversations: `list` and
`search` answer empty, `events` an empty page, `get`, `update` and `export`
`conversation_not_found`, `delete` `false`. Keeping conversations out of a deleted workspace is
the host's invariant: it stamps only a workspace it verified exists.

**Writes.** `create({ id?, events? })` writes the conversation and its first events in one
step: the events take `seq` 1 to n, and the conversation exists with all of them or not at all
(`invalid_input`, `conversation_exists` or any other failure writes neither). That holds across
a crash or a write that stops partway: an implementation never shows a conversation whose
first events are partly stored. It answers the
conversation projected from those events (`updatedAt` the last one's `ts`, else `createdAt`)
and `lastSeq`, n. `create` takes no model, title or metadata: what a host binds a conversation
to is the host's to keep, and it records it as an event of its own, prefixed type, in
`create`'s `events`, so no conversation exists without it. Such an event is activity like any
other: it takes a `seq`, and the conversation's `updatedAt` becomes its `ts`. An event's `ts` is its writer's, so a reader MUST NOT assume `updatedAt` ≥ `createdAt`. `update` records the new title as a `metadata.title` event. `delete` answers whether it
removed something. `delete_workspace({})` purges every owner's conversations in the workspace and
any storage held for it, is idempotent, and answers `{ removed: { conversations } }`, how many
conversations it removed across every owner: a count, never their ids, so the answer is bounded
whatever the workspace held. A later `create` in that workspace makes its storage again.

**Nothing is removed by age.** An implementation MUST NOT remove a conversation, or any of its
events, by age on its own. They go only when a call of this contract removes them.

## 5. Results and the screen

A success carries its payload in `structuredContent`, valid against the tool's output schema.
A public tool also carries a human- and model-readable rendering in `content`. Outputs are
open: a client ignores fields it does not know.

- A host MAY expose the public tools under its own names (a host that serves many servers on
  one connection lists them as `conversations__<tool>`); the tools, schemas and behaviour are
  unchanged.

**Resource.** `ui://conversations/browser`, MIME type `text/html;profile=mcp-app` (an MCP App),
listed by `resources/list` and returned by `resources/read`. Reading any other URI is a
JSON-RPC error.

## 6. Errors

The document's `errors` is the closed list. A failed call writes nothing.

- **Private tools**: `isError: true`, text JSON `{ code, error }`. `code` is one of
  `forbidden`, `invalid_input`, `scope_missing`, `conversation_not_found`,
  `conversation_exists`, `seq_conflict`, `conversation_corrupted`, `quota_exceeded`,
  `internal_error`. `error` is diagnostic only.
- **`seq_conflict`**: `append_events` named an `expectedSeq` other than the conversation's last
  `seq` (§4); nothing was written.
- **`quota_exceeded`**, public and private, is a refusal for a limit of the implementation's
  own configuration (a count, a size or a rate it allows), not one this contract states;
  nothing was written. A limit the contract states keeps its own code.
- **Public tools, and a tool name the server does not have**: `isError: true`, text JSON
  `{ code, error }`. `code` is one of `conversation_not_found`, `no_current_conversation`,
  `scope_missing`, `unattended_refused`, `invalid_input`, `quota_exceeded`, `unknown_tool`,
  `internal_error`.
- **`internal_error`**, public and private, is a failure the contract has no code for, such
  as storage that cannot be read. It is never answered as absence: a conversation whose
  storage fails to read is not `conversation_not_found`, an `events` page that fails is not
  empty, and a `list` that fails is not an empty list.
- **`code` is the API; `error` is free text** for people and models. An implementation words
  it as it likes and MAY change it in any release (`contracts/VERSIONING.md` §4); a caller
  decides on `code`, never on the text.
- Refusals before any tool runs (a missing or invalid credential, a context that contradicts a
  transport-verified dimension, `context_mismatch` in the host-context spec) belong to the
  transport.

## 7. Idempotency

**No call carries an idempotency key; every write can be made safe to repeat.**

- **An append guarded by `expectedSeq` lands at most once**: it lands only while the
  conversation's `lastSeq` is `expectedSeq`, so of several sends on one E at most one lands,
  even one whose write completes after its answer was lost. A host that sent a batch of n
  events on E and got `seq_conflict` or no answer recovers in this order:
  1. read the conversation's `lastSeq`, L (`events` with `limit: 1`);
  2. read `events` after E through E + n. When those events are the batch as written (object
     keys MAY be reordered), the batch's content is stored; treat it as landed;
  3. otherwise send the batch again with `expectedSeq` L, and on its failure recover again
     from step 1 with L as E: an earlier send can have landed only on L, since any send on a
     seq below L can no longer land.

  The order is what makes it race-free. A send on E whose write completes after L was read
  either completes before step 2, which finds it, or not at all once anything lands on L,
  which the re-send then fails `seq_conflict`, and the next recovery finds the batch. Read in
  the other order, a write completing between the two reads is missed, and the re-send on a
  `lastSeq` past it stores the batch twice. A host MAY instead re-send on E itself when it got
  no answer: a success then means the first never landed. An append without `expectedSeq`
  that is repeated may land twice, so a host does not repeat one blindly.
- **The same field is optimistic concurrency.** Writers in several processes that each append
  on the `lastSeq` they last read never interleave unseen: a writer whose read is stale is told
  `seq_conflict`, reads again, and decides.
- **`create` with an explicit `id` is idempotent**: a repeat fails `conversation_exists`, and
  the conversation holds the events the first `create` wrote (`events` reads them). Since a
  `create` with events is all or nothing across a crash (§4), a host that got no answer either
  finds the conversation with every event or none, and creates it again.
- **`delete` and `delete_workspace` are idempotent by their answers** (`false`, a zero count).

## 8. Never in the contract

- **The medium.** No path, file handle, offset, query, table, or bucket or object key crosses
  the contract, as an input, an output or an error. How and where an implementation stores
  conversations is its own property.
- **Tenancy above the workspace.** An implementation serves one deployment.
- **Run liveness, model choice, cost, compaction**, and how the host builds what it sends a
  model. The host keeps each conversation's model itself, and says whether a reply is
  generating in its own answers.
- **The screen's internals.** The contract names the resource and its MIME type, not its HTML.
- **Credentials and the carriage of scope and principal**, which the host-context spec owns
  for every contract (§2).

## 9. Versioning

The version is `major.minor`, and the rule for what a minor may add and what needs a new major
is [`contracts/VERSIONING.md`](../VERSIONING.md), shared by every contract. A minor of this
contract may also add a type to the event vocabulary (always an unprefixed `<noun>.<verb>`,
§4), or a field to a vocabulary entry: a reader written against the earlier minor ignores both.

- **1.0 is fixed.** It is the version v0.88.0, the first release to serve it, publishes, and the
  version hosts and implementations are built against. It changes only by a minor that adds
  (`contracts/VERSIONING.md` §2); a removal, a rename, a narrowing or a changed meaning is a new
  major at `v2/`, and `v1/` stays served.

## 10. Conformance

`runner/conformance.ts` checks an implementation black-box. It speaks only MCP to the URL it is
given and reads only the contract document.

```bash
bun --no-env-file contracts/conversations/runner/conformance.ts \
  --server <url> [--public-only] \
  [--carriage none|meta --workspace <id> --owner <id>] \
  [--header k=v] [--bearer-env VAR] [--tool-prefix conversations__] [--fixture <convId>]
```

- **The whole contract**: `--server <url>` with `--carriage meta`, so the runner states each
  call's host context (several scopes, both principals, `now` and `unattended`) as the host
  does. It checks every tool and its annotations, the screen, the walls, the event vocabulary,
  the clock, that a conversation is still listed and read whole at a `now` years later, ids
  unique per workspace, that vocabulary names are unprefixed, each ended run's
  `stopReason` and the open run's absent one, the `events` page bound, `create`'s first events
  written all or none, `append_events` on `expectedSeq` and `seq_conflict` (a re-sent batch
  told apart by `events`), that every private input refuses an unknown field, the
  `contractVersion` refusal, the workspace purge's counts and its repeat, and
  that each private tool answers a `person` (unattended or not) with `forbidden` and changes
  nothing. An
  implementation is conformant when this run reports no failure.
- **A host's agent-facing surface**: `--public-only` checks only the public tools, as a
  `person`, and that no private tool is listed there or answers a call. This is how a host's
  MCP door (`/mcp/<wsId>`) is checked. With no private tools to seed one, the data cases need
  `--fixture`.

`--header`, `--bearer-env`, `--carriage`, `--workspace`, `--owner`, `--tool-prefix` and
`--protocol-version` say how the runner reaches an implementation; they are transport
options, not contract. Run with no arguments for the full option list in the file's header.

TypeScript types are emitted from the document's `$defs` beside it, at
[`schemas/contracts/conversations/v1/types.d.ts`](../../schemas/contracts/conversations/v1/types.d.ts). Generate types
for another language from the same `$defs` (draft 2020-12); never write them by hand.