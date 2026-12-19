# 0084. A server reports what a call used; the host attributes it and shows it

- Status: Proposed
- Date: 2026-12-17
- Serves: orchestrate remote MCP

## Context

The usage ledger records one line per priced model call, written at the point of
spend (`recordLlmCall`), and the usage report and its page read only those lines.
Model tokens and their cost are the whole picture a tenant sees.

A tool call uses things too, and the runtime cannot see them. A search server asks
its provider for a request and some number of results. A fetch server renders
pages, and renders some a second time with another source when the first comes
back empty. A research server starts a run that searches and reads on its own for
minutes. An enrichment server spends one check per address, and a second only when
the first is inconclusive. A judge runs a model and counts its tokens. Several of
those providers return a figure for what the call used, and the server discards it,
because MCP gives it nowhere to send it. So "how much did this run use" counts the
model and nothing else, and a call an outside client makes through a workspace's
MCP endpoint counts nothing at all.

Three facts decide where the parts go:

- **Only the server knows what a call used.** A host-side table of per-tool
  quantities is a guess, right only when every call does the same work.
- **Only the host knows who the call was for.** The user, the workspace, the run,
  the client, and whatever business object the run was about are in the host's
  hands when the result arrives, and nowhere else. The server does not need them
  and should not be sent them.
- **Usage, cost, and price are different facts, known by different parties.**
  Usage is a quantity of something, and the server always knows it at the call.
  Cost is what was paid; it is known at the call only when the provider returns a
  figure, and otherwise follows from purchase terms (a credit pack, a monthly
  allowance, a subscription) that neither side sees at the call. Price is what a
  tenant is charged, and is the operator's decision.

Providers are bought in different ways: per request, per result, per token, from a
prepaid credit balance, from a monthly allowance, on a flat plan. Those are
different ways of turning usage into money, not different kinds of usage. A
token, a search request, a rendered page, and a validation check are each a
quantity of a unit, which is what every call can report.

People ask usage questions across runs, not only within one: what one customer
record took to process when five runs touched it, what one campaign took, what one
batch took. The kernel cannot know what a customer record or a campaign is, and
every kernel field added for one would be followed by a field for the next.

MCP defines no way for a server to report usage, and nothing like it is proposed
upstream. A result's `_meta` takes vendor-prefixed keys, and ADR-0024 settles how
ours are named and when one is accepted from a server.

## Decision

**A server reports what a call used, per meter, in the result's `_meta` under
`ai.nimblebrain/usage`. The host attributes each entry to the call's user,
workspace, client, run, and the run's labels, records it in the usage ledger, and
shows it beside model usage. Nothing here limits, prices, or charges a call.**

The usage ledger is the record. Analytics and metrics carry copies of it, made by
the host from the same call record; a server sends usage nowhere but its result.

### The report

A tool result, success or `isError`, may carry one report: a list of entries, one
per meter the call used.

```jsonc
"_meta": {
  "ai.nimblebrain/usage": {
    "items": [
      { "meter": "search.request", "quantity": "1", "unit": "request",
        "status": "final",
        "cost": { "amount": "0.0050", "unit": "USD" } },
      { "meter": "search.result", "quantity": "10", "unit": "result",
        "status": "final" },
      { "meter": "page.render", "quantity": "3", "unit": "page",
        "status": "estimated" }
    ]
  }
}
```

| Field | Rule |
|---|---|
| `items` | One to 16 entries. A call that does the same kind of work many times (ten URLs, ten variants) reports one entry with the sum, not one per item. |
| `items[].meter` | What was used, as a dotted name the server chooses. It never names an upstream vendor, a vendor's product, or a vendor's unit, so swapping the provider behind a tool keeps its meters and the provider stays private. Recommended names are published beside the schema; a server that uses another name is recorded and shown under it. |
| `items[].quantity` | A non-negative decimal string. `"0"` reports a call that used nothing on that meter, which differs from no report. |
| `items[].unit` | What one of `quantity` is, from a closed list the schema holds: `request`, `result`, `page`, `token`, `check`, `second`, `byte`. A provider's credit is not a unit: credits differ between providers and name the provider, so the server reports the thing it asked for. A new unit is added to the list, never sent first. |
| `items[].status` | `final` when the figure is what the provider said the call used; `estimated` when the server counted it itself, such as a request that may have been retried or that timed out after the provider started it. |
| `items[].cost` | Optional: what the provider said the entry cost, as `amount` (a non-negative decimal string) and `unit` (an ISO 4217 code, no default): the `{amount, unit}` shape MCP payment proposals use for a charge, so a host reads both with one parser. A server passes it on only when the provider returned it, and never derives it from a rate. |

