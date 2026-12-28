# The datasets contract, `ai.nimblebrain.datasets` 1.1

The tools, their markings, schemas and errors are the published document,
[`schemas/contracts/datasets/v1/contract.json`](../../schemas/contracts/datasets/v1/contract.json);
this file is the rules a schema cannot state. The decision behind it is
[ADR-0085](../../adr/0085-a-dataset-is-a-view-over-files-and-a-plugin-answers-it-with-sql.md).

An implementation answers questions about tables held in files: what a table contains, and
the result of one read-only query over one or more of them, as rows or drawn as a chart. **It owns no file.** The **host**
(the NimbleBrain runtime) decides through the files contract which files a caller may read,
and streams their bytes in (§5). What the implementation keeps of them is a cache (§6).

The key words MUST, MUST NOT, SHOULD and MAY are as in RFC 2119.

## 1. Identity and tools

`contract` is `ai.nimblebrain.datasets`, `version` `1.1`, `cardinality` `singleton`. An
implementation is one MCP server serving every tool below.

| Tool | Visibility | Unattended | Annotations | Loads | Operation |
|---|---|---|---|---|---|
| `describe` | public | allowed | `readOnlyHint: true` | `/file` | What one table holds |
| `query` | public | allowed | `readOnlyHint: true` | `/tables/*/file` | One `SELECT` over named tables |
| `chart` | public | allowed | `readOnlyHint: true` | `/tables/*/file` | One `SELECT` over named tables, drawn |
| `begin_load` | private | — | — | — | Whether a file's bytes are held; if not, an upload URL for them |
| `complete_load` | private | — | — | — | Accept the uploaded bytes |
| `delete_workspace` | private | — | — | — | Drop everything held for a workspace |

**`loads` is a marking in the document**, on public tools only: where the call's arguments
name files. Each entry is a JSON Pointer into the arguments in which a `*` segment matches
every element of an array. The host reads it from the document and never from a list of its
own, as it reads `consent`.

## 2. Scope and principal

Every call carries the host context
([`contracts/host-context/CONTEXT.md`](../host-context/CONTEXT.md)). `describe`, `query`,
`chart`, `begin_load` and `complete_load` are walled to one workspace and one owner;
`delete_workspace` to one workspace. A call missing what it is walled to, or missing `now`,
fails `scope_missing` and does nothing. Private tools accept only `host`: any other
principal fails `forbidden`, checked before the input and the scope.

**This contract follows the host context's clock rule** (§2 there). The implementation's own
clock decides two things: an upload URL's expiry, with everything judged against it (files
contract §7), and the 24-hour drop (§6), measured from a last use recorded on that same clock.

**Bytes loaded for one owner in one workspace are never read for another**, even under the
same file id.

## 3. Tables

- **A table is one sheet of one file**: a delimited text file has one, a workbook one per
  sheet. An implementation MUST read CSV, TSV and XLSX.
- **Every cell is text.** The implementation converts nothing on load, so a leading zero, a
  long id or an unreadable date survives, and a query casts what it needs. An empty cell is
  an empty string or null, and `describe` counts both, and one of spaces alone, as unfilled.
- **A workbook's cell is its stored value, not its display**: a number in plain digits, never
  rounded to what the sheet shows; a date or time in ISO form; a formula's last result. A number
  whose format only pads it with zeros (`00000`) keeps them, since they are part of the value.
