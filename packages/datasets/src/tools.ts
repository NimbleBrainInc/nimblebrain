/**
 * The contract's tools, each walled to its caller's workspace and owner.
 */

import { ToolCallError } from "../../server-sdk/src/index.ts";
import { buildChart } from "./chart.ts";
import type { Input, Output } from "./contract.ts";
import { kindOf } from "./grid.ts";
import type { Caller, Held, HeldFile } from "./held.ts";
import type { GridSheet, TableSource } from "./jobs.ts";
import type { Pool } from "./pool.ts";
import type { Transfers } from "./transfer.ts";

export interface Env {
  held: Held;
  transfers: Transfers;
  /** Reads files into grids. */
  loads: Pool;
  /** Runs queries and descriptions. */
  queries: Pool;
  /** The server's own clock: an upload URL's expiry and a file's last use (CONTRACT.md §2). */
  now: () => number;
  uploadTtlMs: number;
  maxFileBytes: number;
}

const DIALECT = "duckdb";
const URI_PREFIX = "files://";
/** The engine's name for a described table; a caller never sees it. */
const DESCRIBED = "data";

const unsupported = (filename: string) =>
  new ToolCallError("unsupported_type", `${filename} is not a CSV, TSV or XLSX file`);

// ── Public ───────────────────────────────────────────────────────────────

export async function describe(
  env: Env,
  caller: Caller,
  input: Input<"describe">,
  signal?: AbortSignal,
): Promise<Output<"describe">> {
  return reading(env, caller, [input.file], signal, async ([file], stop) => {
    if (!file) throw notLoaded(input.file);
    const sheets = await gridOf(env, file);
    const { sheet, source } = tableOf(file, sheets, { ...input, name: DESCRIBED });
    const profile =
      sheet.width === 0
        ? { rows: 0, columns: [], firstRows: [], lastRows: [], oddRows: [], oddRowCount: 0 }
        : await env.queries.run<"describe">({ op: "describe", table: source }, stop);
    return {
      file: input.file,
      sheet: sheet.name,
      sheets: sheets.flatMap(({ name, rows }) => (name === null ? [] : [{ name, rows }])),
      headerRow: source.headerRow,
      ...profile,
      dialect: DIALECT,
    };
  });
}

export async function query(
  env: Env,
  caller: Caller,
  input: Input<"query">,
  signal?: AbortSignal,
): Promise<Output<"query">> {
  const { tables, sql } = input;
  if (new Set(tables.map((t) => t.name)).size < tables.length) {
    throw new ToolCallError("invalid_input", "two tables have the same name");
  }
  const uris = tables.map((t) => t.file);
  return reading(env, caller, uris, signal, async (files, stop) => {
    const sources: TableSource[] = [];
    for (const [i, table] of tables.entries()) {
      const file = files[i];
      if (!file) throw notLoaded(table.file);
      sources.push(tableOf(file, await gridOf(env, file), table).source);
    }
    return env.queries.run<"query">({ op: "query", tables: sources, sql }, stop);
  });
}

/**
 * An answer whose text for a model is not its output written as JSON: the output is what a
 * host's view reads, the text what a model does.
 */
export class Worded<O> {
  constructor(
    readonly output: O,
    readonly text: string,
  ) {}
}

/**
 * A query's result drawn as a chart. The model reads the result as `query` answers it, with
 * what was drawn; the output holds the chart for the layout, and the rows once, inside it.
 */
export async function chart(
  env: Env,
  caller: Caller,
  input: Input<"chart">,
  signal?: AbortSignal,
): Promise<Worded<Output<"chart">>> {
  const { tables, sql, mark } = input;
  const result = await query(env, caller, { tables, sql }, signal);
  const { title, view } = buildChart(input, result);
  const { columns, rows, rowCount, truncated } = result;
  return new Worded(
    { title, columns, rowCount, truncated, tables: result.tables, view },
    JSON.stringify({
      chart: { mark, title },
      columns,
      rows,
      rowCount,
      truncated,
      tables: result.tables,
    }),
  );
}

const notLoaded = (uri: string) => new ToolCallError("not_loaded", `${uri} is not held here`);

/**
 * Run `read` over the caller's held files, kept while it runs. What it starts is stopped when
 * the call is cancelled or one of the files is dropped.
 */
