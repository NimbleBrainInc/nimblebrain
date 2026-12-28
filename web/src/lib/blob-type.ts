/** A type without its parameters, trimmed and lower-cased. */
export function bareMime(mimeType: string): string {
  return mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

/** The image types previewed inline: raster only, since an SVG is a document that runs script. */
export const RASTER_IMAGES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

export const PDF_MIME = "application/pdf";

/**
 * The type a resource's blob URL is minted with. A blob URL is same-origin with the shell, so
 * opening one typed `text/html` or `image/svg+xml` (a click through, a new tab) would run the
 * resource's script as the shell. Only a raster image (shown in an `<img>`) and a PDF (shown
 * in the browser's isolated viewer) keep their type; everything else is
 * `application/octet-stream`, which a browser downloads and never renders.
 */
export function blobType(mimeType: string): string {
  const bare = bareMime(mimeType);
  return RASTER_IMAGES.has(bare) || bare === PDF_MIME ? bare : "application/octet-stream";
}