- **The header row is found, stated, and can be overridden.** An export may open with title
  lines. The implementation picks the header row, `describe` answers it as `headerRow`
  (the file's row, from 1), and a caller may pass another. `0` means no row holds the names:
  every row is in the table. Rows above the header are not.
- **Column names are unique and never empty.** A blank header is `column_<n>`, its 1-based
  position; a repeated one takes a suffix, compared without case. `rowid` is never a column's name. The names `describe` answers are exactly those
  `query` accepts, for the same file, sheet and header row.
- **Nothing is dropped but rows with no value at all.** Heading, subtotal and total rows stay in
  the table. `describe` points at them and the query decides.
- **Rows keep the file's order**, and in the `duckdb` dialect `rowid` is a row's place in the
  table, from 0: the `row` that `describe` answers beside each row it shows.

## 4. Public tools

**`describe({ file, sheet?, headerRow? })`**. `file` is a `files://<id>` URI. Without
`sheet`, the first. It answers:

| Field | What it is |
|---|---|
| `file`, `sheet`, `headerRow` | What was read; `sheet` is `null` for a delimited file |
| `sheets` | Each sheet's name and row count; empty for a delimited file |
| `rows` | How many rows the table has, below the header |
| `columns[]` | `name`; `looksLike` (`number`, `date`, `text`, `empty`) and, for a date, its `formats`; `filled`; `distinct`; `examples` |
| `firstRows`, `lastRows` | A few rows from each end, each `{ row, cells }` |
| `oddRows` | Rows that look like headings or totals, bounded, with `oddRowCount` |
| `dialect` | The SQL dialect `query` and `chart` accept: `duckdb` |

`looksLike` is advice from the values, not a type. **`formats` holds every format that reads the
values equally well**, so dates that do not say whether the day or the month comes first answer
two. A number's or a date's `examples` show one value of each way the column writes them, so a
thousands separator or a parenthesis shows however rare it is. `looksLike` and `dialect` are open
strings: a later minor may add a value.

**`query({ tables, sql })`**. `tables` holds 1 to 5 of `{ name, file, sheet?, headerRow? }`.
`name` is the caller's, matches `^[a-z][a-z0-9_]{0,31}$`, is unique in the call, and is what
the SQL reads from:

```json
{ "tables": [ { "name": "ledger", "file": "files://fl_abc123" },
              { "name": "budget", "file": "files://fl_def456", "sheet": "FY26" } ],
  "sql": "…" }
```

where `sql` is, for spend against budget by site:

```sql
WITH s AS (
  SELECT site, sum(v) AS spent, count(nullif(amount, '')) - count(v) AS unread
  FROM (SELECT site, amount, try_cast(replace(amount, ',', '') AS decimal(18,2)) AS v FROM ledger)
  GROUP BY site
), b AS (
  SELECT site, sum(v) AS budget, count(nullif(amount, '')) - count(v) AS unread
  FROM (SELECT site, amount, try_cast(replace(amount, ',', '') AS decimal(18,2)) AS v FROM budget)
  GROUP BY site
)
SELECT coalesce(s.site, b.site) AS site, s.spent, b.budget,
  coalesce(s.unread, 0) + coalesce(b.unread, 0) AS unread
FROM s FULL JOIN b ON b.site = s.site ORDER BY s.spent DESC
```

Each table is summed before the join, so no row counts twice, and the join is full, so a site in
one file alone still shows. `unread` counts the values the
cast could not read (`(50.00)`, `$10.00`), which a sum leaves out without an error.

It answers `columns` (names, in order), `rows` (arrays of strings or `null`, so a decimal
keeps its digits), `rowCount` (the rows answered), `truncated` (whether the result had more),
and `tables` (each name with the `rows` it was read with).

- **A result is bounded**: at most 200 rows, and at most 40,000 characters for the whole
  answer, whichever comes first, cut between rows. `describe` holds the same character
  bound, shortening examples and samples before columns, and answers `columnsOmitted` when it
  leaves any out. A single row over the bound, or a result whose column names alone are over
  it, fails `query_failed`, saying so.
- **The statement is one `SELECT`**, with or without `WITH`, as the engine's parser classifies
  it, never by matching text. Anything else fails `query_refused`.
- **A query reaches its named tables and nothing else**: no file, network address,
  environment variable, extension, or setting it could change, and no table of another call. It
  reads a copy, so nothing it does outlives it.
- **Every load and query has a time and a memory limit** that holds whatever the engine is
  doing, so a query past one is stopped rather than asked to stop. It fails
  `limit_exceeded`, and the server keeps serving. The limits, and how many queries run at
  once, are the implementation's configuration. A call that cannot start soon fails `busy`.

**`chart({ tables, sql, mark, x, y, series?, title? })`**. `tables` and `sql` are `query`'s,
and so is the result, under every rule above: one `SELECT`, the same wall, limits and bound. The result is what is
drawn, a row per mark in the result's order, so the SQL does the grouping, the sorting and the
casting:

```json
{ "tables": [ { "name": "ledger", "file": "files://fl_abc123" } ],
  "sql": "SELECT site, sum(try_cast(replace(amount, ',', '') AS decimal(18,2))) AS spent FROM ledger GROUP BY site ORDER BY spent DESC",
  "mark": "bar", "x": "site", "y": ["spent"] }
```

- **`mark`** is `bar`, `line` or `point`. **`x`**, each of **`y`** (1 to 4) and **`series`**
  name columns of the result. Several `y` draw a series each, named by their columns; `series`
  splits one `y` by the column's values, and is refused beside several `y`.
- **A column is named by the name the result gives it**, which is any text (`sum(amount)`,
  `Acct. No.`), so an implementation MUST draw a column whatever its name, and shows the name as
  the axis or legend title.
- **A `y` value is a number or nothing.** An empty or null cell is a gap. Any other value
  that is not a plain decimal number, or is one too large for the implementation to draw, fails
  `invalid_input`, naming the column, the row and the value, and nothing is drawn: a chart that
  left a value out would look complete. The implementation never strips a separator or a
  currency sign; the SQL casts.
- **These fail `invalid_input`**, each saying how to correct the call: a name that is not a
  column of the result (`error` lists the columns), a name the result has twice, one name used
  twice among `x`, `y` and `series`, and `series` beside several `y`.

It answers `title` (the caller's, else one made from the column names), `columns`, `rowCount`,
`truncated` and `tables` as `query` does, and `view`, what the layout draws. `view`'s shape is
the implementation's own and holds the rows; a caller that draws nothing ignores it.

- **The tool names a layout, and serves it.** Its `tools/list` entry carries
  `_meta["org.a2ui/ui"].resourceUri`, an `a2ui://` URI (the A2UI MCP extension, 1.0), and
  `resources/read` of that URI answers the layout as `application/a2ui+json`. The layout draws the
  call's structured output, bound as its data, and needs nothing else: no second call, and nothing
  loaded by address. A host that draws no layouts loses nothing but the drawing.
- **The answer's text is JSON holding the result as `query` answers it** (`columns`, `rows`,
  `rowCount`, `truncated`, `tables`) and what was drawn (`chart`: its `mark` and `title`),
  because the text is all an agent reads of a drawn answer, and it speaks to the figures. The structured output holds the
  rows once, inside `view`.
- **A cut result is said where the person sees it.** When `truncated` is true the drawing says
  that it shows the first rows of a larger result.

**The guide** tells an agent to describe before querying, to leave heading and total rows out
of a sum and check the sum against the file's own total, to read from `examples` how a column
writes its numbers before stripping a separator, to cast money to a decimal and not a
float, to count the values a cast did not read before trusting a sum, to aggregate each table
before a join, to say how many rows an answer rests on and what it filtered, to query
before explaining why a figure moved, and to chart a result the SQL has already grouped,
sorted and cast, saying the figures that matter in words beside it. It ships as the plugin's skill, and the server serves
the same body as its `instructions`.

**Descriptions carry the words people use** (spreadsheet, CSV, Excel, export, rows, total,
chart, graph, plot, trend),
because an agent finds these tools by searching.

## 5. Loading: the host's side

**Before it sends a `person` call to a tool marked `loads`**, the host:

1. **Reads the URIs** at the marked pointers. An argument that does not match the tool's
   input schema is sent as it is, for the implementation to refuse.
2. **Resolves them through the files contract**, as `host`, in the call's own workspace and
   owner, on every call. If any is absent the host answers `file_not_found` itself, naming
   the URI, and sends nothing.
3. **Calls `begin_load({ file: { id, filename, mimeType, size } })`** for each. The answer is
   `{ held: true }`, or `{ held: false, loadId, url, method: "PUT", headers, expiresAt }`. A
   type the implementation does not read, judged from `mimeType` and `filename`, fails
   `unsupported_type`, and a `size` over its limit `too_large`, before any byte moves.
4. **Streams each body not held** from its files download URL to that upload URL, then calls
   `complete_load({ loadId })`, which answers `{ held: true }`. It never holds a whole body in
   memory, and loads a file once when calls for it arrive together.
5. **Sends the call.**

**The host answers a failed load itself**, naming the URI:

- `unsupported_type` and `too_large` from `begin_load` are answered under the same code.
- `load_not_found` from `complete_load` (the implementation ended the load), and `not_loaded`
  from the call itself (it dropped the bytes in between), make the host repeat steps 2 to 5,
  once for the whole call.
- Every other failure to load is answered `load_failed` with no retry: a failed transfer,
  `load_incomplete`, any other private code, and a second `load_not_found` or `not_loaded`.

**The upload URL and the transfer follow the files contract's §7** for an upload URL, both
sides: what the URL is, how soon it expires, where it may point, what the host sends, and
that it never leaves the host. `complete_load` fails `load_incomplete` unless exactly `size`
bytes arrived.

**The host offers these tools only while a files implementation is bound.** It refuses every
datasets call for a workspace being deleted, then calls `delete_workspace`.

## 6. What is held

- **A held body is a cache.** The implementation MAY drop any of it at any time, and MUST
  drop what no call has used for 24 hours. It bounds the total it holds.
- **It is never stale.** A file's body never changes and its id is never reused (files
  contract §4), so `held: true` needs no check beyond the id, the workspace and the owner.
