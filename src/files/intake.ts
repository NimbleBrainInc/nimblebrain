/**
 * The one intake every door takes files in through (`contracts/files/CONTRACT.md`
 * §10.2): a chat turn's attachments, an upload at the REST door, and the app
 * bridge's uploads, which reach the same REST door.
 *
 * - Every check the host can make runs before any upload opens: the count,
 *   each body's size, the total, and the host's own type allowlist.
 * - Each body is `begin_upload` as `host` walled to the workspace and the
 *   uploader (with the turn's conversation in the context), its exact size
 *   streamed to the upload URL, then `complete_upload`. When the plugin ended
 *   the upload before it completed (`upload_not_found`: a restart), the body is
 *   begun once more, from its spool.
 * - The REST door takes each file in, or refuses it, on its own
 *   ({@link takeInFile}). A chat turn is all or none ({@link takeInTurn}).
 */

import { log } from "../observability/log.ts";
import { ContractToolError } from "../plugins/contract-answers.ts";
import type { FilesHost, OpenUpload, OwnerScope } from "./host.ts";
import { humanSize } from "./human-size.ts";
import {
  bareType,
  GENERIC_BINARY,
  IMAGE_TYPES,
  isAllowedType,
  isTableType,
  LEGACY_EXCEL_TYPE,
  PDF_TYPE,
} from "./mime.ts";
import type { ContentPart, FileRecord, FileReference } from "./types.ts";
import { fileIdToUri } from "./uri.ts";

/** A body a door received, measured, ready to stream. */
export interface IntakeBody {
  filename: string;
  /** The type the sender named; empty when it named none. */
  mimeType: string;
  size: number;
  /** A fresh stream of exactly `size` bytes. */
  open(): ReadableStream<Uint8Array>;
}

export interface IntakeLimits {
  maxFiles: number;
  maxFileSize: number;
  maxTotalSize: number;
}

/**
 * The type the intake records a body under: as sent, or `application/octet-stream` when none
 * was. A `.csv` sent as a legacy Excel workbook is `text/csv`: that type says which program
 * opens the file on the sender's machine, and the name says what it is.
 */
export function intakeType(file: Pick<IntakeBody, "filename" | "mimeType">): string {
  const sent = file.mimeType.trim();
  if (sent === "") return GENERIC_BINARY;
  if (bareType(sent) === LEGACY_EXCEL_TYPE && /\.csv$/i.test(file.filename)) return "text/csv";
  return sent;
}

/** What one body is checked against before any upload opens: host configuration. */
export interface FileChecks {
  maxFileSize: number;
  allowedTypes: readonly string[];
}

/** Why one body is refused before any upload opens, or null. */
export function fileRefusal(file: IntakeBody, checks: FileChecks): string | null {
  if (file.size > checks.maxFileSize) {
    return `File "${file.filename}" (${humanSize(file.size)}) exceeds per-file limit of ${humanSize(checks.maxFileSize)}`;
  }
  if (!isAllowedType(intakeType(file), checks.allowedTypes)) {
    return `File "${file.filename}" has disallowed type: ${intakeType(file)}`;
  }
  return null;
}

/** The refusals of a request as a whole: its count and its total. */
export function requestRefusals(files: readonly IntakeBody[], limits: IntakeLimits): string[] {
  if (files.length > limits.maxFiles) {
    return [`Too many files: ${files.length} exceeds the limit of ${limits.maxFiles}`];
  }
  const total = files.reduce((sum, f) => sum + f.size, 0);
  if (total > limits.maxTotalSize) {
    return [
      `Total file size ${humanSize(total)} exceeds the limit of ${humanSize(limits.maxTotalSize)}`,
    ];
  }
  return [];
}

/** What the uploader adds to a file at a door that takes metadata. */
export interface IntakeMeta {
  source: "chat" | "app" | "manual";
  tags?: string[];
  description?: string;
}

/**
 * An intake that failed past its checks. Its message is safe to show.
 * `unavailable` when the plugin did not refuse the file but was not reached
 * (not running, restarting, a transfer cut off): the same file may be sent again.
 */