A report never carries a negative number, and carries no total: a call's usage is
its entries, so a total cannot disagree with them. Quantities are summed only within
one meter and unit; ten searches and four thousand tokens add up to nothing.

**The shape is a published JSON Schema, canonical in this repo, and the host
validates every report against it.** The host ignores a field the schema does not
know, so a newer server works against an older host; a malformed known field drops
the whole report; a change that breaks either side takes a new identifier
(ADR-0024).

A report describes its own hop. A server that called other servers reports what it
used, never the reports it received.

**The host asks for a report** by sending `_meta: {"ai.nimblebrain/usage": {}}` on
each `tools/call`, because not every connection it speaks on carries negotiated
extensions. A server sends a report only to a request that asked: a client that did
not may put `_meta` where a model reads it.

**A task-augmented call reports on the result it completes with** (ADR-0046), not
on the task handle, because what a long call used is known only when it ends. The
host reads it when it reads the outcome, and attributes it to the call that started
the task. A client may read a terminal outcome any number of times, so the host
records a task's report once, keyed by its task id; every read still strips it.

**Only what a call does is reported.** Work a server does on its own schedule has
no call and no attribution, and a subscription, a plan fee, or a credit top-up is
not usage of a call. Those stay in the provider's records.

### Servers report through the server SDK

The server SDKs, Python and TypeScript, carry the reporting side, so a fleet server
and a third-party one report the same way:

- `record_usage(meter, quantity, unit, status=..., cost=...)` adds an entry to the
  current call. It is a no-op outside a call, so provider code calls it
  unconditionally where the spend happens.
- One call when the server is built, `add_usage(server)`, installs the middleware
  that collects a call's entries and puts the report on its result, only when the
  request asked for one.

A server that reports through neither still reports by writing the key itself; the
schema is the contract, and the SDKs are one implementation of it.

### What the host does with it

- **Every door reads it.** A connector's report is read where its result arrives:
  in a run (`tool.done`), and at the workspace MCP endpoint for a call an outside
  client or an app view makes there (`bridge.tool.done`), including the outcome of
  a task that call started. Every report becomes ledger lines, whichever door the
  call came through, so the calls an outside client makes are counted like a run's.
- **It is accepted from the wire, and bounded.** By ADR-0024's test, accepting it
  widens nothing: it grants no authority and changes no behaviour, and a server that
  misreports misreports its own usage, through a server the workspace chose to
  connect. The host validates the report against its schema and drops a malformed
  one whole. Every string in it is the server's, displayed as text, never
  interpreted.
- **It never reaches a model or another client.** The model's view of a result is
  built from `content`. The workspace MCP endpoint takes the report off a result,
  and off a task's outcome, before answering its caller. Tests pin both: a report
  appears in neither the model's view of a result nor any answer the endpoint sends.
- **Each entry becomes a ledger line.** The ledger entry gains a discriminator
  between a model call and a tool report; a line written before it reads as a model
  call. A tool line carries the server and tool names, the entry as received, the
  receipt time, and the attribution a model call's line carries, plus the client's
  self-reported name for a call made at the MCP endpoint, and the connector's
  catalog id when it has one.
- **It is auditable without naming the provider.** The ledger line keeps the call's
  trace id. The server logs the provider's reference for the call (the request or
  run id the provider returned, or one the server set on the request) with the
  trace id, when the connection carried trace context. It never sends that
  reference to the host, because a provider's reference identifies the provider. An
  operator follows a ledger line to the server's log, and from there to the
  provider's records; for a server whose logs the operator cannot read, audit ends
  at the ledger line.
