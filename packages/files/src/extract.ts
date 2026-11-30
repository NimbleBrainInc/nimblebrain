/**
 * Text extraction (CONTRACT.md §8): plain text as it stands, PDF by page, DOCX as Markdown,
 * XLSX's first sheet as CSV. Anything else has no text.
 *
 * Extraction is bounded by the text kept, not by the input. A DOCX or XLSX whose extraction
 * would pass its budget is refused before it is parsed (`null`, the same as an unreadable
 * body), never parsed in full and then cut: the parsers inflate and hold the whole document,
 * so the output bound alone bounds neither memory nor time. Each budget was measured against
 * its parser's amplification (peak memory per byte of XML).
 *
 * A PDF's work cannot be told from its bytes (a compressed stream says nothing of what it
 * inflates to), so a PDF is parsed in a process of its own (`pdf-worker.ts`): this one
 * watches its resident memory and its time, and kills it past either, so a hostile PDF costs
 * the child, never this server. A refused, killed or failed extraction is a body with no text.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { inflateRaw } from "node:zlib";
import { bareType, DOCX, isPlainText, PDF, XLSX as XLSX_MIME } from "./mime.ts";
import type { WorkerAnswer, WorkerRequest } from "./pdf-worker.ts";
import { cutText, type Extracted, type ExtractedPages } from "./text.ts";

export { cutText, type Extracted, type ExtractedPage, type ExtractedPages } from "./text.ts";

/** The most UTF-8 bytes of text one extraction keeps (the contract's 1 MiB, CONTRACT.md §7). */
export const TEXT_BOUND = 1024 * 1024;

/**
 * The text an OOXML parse budget is sized for. A DOCX or XLSX is held to the work its parser
 * does for this much text, whatever the caller then keeps of it.
 */
const OOXML_WORK_BASIS = 204_800;
/** XML every package carries whatever its length (styles, theme, settings, relationships). */
const OOXML_BASE_XML_BYTES = 256 * 1024;
/** DOCX: mammoth holds about 185 bytes per byte of document XML at peak. */
const DOCX_XML_BUDGET = OOXML_BASE_XML_BYTES + 16 * OOXML_WORK_BASIS;
/** XLSX: SheetJS holds about 11 bytes per byte of sheet XML at peak. */
const XLSX_XML_BUDGET = OOXML_BASE_XML_BYTES + 128 * OOXML_WORK_BASIS;
/**
 * Every entry of a DOCX/XLSX, media included, may be inflated: mammoth inlines each
 * referenced image as a base64 data URI. Real media is already compressed, so its declared
 * size is close to its stored size, which the upload limit bounds.
 */
const OOXML_MAX_INFLATED_BYTES = 64 * 1024 * 1024;
const OOXML_MAX_ENTRIES = 10_000;

/** The bounds of one PDF extraction's process. */
export interface PdfLimits {
  /** The resident memory past which the process is killed, in bytes. */
  memoryBytes: number;
  /** The time past which it is killed, in ms; its own page loop stops sooner (5 s). */
  timeoutMs: number;
}

/**
 * A real PDF of the largest size an upload takes reads within these; one that needs more is
 * hostile or broken, and has no text.
 */
export const DEFAULT_PDF_LIMITS: PdfLimits = { memoryBytes: 512 * 1024 * 1024, timeoutMs: 15_000 };
/** How often the process's memory is read. */
const WATCH_MS = 25;
/** The most a PDF process may write: 1 MiB of text, JSON-escaped, with room. */
const MAX_WORKER_OUTPUT = 8 * 1024 * 1024;
const WORKER = fileURLToPath(new URL("./pdf-worker.ts", import.meta.url));

// The OOXML parsers are imported on first use, not at load: together they are most of the
// server's start time, and a server that extracts nothing (every boot, every test) never
// needs them.
const loadMammoth = async () => (await import("mammoth")).default;
const loadXlsx = () => import("@e965/xlsx");

function logFailure(what: string, err: unknown): void {
  const detail = err instanceof Error ? err.message : String(err);
  process.stderr.write(`nb-files: ${what} failed: ${detail}\n`);
}

