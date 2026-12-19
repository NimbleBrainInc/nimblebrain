# 0085. A dataset is a view over files, and a plugin answers it with SQL

- Status: Accepted
- Date: 2026-12-17
- Serves: orchestrate remote MCP; secure RBAC
- Contract: [`contracts/datasets/CONTRACT.md`](../contracts/datasets/CONTRACT.md)
- Related: [ADR-0076](./0076-the-kernel-runs-apps-through-declared-interfaces-and-knows-none-by-name.md) (plugins and contracts), [ADR-0066](./0066-a-tool-is-sent-in-full-when-turns-use-it-and-a-conversation-keeps-what-it-loaded.md) (which tools are direct)

## Context

People upload exports (a ledger, a roster, a price list) and ask for totals, rankings
and comparisons. The agent's only way to a table is its text:

- **`files__read` answers a table as text, and the engine bounds a tool result** for the
  model's context (`boundToolResultForModel`). Past that bound the model sees the first
  rows and answers from them. The bound's advice, to narrow the query, names something
  `read` cannot do.
- **An attached table is pasted into the prompt** up to `files.maxExtractedTextSize`, and
  rides every later call of the conversation.
- **A larger bound does not fix it.** Given a whole table in context, a model adds
  columns in its head and is often wrong, and the cost grows with the file.

The answer is small even when the table is not. What is missing is something that
computes the answer where the rows are and gives the model only the result.

Four facts decide the shape:

- **Models write SQL well and arithmetic badly.** On one set of questions over a
  synthetic ledger and budget, SQL and Python each answered every one. A fixed
  filter-and-group tool could not express some (a missing month, a change from one
  month to the next). The whole table in context was right on a minority.
- **Python needs a sandbox per session** (ADR-0057). One read-only statement in an engine
  with no file or network access does not.
- **Files owns the bytes, and its download URLs never leave the host** (files contract §7,
  §10.8). Another plugin cannot read a file, and `ai.nimblebrain/resource-arguments`
  resolves no `files://` URI.
- **A file's body never changes and its id is never reused** (files contract §4), so a
  copy made under the id is never stale.

## Decision

**Three nouns, one job each. A file is bytes, and Files holds them. A dataset is a view
over one or more files: how to read them and what to ask. It holds no data of its own.
A query is one read-only SQL statement over that view, and its result is what the model
sees.**

### A built-in plugin behind a contract

**Datasets is a plugin, `packages/datasets`, implementing `ai.nimblebrain.datasets`.** It
is on by default and started by the runtime over stdio, as Files, Tasks and Conversations
are. Each caller's tables are walled to its workspace and owner, as files are.

- **It is not part of Files.** Files keeps and serves bytes, and an operator may replace
  it with one over an object store. Querying tables is a different capability with a
  different cost, and replacing one must not remove the other.
- **It is not a remote service.** The bytes are already beside the runtime, every install
  needs the capability, and ADR-0076 lets an operator move a plugin's server later
  without changing a tool.
- **It declares files as an optional requirement.** A required one would refuse the boot
  of an instance that turns files off. With no files implementation bound, the host does
  not offer the datasets tools.

### The tools

- **`describe`** answers what a table holds: its columns, how each looks, its row count,
  sample rows, and the rows that look like headings or totals.
- **`query`** runs one `SELECT` over up to five named tables and answers the rows, bounded.
- **`chart`** runs the same `SELECT` and answers its result as the data of a layout the
  plugin publishes, which the host draws (ADR-0087). The model names the columns to draw
  and never writes the rows out to draw them.

**The description comes from the same load the query runs over**, so every column name it
gives is one the query accepts. **It calls out heading and total rows**, because a sum
over a raw export silently counts them.

**The guide to using them well is the plugin's skill**, bound by `tool-affinity: datasets__*`,
so it reaches the agent before its first call (ADR-0053). It declares no `triggers`. The
server serves the same body as its `instructions`, for MCP clients that load no skills.

### The host hands the bytes over

**The contract marks which arguments name files. Before it sends a person's call to a
marked tool, the host resolves each file in the caller's scope and streams any the plugin
does not hold into the plugin.** It reuses the transfer mechanism files defines: the
plugin issues a short-lived upload URL on its own loopback listener, and the host copies
the body from one plugin to the other without holding it.

- **Files decides access on every call.** The resolve runs each time, whatever the plugin
  still holds, so a deleted file is unreachable at once and another owner's answers as
  absent.