- **Analytics and metrics are copies.** The call's record carries its entries, so
  an identified deployment's `tool.called` event carries meter, quantity, unit, and
  any cost beside the person, client, and workspace. Metrics count reports by
  server and status only: `meter` is the server's string, so it never becomes a
  metric label. Nothing reads usage back from a copy.
- **No report is unknown, not zero.** A call without a report adds no usage, and
  the page shows each connector called in the period with its calls, so a server
  absent from tool usage reported nothing and reads as unknown, not free.

### Every connector call is recorded

Most connectors a workspace uses never report: a person's mail or CRM reached
through OAuth, or any third-party server. The host always knows one fact about each
of their calls: that it happened, for whom, through which door, and whether it
succeeded. Recording that makes every connector visible; its usage stays unknown
unless the server reports it.

- **The host writes one call line per completed call to a connector**, whether or
  not the server reports usage. It records the server, the tool, whether the call
  succeeded, how long it took, whether it carried a report, and the attribution a
  tool line carries: user, workspace, run, conversation, origin, and client.
- **A connector's line carries its catalog id**, the id identified analytics name it
  by, when its source is a catalog entry's server; a connector added by URL carries
  none. The identity is the connector's catalog binding, decided when the
  connector starts (as its catalog UI and sign-in handling are) and stamped on
  each line as it is written, because a connector's install record is gone once
  it is uninstalled while its lines remain. Usage groups a connector by it, so one catalog connector
  installed in several workspaces, or as a person's own, is one connector, and two
  different servers installed under one name stay apart. The source name stays on
  the line as written.
- **A call line is a fact the host observed, not a figure about usage.** A server
  that never reports appears with its calls and no usage, never as a cost of
  zero. Nothing sums a call line into tokens, model cost, tool usage, or a
  run's metering.
- **What counts as a connector call.** A call to a source that is not the kernel's
  (`nb`), an identity source, or a platform app. The host holds one set of its own
  sources, and every sink that tells a connector's call from the kernel's reads it.
  Not counted: the web shell's own REST calls, which are UI plumbing; a held call,
  or one the host refused before dispatch (an unknown tool, invalid input, a policy
  or permission denial), which ran nothing; and a request for input, which completes
  only on its retry. A dispatched call the connector failed is counted, `ok: false`.
- **A task started at the MCP endpoint is counted once, at its acceptance.** Its
  outcome adds the report, not a second call, so the call line of a task-augmented
  call carries no report even when its outcome does.
- **Volume** is one line per connector call, the same order as model lines.

### Attribution: a run carries labels

**A run's description may name labels: at most 8, each key at most 64 characters of
lowercase letters, digits, `.`, `_` and `-` starting with a letter, each value at most 256 characters. The
source starting the run chooses them, the door refuses a description whose labels
are out of bounds, and the kernel stamps them on every ledger line the run
produces, model and tool alike, without interpreting them.** This is the shape
spend accounts already have: the source names ids, and the door never reads their
meaning.

The work splits along that line:

- **The kernel's part.** The door checks a description's labels against the bounds
  and refuses one out of them before the run starts. It carries the labels in the
  run's context and stamps them on every ledger line the run produces: its model
  calls, its tool calls' usage reports, and its connector calls. It branches on no
  key, parses no value, and derives no label of its own.
- **The source's part.** A source derives its runs' labels, because only the source
  knows what a run is about. For tasks that is the tasks contract's work spec, which
  the plugin fills from the task, its batch, and the input fields the task
  definition maps to labels. The plugin checks the mapping when the definition is
  written: it refuses a definition unless each mapped key meets the key rule, the
  mapped keys and the labels the task sets itself fit within the count, and each
  mapped field's input schema bounds it to a string within the value limit, so no
  input that passes the task's schema produces a run the door refuses.

So every run over one customer record carries the same value, and that record's
usage is one filtered read of the ledger across any number of runs and tasks. A
conversation names none, and a call at the MCP endpoint, which belongs to no run,
carries none. Totals are computed on read by filtering and grouping on labels;
nothing is rolled up in advance. Labels are stamped when a line is written, not
joined from run records when it is read: run records are pruned on their own
retention, shorter than the ledger's, and the ledger reads without a tasks plugin
bound.