/**
 * One extraction runs at a time per process, so peak memory does not multiply with
 * concurrent reads. Each extraction is bounded, so the wait behind one is bounded too.
 * Plain text skips the queue.
 */
let queue: Promise<unknown> = Promise.resolve();

function oneAtATime<T>(run: () => Promise<T>): Promise<T> {
  const result = queue.then(run);
  queue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/**
 * The resident memory of process `pid`, in bytes, or null once it is gone. Linux reads
 * `/proc`; elsewhere `ps` answers it.
 */
async function residentBytes(pid: number): Promise<number | null> {
  if (process.platform === "linux") {
    try {
      const status = readFileSync(`/proc/${pid}/status`, "utf-8");
      const kb = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status)?.[1];
      return kb === undefined ? null : Number(kb) * 1024;
    } catch {
      return null;
    }
  }
  const ps = Bun.spawn(["ps", "-o", "rss=", "-p", String(pid)], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const text = (await new Response(ps.stdout).text()).trim();
  await ps.exited;
  return text === "" ? null : Number(text) * 1024;
}

/**
 * Run one PDF extraction in its own process, killed (SIGKILL) once its resident memory
 * passes `limits.memoryBytes` or it runs past `limits.timeoutMs`. Null for a killed, failed
 * or unreadable extraction.
 */
export async function runPdfWorker(
  request: WorkerRequest,
  limits: PdfLimits = DEFAULT_PDF_LIMITS,
): Promise<WorkerAnswer> {
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", "--smol", WORKER, JSON.stringify(request)],
    {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
      // JSC sizes its heap to the RAM it is told it has, so it collects before the watch kills.
      env: { PATH: process.env.PATH ?? "", BUN_JSC_forceRAMSize: String(limits.memoryBytes) },
    },
  );
  let killed: string | null = null;
  const kill = (why: string) => {
    if (killed) return;
    killed = why;
    child.kill("SIGKILL");
  };
  const timer = setTimeout(() => kill(`ran past ${limits.timeoutMs} ms`), limits.timeoutMs);
  let done = false;
  const watch = (async () => {
    while (!done) {
      const rss = await residentBytes(child.pid);
      if (rss !== null && rss > limits.memoryBytes) kill(`held ${rss} bytes`);
      await Bun.sleep(WATCH_MS);
    }
  })();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for await (const chunk of child.stdout) {
      length += chunk.length;
      if (length > MAX_WORKER_OUTPUT) {
        kill("wrote past its output bound");
        break;
      }
      chunks.push(chunk);
    }
    await child.exited;
  } finally {
    done = true;
    clearTimeout(timer);
    await watch;
  }
  if (killed) {
    process.stderr.write(`nb-files: a PDF extraction was stopped: it ${killed}\n`);
    return { ok: false };
  }
  if (child.exitCode !== 0) return { ok: false };
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf-8")) as WorkerAnswer;
  } catch {
    return { ok: false };
  }
}

/**
 * The text of the body at `path`, up to {@link TEXT_BOUND}, or null: a type with no text, a
 * body refused by a budget, one stopped past its limits, or one that failed to parse.
 */
export async function extractText(path: string, mimeType: string): Promise<Extracted | null> {
  const bare = bareType(mimeType);
  if (isPlainText(bare)) return cutText(readFileSync(path, "utf-8"), TEXT_BOUND);
  let extractor: (() => Promise<Extracted | null>) | null = null;
  if (bare === PDF) extractor = () => extractPdf(path);
  else if (bare === DOCX) extractor = () => extractDocx(readFileSync(path));
  else if (bare === XLSX_MIME) extractor = () => extractXlsx(readFileSync(path));
  if (!extractor) return null;
  const run = extractor;
  return oneAtATime(async () => {
    try {
      return await run();
    } catch (err) {
      logFailure(`extracting ${bare}`, err);
      return null;
    }
  });
}

async function extractPdf(path: string): Promise<Extracted | null> {
  const answer = await runPdfWorker({ path, mode: "text", bound: TEXT_BOUND });
  return answer.ok ? (answer.result as Extracted) : null;
}

