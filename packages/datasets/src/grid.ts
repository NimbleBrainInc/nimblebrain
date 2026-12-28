/**
 * Reading a file into sheets of text cells (CONTRACT.md §3): CSV and TSV by this file's own
 * reader, XLSX by SheetJS. Nothing is converted, guessed at or dropped here. It runs only in the
 * worker process, which its parent kills past a limit, so a hostile file costs the child.
 */

import { readFileSync } from "node:fs";

/** A file this plugin cannot read as a table; the message is for the caller. */
export class UnreadableFile extends Error {}

export type Kind = "delimited" | "xlsx";

/** One row of a file, `null` where a cell is empty. */
export type Cells = Array<string | null>;

export interface Sheet {
  /** Null for a delimited file, which has no sheets. */
  name: string | null;
  /** Every row in the file's order, empty ones included, so a row's place is its number. */
  rows: () => Iterable<Cells>;
}

const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const DELIMITED_TYPES = new Set([
  "text/csv",
  "application/csv",
  "text/x-csv",
  "text/comma-separated-values",
  "text/tab-separated-values",
]);
/**
 * Types that say nothing of what the file is, so its name decides. Windows names a `.csv`
 * `application/vnd.ms-excel` when Excel is installed.
 */
const GENERIC_TYPES = new Set([
  "application/octet-stream",
  "text/plain",
  "application/vnd.ms-excel",
]);

/** How a file is read, from its type and then its name, or null for one that is no table. */
export function kindOf(mimeType: string, filename: string): Kind | null {
  const type = (mimeType.split(";")[0] ?? "").trim().toLowerCase();
  if (type === XLSX_TYPE) return "xlsx";
  if (DELIMITED_TYPES.has(type)) return "delimited";
  if (!GENERIC_TYPES.has(type)) return null;
  const name = filename.toLowerCase();
  if (name.endsWith(".xlsx")) return "xlsx";
  return /\.(csv|tsv|tab)$/.test(name) ? "delimited" : null;
}

export async function readSheets(path: string, kind: Kind): Promise<Sheet[]> {
  const body = readFileSync(path);
  if (body.length === 0) throw new UnreadableFile("the file is empty");
  return kind === "xlsx" ? readWorkbook(body) : [readDelimited(body)];
}

// ── Delimited text ───────────────────────────────────────────────────────

/**
 * A text file's characters: by its byte order mark, else UTF-8, else Windows-1252, which is what
 * a spreadsheet program on Windows writes when a file is not UTF-8.
 */
export function decode(body: Uint8Array): string {
  if (body[0] === 0xff && body[1] === 0xfe) return new TextDecoder("utf-16le").decode(body);
  if (body[0] === 0xfe && body[1] === 0xff) return new TextDecoder("utf-16be").decode(body);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    return new TextDecoder("windows-1252").decode(body);
  }
}

function readDelimited(body: Uint8Array): Sheet {
  const text = decode(body);
  if (text.includes("\0")) throw new UnreadableFile("the file is not text");
  const delimiter = delimiterOf(text);
  return { name: null, rows: () => parseDelimited(text, delimiter) };
}

const DELIMITERS = [",", "\t", ";", "|"];
/** How much of a file is read to tell its delimiter. */
const SAMPLE_CHARS = 256 * 1024;
const SAMPLE_ROWS = 200;

/**
 * The delimiter that splits the most of a sample's rows into one same number of cells; of two
 * that tie, the one that makes more cells. A first line `sep=;` states it.
 */
export function delimiterOf(text: string): string {
  const stated = /^sep=(.)\r?\n/i.exec(text)?.[1];
  if (stated) return stated;
  const sample = text.slice(0, SAMPLE_CHARS);
  let best = { delimiter: ",", share: 0, width: 1 };
  for (const delimiter of DELIMITERS) {
    const { share, width } = regularity(sample, delimiter);
    if (width < 2) continue;
    if (share > best.share || (share === best.share && width > best.width)) {
      best = { delimiter, share, width };
    }
  }
  return best.delimiter;
}

/** The commonest row width `delimiter` gives a sample, and the share of rows that have it. */
function regularity(sample: string, delimiter: string): { share: number; width: number } {
  const counts = new Map<number, number>();
  let rows = 0;
  try {
    for (const row of parseDelimited(sample, delimiter)) {
      if (row.length === 1 && row[0] === null) continue;
      counts.set(row.length, (counts.get(row.length) ?? 0) + 1);
      if (++rows === SAMPLE_ROWS) break;
    }
  } catch {
    // The sample ends inside a quoted cell: the rows before it decide.
  }
  let width = 1;
  let most = 0;
  for (const [w, n] of counts) {
    if (n > most || (n === most && w > width)) [width, most] = [w, n];
  }
  return { share: rows === 0 ? 0 : most / rows, width };
}

/**
 * The rows of delimited text (RFC 4180, read leniently): a quote opens a quoted cell only at the
 * cell's start, `""` inside one is a quote, and text after its closing quote is kept. Rows end at
 * CRLF, LF or CR. A quoted cell that never closes would swallow the rest of the file unseen, so
 * it is refused.
 */
export function* parseDelimited(text: string, delimiter: string): Generator<Cells> {
  const delim = delimiter.charCodeAt(0);
  let at = 0;
  for (let row = 1; at < text.length; row++) {
    const cells: Cells = [];
    for (;;) {
      const { cell, next } = readCell(text, at, delim, row);
      cells.push(cell === "" ? null : cell);
      at = next + 1;
      if (text.charCodeAt(next) !== delim) break;
    }
    // CRLF is one row's end.
    if (text.charCodeAt(at - 1) === CR && text.charCodeAt(at) === LF) at++;
    yield cells;
  }
}