export class IntakeError extends Error {
  constructor(
    message: string,
    readonly unavailable = false,
  ) {
    super(message);
    this.name = "IntakeError";
  }
}

async function begin(host: FilesHost, scope: OwnerScope, file: IntakeBody, meta: IntakeMeta) {
  return host.beginUpload(scope, {
    filename: file.filename,
    mimeType: intakeType(file),
    size: file.size,
    source: meta.source,
    ...(meta.tags && meta.tags.length > 0 ? { tags: meta.tags } : {}),
    ...(meta.description ? { description: meta.description } : {}),
  });
}

/**
 * Why an intake step failed, for the uploader: the plugin's code, never a URL.
 * A failure without one is the plugin not reached, not a refusal.
 */
function failure(file: IntakeBody, err: unknown): IntakeError {
  const code = (err as { code?: unknown })?.code;
  const refused = err instanceof ContractToolError;
  const why =
    code === "too_large"
      ? "is larger than the files plugin accepts"
      : code === "type_not_allowed"
        ? "has a type the files plugin does not accept"
        : code === "quota_exceeded"
          ? "does not fit in your files: delete some to make room"
          : refused
            ? "could not be stored"
            : "could not be stored now; try again";
  log.warn("[files] intake failed", {
    filename: file.filename,
    code: typeof code === "string" ? code : "transfer",
    error: err instanceof Error ? err.name : "unknown",
  });
  return new IntakeError(`File "${file.filename}" ${why}`, !refused);
}

/** Whether a step failed because the plugin ended the upload (CONTRACT.md §6). */
function uploadEnded(err: unknown): boolean {
  return err instanceof ContractToolError && err.code === "upload_not_found";
}

/** Begin a body's upload and stream it to the upload URL. */
async function beginAndSend(
  host: FilesHost,
  scope: OwnerScope,
  file: IntakeBody,
  meta: IntakeMeta,
): Promise<OpenUpload> {
  const upload = await begin(host, scope, file, meta);
  await host.transfer.upload(upload.url, {
    headers: upload.headers,
    size: file.size,
    body: file.open(),
  });
  return upload;
}

/**
 * Complete `upload`. When the plugin ended it (`upload_not_found`), the body is
 * begun, sent and completed once more (CONTRACT.md §10.2); a second failure is
 * the body's.
 */
async function complete(
  host: FilesHost,
  scope: OwnerScope,
  file: IntakeBody,
  meta: IntakeMeta,
  upload: OpenUpload,
): Promise<FileRecord> {
  try {
    return (await host.completeUpload(scope, upload.uploadId)).file;
  } catch (err) {
    if (!uploadEnded(err)) throw err;
    log.info("[files] the plugin ended an upload; beginning it once more", {
      filename: file.filename,
    });
    const again = await beginAndSend(host, scope, file, meta);
    return (await host.completeUpload(scope, again.uploadId)).file;
  }
}

/** Take one file in: begin, stream, complete. */
export async function takeInFile(
  host: FilesHost,
  scope: OwnerScope,
  file: IntakeBody,
  meta: IntakeMeta,
): Promise<FileRecord> {
  try {
    return await complete(host, scope, file, meta, await beginAndSend(host, scope, file, meta));
  } catch (err) {
    throw failure(file, err);
  }
}

/**
 * Take a chat turn's files in, all or none: every upload opened, then every
 * body streamed, then every upload completed. If any step fails, each file
 * already completed is deleted (`delete` as `host`, walled to the uploader),
 * and the error is thrown; the uploads never completed expire.
 */
