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