/** The cell starting at `at`, and where the delimiter or row end after it is. */
function readCell(
  text: string,
  at: number,
  delim: number,
  row: number,
): { cell: string; next: number } {
  const opened = text.charCodeAt(at) === QUOTE ? quotedCell(text, at, row) : { cell: "", next: at };
  let next = opened.next;
  while (next < text.length && !endsCell(text.charCodeAt(next), delim)) next++;
  return { cell: opened.cell + text.slice(opened.next, next), next };
}

const QUOTE = 0x22;
const LF = 0x0a;
const CR = 0x0d;
const endsCell = (c: number, delim: number) => c === delim || c === LF || c === CR;

/** The quoted cell opening at `open`, and where the text after its closing quote begins. */
function quotedCell(text: string, open: number, row: number): { cell: string; next: number } {
  let cell = "";
  let from = open + 1;
  for (;;) {
    const close = text.indexOf('"', from);
    if (close < 0) throw new UnreadableFile(`a quote opened in row ${row} is never closed`);
    cell += text.slice(from, close);
    if (text.charCodeAt(close + 1) !== QUOTE) return { cell, next: close + 1 };
    cell += '"';
    from = close + 2;
  }
}

// ── Workbooks ────────────────────────────────────────────────────────────

/** The parts of a SheetJS cell this file reads. */
interface WorkbookCell {
  /** n: number, s: text, b: boolean, e: error, z: empty. */
  t: string;
  v?: unknown;
  /** The displayed text. */
  w?: string;
  /** The number format. */
  z?: string | number;
}

type Formats = typeof import("@e965/xlsx")["SSF"];

async function readWorkbook(body: Buffer): Promise<Sheet[]> {
  // A zip starts "PK": SheetJS would read other bytes as some older format, or as text.
  if (body[0] !== 0x50 || body[1] !== 0x4b)
    throw new UnreadableFile("the file is no XLSX workbook");
  const { read, SSF } = await import("@e965/xlsx");
  let workbook: ReturnType<typeof read>;
  try {
    workbook = read(body, { type: "buffer", dense: true, cellNF: true, cellHTML: false });
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new UnreadableFile(`the workbook could not be read: ${why}`);
  }
  const date1904 = workbook.Workbook?.WBProps?.date1904 === true;
  return workbook.SheetNames.flatMap((name) => {
    const sheet = workbook.Sheets[name] as { "!data"?: WorkbookCell[][]; "!type"?: string };
    if (!sheet || sheet["!type"] === "chart") return [];
    const data = sheet["!data"] ?? [];
    const rows = function* (): Generator<Cells> {
      for (let r = 0; r < data.length; r++) {
        const cells: Cells = [];
        const row = data[r] ?? [];
        for (let c = 0; c < row.length; c++) cells.push(cellText(row[c], SSF, date1904));
        yield cells;
      }
    };
    return [{ name, rows }];
  });
}

/**
 * A cell as text: a number as the value the workbook stores, never the rounding it displays; a
 * date or time in ISO form; a number whose format only pads it with zeros (an account or a
 * postal code) as displayed, since the zeros are part of it.
 */
export function cellText(
  cell: WorkbookCell | undefined,
  ssf: Formats,
  date1904 = false,
): string | null {
  if (!cell || cell.v === undefined || cell.v === null) return null;
  if (cell.t === "n" && typeof cell.v === "number") {
    return numberText(cell.v, cell.z, ssf, date1904);
  }
  if (cell.t === "b") return cell.v ? "TRUE" : "FALSE";
  if (cell.t === "e") return cell.w ?? "#ERROR";
  return String(cell.v) || null;
}

function numberText(
  value: number,
  format: WorkbookCell["z"],
  ssf: Formats,
  date1904: boolean,
): string {
  if (typeof format !== "string") return plainNumber(value);
  if (/^0{2,}$/.test(format)) return ssf.format(format, value);
  const date = ssf.is_date(format) ? dateText(value, ssf, date1904) : null;
  return date ?? plainNumber(value);
}

/**
 * The stored number in the fewest digits that read back as it, so none it holds is lost: a
 * 16-digit id stays whole, and a sum the sheet shows as 0.3 reads 0.30000000000000004. Always
 * plain digits: a very large or very small number is written out, never with an exponent,
 * which a cast to a decimal reads but a comparison of text does not.
 */
function plainNumber(value: number): string {
  const text = String(value);
  const exponent = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (!exponent) return text;
  const [, sign = "", lead = "", rest = "", power = "0"] = exponent;
  const digits = lead + rest;
  const places = Number(power);
  return places < 0
    ? `${sign}0.${"0".repeat(-places - 1)}${digits}`
    : `${sign}${digits}${"0".repeat(Math.max(0, places - rest.length))}`;
}

function dateText(value: number, ssf: Formats, date1904: boolean): string | null {
  const d = ssf.parse_date_code(value, { date1904 });
  if (!d) return null;
  const two = (n: number) => String(n).padStart(2, "0");
  const date = `${String(d.y).padStart(4, "0")}-${two(d.m)}-${two(d.d)}`;
  const time = `${two(d.H)}:${two(d.M)}:${two(Math.floor(d.S))}`;
  if (value >= 0 && value < 1) return time;
  return Number.isInteger(value) ? date : `${date} ${time}`;
}
