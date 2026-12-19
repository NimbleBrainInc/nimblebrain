/**
 * The public tools: what people and agents call, each walled to the caller's workspace and
 * owner (CONTRACT.md §2, §5, §8). Every handler answers its output's payload, or throws a
 * `ToolCallError` from `contract.ts`.
 */

import { fileNotFound, type Input, invalidInput, publicError } from "./contract.ts";
import { cutText, extractPdfPages, extractText, TEXT_BOUND } from "./extract.ts";
import {
  createFolder,
  deleteFolder,
  ensureFolderPath,
  moveFiles,
  pathSegments,
  updateFolder,
} from "./folders.ts";
import { bareType, hasText, isAllowed, isTable, PDF, recordedType } from "./mime.ts";
import { fileRecord, type ListInput, listFiles, type SearchInput, searchFiles } from "./query.ts";
import { type FileRow, mintId, type Store, type WorkspaceState } from "./store.ts";
import { type Extracted, tablePreview } from "./text.ts";

/** Who a call is for, and when, from its host context. */
export interface Caller {
  workspaceId: string;
  ownerId: string;
  conversationId: string | null;
  runId: string | null;
  /** The context's `now`, as an ISO instant: every instant the call records (CONTRACT.md §7). */
  now: string;
}

export interface Env {
  store: Store;
  /** The transfer clock, epoch ms: URL expiry and the completion window, never a record's time. */
  now: () => number;
  /** The bytes one owner's files may hold in a workspace, or null for no bound. */
  ownerQuotaBytes?: number | null;
  /**
   * The most of a table's text `read` answers, or null to read a table like any text. A host
   * sets it when it offers a tool that queries tables: a larger table then reads as its first
   * rows, with advice to query it.
   */
  tablePreviewBytes?: number | null;
}

/** The most tags one file carries (CONTRACT.md §4). */
const MAX_TAGS = 50;

/** The bytes the owner's files hold in the workspace. */
export function ownerBytes(state: WorkspaceState, ownerId: string): number {
  let total = 0;
  for (const f of Object.values(state.files)) if (f.ownerId === ownerId) total += f.size;
  return total;
}

/**
 * Whether `adding` more bytes fit the owner's quota (CONTRACT.md §5). The quota is this
 * plugin's configuration; past it, the caller answers `quota_exceeded`.
 */
export function quotaRoom(env: Env, state: WorkspaceState, ownerId: string, adding: number) {
  const quota = env.ownerQuotaBytes ?? null;
  if (quota === null) return { fits: true, quota, used: 0 };
  const used = ownerBytes(state, ownerId);
  return { fits: used + adding <= quota, quota, used };
}

/** The most bytes `create` stores, decoded (CONTRACT.md §7). */
export const MAX_CREATE_BYTES = 4 * 1024 * 1024;
/** The most pages one `read` extracts. */
const MAX_READ_PAGES = 10;

/** The standard base64 alphabet with padding: not base64url. */
const BASE64_BODY = /^[A-Za-z0-9+/]*={0,2}$/;
/** The only whitespace a base64 body may hold: the line breaks a wrapping encoder emits. */
const BASE64_LINE_BREAKS = /[\r\n]+/g;

/**
 * Decode `create`'s body under its encoding. `Buffer.from(s, "base64")` silently drops every
 * character outside the alphabet, so an unencoded body would decode to garbage; it is
 * refused instead, and so are unpadded and base64url bodies, so that padding and alphabet
 * tell base64 from prose. Spaces are not stripped: stripping them turns prose into a
 * candidate.
 */
function decodeBody(body: string, encoding: "base64" | "text"): Buffer {
  if (encoding === "text") return Buffer.from(body, "utf8");
  const compact = body.replace(BASE64_LINE_BREAKS, "");
  if (!BASE64_BODY.test(compact) || compact.length % 4 !== 0) {
    throw invalidInput(
      "create",
      '`body` is not valid base64, and `encoding` defaults to "base64". Expected the standard ' +
        "alphabet (A-Z a-z 0-9 + /) with `=` padding to a multiple of 4; line breaks are " +
        "allowed, other whitespace is not, and base64url (-, _) is not accepted. If `body` is " +
        'content you wrote yourself, pass encoding: "text" and leave it unencoded.',
    );
  }
  return Buffer.from(compact, "base64");
}

function ownRow(env: Env, caller: Caller, id: string): FileRow {
  const row = env.store.view(caller.workspaceId, (s) =>
    Object.hasOwn(s.files, id) ? s.files[id] : undefined,
  );
  if (!row || row.ownerId !== caller.ownerId) throw fileNotFound(id);
  return row;
}

export function list(env: Env, caller: Caller, args: ListInput) {
  return env.store.view(caller.workspaceId, (s) => listFiles(s, caller.ownerId, args));
}

