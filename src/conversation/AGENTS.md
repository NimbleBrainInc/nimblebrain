# Conversations

Scope: how the kernel reads and writes conversations (`src/conversation/`). Workspace-level rules are in `src/workspace/AGENTS.md`; how the bound server is started and called is in `src/plugins/AGENTS.md`.

## One path: the conversations contract

The kernel keeps no conversation storage of its own. Every conversation is held by the plugin
bound to `ai.nimblebrain.conversations` (ADR-0076): by default the built-in plugin in
`packages/conversations`, which the default configuration binds (`src/config/plugins.ts`).

- **`contract-store.ts` is the store.** `runtime.workspaceConversationStore` hands out a
  `ConversationEventStore` (`types.ts`) from it; every operation is a `host` call to the bound
  server: `create`, `append_events`, `events`, `delete`, `delete_workspace`, and the `get`,
  `list` and `update` projections. The kernel never reads the plugin's files. Every answer is
  held to its schema at the boundary (`src/plugins/AGENTS.md`), and `events` pages must run
  consecutively from `afterSeq + 1`: one that repeats, goes back or skips a `seq` fails the
  read (`answer_invalid`), so a paged read always ends.
  `ConversationEventStore` stays as an interface because the run door, history, compaction,
  compose and skills are written against what a turn needs from a store, not against the
  contract client; the adapter is its one implementation, and tests drive the same adapter
  over the plugin in process (`test/helpers/conversation-store.ts`).
- **`message.ts` holds the message vocabulary every layer shares** (`Message` and its parts,
  `ResponseContent`, `ModelUsage`): what a stored message and an agent's history are made of.
  It imports nothing. Its shapes are structurally the AI SDK's V4 ones, which nimblebrain-agent's
  contract takes for a history. A change to a shape here is a change to stored data.
- **`events.ts` is what a turn stores**: one function maps a run event to its stored event
  (`conversationEventOf`), one a stored message (`messageEvents`).
- **Per-conversation state is keyed by scope and id, never the id alone** (`conversationKey`
  in `contract-store.ts`): an id is unique within its workspace (CONTRACT.md §4), and every
  call is walled to one owner too. The write queues, the turn lock, the run bus and the SSE viewers of a turn
  all use it, so a batch is sent only under the scope it was written in and a turn's state is
  never shared with the same id in another scope.
- **Writes are queued per conversation and sent in batches**, in order; a read of a
  conversation waits for its queued writes. Shutdown flushes the queues before the server stops.
- **A chat turn's signal cancels its reads, never its writes.** `chat()` opens its store with
  the turn's signal (`forScope(scope, onMutate, signal)`), so a turn cancelled while it loads
  its conversation or history stops waiting on the server. Writes record the turn, its cancel
  included, so they carry no signal; each call's deadline bounds them, and a timed-out append
  is resolved like any answer that never came.
- **Every append names `expectedSeq`**, the conversation's last `seq` as the adapter last
  wrote it (from `create`'s and each append's answer, read with `events` when it holds none),
  so a batch lands at most once (CONTRACT.md §7). A `seq_conflict` or an answer that never
  came is resolved in the contract's order (CONTRACT.md §7): read the last `seq` first, then
  the events after `expectedSeq`; the batch there is done, a batch not there is sent again on
  the last `seq` read before it was looked for, never one read after, so a send that commits
  late is found or makes the re-send conflict, never stored twice. `APPEND_ATTEMPTS` sends at most. A
  contract error that writes nothing fails the batch at once. The adapter's own `update`
  drops the held `seq`, since its title event moves it.
- **Chat exists only while the contract is bound.** With nothing bound
  (`plugins: { conversations: false }`), `runtime.isChatEnabled()` is false: a chat or a write
  throws `ChatDisabledError` (every chat route answers `404 chat_disabled` first, through
  `requireChat`), a lookup finds nothing, and a listing is empty. A run with no conversation,
  such as a task, needs none.
- **A conversation the plugin cannot read is `ConversationCorruptedError`** (`422
  conversation_corrupted` on every route). The private tools answer `conversation_corrupted`;
  the public `get` answers such a conversation as absent, so a miss on `get` asks `events`,
  which tells the two apart.
