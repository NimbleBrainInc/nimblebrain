/**
 * Finding a sheet's header row and naming its columns (CONTRACT.md §3). Both `describe` and
 * `query` name columns through {@link columnNames}, so a name one answers is a name the other
 * accepts.
 */

import type { Cells } from "./grid.ts";

/**
 * A value written as a number: signs, parentheses, a currency sign, separators, a percent sign
 * or CR/DR around digits. The engine reads the same pattern (RE2), so it uses no lookaround.
 */
export const NUMBER_PATTERN =
  "^\\s*[-+]?\\s*\\(?\\s*[-+]?\\s*[$€£¥]?\\s*[-+]?\\s*(\\d[\\d.,' \\x{a0}]*|\\.\\d+)\\s*[$€£¥%]?\\s*\\)?\\s*-?\\s*([CcDd][Rr])?\\s*$";
const NUMBER = new RegExp(NUMBER_PATTERN.replace("\\x{a0}", "\\u00a0"));
const DATE =
  /^\s*(\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}|\d{1,2}[- ][A-Za-z]{3,9}[- ,]+\d{2,4}|[A-Za-z]{3,9} \d{1,2}, ?\d{4})([T ].*)?$/;

const YEAR = /^\s*(19|20)\d\d\s*$/;

type ValueKind = "number" | "date" | "year" | null;

function kindOfValue(cell: string | null | undefined): ValueKind {
  if (cell === null || cell === undefined) return null;
  if (YEAR.test(cell)) return "year";
  if (NUMBER.test(cell)) return "number";
  return DATE.test(cell) ? "date" : null;
}

const isFilled = (cell: string | null | undefined): cell is string =>
  cell !== null && cell !== undefined && cell.trim() !== "";
const filled = (cells: Cells) => cells.filter(isFilled).length;

/** How many of a sheet's first filled rows decide its header. */
export const HEADER_SAMPLE = 100;
/** How many rows below a row say what its columns hold. */
const BELOW = 20;

/**
 * The header row among a sheet's first rows, as its number in the file, or 0 for none.
 *
 * A record is a row holding a number above a column of numbers, or a date above one of dates (a
 * year or a date above amounts is a column's name). The header is the widest row above the first
 * record, since title lines and group headings are narrower, when it names at least half as many
 * columns as the widest row fills. A sheet with no record to tell by is all text: its header is
 * its first row that wide.
 */
export function findHeader(rows: ReadonlyArray<{ n: number; cells: Cells }>): number {
  const widest = Math.max(0, ...rows.map((r) => filled(r.cells)));
  if (widest === 0) return 0;
  const wide = (r: { cells: Cells }) => filled(r.cells) * 2 >= widest;
  const record = rows.findIndex(({ cells }, i) =>
    isRecord(cells, rows.slice(i + 1, i + 1 + BELOW)),
  );
  if (record < 0) return rows.find(wide)?.n ?? 0;
  const above = rows.slice(0, record).filter(wide);
  const most = Math.max(0, ...above.map((r) => filled(r.cells)));
  return above.find((r) => filled(r.cells) === most)?.n ?? 0;
}

function isRecord(cells: Cells, below: ReadonlyArray<{ cells: Cells }>): boolean {
  return cells.some((cell, c) => {
    const kind = kindOfValue(cell);
    return kind !== null && kind === kindBelow(below, c);
  });
}

/** The kind most of a column's filled cells in `rows` are, or null when no kind is. */
function kindBelow(rows: ReadonlyArray<{ cells: Cells }>, column: number): ValueKind {
  const kinds = rows
    .map((r) => r.cells[column])
    .filter(isFilled)
    .map(kindOfValue);
  if (kinds.length === 0) return null;
  for (const kind of ["number", "date", "year"] as const) {
    if (kinds.filter((k) => k === kind).length * 2 > kinds.length) return kind;
  }
  return null;
}

const MAX_NAME = 200;
/** The engine's name for a row's place: a column of that name would hide it. */
const RESERVED = "rowid";

/**
 * One name per column from a header row's cells (none when there is no header row): trimmed, its
 * line breaks and runs of spaces one space, `column_<n>` where blank, and `_2`, `_3`… after a
 * name already taken. The engine ignores a name's case, so two that differ only in case are one
 * name here.
 */
export function columnNames(header: Cells | null, width: number): string[] {
  const wanted = Array.from({ length: width }, (_, i) => {
    const text = (header?.[i] ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_NAME);
    return text === "" ? `column_${i + 1}` : text;
  });
  const own = new Set(wanted.map((n) => n.toLowerCase()));
  const taken = new Set([RESERVED]);
  return wanted.map((name) => {
    let unique = name;
    for (let k = 2; taken.has(unique.toLowerCase()); k++) {
      const next = `${name}_${k}`;
      // A later column may be named that in the file: it keeps its own name.
      if (!own.has(next.toLowerCase())) unique = next;
    }
    taken.add(unique.toLowerCase());
    return unique;
  });
}
