/**
 * What the host itself decides about a file's type: whether its type is on the
 * host's own allowlist, which the intake checks before it opens any upload and
 * the download door serves a type as itself by, and whether a body is text,
 * which the doors that answer `resources/read` use to send `text` or `blob`.
 *
 * The allowlist is host configuration (`files.allowedTypes`). The files
 * contract leaves type policy to each side (`contracts/files/CONTRACT.md` §5):
 * every other type rule (the type a file records, its kind, which types the
 * implementation accepts, which hold extractable text) is the implementation's.
 */

/** A type with its parameters (`;charset=…`) stripped, surrounding space trimmed, case-folded. */
export function bareType(mimeType: string): string {
  return mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

/** The host's allowlist when the operator names none, as bare types. */
export const DEFAULT_ALLOWED_TYPES: readonly string[] = [
  "text/plain",
  "text/csv",
  "text/tab-separated-values",
  "text/markdown",
  "text/html",
  "text/xml",
  "text/yaml",
  "application/json",
  "application/xml",
  "application/yaml",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/svg+xml",
  "application/zip",
  "application/gzip",
  "font/ttf",
  "font/otf",
  "font/woff",
  "font/woff2",
  "application/octet-stream",
];

/** Whether `mimeType`'s bare type is on `allowed` (compared as {@link bareType} on both sides). */
export function isAllowedType(mimeType: string, allowed: readonly string[]): boolean {
  const bare = bareType(mimeType);
  return allowed.some((type) => bareType(type) === bare);
}

/** The type the host sends for a body whose sender named none. */
export const GENERIC_BINARY = "application/octet-stream";

/**
 * A legacy Excel workbook's type, and the one a browser on Windows gives a `.csv` when Excel is
 * installed: there the type is the one registered for the extension, by the program that opens it.
 */
export const LEGACY_EXCEL_TYPE = "application/vnd.ms-excel";

const TEXT_MIMES = new Set([
  "text/plain",
  "text/csv",
  "text/markdown",
  "text/html",
  "text/xml",
  "text/yaml",
  "application/json",
  "application/xml",
  "application/yaml",
]);

/**
 * Whether a body of this type is delivered as `text` in MCP resource contents
 * (`false`: as a base64 `blob`). Every `text/*` type, plus the structured types
 * under `application/*` whose bytes are UTF-8 by their specification.
 */
export function isTextMime(mimeType: string): boolean {
  const bare = bareType(mimeType);
  return bare.startsWith("text/") || TEXT_MIMES.has(bare);
}

/** Raster images a model takes as input. SVG is read as text instead. */
export const REHYDRATABLE_IMAGE_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

/** The types whose text is a table, one row a line: a CSV, a TSV, a workbook's sheet. */
const TABLE_TYPES: ReadonlySet<string> = new Set([
  "text/csv",
  "text/tab-separated-values",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]);

/** Whether a file of this type reads as a table. */
export function isTableType(mimeType: string): boolean {
  return TABLE_TYPES.has(bareType(mimeType));
}

/** Every image type the host knows. */
export const IMAGE_TYPES: ReadonlySet<string> = new Set([
  ...REHYDRATABLE_IMAGE_TYPES,
  "image/svg+xml",
]);

export const PDF_TYPE = "application/pdf";
