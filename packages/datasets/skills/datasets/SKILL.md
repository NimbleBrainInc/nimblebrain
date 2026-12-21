---
name: datasets
description: How to answer questions about spreadsheets, CSV and Excel files with the datasets__* tools
metadata:
  nimblebrain:
    loading-strategy: dynamic
    priority: 50
    tool-affinity:
      - datasets__*
---

# Datasets

Answer a question about the rows of a spreadsheet, CSV or Excel file by querying it. Never add
up, count or rank rows you read as text: a file you read is cut, and sums done by eye are wrong.

1. **`datasets__describe {file}`** first, once per file or sheet. `file` is `files://<id>`. Use
   the column names exactly as it answers them, in double quotes: `"Site Name"`.
2. **`datasets__query {tables, sql}`**: name each table you read (`{name, file, sheet?}`), and
   write one `SELECT` (DuckDB) over those names. Pass the same `sheet` and `headerRow` you
   described.

If the column names look like data or a title, pass the right `headerRow` (0 when the file has
none).

## Read the values right

**Every column is text.** Cast what you compute with, and look at the column's `examples` first:
they show each way its values are written.

- **Money:** cast to `decimal(18,2)`, never to a float. `1,234.50` needs its comma removed:
  `try_cast(replace("Amount", ',', '') as decimal(18,2))`.
- **`(50.00)` is minus 50, and `$` must go:**
  `try_cast(regexp_replace(regexp_replace("Amount", '[$,\s]', '', 'g'), '^\((.*)\)$', '-\1') as decimal(18,2))`.
- **In `1.234,50` the comma is the decimal point.** Decide which it is from the examples before
  you remove anything: `12,50` read the wrong way is 1250, with no error.
- **A workbook's number is the value it stores**, so a sum the sheet shows as `0.3` can read
  `0.30000000000000004`. Cast it (`decimal(18,2)` for money) before you show, compare or group
  by it.
- **Dates:** `try_strptime("Date", '%m/%d/%Y')` with a format `describe` answered. When it
  answers more than one, the values do not say whether the day or the month is first: look for
  other evidence, or ask.
- **A failed `try_cast` is null, and a sum skips it silently.** Count them beside the sum:
  `count(nullif(trim("Amount"), '')) - count(<the cast>) as unread`. When it is not 0, look at
  those values and fix the cast.

## Count each row once

- **Total, subtotal and heading rows are in the table.** `oddRows` shows them. Leave them out
  with a condition only real records meet (such as `"Date" is not null`), and check the list is
  what your condition removes.
- **Check a sum against the file's own total** when it has one. If they differ, find out why
  before you answer.
- **Sum each table before you join it**, in its own `with`. Joining first repeats rows. Use a
  `full join` when a name may be in one file only, and compare names with `lower(trim(…))`.
- **A heading above its rows** (a site's name, then its entries) is filled down in file order:
  `last_value("Site" ignore nulls) over (order by rowid)`. `rowid` is the row's place in the
  table, from 0, as `describe` gives it.

## Answer

- **Every number and claim in your prose comes from SQL.** Never add, subtract or count returned
  rows in your head — compute totals, subtotals and counts in the `SELECT`.
- **Row counts come from `count(*)` in the same `SELECT`.** `tables[].rows` is the whole input
  table before filtering, never the filtered row count. Say how many rows the answer rests on and
  what you left out or assumed.
- **Do not state unqueried side claims.** Never say "none", "zero", "no credits", name an
  earliest/latest occurrence, count blank or non-numeric cells from `describe`, or cite what a
  preview seemed to show unless a query returned that exact fact — omit unqueried commentary
  instead.
- `truncated: true` means there were more rows: aggregate or filter in the SQL, never by hand.
- Before you say why a figure is high or changed, query it. Do not explain from the total alone.

## Draw a chart

When the person asks to see, plot, graph or compare something, or a trend or a ranking reads
better drawn, call **`datasets__chart {tables, sql, mark, x, y}`** in place of the query. It
runs the same `SELECT`, shows the person the chart in the conversation, and answers you the
rows it drew.

- **The SQL does the work.** Group, cast and `order by` there: a row is one bar or point, drawn
  in the result's order, so order months by their date, never by their name.
- **`x` and `y` name columns of the result**, so name each with `as`: `sum(…) as spent`. Every
  `y` must be a number: a `y` left as text such as `$10.00` is refused, so cast it.
- **`mark`**: `bar` to compare categories, `line` for a trend over time, `point` to set one
  number against another.
- **More than one series**: list up to 4 columns in `y` (`["spent", "budget"]`), or pass one
  `y` and a `series` column to split it by that column's values, one row per `x` and value.
- **At most 200 rows are drawn**, and past about 30 bars nobody reads the labels: aggregate,
  or take the top rows.
- **Say the figures that matter in your answer**, and how many rows they rest on (from
  `count(*)` in the SQL, not `tables[].rows`). Do not list every row again, and do not draw the
  chart as text.
- In a scheduled run nobody sees a chart: use `datasets__query`.

## Errors

`query_failed` carries the engine's message: correct the SQL and try again. `query_refused`
means it was not one `SELECT` over your tables (a `PIVOT` needs its values listed: `IN (…)`).
`limit_exceeded` on a query means it did too much: filter first, or check a join for a missing
condition.
`sheet_not_found` names the sheets there are. `busy` means try again shortly.
`unsupported_type` means the file is not a CSV, TSV or XLSX. `invalid_input` from a chart says
which column or value it could not draw: name the column with `as`, or cast it.
