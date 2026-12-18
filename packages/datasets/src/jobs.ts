/**
 * What the server asks of its worker process (`worker.ts`) and what it answers: one job on
 * stdin, one answer on stdout. Nothing here is the contract.
 */

import type { Output } from "./contract.ts";
import type { Kind } from "./grid.ts";

/** One sheet of a converted file: a table `s<index>` of the grid database. */
export interface GridSheet {
  name: string | null;
  /** Its columns, `c1` to `c<width>`, beside `n`, the row's number in the file. */
  width: number;
  /** The header row found for it, 0 for none. */
  headerRow: number;
  /** Its filled rows below that header. */
  rows: number;
  /** The number of its last filled row, 0 when it has none. */
  lastRow: number;
}

/** A converted file: the grid database and the sheets it holds. */
export interface Grid {
  path: string;
  sheets: GridSheet[];
}

/** One table a job reads. */
export interface TableSource {
  name: string;
  path: string;
  /** The sheet's place in the grid. */
  index: number;
  width: number;
  headerRow: number;
}

export interface EngineLimits {
  /** The engine's own memory bound, in bytes. */
  engineMemoryBytes: number;
  threads: number;
}

export type Job = { limits: EngineLimits } & (
  | { op: "convert"; path: string; kind: Kind; out: string }
  | { op: "describe"; table: TableSource }
  | { op: "query"; tables: TableSource[]; sql: string }
);

/** What `describe` computes from the table itself; the server adds what it knows of the file. */
export type Profile = Pick<
  Output<"describe">,
  "rows" | "columns" | "columnsOmitted" | "firstRows" | "lastRows" | "oddRows" | "oddRowCount"
>;

export interface Results {
  convert: { sheets: GridSheet[] };
  describe: Profile;
  query: Output<"query">;
}

/** A failure the caller is told of, by its public code. */
export interface Failure {
  ok: false;
  code: "load_failed" | "query_refused" | "query_failed" | "limit_exceeded" | "invalid_input";
  error: string;
}

export type Answer<Op extends Job["op"]> = { ok: true; result: Results[Op] } | Failure;