- **The kernel keeps each conversation's model.** The contract takes no model: the adapter's
  `create` sends the binding in the contract's `create` call, as the conversation's first
  event, so no conversation exists without it:
  `ai.nimblebrain.model.bound` (`MODEL_BOUND`, the kernel's own type: reverse-DNS prefixed,
  since the contract's vocabulary only ever adds unprefixed `<noun>.<verb>` names, so every
  projection ignores it), and `load` reads it back from `seq` 1 once: the adapter caches the
  binding by `conversationKey`, sets it when it writes one, and drops it on a delete or a
  workspace purge, so a `load` or REST `get` adds no `events` call. A conversation without one
  runs on its `lastModel`, else the instance default (`fallbackModel`). The binding is
  activity: `updatedAt` is its `ts` (the kernel's clock as it sends `create`) until a turn
  writes more.
- **Every event type the kernel stores outside the contract's vocabulary is
  `ai.nimblebrain.<name>`** (`ai.nimblebrain.history.compacted`, `ai.nimblebrain.skill.activated`,
  …): the contract reserves unprefixed names to its vocabulary and requires a writer's own types
  to carry a reverse-DNS prefix (CONTRACT.md §4). The engine's event names stay unprefixed;
  `conversationEventOf` (`events.ts`) maps each to its stored type, and the adapter refuses to
  store a type that is neither the vocabulary's (read from the contract document) nor
  prefixed (`isStorableEventType`).
- **A run's `<runtime-context>` head is stored for replay only, never projected.** The door
  writes `ai.nimblebrain.turn.context` (`TURN_CONTEXT`: `{runId, text}`) with
  `store.appendEvent` once the head is on the run's opening message, never as a run event,
  so it never streams to a client. History rebuild puts `text` in `metadata.runtimeContext` on
  the user message just before that run's `run.start`, matched by `runId`; replay
  (`src/runtime/turn-context.ts`) puts it back as the same leading text part the live turn
  sent, so the next turn's prefix hits the provider's cache. It is never in a message's
  `content`, so carry, titles and the summarizer never read it. `get`, `export` and search
  omit it, as every kernel type; `delete` and `delete_workspace` remove it. A store that drops
  it replays the message without its head: a cache miss, nothing worse.
- **Host facts are added at the REST door, never relayed as the plugin's.** The contract's
  outputs name no owner, workspace, bound model or liveness. `handleToolCall` passes a
  conversations `list` or `get` through `Runtime.withRestHostFacts` (`withRestHostFacts` in
  `contract-store.ts`): `active` on each row from the run bus; on `get`, `metadata.model` and,
  on the open trailing run's message (the last message, an assistant one with no
  `stopReason`: every ended run's message carries one), `pending: true` while a turn runs or
  `stopReason: "interrupted"` when none does. Agents and the `/mcp` door read the contract's outputs as the server answered.
- **The id grammar is the document's.** `CONVERSATION_ID_RE` (`types.ts`) is read from
  `$defs/conversation_id` of the contract document; every door that checks an id uses it.
- **A turn whose process died is closed as interrupted.** Run liveness is the host's, so the
  kernel closes it: a conversation's last run with a start and no end gets `run.done`
  stopReason `interrupted` (`closeInterruptedRun`) when its event stream is subscribed with
  no turn running for it (`Runtime.closeInterruptedTurn`), and when a turn resumes it, before
  the new message. Never at boot: finding them means reading every owner's conversations.
- **Cost is not a conversation's.** The contract never prices (CONTRACT.md §4, §8); a turn's cost
  is on its usage, and spend on the usage ledger.

## Conversations are workspace-owned

Every call is walled to one workspace and one owner (the contract's scope), and authorized by ownership.

- **The binding is the session's workspace for the whole turn, and the request names it.** A chat runs in the workspace its request addresses (`/v1/workspaces/<wsId>/chat*`, ADR-0037): a new conversation is born there, and a resume must name a conversation already stored there. `Runtime.assertConversationInWorkspace` asks the plugin within the caller's own scope in that workspace; a conversation in another workspace, another owner's, and an unknown id all throw `ConversationNotFoundError` (`404 conversation_not_found`), so the answer reveals neither existence nor location. The upload handlers ask the same question before storing a file. So `_chatInner`'s tools, skills, apps, file partition, and `## Workspace` block (`convWsId`) are the request's workspace and the conversation's at once; there is no relocation.
- **No conversation read or write crosses a workspace.** Every operation that finds a conversation by id names the workspace it looks in, taken from the route (`/v1/workspaces/<wsId>/conversations/<id>/events`, `…/cancel`) or the request context (`skills__loading_log`, `compose__effective_context`, skill-mute suppression), never discovered by searching other workspaces; with no workspace in scope they throw. A conversation stored in another workspace answers exactly like one that does not exist (`404 conversation_not_found`, never `403`).
- **READ is owner-gated within its workspace; RESUME also requires current membership.** `findConversation(wsId, convId, access)` asks only within `access.userId`'s scope of `wsId`, so another owner's conversation is not found either. The HTTP routes that read a conversation sit behind `requireWorkspace`, the membership gate of every `/v1/workspaces/<wsId>/…` route. **Resuming** binds the session's tools/skills/apps to `convWsId`, so it would hand the workspace's tools to someone offboarded from it: `chat()` and `startTurn()` both re-check membership of the conversation's workspace on resume and throw `ConversationWorkspaceAccessDeniedError` (→ `403`) for a non-member. This is a per-**resume** check (once per conversation load, at session establishment), NOT the per-call scan the wall forbids. Tasks carry the same shape and gate per run; files do not gate on membership today. The check (`isPrincipalWorkspaceMember`) also refuses a deactivated user (`deletedAt`), so unattended work stops at deactivation and resumes on restore.
- **Starting or continuing a chat also asks for a role the kernel knows** (ADR-0092), at `Runtime.startTurn`, before the conversation is created or the run reserved, and at the HTTP route before a turn's attachments are taken in: `ChatRoleRequiredError`, `403 permission_denied`. Reading stays owner-gated, so a person whose role changed still reads what they wrote.
- **There is no cross-workspace listing.** Not an internal primitive, not behind a flag. `listConversations` reads exactly one owner's conversations in one workspace, and both are required arguments.
- **The kernel decides that a workspace exists.** The plugin trusts the workspace the kernel stamps and makes storage for it on first use, so the adapter's `create`, the one call that makes storage, first passes `assertWorkspaceRootExists` on the kernel's own workspace root.
- **A deleted workspace's conversations stay until its purge**, so a restore finds them (`src/workspace/AGENTS.md`). The adapter's `create` refuses a deleted workspace as well as a missing root, so none is made in one. The purge calls the contract's `delete_workspace` as `host` with the workspace and no owner, after `settle` waits for any `create` already past that check and flushes queued writes. A refusal leaves the tombstone, and the next pass calls it again.

| Operation | Use | Never |
|---|---|---|
| Read one | `runtime.findConversation(wsId, convId, { userId })` | a lookup that searches other workspaces |
| Open its store | `runtime.resolveConversationStore(wsId, convId, ownerId)` | |
| List | `runtime.listConversations(wsId, options, { userId })` | any cross-workspace variant |
| Write | `runtime.workspaceConversationStore(wsId, ownerId)` | a path into the plugin's data directory |
