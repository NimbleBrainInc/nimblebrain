# Datasets plugin

Scope: `packages/datasets/`. An implementation of the datasets contract
(`contracts/datasets/CONTRACT.md`, `ai.nimblebrain.datasets` 1.1): an Agent Plugin with one MCP
server that answers SQL over spreadsheets and CSV files with DuckDB and draws a result as a
chart, and its skill. It has no screen. The runtime binds it by default and brings each file a
call names in before the call (CONTRACT.md §5, `src/datasets/AGENTS.md`). How to run it
standalone is in `README.md`.

## Boundaries

- **Never import the kernel.** This package imports only `packages/server-sdk` and the types
  emitted beside the contract document, and reads the document. Biome refuses any other import
  that leaves the package.
- **The contract document is the interface.** `tools/list` serves its schemas and annotations
  unchanged, inputs are validated against it, and every answer is checked against its output
  schema before it leaves. Changing a tool's shape is a contract change.
- **The guide is `skills/datasets/SKILL.md`**; the server serves its body as `instructions`.
- **stdio only.** The host that starts the server holds its pipe, so every context it reads is
  the host's word. Every call is decided in one order (`src/server.ts`): `unknown_tool`,
  `forbidden`, `invalid_input`, `scope_missing`, then the tool.

## Held files (`src/held.ts`)

- **What is held is a cache, never a record.** The index is in memory, the data directory is
  emptied at start, and anything may be dropped: the host brings a file in again. Never add state
  a restart must keep.
- **A file's directory is a hash of its workspace, owner and id**, so no id reaches a path and no
  owner reaches another's bytes.
- A file a call is reading is not dropped to make room. A purge or the idle drop does drop it, and
  stops what reads it.

## The worker process (`src/worker.ts`, `src/pool.ts`)

- **Every parse and every query runs in a process of its own, killed past its time or memory.**
  The engine runs on long after a request to stop, so nothing asks: the kill is the limit. The
  server never parses a file or opens the engine itself.
- **Two pools**: files are read one at a time (a workbook takes many times its size in memory),
  queries two at once. The most both use together is what a deployment must have spare beside the
  runtime: the sum of `memoryBytes` × `concurrency` in `src/pool.ts`. Change a limit there with
  that sum in view.
- The worker gets no environment but `PATH` and `TZ=UTC`, takes its job on stdin, and exits when
  stdin ends, so it never outlives the server.

## Tables (`src/grid.ts`, `src/header.ts`, `src/engine.ts`)

- **A file is read once into a grid**, a DuckDB file of text columns with each row's number in the
  file. `describe` and `query` read the grid, and both name columns through `columnNames`, so a
  name one answers is a name the other accepts.
- **Never convert a value on load.** A guess at a type loses a leading zero or a long id, and no
  later cast brings it back. `describe` says what a column looks like; the query casts.
- **CSV is read here, not by the engine**, whose reader guesses types, skips rows it cannot read
  and needs file access.
- `findHeader` picks the widest row above the first record. A wrong pick is corrected by the
  caller's `headerRow`, never by a special case for one export.

## The caller's SQL (`src/engine.ts`)

- **The engine's parser decides what is one SELECT**, never a match on the text.
- **The wall is the state of the engine, not the statement**: the tables are copied in, the grids
  detached, external access turned off and the configuration locked, and only then is the caller's
  SQL seen. No extension loads or installs. Keep that order.
- `rowid` is a row's place in the table because rows are copied in the grid's order. The answer's
  `row` and the guide's fill-down rest on it.

## The chart (`src/chart.ts`)

- **`chart` is `query` and a drawing of its result.** It runs nothing of its own: the wall, the
  limits and the bound are `query`'s.
- **The layout is fixed and the answer is its data.** `tools/list` names `a2ui://datasets/chart`
  under `_meta["org.a2ui/ui"]`, `resources/read` serves it, and it binds the answer's `title`
  and `view`. A host draws it with its own renderer; this package ships no drawing code. Change
  the layout and what `buildChart` answers together.
- **A column's name is a title, never a field.** Rows are written under the chart's own keys
  (`x`, `y0`…, `s`), because Vega-Lite reads a dot, a bracket or a quote in a field name as a
  path, and a result's column is named any text (`sum("Amount")`).
- **Several `y` are layers, each naming its series by a constant**, and bars sit side by side,
  never stacked: stacking adds up measures that are not parts of one whole.
- **A `y` that is not a number refuses the call.** Never drop it, strip it or read it with
  `Number()` alone (`0x10`, `Infinity`): a chart missing a value looks complete. One past what a
  number holds (`1e309`) refuses too: it is read as Infinity, which JSON sends as null. Such an
  `x` is a label.
- **An `x` label is the result's own text, never trimmed or folded.** Two values SQL keeps apart
  are two places on the axis; marks given one place stack into a figure the result does not hold.
  Only reading a number ignores the spaces around it.
- **The text for the model is not the output as JSON** (`Worded`, `src/tools.ts`): the model
  reads the rows as `query` answers them, and the output holds them once, inside `view`. The
  output is about the result's size plus the keys of each row, and a host keeps a view to
  redraw only under its own bound.

## Tests

- `test/integration/datasets-plugin-conformance.test.ts`: the contract's runner against this
  server over stdio, its options and its process.
- `test/integration/datasets-questions.test.ts`: the contract's questions (§9) over a
  generated ledger, as CSV and as XLSX, against answers computed without the engine.
- `test/unit/plugins/datasets-plugin.test.ts`: reading, header finding, names, the cache.
- `test/unit/plugins/datasets-chart.test.ts`: what a chart draws and refuses.
- `src/platform/views/ui/src/datasets-chart.test.ts`: each kind of chart this plugin writes,
  drawn by the host's renderer. Change `buildChart` and run it (`bun run test:platform-apps`).
- `test/integration/datasets-plugin-default.test.ts`: the chart through the runtime, as a call
  with a layout view.