export function search(env: Env, caller: Caller, args: SearchInput) {
  return env.store.view(caller.workspaceId, (s) => searchFiles(s, caller.ownerId, args));
}

/** A public answer about one file: its payload, and the record its `resource_link` names. */
export interface FileAnswer {
  output: Record<string, unknown>;
  row: FileRow;
  /** Set when `read` answered a table's first rows in place of its text. */
  preview?: PreviewedTable;
}

/** What `read` left out of a table it answered a preview of. */
export interface PreviewedTable {
  shown: number;
  rows: number;
  /** Whether the table has more rows than `rows`: its text passed the extraction bound. */
  more: boolean;
}

export function info(env: Env, caller: Caller, args: Input<"info">): FileAnswer {
  const row = ownRow(env, caller, args.id);
  return { output: fileRecord(row), row };
}

/** `read`: the file's text up to the bound, whole or by page (CONTRACT.md §8). */
export async function read(env: Env, caller: Caller, args: Input<"read">): Promise<FileAnswer> {
  const row = ownRow(env, caller, args.id);
  const bound = Math.min(args.maxBytes ?? TEXT_BOUND, TEXT_BOUND);
  const base = {
    id: row.id,
    filename: row.filename,
    mimeType: row.mimeType,
    size: row.size,
  };
  if (args.pages) {
    if (bareType(row.mimeType) !== PDF) {
      throw publicError("not_paged", `${row.filename} (${row.mimeType}) has no pages`);
    }
    const requestedPages = [...new Set(args.pages)].sort((a, b) => a - b).slice(0, MAX_READ_PAGES);
    const pages = await extractPdfPages(bodyOf(env, caller, row), requestedPages, bound);
    if (!pages) throw publicError("extraction_failed", `${row.id}`);
    return {
      row,
      output: {
        ...base,
        extractedText: null,
        truncated: false,
        totalPages: pages.totalPages,
        requestedPages,
        missingPages: pages.missingPages,
        pages: pages.pages,
      },
    };
  }
  if (!hasText(row.mimeType)) {
    return { row, output: { ...base, extractedText: null, truncated: false } };
  }
  const extracted = await extractText(bodyOf(env, caller, row), row.mimeType);
  if (!extracted) return { row, output: { ...base, extractedText: null, truncated: false } };
  const preview = previewOf(env, row, extracted, args.maxBytes);
  if (preview) return preview(base);
  const cut = cutText(extracted.text, bound);
  return {
    row,
    output: { ...base, extractedText: cut.text, truncated: cut.truncated || extracted.truncated },
  };
}

/**
 * The answer for a table larger than the host's preview bound: its first whole rows, since a
 * caller that totals what it was shown gets a wrong figure that looks right. Only a first row
 * longer than the bound is cut, so a preview is never empty. Null for any other file, and for a
 * table that fits.
 */
function previewOf(
  env: Env,
  row: FileRow,
  extracted: Extracted,
  maxBytes: number | undefined,
): ((base: Record<string, unknown>) => FileAnswer) | null {
  if (!env.tablePreviewBytes || !isTable(row.mimeType)) return null;
  const cut = tablePreview(extracted.text, Math.min(maxBytes ?? TEXT_BOUND, env.tablePreviewBytes));
  if (!cut) return null;
  return (base) => ({
    row,
    output: { ...base, extractedText: cut.text, truncated: true },
    preview: { shown: cut.shown, rows: cut.rows, more: extracted.truncated },
  });
}

/** Where the file's body is stored: extraction reads it there, so this process never holds a PDF. */
function bodyOf(env: Env, caller: Caller, row: FileRow): string {
  const path = env.store.bodyPath(caller.workspaceId, row.id);
  if (!path) throw new Error(`the body of ${row.id} is missing`);
  return path;
}

/** `create`: a new file from the body the caller sends, provenance from the context. */
export function create(env: Env, caller: Caller, args: Input<"create">): FileAnswer {
  const { manifest } = args;
  const data = decodeBody(args.body, args.encoding ?? "base64");
  if (data.length > MAX_CREATE_BYTES) {
    throw publicError(
      "too_large",
      `the body is ${data.length} bytes decoded; create stores at most ${MAX_CREATE_BYTES}`,
    );
  }
  const mimeType = recordedType(manifest.filename, manifest.mimeType);
  if (!isAllowed(mimeType)) throw publicError("type_not_allowed", mimeType);
  const segments = pathSegments("create", manifest.folder ?? "");
  const now = caller.now;
  return env.store.mutate(caller.workspaceId, (tx) => {
    const room = quotaRoom(env, tx.state, caller.ownerId, data.length);
    if (!room.fits) {
      throw publicError(
        "quota_exceeded",
        `your files hold ${room.used} bytes of ${room.quota}; this file's ${data.length} do not fit. Delete files to make room.`,
      );
    }
    const folderId = ensureFolderPath(tx.state, caller.ownerId, segments, now);
    const row: FileRow = {
      id: mintId("fl"),
      ownerId: caller.ownerId,
      filename: manifest.filename,
      mimeType,
      size: data.length,
      tags: [...new Set(manifest.tags ?? [])],
      source: "agent",
      conversationId: caller.conversationId,
      runId: caller.runId,
      createdAt: now,
      description: manifest.description ?? null,
      folderId,
    };
    tx.state.files[row.id] = row;
    tx.putBody(row.id, data);
    return { output: { file: fileRecord(row) }, row };
  });
}

