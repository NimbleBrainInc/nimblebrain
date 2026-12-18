/** The files contract the kernel consumes (`contracts/files/CONTRACT.md`), by its permanent name. */
export const FILES_CONTRACT = "ai.nimblebrain.files";

/**
 * Where a host that starts the implementation passes its per-file limit, in
 * bytes, by the host's launch convention, so the intake and `begin_upload`
 * refuse at one size.
 */
export const MAX_FILE_BYTES_ENV = "NB_FILES_MAX_FILE_BYTES";

/**
 * Where a host that offers a tool that queries tables passes how much of a table's
 * text `read` answers: a larger table reads as its first rows, with advice to
 * query it.
 */
export const TABLE_PREVIEW_BYTES_ENV = "NB_FILES_TABLE_PREVIEW_BYTES";

/**
 * The environment the host adds to the files server it starts: its own per-file
 * limit, and the table preview bound when the host has one.
 */
export function filesServerEnv(
  maxFileSize: number,
  tablePreviewBytes?: number,
): Record<string, string> {
  return {
    [MAX_FILE_BYTES_ENV]: String(Math.floor(maxFileSize)),
    ...(tablePreviewBytes === undefined
      ? {}
      : { [TABLE_PREVIEW_BYTES_ENV]: String(Math.floor(tablePreviewBytes)) }),
  };
}