/**
 * The text of 1-based `pages` of the PDF at `path`, together at most `maxBytes`, or null when
 * the document cannot be read within its limits. A page past the end is listed in
 * `missingPages`.
 */
export async function extractPdfPages(
  path: string,
  pages: number[],
  maxBytes: number,
): Promise<ExtractedPages | null> {
  return oneAtATime(async () => {
    const answer = await runPdfWorker({ path, mode: "pages", pages, maxBytes });
    return answer.ok ? (answer.result as ExtractedPages) : null;
  });
}

async function extractDocx(data: Buffer): Promise<Extracted | null> {
  if (await refuseOversized("DOCX", data, DOCX_XML_BUDGET)) return null;
  // mammoth exports `convertToMarkdown` beside `convertToHtml`, with the same signature, but
  // its type declarations name only the latter.
  const mammoth = await loadMammoth();
  const { convertToMarkdown } = mammoth as typeof mammoth & {
    convertToMarkdown: typeof mammoth.convertToHtml;
  };
  const result = await convertToMarkdown({ buffer: data });
  return cutText(result.value, TEXT_BOUND);
}

/**
 * The first sheet as CSV, each cell rendered through the number format the workbook
 * stores, so what comes out is what a spreadsheet shows.
 *
 * SECURITY: `@e965/xlsx` is SheetJS republished under another name, and advisories are
 * keyed to the name, so a clean `bun audit` says nothing about it. Its version is pinned
 * exact; watch SheetJS releases and bump it deliberately.
 */
async function extractXlsx(data: Buffer): Promise<Extracted | null> {
  if (data.length < 4 || data[0] !== 0x50 || data[1] !== 0x4b) return null;
  if (await refuseOversized("XLSX", data, XLSX_XML_BUDGET)) return null;
  const XLSX = await loadXlsx();
  const workbook = XLSX.read(data, { type: "buffer", dense: true });
  const first = workbook.SheetNames[0];
  const sheet = first ? workbook.Sheets[first] : undefined;
  if (!sheet) return null;
  return cutText(XLSX.utils.sheet_to_csv(sheet), TEXT_BOUND);
}

async function refuseOversized(kind: string, data: Buffer, xmlBudget: number): Promise<boolean> {
  if (await ooxmlWithinBudget(data, xmlBudget)) return false;
  process.stderr.write(
    `nb-files: a ${kind} of ${data.length} bytes is not extracted: it passes the extraction budget\n`,
  );
  return true;
}

const inflateRawAsync = promisify(inflateRaw);

/**
 * True when a zip's central directory declares no more than `xmlBudget` uncompressed bytes
 * of XML parts and `OOXML_MAX_INFLATED_BYTES` in all, across at most `OOXML_MAX_ENTRIES`
 * entries, and every entry inflates to no more than its declared size.
 *
 * The declared sums are checked first, from the directory alone, so an archive that
 * declares too much costs nothing. The parsers do not stop at a declared size, so each entry
 * is then inflated once here with its declared size as the output limit. The directory must
 * fill the space between its offset and the end record, and the end record must end the
 * file, so every parser reads the same entries this one counted. A local size above the
 * directory's is refused too. ZIP64, multi-disk, malformed directories, and compression
 * methods other than stored and deflate are refused.
 */
async function ooxmlWithinBudget(data: Buffer, xmlBudget: number): Promise<boolean> {
  const directory = findCentralDirectory(data);
  if (!directory) return false;
  const entries = centralEntries(data, directory);
  if (!entries) return false;
  let xml = 0;
  let total = 0;
  for (const entry of entries) {
    if (entry.xml) xml += entry.uncompressed;
    total += entry.uncompressed;
  }
  if (xml > xmlBudget || total > OOXML_MAX_INFLATED_BYTES) return false;
  for (const entry of entries) {
    if (!(await inflatesWithinDeclared(data, entry))) return false;
  }
  return true;
}

interface CentralDirectory {
  offset: number;
  end: number;
  entries: number;
}

interface CentralEntry {
  method: number;
  compressed: number;
  uncompressed: number;
  localOffset: number;
  xml: boolean;
}