async function reading<T>(
  env: Env,
  caller: Caller,
  uris: string[],
  signal: AbortSignal | undefined,
  read: (files: HeldFile[], stop: AbortSignal) => Promise<T>,
): Promise<T> {
  const files = uris.map((uri) => {
    const file = env.held.use(caller, uri.slice(URI_PREFIX.length));
    if (!file) throw notLoaded(uri);
    return file;
  });
  for (const file of files) file.readers++;
  const dropped = files.map((f) => f.dropped.signal);
  try {
    return await read(files, AbortSignal.any(signal ? [signal, ...dropped] : dropped));
  } catch (err) {
    const gone = files.findIndex((f) => f.dropped.signal.aborted);
    throw gone >= 0 ? notLoaded(uris[gone] ?? "") : err;
  } finally {
    for (const file of files) file.readers--;
  }
}

/**
 * The file's grid, made once however many calls ask. It is not stopped with the call that asked
 * first, since others may wait on it; a file that cannot be read is tried again next time.
 */
function gridOf(env: Env, file: HeldFile): Promise<GridSheet[]> {
  file.grid ??= (async () => {
    try {
      const { sheets } = await env.loads.run<"convert">(
        { op: "convert", path: file.bodyPath, kind: file.kind, out: file.gridPath },
        file.dropped.signal,
      );
      file.bytes += Bun.file(file.gridPath).size;
      env.held.makeRoom(file);
      return sheets;
    } catch (err) {
      file.grid = null;
      throw err;
    }
  })();
  return file.grid;
}

/** The sheet a call names and the table it reads from it. */
function tableOf(
  file: HeldFile,
  sheets: GridSheet[],
  asked: { name: string; sheet?: string; headerRow?: number },
): { sheet: GridSheet; source: TableSource } {
  const index = asked.sheet === undefined ? 0 : sheets.findIndex((s) => s.name === asked.sheet);
  const sheet = sheets[index];
  if (!sheet) {
    const names = sheets.flatMap((s) => (s.name === null ? [] : [JSON.stringify(s.name)]));
    throw new ToolCallError(
      "sheet_not_found",
      names.length === 0
        ? "the file has no sheets: leave sheet out"
        : `no sheet ${JSON.stringify(asked.sheet)}: the workbook has ${names.join(", ")}`,
    );
  }
  const headerRow = asked.headerRow ?? sheet.headerRow;
  if (headerRow > sheet.lastRow) {
    throw new ToolCallError(
      "invalid_input",
      `headerRow ${headerRow} is past the last row, ${sheet.lastRow}`,
    );
  }
  const { width } = sheet;
  return { sheet, source: { name: asked.name, path: file.gridPath, index, width, headerRow } };
}

// ── Private ──────────────────────────────────────────────────────────────

export function beginLoad(
  env: Env,
  caller: Caller,
  { file }: Input<"begin_load">,
): Output<"begin_load"> {
  const kind = kindOf(file.mimeType, file.filename);
  if (!kind) throw unsupported(file.filename);
  if (file.size > env.maxFileBytes) {
    throw new ToolCallError(
      "too_large",
      `${file.filename} is ${file.size} bytes: the most is ${env.maxFileBytes}`,
    );
  }
  if (env.held.use(caller, file.id)) return { held: true };
  const expiresAt = env.now() + env.uploadTtlMs;
  const load = env.held.openLoad({
    workspaceId: caller.workspaceId,
    ownerId: caller.ownerId,
    fileId: file.id,
    kind,
    size: file.size,
    expiresAt,
  });
  return {
    held: false,
    loadId: load.loadId,
    url: env.transfers.issue(load),
    method: "PUT",
    headers: {},
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

export function completeLoad(
  env: Env,
  caller: Caller,
  { loadId }: Input<"complete_load">,
): Output<"complete_load"> {
  const load = env.held.load(caller, loadId);
  if (!load) throw new ToolCallError("load_not_found", "no such open load");
  if (!env.held.complete(load)) {
    // A repeat after the file was dropped: there is no body left to hold.
    if (load.completed) throw new ToolCallError("load_not_found", "the load is over");
    throw new ToolCallError("load_incomplete", `no body of ${load.size} bytes is stored`);
  }
  return { held: true };
}

export function deleteWorkspace(env: Env, caller: Caller): Output<"delete_workspace"> {
  return { removed: { bodies: env.held.deleteWorkspace(caller.workspaceId) } };
}
