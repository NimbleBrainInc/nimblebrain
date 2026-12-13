/**
 * The PDF extractor's own process (CONTRACT.md §8): `extract.ts` starts one per PDF it
 * reads, watches its memory and time, and kills it past either, so no PDF can exhaust the
 * server. It reads the body from the path it is given, extracts, writes one JSON answer to
 * stdout and exits.
 *
 *   bun pdf-worker.ts '{"path":"<body>","mode":"text","bound":1048576}'
 *   bun pdf-worker.ts '{"path":"<body>","mode":"pages","pages":[1,3],"maxBytes":4096}'
 *
 * The answer is `{ ok: true, result }` or `{ ok: false }`; a parse that throws is
 * `{ ok: false }`, never a partial result. Nothing here is the contract: it is how this
 * plugin bounds a parser it does not control.
 */

import { Console } from "node:console";
import { readFileSync } from "node:fs";
import { cutText, type Extracted, type ExtractedPage, type ExtractedPages } from "./text.ts";

/**
 * A PDF stops at the page where its text passes the bound. These cap the pages read when the
 * pages hold little or no text, and the time spent: pdf.js's cost per page grows with the
 * document's page count, so a page count alone does not bound the time. The parent's hard
 * kill bounds a page that never yields.
 */
const PDF_MAX_PAGES = 2_000;
const PDF_TIME_BUDGET_MS = 5_000;

export type WorkerRequest =
  | { path: string; mode: "text"; bound: number }
  | { path: string; mode: "pages"; pages: number[]; maxBytes: number };

export type WorkerAnswer =
  | { ok: true; result: Extracted }
  | { ok: true; result: ExtractedPages }
  | { ok: false };

interface PdfTextItem {
  str?: string;
  hasEOL?: boolean;
}

interface PdfDocumentProxy {
  numPages: number;
  getPage(pageNumber: number): Promise<{
    getTextContent(): Promise<{ items: PdfTextItem[] }>;
    cleanup?: () => unknown;
  }>;
}

async function open(path: string): Promise<PdfDocumentProxy> {
  const { getDocumentProxy } = await import("unpdf");
  return (await getDocumentProxy(new Uint8Array(readFileSync(path)))) as PdfDocumentProxy;
}

async function pageText(pdf: PdfDocumentProxy, pageNumber: number): Promise<string> {
  const page = await pdf.getPage(pageNumber);
  const content = await page.getTextContent();
  page.cleanup?.();
  return content.items
    .filter((item) => item.str != null)
    .map((item) => `${item.str}${item.hasEOL ? "\n" : ""}`)
    .join("");
}

/**
 * Pages in order, stopping once the text passes the bound, so the work is bounded by the text
 * kept rather than the page count. A PDF that reaches its page or time budget first is
 * truncated there.
 */
async function wholeText(path: string, bound: number): Promise<Extracted> {
  const pdf = await open(path);
  const totalPages = pdf.numPages;
  const lastPage = Math.min(totalPages, PDF_MAX_PAGES);
  const deadline = performance.now() + PDF_TIME_BUDGET_MS;
  const parts: string[] = [];
  let bytes = 0;
  let read = 0;
  while (read < lastPage && bytes <= bound && performance.now() < deadline) {
    read++;
    const text = await pageText(pdf, read);
    const part = totalPages > 1 ? `${read > 1 ? "\n\n" : ""}--- Page ${read} ---\n${text}` : text;
    parts.push(part);
    bytes += Buffer.byteLength(part, "utf-8");
  }
  const result = cutText(parts.join(""), bound);
  return read < totalPages ? { text: result.text, truncated: true } : result;
}

async function somePages(path: string, pages: number[], maxBytes: number): Promise<ExtractedPages> {
  const pdf = await open(path);
  const out: ExtractedPage[] = [];
  const missingPages: number[] = [];
  let left = maxBytes;
  for (const page of pages) {
    if (page < 1 || page > pdf.numPages) {
      missingPages.push(page);
      continue;
    }
    const raw = await pageText(pdf, page);
    const cut = cutText(raw, left);
    left -= Buffer.byteLength(cut.text, "utf-8");
    out.push({ page, text: cut.text, truncated: cut.truncated, empty: raw.trim() === "" });
  }
  return { totalPages: pdf.numPages, pages: out, missingPages };
}

export async function work(request: WorkerRequest): Promise<WorkerAnswer> {
  try {
    if (request.mode === "text")
      return { ok: true, result: await wholeText(request.path, request.bound) };
    return {
      ok: true,
      result: await somePages(request.path, request.pages, request.maxBytes),
    };
  } catch (err) {
    process.stderr.write(
      `nb-files: extracting a PDF failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return { ok: false };
  }
}

if (import.meta.main) {
  // stdout is the answer alone: whatever the parser prints goes to stderr.
  const toStderr = new Console({ stdout: process.stderr, stderr: process.stderr });
  for (const method of ["log", "info", "warn", "error", "debug", "trace"] as const) {
    console[method] = toStderr[method].bind(toStderr);
  }
  const answer = await work(JSON.parse(process.argv[2] ?? "{}") as WorkerRequest);
  process.stdout.write(JSON.stringify(answer));
  process.exit(0);
}
