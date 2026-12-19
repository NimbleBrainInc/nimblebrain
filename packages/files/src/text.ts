/**
 * Extracted text and its cut, shared by the extractor (`extract.ts`) and the PDF extractor's
 * own process (`pdf-worker.ts`), which imports nothing else of the server.
 */

export interface Extracted {
  text: string;
  truncated: boolean;
}

export interface ExtractedPage {
  page: number;
  text: string;
  truncated: boolean;
  empty: boolean;
}

export interface ExtractedPages {
  totalPages: number;
  pages: ExtractedPage[];
  missingPages: number[];
}

/** `text` cut to at most `maxBytes` of UTF-8, at a character boundary. */
export function cutText(text: string, maxBytes: number): Extracted {
  if (Buffer.byteLength(text, "utf-8") <= maxBytes) return { text, truncated: false };
  const buf = Buffer.from(text, "utf-8");
  let end = maxBytes;
  // Step back over continuation bytes (10xxxxxx) to the start of a character.
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) end--;
  return { text: buf.subarray(0, end).toString("utf-8"), truncated: true };
}

/** A table's first rows, and how many rows its text holds. */
export interface TablePreview {
  /** The first whole rows within the bound, or the start of a first row longer than it. */
  text: string;
  /** The rows in `text`. */
  shown: number;
  /** The rows in the text the preview was cut from. */
  rows: number;
}

/** Where each row of a table's text ends: a line break outside a quoted cell, or the text's end. */
function rowEnds(text: string): number[] {
  const ends: number[] = [];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 34) quoted = !quoted;
    else if (c === 10 && !quoted) ends.push(i + 1);
  }
  if (text.length > (ends.at(-1) ?? 0)) ends.push(text.length);
  return ends;
}

/**
 * The first whole rows of a table's `text` that fit `maxBytes` of UTF-8, or null when all of it
 * fits. A first row longer than the bound is cut at a character boundary instead, so a preview
 * is never empty.
 */
export function tablePreview(text: string, maxBytes: number): TablePreview | null {
  if (Buffer.byteLength(text, "utf-8") <= maxBytes) return null;
  const ends = rowEnds(text);
  let shown = 0;
  let bytes = 0;
  for (const end of ends) {
    const next = bytes + Buffer.byteLength(text.slice(ends[shown - 1] ?? 0, end), "utf-8");
    if (next > maxBytes) break;
    bytes = next;
    shown++;
  }
  if (shown === 0) return { text: cutText(text, maxBytes).text, shown: 1, rows: ends.length };
  return { text: text.slice(0, ends[shown - 1]), shown, rows: ends.length };
}