export async function takeInTurn(
  host: FilesHost,
  scope: OwnerScope,
  files: readonly IntakeBody[],
): Promise<FileRecord[]> {
  const meta: IntakeMeta = { source: "chat" };
  const uploads: Array<Awaited<ReturnType<typeof begin>>> = [];
  for (const file of files) {
    try {
      uploads.push(await begin(host, scope, file, meta));
    } catch (err) {
      throw failure(file, err);
    }
  }
  for (const [i, file] of files.entries()) {
    const upload = uploads[i];
    if (!upload) continue;
    try {
      await host.transfer.upload(upload.url, {
        headers: upload.headers,
        size: file.size,
        body: file.open(),
      });
    } catch (err) {
      throw failure(file, err);
    }
  }
  const completed: FileRecord[] = [];
  try {
    for (const [i, upload] of uploads.entries()) {
      completed.push(await complete(host, scope, files[i] as IntakeBody, meta, upload));
    }
  } catch (err) {
    for (const file of completed) {
      await host.delete(scope, file.id).catch((e: unknown) => {
        log.warn("[files] could not delete a turn's file after a failed intake", {
          fileId: file.id,
          error: e instanceof Error ? e.message : String(e),
        });
      });
    }
    throw failure(files[completed.length] ?? (files[0] as IntakeBody), err);
  }
  return completed;
}

/** Appended to an attachment's text when `read` stopped at its bound. */
export const TRUNCATED_NOTE = "\n[Text truncated: call files__read for the rest.]";

/**
 * Appended to a table's text when it is shown as a preview. It names what
 * answers a question about the rows, never a tool or a plugin, and gives no row
 * count, because `read` answers the host none.
 */
export function tablePreviewNote(fileId: string): string {
  return (
    "\n[Preview: the first rows of a larger table. The rest is not shown, so a total or a count " +
    "taken from this text is wrong. To total, filter, group or compare the rows, search your " +
    `tools for one that queries datasets and give it ${fileIdToUri(fileId)}.]`
  );
}

/**
 * The model's view of a turn's attachments (§10.3): an image or a PDF travels
 * as a `resource_link` to its URI; any other file's text comes from the
 * plugin's `read` as `host`, walled to the uploader, bounded by `maxBytes`. A
 * file with no text is named, with a hint to read it.
 *
 * With `tablePreviewBytes`, which the host passes while a tool that queries
 * tables is bound, a table is read for no more than that, and one that does not
 * fit is followed by {@link tablePreviewNote} in place of the pointer back at
 * `files__read`, which would answer the same preview.
 */
export async function attachmentParts(
  host: FilesHost,
  scope: OwnerScope,
  records: readonly FileRecord[],
  maxBytes: number,
  tablePreviewBytes?: number,
): Promise<{ contentParts: ContentPart[]; fileRefs: FileReference[] }> {
  const contentParts: ContentPart[] = [];
  const fileRefs: FileReference[] = [];
  for (const file of records) {
    const bare = bareType(file.mimeType);
    const linked = IMAGE_TYPES.has(bare) || bare === PDF_TYPE;
    const text = linked ? null : await attachedText(host, scope, file, maxBytes, tablePreviewBytes);
    contentParts.push(
      text
        ? { type: "text", text: text.text }
        : {
            type: "resource_link",
            uri: fileIdToUri(file.id),
            mimeType: file.mimeType,
            name: file.filename,
          },
    );
    fileRefs.push({
      id: file.id,
      filename: file.filename,
      mimeType: file.mimeType,
      size: file.size,
      extracted: text?.extracted ?? false,
    });
  }
  return { contentParts, fileRefs };
}

/** One attachment's text as the model reads it, and whether the file had any. */
async function attachedText(
  host: FilesHost,
  scope: OwnerScope,
  file: FileRecord,
  maxBytes: number,
  tablePreviewBytes: number | undefined,
): Promise<{ text: string; extracted: boolean }> {
  const preview = tablePreviewBytes !== undefined && isTableType(file.mimeType);
  const bound = preview ? Math.min(maxBytes, tablePreviewBytes) : maxBytes;
  const read = await host.read(scope, file.id, bound).catch(() => null);
  const label = `${file.filename} (${file.id}, ${humanSize(file.size)})`;
  if (!read || typeof read.extractedText !== "string") {
    return {
      text: `--- Attached: ${label} — binary file, use files__read to access ---`,
      extracted: false,
    };
  }
  const cut = preview ? tablePreviewNote(file.id) : TRUNCATED_NOTE;
  return {
    text: `--- Attached: ${label} ---\n${read.extractedText}${read.truncated ? cut : ""}`,
    extracted: true,
  };
}
