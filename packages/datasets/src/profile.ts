/**
 * What a table holds (`describe`, CONTRACT.md §4), computed over the same load a query runs over.
 */

import type { DuckDBConnection } from "@duckdb/node-api";
import { ident, JobError, literal, MAX_ANSWER_CHARS, open } from "./engine.ts";
import { NUMBER_PATTERN } from "./header.ts";
import type { EngineLimits, Profile, TableSource } from "./jobs.ts";

type Column = Profile["columns"][number];
type Row = Profile["firstRows"][number];

/** The share of a column's values that must read one way for it to look like that. */
const MOSTLY = 0.9;

/** The ways a date is written that are looked for, as strptime formats. */
const DATE_FORMATS = [
  "%Y-%m-%d",
  "%Y/%m/%d",
  "%m/%d/%Y",
  "%d/%m/%Y",
  "%m/%d/%y",
  "%d/%m/%y",
  "%m-%d-%Y",
  "%d-%m-%Y",
  "%d.%m.%Y",
  "%d.%m.%y",
  "%d-%b-%Y",
  "%d-%b-%y",
  "%d %b %Y",
  "%b %d, %Y",
  "%B %d, %Y",
  "%Y-%m-%d %H:%M:%S",
  "%Y-%m-%dT%H:%M:%S",
  "%m/%d/%Y %H:%M",
  "%d/%m/%Y %H:%M",
  "%m/%d/%Y %H:%M:%S",
  "%d/%m/%Y %H:%M:%S",
  "%m/%d/%Y %I:%M %p",
  "%m/%d/%Y %I:%M:%S %p",
];
/** A value worth trying as a date: it starts with digits or a month and holds a separator. */
const DATE_LIKE = "^\\s*(\\d{1,4}[-/. ]|[A-Za-z]{3,9} \\d)";

const MAX_EXAMPLES = 5;
const EDGE_ROWS = 5;
const MAX_ODD_ROWS = 20;
const MAX_CELL = 120;

/** How much of each sample an answer carries, tried in turn until it fits its bound. */
const SIZES = [
  { examples: MAX_EXAMPLES, edge: EDGE_ROWS, odd: MAX_ODD_ROWS, cell: MAX_CELL },
  { examples: 3, edge: 3, odd: 8, cell: 60 },
  { examples: 2, edge: 2, odd: 3, cell: 30 },
  { examples: 1, edge: 1, odd: 1, cell: 20 },
];

/**
 * The most characters a profile takes. The rest of the answer's bound is for what the server
 * adds: the file's URI, the sheet read and the workbook's sheets.
 */
const MAX_CHARS = MAX_ANSWER_CHARS - 16_000;

export async function describe(table: TableSource, limits: EngineLimits): Promise<Profile> {
  const { conn, made } = await open([table], limits);
  const { name, columns, rows } = made[0] ?? { name: table.name, columns: [], rows: 0 };
  const from = ident(name);
  const profile: Profile = {
    rows,
    columns: [],
    firstRows: await sample(conn, from, columns, `rowid < ${EDGE_ROWS}`),
    lastRows: await sample(
      conn,
      from,
      columns,
      `rowid >= ${Math.max(EDGE_ROWS, rows - EDGE_ROWS)}`,
    ),
    ...(await oddRows(conn, from, columns)),
  };
  // A column past the answer's bound would be left out of it, so it is not read.
  for (let chars = 0; profile.columns.length < columns.length && chars <= MAX_CHARS; ) {
    const column = await columnOf(conn, from, columns[profile.columns.length] ?? "");
    profile.columns.push(column);
    chars += JSON.stringify({ ...column, examples: [] }).length;
  }
  return fit(profile, columns.length);
}

async function sample(
  conn: DuckDBConnection,
  from: string,
  columns: string[],
  where: string,
): Promise<Row[]> {
  const select = ["rowid", ...columns.map(ident)].join(", ");
  const read = await conn.runAndReadAll(
    `select ${select} from ${from} where ${where} order by rowid`,
  );
  return read.getRows().map(([row, ...cells]) => ({
    row: Number(row),
    cells: cells.map((c) => (c === null || c === undefined ? null : String(c))),
  }));
}

async function columnOf(conn: DuckDBConnection, from: string, name: string): Promise<Column> {
  const c = ident(name);
  // Each different value once, with how many rows hold it: every figure below reads this.
  await conn.run(
    `create or replace temp table v as select ${c} as v, count(*) as n from ${from} where trim(coalesce(${c}, '')) <> '' group by 1`,
  );
  const formats = DATE_FORMATS.map(
    // The year bound refuses a two-digit year read as the year 26.
    (f, i) =>
      `coalesce(sum(n) filter (try_strptime(v, ${literal(f)}) >= timestamp '1000-01-01'), 0) as f${i}`,
  ).join(", ");
  const read = await conn.runAndReadAll(
    `with d as (select * from v where regexp_matches(v, ${literal(DATE_LIKE)}))
     select (select coalesce(sum(n), 0) from v), (select count(*) from v),
       (select coalesce(sum(n), 0) from v where regexp_matches(v, ${literal(NUMBER_PATTERN)})),
       t.* from (select ${formats} from d) t`,
  );
  const [filled = 0, distinct = 0, numbers = 0, ...reads] = (read.getRows()[0] ?? []).map(Number);
  const best = Math.max(0, ...reads);
  const column = { name, filled, distinct };
  if (filled === 0) return { ...column, looksLike: "empty", examples: [] };
  if (numbers >= filled * MOSTLY) {
    return { ...column, looksLike: "number", examples: await examples(conn, "written") };
  }
  if (best >= filled * MOSTLY) {
    const formatsRead = DATE_FORMATS.filter((_, i) => reads[i] === best);
    return {
      ...column,
      looksLike: "date",
      formats: formatsRead,
      examples: await examples(conn, "written"),
    };
  }
  return { ...column, looksLike: "text", examples: await examples(conn, "common") };
}

