/**
 * The query engine, DuckDB in memory, as the worker process uses it: a converted file's grid in,
 * the caller's tables and its one SELECT over them out (CONTRACT.md §4).
 */

import { rmSync } from "node:fs";
import {
  BIGINT,
  type DuckDBConnection,
  DuckDBDataChunk,
  DuckDBInstance,
  type DuckDBValue,
  StatementType,
  VARCHAR,
} from "@duckdb/node-api";
import { type Cells, type Kind, readSheets, UnreadableFile } from "./grid.ts";
import { columnNames, findHeader, HEADER_SAMPLE } from "./header.ts";
import type { EngineLimits, Failure, GridSheet, Results, TableSource } from "./jobs.ts";

/** A job's failure, to be answered under its public code. */
export class JobError extends Error {
  constructor(
    readonly code: Failure["code"],
    message: string,
  ) {
    super(message);
  }
}

/** The most columns a table may have; a sheet wider than this is no table a person made. */
const MAX_COLUMNS = 2_000;
const MAX_SHEETS = 200;
/** The most characters a workbook's sheet names take together: an answer lists them all. */
const MAX_SHEET_NAMES = 8_000;
const CHUNK_ROWS = 2_048;

/** The most rows a query answers, and the most characters any answer holds (CONTRACT.md §4). */
export const MAX_ROWS = 200;
export const MAX_ANSWER_CHARS = 40_000;

/** A SQL identifier, quoted. */
export const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;
/** A SQL string, quoted. */
export const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;

/**
 * The engine's settings. No extension loads or installs, nothing spills to disk, and no
 * directory of the machine's is named, since a query can read the settings.
 */
function settings(limits: EngineLimits): Record<string, string> {
  return {
    memory_limit: `${Math.floor(limits.engineMemoryBytes / 1_000_000)}MB`,
    threads: String(limits.threads),
    autoinstall_known_extensions: "false",
    autoload_known_extensions: "false",
    temp_directory: "",
    secret_directory: "",
    extension_directory: "",
  };
}

// ── Converting a file ────────────────────────────────────────────────────

/**
 * Read the file at `path` into a grid database at `out`: per sheet a table of text columns and
 * each filled row's number in the file. A row with no value in it is left out. Later jobs read
 * the grid, so a file is parsed once however often it is queried.
 */
export async function convert(
  path: string,
  kind: Kind,
  out: string,
  limits: EngineLimits,
): Promise<Results["convert"]> {
  try {
    const sheets = await readSheets(path, kind);
    if (sheets.length > MAX_SHEETS) {
      throw new UnreadableFile(`the workbook has more than ${MAX_SHEETS} sheets`);
    }
    if (JSON.stringify(sheets.map((s) => s.name)).length > MAX_SHEET_NAMES) {
      throw new UnreadableFile("the workbook's sheet names are too long");
    }
    // A conversion stopped partway leaves its file behind.
    rmSync(out, { force: true });
    rmSync(`${out}.wal`, { force: true });
    const db = await DuckDBInstance.create(out, settings(limits));
    const conn = await db.connect();
    const made: GridSheet[] = [];
    for (const [index, sheet] of sheets.entries()) {
      made.push({ name: sheet.name, ...(await writeSheet(conn, `s${index}`, sheet.rows)) });
    }
    conn.closeSync();
    db.closeSync();
    return { sheets: made };
  } catch (err) {
    if (err instanceof UnreadableFile) throw new JobError("load_failed", err.message);
    throw err;
  }
}

const isFilled = (cells: Cells) => cells.some((c) => c !== null && c.trim() !== "");

/** The filled rows of a sheet, each with its number in the file. */
function* filledRows(rows: Iterable<Cells>): Generator<{ n: number; cells: Cells }> {
  let n = 0;
  for (const cells of rows) {
    n++;
    if (isFilled(cells)) yield { n, cells };
  }
}