- **Anything derived from a body** (a converted copy, a profile) is dropped with it.
- **`delete_workspace({})`**, the workspace purge of the host-context spec (§10), answers
  `{ removed: { bodies } }`: how many held bodies it dropped, across every owner. Open loads
  and anything derived go too and are not counted. After it answers, nothing of the workspace
  is held.

## 7. Errors

A failed call is `isError: true` with text JSON `{ code, error }`. `code` is the API; `error`
is free text.

| Public code | Meaning |
|---|---|
| `file_not_found` | No such file for this caller. The host's answer (§5) |
| `unsupported_type` | Not a type this implementation reads as a table |
| `too_large` | The file is larger than this implementation loads |
| `load_failed` | The file could not be brought in, or not read as a table |
| `sheet_not_found` | No such sheet; `error` lists those there are. A delimited file has none |
| `query_refused` | Not exactly one `SELECT`, or it reaches past its tables |
| `query_failed` | The engine rejected the statement; `error` carries its message, so the agent can correct it. Also one row over the answer's bound |
| `limit_exceeded` | Stopped at the time or memory limit |
| `busy` | Too many queries running; try again |
| `not_loaded` | The bytes are not held. Answered to the host, which never passes it on |
| `scope_missing`, `unknown_tool` | As in the files contract |
| `invalid_input` | As in the files contract. Also a chart that cannot be drawn from its result (§4) |

