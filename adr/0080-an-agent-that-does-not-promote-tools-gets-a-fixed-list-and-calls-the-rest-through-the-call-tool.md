# 0080. An agent that does not promote tools gets a fixed list and calls the rest through the call tool

- Status: Proposed; superseded by ADR-0088 (no runtime promotes tools, and `nb__manage_tools` is gone: every run gets the fixed list and calls the rest through the call tool)
- Date: 2026-12-03
- Serves: orchestrate remote MCP
- Amends: [ADR-0056](./0056-an-agent-runtime-executes-what-the-door-decided.md) (what the tool projection serves), [ADR-0066](./0066-a-tool-is-sent-in-full-when-turns-use-it-and-a-conversation-keeps-what-it-loaded.md) (what a runtime that does not promote is sent)

## Context

An agent runtime that does not promote tools (`promotesTools: false`, such as
an ACP agent) cannot run `nb__manage_tools`, because its tool list is fixed when
its session starts. If it were served every tool it may call, a workspace with
many apps would send every schema on every call. If it were served only the
surfaced set, the set would change with the focused app, the matched skill and
the tools earlier turns called, and each change would clear the agent's prompt
cache.

A model also calls a tool better when it has read that tool's schema. A wrapper
tool whose `arguments` field is an open object tells the model nothing about the
tool it reaches.

## Decision

1. **A run on a runtime that does not promote gets a fixed list**: the kernel
   tools a turn needs (minus `nb__manage_tools`) and `nb__call_tool
   {name, arguments?}`. The focus, the matched skill and the conversation's
   earlier calls do not change it, so the list and the system prompt are the
   same for every message. The tools they make likely are named, at most 40, in
   the per-turn head.
2. **`nb__call_tool` is unwrapped before any check.** Every gate (eligibility,
   `allowedTools`, app-only, bound skills, the run's hooks) and every record
   (`tool.start`, `tool.done`, the run's calls) sees the tool it names. It
   cannot call itself or `nb__manage_tools`. An error names the tool first.
3. **The first call to a tool the model has not read is held.** It returns the
   tool's description and raw input schema as a success, with its own reason
   (`tool_schema_pending`). A call with no `arguments` is a read and never runs.
   `{}` runs a tool that takes no input. Calls in the same set get one line, not
   the schema again. Skills bound to the tool are delivered with the schema.
4. **A read is a host fact.** `tool.done` carries `schemaRead {name, hash}`,
   replayed onto the tool message, and a later turn counts it only while the
   tool's hash matches. Connectors cannot set the marker. An exact-name
   `nb__search` in such a run returns the schema and counts as a read. A
   compaction that folds the message drops the read.
5. **The saved model message keeps the wire call** with its original
   arguments, so a later turn replays what the model sent. `tool.start` saves
   the real name and input. Display, carry and compaction read the inner tool
   through one helper.
6. **The native engine also accepts `nb__call_tool`**, so a conversation can
   move between runtimes. It is never offered there or on `/mcp/<wsId>`.

## Consequences

- An agent's prompt cache holds for a whole conversation, whatever the user
  opens or asks.
- A call to a new tool costs one extra round trip, in which the model reads the
  schema. The per-turn names and the exact-name search make that read cheap.
- The conversations contract gains an optional `name` on `event_tool_start`.
  The document stays at version 1.0, because the kernel needs the version the
  document states and a 1.1 would refuse every 1.0 implementation. The contract
  rules count a new vocabulary field as a minor, so this is an open versioning
  decision, not a settled one.
- A call counts as a sibling of a read when it came from the same model message
  or arrives while that read's answer has not yet reached the model. An agent
  that sends no message id gets only the second test, so a call made after the
  answer went out runs as a new call.

## Alternatives considered

- **Serve every tool the run may call.** The schemas of every app are paid for
  on every call, and an install changes the list mid-conversation.
- **Serve the surfaced set.** It changes with focus and skill match, so the
  cache misses on most turns.
- **Run the first call without a read.** The model sends arguments it guessed
  from the name, and a destructive tool runs on a guess.
- **Count a read from result text.** Any connector can write text that looks
  like a schema.