/**
 * A column's examples. `written` answers one value per way its values are written (digits alike,
 * letters alike), so a thousands separator, parentheses or a stray currency sign shows however
 * rare it is among many plain values.
 */
async function examples(conn: DuckDBConnection, by: "written" | "common"): Promise<string[]> {
  const shape = "regexp_replace(regexp_replace(v, '[0-9]+', '9', 'g'), '[A-Za-z]+', 'a', 'g')";
  const sql =
    by === "written"
      ? `select min(v) from v group by ${shape} order by sum(n) desc, 1 limit ${MAX_EXAMPLES}`
      : `select v from v order by n desc, v limit ${MAX_EXAMPLES}`;
  return (await conn.runAndReadAll(sql)).getRows().map(([v]) => String(v));
}

/** A cell that labels a total or a carried balance. */
const TOTAL_LABEL =
  "(?i)^\\s*((grand|sub|net|report)[- ]?)?totals?\\b|\\b(sub)?totals?\\s*:?\\s*$|\\bbalance (brought |carried )?forward\\b|\\b(beginning|opening|ending|closing) balance\\b";
/** A cell that is a total's label and nothing else. */
const BARE_TOTAL = "(?i)^\\s*((grand|sub)[- ]?)?totals?\\s*:?\\s*$";

/**
 * The rows that look like headings, subtotals or totals: a cell that is only a total's label; a
 * total's or balance's label in a row with cells missing; or a row filling a third or fewer of
 * the cells a usual one does. A guess from the row's look, so it is shown and never acted on.
 */
async function oddRows(
  conn: DuckDBConnection,
  from: string,
  columns: string[],
): Promise<Pick<Profile, "oddRows" | "oddRowCount">> {
  const cells = `[${columns.map((c) => `coalesce(${ident(c)}, '')`).join(", ")}]`;
  const any = (pattern: string) =>
    `len(list_filter(cells, lambda x: regexp_matches(x, ${literal(pattern)}))) > 0`;
  await conn.run(
    `create or replace temp table odd as
     with r as (select rowid as id, ${cells} as cells from ${from}),
       f as (select id, len(list_filter(cells, lambda x: trim(x) <> '')) as filled,
               ${any(BARE_TOTAL)} as bare, ${any(TOTAL_LABEL)} as labelled from r),
       m as (select median(filled) as usual from f)
     select id from f, m
     where bare or (labelled and filled < usual) or (usual >= 3 and filled * 3 <= usual)`,
  );
  const count = await conn.runAndReadAll("select count(*) from odd");
  return {
    oddRows: await sample(
      conn,
      from,
      columns,
      `rowid in (select id from odd order by id limit ${MAX_ODD_ROWS})`,
    ),
    oddRowCount: Number(count.getRows()[0]?.[0] ?? 0),
  };
}

/** The profile cut to the answer's bound: its samples first, then its last columns. */
function fit(profile: Profile, width: number): Profile {
  let cut = profile;
  for (const size of SIZES) {
    cut = shortened(profile, size);
    if (cut.columns.length === width && JSON.stringify(cut).length <= MAX_CHARS) return cut;
  }
  for (let keep = cut.columns.length; keep > 0; keep = Math.floor(keep * 0.8)) {
    const fewer = { ...firstColumns(cut, keep), columnsOmitted: width - keep };
    if (keep < width && JSON.stringify(fewer).length <= MAX_CHARS) return fewer;
  }
  throw new JobError("load_failed", "the table's first column is too long to describe");
}

function shortened(profile: Profile, size: (typeof SIZES)[number]): Profile {
  const clip = (text: string) =>
    text.length > size.cell ? `${text.slice(0, size.cell - 1)}…` : text;
  const row = ({ row, cells }: Row): Row => ({
    row,
    cells: cells.map((c) => (c === null ? null : clip(c))),
  });
  return {
    ...profile,
    columns: profile.columns.map((c) => ({
      ...c,
      examples: c.examples.slice(0, size.examples).map(clip),
    })),
    firstRows: profile.firstRows.slice(0, size.edge).map(row),
    lastRows: profile.lastRows.slice(-size.edge).map(row),
    oddRows: profile.oddRows.slice(0, size.odd).map(row),
  };
}

function firstColumns(profile: Profile, keep: number): Profile {
  const row = ({ row, cells }: Row): Row => ({ row, cells: cells.slice(0, keep) });
  return {
    ...profile,
    columns: profile.columns.slice(0, keep),
    firstRows: profile.firstRows.map(row),
    lastRows: profile.lastRows.map(row),
    oddRows: profile.oddRows.map(row),
  };
}