/** Write one sheet as `table`, reading it twice: its width and header, then its rows. */
async function writeSheet(
  conn: DuckDBConnection,
  table: string,
  rows: () => Iterable<Cells>,
): Promise<Omit<GridSheet, "name">> {
  let width = 0;
  let lastRow = 0;
  const first: Array<{ n: number; cells: Cells }> = [];
  for (const row of filledRows(rows())) {
    lastRow = row.n;
    if (first.length < HEADER_SAMPLE) first.push(row);
    width = Math.max(width, lastFilled(row.cells) + 1);
  }
  if (width > MAX_COLUMNS) throw new UnreadableFile(`a table has more than ${MAX_COLUMNS} columns`);
  const headerRow = findHeader(first);
  if (width === 0) return { width, headerRow, rows: 0, lastRow };
  const below = await writeRows(conn, table, width, headerRow, filledRows(rows()));
  return { width, headerRow, rows: below, lastRow };
}

/** Write the rows and answer how many are below the header. */
async function writeRows(
  conn: DuckDBConnection,
  table: string,
  width: number,
  headerRow: number,
  rows: Iterable<{ n: number; cells: Cells }>,
): Promise<number> {
  const names = Array.from({ length: width }, (_, c) => `c${c + 1}`);
  await conn.run(`create table ${table}(n bigint, ${names.map((c) => `${c} varchar`).join(", ")})`);
  const types = [BIGINT, ...names.map(() => VARCHAR)];
  const appender = await conn.createAppender(table);
  let batch: DuckDBValue[][] = types.map(() => []);
  let size = 0;
  const flush = () => {
    if (size === 0) return;
    const chunk = DuckDBDataChunk.create(types, size);
    chunk.setColumns(batch);
    appender.appendDataChunk(chunk);
    batch = types.map(() => []);
    size = 0;
  };
  let below = 0;
  for (const { n, cells } of rows) {
    if (n > headerRow) below++;
    batch[0]?.push(BigInt(n));
    for (let c = 0; c < width; c++) batch[c + 1]?.push(cells[c] ?? null);
    if (++size === CHUNK_ROWS) flush();
  }
  flush();
  appender.closeSync();
  return below;
}

function lastFilled(cells: Cells): number {
  for (let c = cells.length - 1; c >= 0; c--) if (cells[c] !== null) return c;
  return -1;
}

// ── Tables ───────────────────────────────────────────────────────────────

/** A table a job made, with its columns' names and its rows. */
export interface MadeTable {
  name: string;
  columns: string[];
  rows: number;
}

/**
 * An engine holding exactly `tables`, each copied out of its grid and the grid let go, then shut:
 * no file, network, extension or setting is in reach of what runs on it.
 */
export async function open(
  tables: TableSource[],
  limits: EngineLimits,
): Promise<{ conn: DuckDBConnection; made: MadeTable[] }> {
  const db = await DuckDBInstance.create(":memory:", settings(limits));
  const conn = await db.connect();
  const made: MadeTable[] = [];
  for (const table of tables) made.push(await copyTable(conn, table));
  await conn.run("set enable_external_access = false");
  await conn.run("set lock_configuration = true");
  return { conn, made };
}

async function copyTable(conn: DuckDBConnection, table: TableSource): Promise<MadeTable> {
  const { name, path, index, width, headerRow } = table;
  if (width === 0)
    throw new JobError("load_failed", `${ident(name)} has no rows: its sheet is empty`);
  await conn.run(`attach ${literal(path)} as grid (read_only)`);
  const cells = Array.from({ length: width }, (_, c) => `c${c + 1}`);
  const header = await conn.runAndReadAll(
    `select ${cells.join(", ")} from grid.s${index} where n = ${headerRow}`,
  );
  const columns = columnNames((header.getRows()[0] as Cells | undefined) ?? null, width);
  const select = cells.map((c, i) => `${c} as ${ident(columns[i] ?? c)}`).join(", ");
  // Rows keep the grid's order, which is the file's, so rowid counts them from 0.
  await conn.run(
    `create table ${ident(name)} as select ${select} from grid.s${index} where n > ${headerRow}`,
  );
  await conn.run("detach grid");
  const count = await conn.runAndReadAll(`select count(*) from ${ident(name)}`);
  return { name, columns, rows: Number(count.getRows()[0]?.[0] ?? 0) };
}