A call made on a run's behalf after it ends, such as the assessment of its
deliverable, carries that run's labels.

### How it is shown

Usage is read through the usage report, so every view that reads it gets tool usage
the same way:

- **Meters are a dimension beside models.** The report groups tool lines by
  connector and meter, and can group any line by a label key or by client. A
  catalog connector is grouped by its catalog id across its installs and shown by
  its catalog entry's title; a custom connector by its source name.
- **Cost is shown where a figure exists, and its absence is shown.** A tool entry
  with a `cost` shows it, marked as reported by the provider; one without shows
  its quantity and unit only. A total that includes tool cost says how many entries
  it could not price, as model cost already does for unpriced calls.
- **Calls are shown per connector.** The report counts each connector's calls,
  failures, and calls that carried a report, grouped as tool usage is. The page
  lists what was called, with its calls and failures; a connector absent from tool
  usage reported nothing.
- **Every place that shows a run's tokens shows its meters**: the usage page, per
  workspace and for the org, a task run's result, and a batch.

### Not decided here

Each is its own decision, taken when something needs it. Each builds on lines that
keep their meter, unit, and quantity, so none rewrites past usage:

- **Turning usage into money where the provider gives no figure**: an operator's
  rate per server and meter, or a credit the host defines with a factor per meter.
- **Limits and budgets on tool usage.** Spend accounts (ADR-0045) budget model
  calls only. When tool spend needs a ceiling, an entry with a `cost` debits the
  run's grant, which ADR-0083 makes money.
- **What a tenant is charged** for tool usage, if anything.
- **A report that settles after the call**, a correction to one already recorded,
  and a server sending a second report for one call, which no path produces today.

The identifier is ours; it changes only if a shared shape is standardized, which
needs other implementations first.

## Consequences

- A run, a batch, a workspace, a client, and the org show what their tool calls
  used, not model usage alone, and a tenant sees every connector it called, with
  which of them report nothing.
- A call an outside client makes through a workspace is counted like a run's call,
  with no analytics client in any server.
- Usage per business object needs no kernel concept of the object. Whether it adds
  up depends on authors labelling consistently: two tasks that name the same record
  under different keys produce two totals that never meet. The task authoring guide
  has to say so.
- Meters only compare across servers if servers share names, so the recommended
  names matter; a server that invents one is still recorded and shown under it.
- The ledger grows by one line per reported entry and one per connector call. It
  stays a display surface, not a billing record.
- Every report is the server's claim. A server that misreports is answered by
  disconnecting it; nothing in this design proves a figure.
- A third-party server can report without reading our source, and a server that
  reports nothing is unaffected.

## Alternatives considered

- **A host-side table of per-tool usage.** Wrong for any tool whose work varies with
  its arguments or outcome, which is most of them.
- **Each server sends its own analytics.** Every server becomes an analytics client
  with a key and a switch, it cannot attribute a call to a person or a run, and its
  events join nothing the host records.
- **Counting at the proxy in front of a server.** Sees every request, but not what a
  call used, which only the server knows.
- **Server telemetry joined on trace id.** Works only when the host operator also
  runs the server's collector, and still needs a join to reach the attribution the
  host held at the moment of the call.
- **Report money, not usage.** Most providers report units and many report no
  price, and a price is a fact of a purchase the server may never see. Units are
  what every call can report; money rides along where a provider gives it.
- **Report the provider's credits as the unit.** Credits from different providers
  are different units, and naming them names the provider.
- **A closed list of meters.** Would make the kernel own a taxonomy of every kind of
  work a server does; the unit is what the host aggregates by, so the unit is
  closed and the meter is not.
- **Debit tool spend from spend accounts now.** Nothing about a tool call's cost is
  known before it, so a budget would be overshot by every call in flight, and
  nothing has yet needed one.
- **Attribution as ledger fields (`batchId`, `subject`, ...).** Each grouping a
  kernel field, each a concept the kernel should not know.