Private codes: `forbidden`, `invalid_input`, `scope_missing`, `unsupported_type`, `too_large`,
`load_not_found`, `load_incomplete`, `internal_error`. No error names a path or carries an
upload URL.

## 8. Versioning

[`contracts/VERSIONING.md`](../VERSIONING.md) is the rule. The dialect is part of what a
caller relies on: a new one is an added value of `dialect`, and an implementation keeps
accepting the one it answered before.

**Changing an existing tool's `loads` needs a new major**: a host that read the earlier document
would send a call without its file.

**A layout's URI and the shape of `view` are not the contract's**: an implementation changes
both together, and a host reads the layout it is named on every call.

Not in this version, and each able to arrive as a minor: saved datasets, a result saved as a
file, and sharing.

## 9. Acceptance

**The conformance runner** ([`runner/conformance.ts`](runner/conformance.ts)), over MCP alone, checks the schemas and markings, the scope and
principal rules, the load sequence, the bounds and every error, and:

- each of these is refused, and the server still answers afterwards: a second statement, a
  write, reading a path, reading a URL, writing a file, attaching a database, installing an
  extension, changing a setting;
- a cross join that never ends fails `limit_exceeded` within the limit, and so does a query
  that allocates without bound;
- bytes loaded for one owner answer `not_loaded` to another;
- `chart` names a layout that `resources/read` answers, draws a column whose name holds
  quotes, dots and brackets, answers its rows in its text, and refuses a column the result
  lacks and a `y` value that is not a number.

**The host's tests** check that a file deleted between two calls fails the second, that
another owner's file answers as absent, that no URL reaches a log or an answer, and each
failure of §5 and the one repeat.

**A live-model check** runs the real agent loop over generated files, three times a
question, and passes when every run gives the right figures. It is run before a release that
changes a description, the guide or an output, not in CI. The expected answers are computed
without the engine. The files hold what real exports do: title lines, a balance-forward row,
subtotals and a grand total, thousands separators, blank headers, and a second file with
differently cased names. The questions:

1. one site's net expense
2. the same, by month
3. the five highest sites
4. the total across the file, which must leave out its total rows
5. the highest and the lowest month
6. the largest single debit, with its site and document
7. a subtotal over a group of sites named alike, and each one
8. one vendor's net, taken from the description text
9. the net and the count of one journal's entries
10. one quarter against another
11. sites with no activity in some month
12. sites over budget by more than 10%, across two files
13. the net by month as a chart, drawn from the months' figures

It also checks the way in: the agent starts with no datasets tool in its list, once with
the file in Files and once with it attached, and has to find them.

**A load test in the production image** sets the memory, time and concurrency defaults: chat
stays responsive while the most queries allowed run on the largest file allowed.