- **The plugin's copy is a cache.** It is keyed by workspace, owner and file id, dropped
  when unused for a day, and may be dropped sooner. There is no import step and nothing
  to refresh.
- **Neither plugin learns the other exists.** The host names two contracts.

### Where the query runs

**Each load and each query runs in its own process, which is killed at its limit.** The
engine is DuckDB, in memory. External access is off and the configuration locked once the
tables are loaded. The statement must be exactly one `SELECT`, as the engine's own parser
reads it. A cooperative cancel is not a limit: the engine can run on past one, so the
deadline is the process's.

### How the agent finds it

**The datasets tools are proxied, found with `nb__search`, like every kernel tool that is
not called on most turns** (ADR-0066). None joins `DIRECT_KERNEL_TOOLS`, and holding an
attachment does not surface them.

**So the text that shows a table says it can be queried.** When a datasets implementation
is bound, a table too large to show whole reaches the model as a preview, with the advice
to search for a tool that queries datasets:

- **In `files__read`**, the host passes the files server a preview bound for tables when
  it starts it, as it passes the file size limit, and the files server writes the note, with
  the table's row count, in its answer's `content`. The files contract already lets an
  implementation set its own text bound, report `truncated` and word its `content`, so it
  does not change.
- **In an attachment**, the host asks `read` for no more than the preview, and the note
  after it gives the same advice in place of pointing back at `files__read`. It gives no row
  count, because `read` answers the host none.

The advice names the capability, not a tool or a plugin. With no datasets implementation
bound, both behave as they do today.

### Later, each on its own

- **Saved datasets**: a named definition (its files, header rows, notes such as "ignore
  total rows", and saved queries) to run again on next month's export. It adds tools in a
  minor and stores no rows.
- **A result saved as a file**: this handoff in reverse.
- **A connector's large result kept as a file.** One kept as a CSV is then queryable with no
  further work here.
- **Datasets shared between people**, which waits for files to be shared.

## Consequences

- An answer costs the size of its result, not of the file. A table over the tool-result
  bound becomes answerable.
- The first question in a conversation costs extra round trips: a search and a promote,
  then a describe. Small models do not reliably find a proxied tool with `nb__search`
  (ADR-0066), so on one of them the preview's advice may go unused.
- A wrong query gives a wrong answer that looks right. The answer carries the row count
  each table was read with, and the plugin's guide tells the agent to check a sum
  against the file's own total and to say what it filtered on. Neither proves an answer.
- The numbers are computed; the sentences around them are still the model's. The guide
  tells it to query before explaining a pattern.
- The contract format gains one marking, and the host one step before a marked call.
- `datasets` becomes a name the runtime reserves, so a connector already installed under it
  has to be found and renamed before the plugin is on by default.
- A copy of a deleted file can remain on the instance's disk, unreachable, for up to a
  day.
- The engine's native library ships in the image and adds tens of megabytes to it.
- Queries share the instance's memory with chat. The limits bound each one and how many
  run at once; a load test in the production image sets them before this ships.
- SQL becomes something agents and, later, saved datasets depend on, so another
  implementation has to accept the same dialect.

## Alternatives considered

- **A `query` tool in Files.** The least to build, and it ties querying to one storage
  implementation and leaves saved definitions with no home.
- **Raise the tool-result bound.** Costs grow with the file and the sums stay wrong.
- **Page `files__read` by row.** The model reads every page and still adds in its head.
- **A filter-and-group tool with no SQL.** Safe and easy to validate, but it cannot
  express common questions, and each addition moves it towards being a query language.
- **Python in a sandbox.** Equally accurate and more general. It needs a sandbox per
  session, and SQL covers the questions asked of a table.
- **Load every upload into managed tables.** Work for files nobody queries, and a second
  copy of the data to own, migrate and delete.
- **Give the plugin a files download URL.** Widens who may hold a bearer capability that
  the files contract keeps inside the host.
- **A remote service.** Sends each customer's tables to a shared store, and a self-hosted
  install would have to run or reach it.
- **Keep the tools direct, or surface them with an attachment.** Saves two round trips and
  puts two schemas in front of turns that have no table.
- **Let skill triggers bring the tools**, as for files and tasks (ADR-0066). Words such as
  "spreadsheet" or "total" also match turns that have no table to query. Search is the one way
  in, and the preview points to it where a table is.
