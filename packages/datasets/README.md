# Datasets

Questions about spreadsheets and CSV files, answered with SQL: an
[Agent Plugin](https://agent-plugins.org) with one MCP server implementing the
[`ai.nimblebrain.datasets`](../../contracts/datasets/CONTRACT.md) contract with
[DuckDB](https://duckdb.org).

An agent calls `describe` to see a table's columns, rows and totals, then `query` with one
`SELECT`, or `chart` to have the host draw the result (a bar, line or point chart, as an
[A2UI](https://github.com/google/A2UI) layout the server publishes). The whole file is read;
only the result reaches the model. CSV, TSV and XLSX are read,
every cell as text.

## Run it

```bash
bun --no-env-file packages/datasets/bin/nb-datasets --data-dir <dir>
```

The server speaks MCP over stdio and takes file bytes at short-lived URLs on `127.0.0.1`. `<dir>`
is a cache: it is emptied at start. The options are at the top of [`src/main.ts`](src/main.ts).

It trusts the host that started it: the host decides which files a caller may read and brings
their bytes in (CONTRACT.md §5), so do not expose the server to a client directly.

## Check it

```bash
bun --no-env-file contracts/datasets/runner/conformance.ts \
  --command bun --arg --no-env-file --arg packages/datasets/bin/nb-datasets \
  --arg --data-dir --arg "$(mktemp -d)" --workspace ws_check --owner usr_check
```