// ── The caller's statement ───────────────────────────────────────────────

/** Run the caller's one SELECT over `tables` and answer its rows, bounded. */
export async function query(
  tables: TableSource[],
  sql: string,
  limits: EngineLimits,
): Promise<Results["query"]> {
  const { conn, made } = await open(tables, limits);
  const statement = await prepareSelect(conn, sql);
  try {
    const result = await statement.stream();
    const answer: Results["query"] = {
      columns: result.columnNames(),
      rows: [],
      rowCount: 0,
      truncated: false,
      tables: made.map(({ name, rows }) => ({ name, rows })),
    };
    let chars = charsBeforeRows(answer);
    for (;;) {
      const chunk = await result.fetchChunk();
      if (!chunk || chunk.rowCount === 0) return answer;
      for (const values of chunk.getRows()) {
        const row = values.map(asText);
        chars += JSON.stringify(row).length + 1;
        if (answer.rows.length === MAX_ROWS || chars > MAX_ANSWER_CHARS) {
          if (answer.rows.length === 0) throw new JobError("query_failed", TOO_WIDE);
          answer.truncated = true;
          return answer;
        }
        answer.rows.push(row);
        answer.rowCount++;
      }
    }
  } catch (err) {
    throw jobError(err);
  }
}

/** The characters an answer takes before any row. Names alone over the bound are refused. */
function charsBeforeRows(answer: Results["query"]): number {
  // Room for rowCount's digits and the longer spelling of truncated.
  const chars = JSON.stringify(answer).length + 8;
  if (chars > MAX_ANSWER_CHARS) throw new JobError("query_failed", TOO_MANY_NAMES);
  return chars;
}

const TOO_WIDE =
  "one row of the result is longer than an answer may be: select fewer columns, or shorten the long ones";
const TOO_MANY_NAMES =
  "the result's column names alone are longer than an answer may be: select fewer columns";

const asText = (value: DuckDBValue) => (value === null ? null : String(value));

const NOT_ONE_SELECT = "the SQL must be exactly one SELECT statement";

/**
 * The caller's SQL prepared, once the engine's own parser says it is one SELECT. Its parser
 * decides, never a match on the text, and it decides before anything is bound: a COPY of a file
 * it may not read is refused as a COPY.
 */
async function prepareSelect(conn: DuckDBConnection, sql: string) {
  // The engine serializes SELECTs alone, and answers "not implemented" for any other statement.
  const read = await conn.runAndReadAll("select json_serialize_sql($1::varchar)", [sql]);
  const parsed = JSON.parse(String(read.getRows()[0]?.[0])) as {
    error_type?: string;
    statements?: unknown[];
  };
  const one = parsed.statements === undefined || parsed.statements.length === 1;
  if (!one || parsed.error_type === "not implemented") {
    throw new JobError("query_refused", NOT_ONE_SELECT);
  }
  try {
    const prepared = await conn.prepare(sql);
    if (prepared.statementType === StatementType.SELECT) return prepared;
  } catch (err) {
    throw jobError(err);
  }
  throw new JobError("query_refused", NOT_ONE_SELECT);
}

/** The engine's failure under its public code. Its message is the caller's to correct by. */
export function jobError(err: unknown): JobError {
  if (err instanceof JobError) return err;
  const message = err instanceof Error ? err.message : String(err);
  if (/^Out of Memory Error/.test(message)) {
    return new JobError(
      "limit_exceeded",
      "stopped at the memory limit: filter first, join on a key, or select less",
    );
  }
  if (/^Permission Error/.test(message)) {
    return new JobError("query_refused", "a query reads only the tables the call names");
  }
  return new JobError("query_failed", message);
}