export function tag(env: Env, caller: Caller, args: Input<"tag">) {
  return env.store.mutate(caller.workspaceId, (tx) => {
    const row = tx.state.files[args.id];
    if (!row || row.ownerId !== caller.ownerId) throw fileNotFound(args.id);
    const tags = new Set(row.tags);
    for (const t of args.add ?? []) tags.add(t);
    for (const t of args.remove ?? []) tags.delete(t);
    if (tags.size > MAX_TAGS) {
      throw invalidInput(
        "tag",
        `a file carries at most ${MAX_TAGS} tags; this would make ${tags.size}`,
      );
    }
    tx.state.files[row.id] = { ...row, tags: [...tags] };
    return { id: row.id, tags: [...tags] };
  });
}

export function move(env: Env, caller: Caller, args: Input<"move">) {
  return env.store.mutate(caller.workspaceId, (tx) => ({
    ids: args.ids,
    folderId: moveFiles(tx.state, caller.ownerId, args.ids, args.folderId),
  }));
}

export function remove(env: Env, caller: Caller, args: Input<"delete">) {
  return env.store.mutate(caller.workspaceId, (tx) => {
    const row = tx.state.files[args.id];
    if (!row || row.ownerId !== caller.ownerId) throw fileNotFound(args.id);
    delete tx.state.files[row.id];
    tx.dropBody(row.id);
    return { deleted: true };
  });
}

export function createFolderTool(env: Env, caller: Caller, args: Input<"create_folder">) {
  return env.store.mutate(caller.workspaceId, (tx) =>
    createFolder(tx.state, caller.ownerId, args.manifest, caller.now),
  );
}

export function updateFolderTool(env: Env, caller: Caller, args: Input<"update_folder">) {
  return env.store.mutate(caller.workspaceId, (tx) =>
    updateFolder(tx.state, caller.ownerId, { id: args.id, ...args.manifest }),
  );
}

export function deleteFolderTool(env: Env, caller: Caller, args: Input<"delete_folder">) {
  return env.store.mutate(caller.workspaceId, (tx) => {
    deleteFolder(tx.state, caller.ownerId, args.id);
    return { deleted: true };
  });
}

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1_048_576) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

/** `read`'s readable rendering: a summary, the text or each page's text. */
export function readText(output: Record<string, unknown>, preview?: PreviewedTable): string {
  const intro = `Read ${output.filename} (${humanSize(Number(output.size))}, ${output.mimeType}).`;
  const pages = output.pages as
    | Array<{ page: number; text: string; truncated: boolean; empty: boolean }>
    | undefined;
  if (pages) {
    const body = pages
      .map(
        (p) => `--- Page ${p.page} ---\n${p.empty ? "[No extractable text on this page]" : p.text}`,
      )
      .join("\n\n");
    const missing = (output.missingPages as number[]).length
      ? `\n\nMissing pages: ${(output.missingPages as number[]).join(", ")} (the PDF has ${output.totalPages}).`
      : "";
    return `${intro} ${output.totalPages} pages.${body ? `\n\n${body}` : ""}${missing}`;
  }
  if (typeof output.extractedText === "string") {
    return `${intro}\n\n--- Extracted text ---\n${output.extractedText}${cutNote(output, preview)}`;
  }
  return `${intro} No text is available for this file; only its record.`;
}

/** What follows text that stopped short: why, and what reaches the rest. */
function cutNote(output: Record<string, unknown>, preview?: PreviewedTable): string {
  if (preview) {
    const rows = `${preview.more ? "more than " : ""}${preview.rows.toLocaleString("en-US")}`;
    return (
      `\n[Preview: the first ${preview.shown.toLocaleString("en-US")} of ${rows} rows. ` +
      "The rest is not shown, so a total or a count taken from this text is wrong. " +
      "To total, filter, group or compare the rows, search your tools for one that queries " +
      `datasets and give it files://${output.id}.]`
    );
  }
  if (!output.truncated) return "";
  return bareType(String(output.mimeType)) === PDF
    ? "\n[... truncated: pass `pages` for a PDF's later pages]"
    : "\n[... truncated: `read` answers no more of this file's text]";
}