const EOCD_SIZE = 22;
const CENTRAL_HEADER_SIZE = 46;
const LOCAL_HEADER_SIZE = 30;

function findCentralDirectory(data: Buffer): CentralDirectory | null {
  if (data.length < EOCD_SIZE) return null;
  const searchFloor = Math.max(0, data.length - EOCD_SIZE - 0xffff);
  let eocd = -1;
  for (let i = data.length - EOCD_SIZE; i >= searchFloor; i--) {
    if (data.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  // A ZIP64 locator sits right before the end record.
  if (eocd >= 20 && data.readUInt32LE(eocd - 20) === 0x07064b50) return null;
  if (eocd + EOCD_SIZE + data.readUInt16LE(eocd + 20) !== data.length) return null;
  const multiDisk = data.readUInt16LE(eocd + 4) !== 0 || data.readUInt16LE(eocd + 6) !== 0;
  const entries = data.readUInt16LE(eocd + 10);
  const size = data.readUInt32LE(eocd + 12);
  const offset = data.readUInt32LE(eocd + 16);
  if (multiDisk || entries !== data.readUInt16LE(eocd + 8) || entries > OOXML_MAX_ENTRIES) {
    return null;
  }
  if (offset + size !== eocd) return null;
  return { offset, end: eocd, entries };
}

function centralEntries(data: Buffer, directory: CentralDirectory): CentralEntry[] | null {
  const entries: CentralEntry[] = [];
  let p = directory.offset;
  for (let i = 0; i < directory.entries; i++) {
    if (p + CENTRAL_HEADER_SIZE > directory.end || data.readUInt32LE(p) !== 0x02014b50) {
      return null;
    }
    const compressed = data.readUInt32LE(p + 20);
    const uncompressed = data.readUInt32LE(p + 24);
    if (compressed === 0xffffffff || uncompressed === 0xffffffff) return null;
    const nameStart = p + CENTRAL_HEADER_SIZE;
    const nameEnd = nameStart + data.readUInt16LE(p + 28);
    const extraEnd = nameEnd + data.readUInt16LE(p + 30);
    const next = extraEnd + data.readUInt16LE(p + 32);
    if (next > directory.end || hasZip64Extra(data, nameEnd, extraEnd)) return null;
    const name = data.toString("latin1", nameStart, nameEnd).toLowerCase();
    entries.push({
      method: data.readUInt16LE(p + 10),
      compressed,
      uncompressed,
      localOffset: data.readUInt32LE(p + 42),
      xml: name.endsWith(".xml") || name.endsWith(".rels") || name.endsWith(".vml"),
    });
    p = next;
  }
  return p === directory.end ? entries : null;
}

async function inflatesWithinDeclared(data: Buffer, entry: CentralEntry): Promise<boolean> {
  const local = entry.localOffset;
  if (local + LOCAL_HEADER_SIZE > data.length || data.readUInt32LE(local) !== 0x04034b50) {
    return false;
  }
  if (data.readUInt16LE(local + 8) !== entry.method) return false;
  if (data.readUInt32LE(local + 22) > entry.uncompressed) return false;
  const extra = local + LOCAL_HEADER_SIZE + data.readUInt16LE(local + 26);
  const start = extra + data.readUInt16LE(local + 28);
  if (start > data.length || hasZip64Extra(data, extra, start)) return false;
  if (entry.method === 0) {
    return (
      entry.compressed <= entry.uncompressed && data.readUInt32LE(local + 18) <= entry.uncompressed
    );
  }
  if (entry.method !== 8) return false;
  try {
    const out = await inflateRawAsync(data.subarray(start), {
      maxOutputLength: Math.max(1, entry.uncompressed),
    });
    return out.length <= entry.uncompressed;
  } catch {
    return false;
  }
}

function hasZip64Extra(data: Buffer, start: number, end: number): boolean {
  for (let p = start; p + 4 <= end; p += 4 + data.readUInt16LE(p + 2)) {
    if (data.readUInt16LE(p) === 0x0001) return true;
  }
  return false;
}
