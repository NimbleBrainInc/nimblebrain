/**
 * The kernel's client of the files contract (`contracts/files/CONTRACT.md`):
 * the calls the host makes as `host` on the bound server, and the transfer
 * client its URLs are fetched with. The kernel never names the plugin; it holds
 * whatever implements {@link FILES_CONTRACT}.
 */

import type { BoundServer, HostScope } from "../plugins/bound-servers.ts";
import { refuseAnswer } from "../plugins/contract-answers.ts";
import { createTransferClient, type TransferClient } from "./transfer.ts";
import type { FileRecord } from "./types.ts";

export { FILES_CONTRACT } from "./contract.ts";

/** The most URIs one `resolve` takes. */
export const RESOLVE_MAX_URIS = 100;

/**
 * The deadline of the calls whose work grows with a file's bytes: `complete_upload`
 * measures the stored body, `read` extracts its text (a PDF bounded by the plugin's own
 * extraction limit). Every other files call takes the kernel's default for a record's
 * read or write (`CONTRACT_CALL_DEADLINE_MS`).
 */
export const FILES_BYTES_DEADLINE_MS = 60_000;

/** What `begin_upload` answers. */
export interface OpenUpload {
  uploadId: string;
  url: string;
  method: "PUT";
  headers: Record<string, string>;
  expiresAt: string;
}

/** One entry of `resolve`'s answer. */
export type Resolved =
  | { uri: string; found: true; file: FileRecord; download: { url: string; expiresAt: string } }
  | { uri: string; found: false };

/** What `read` answers, whole (no `pages`). */
export interface ReadAnswer {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  extractedText: string | null;
  truncated?: boolean;
}

/** One page of `list`. `total` is optional in the contract, and the kernel reads none. */
export interface ListPage {
  files: FileRecord[];
  nextCursor: string | null;
}

/** The scope of a call walled to an owner: the workspace, the owner, and the turn or run it is for. */
export type OwnerScope = HostScope & { ownerId: string };

export interface FilesHost {
  transfer: TransferClient;
  beginUpload(
    scope: OwnerScope,
    args: {
      filename: string;
      mimeType: string;
      size: number;
      source: "chat" | "app" | "manual";
      folder?: string;
      tags?: string[];
      description?: string;
    },
  ): Promise<OpenUpload>;
  /** The new file's record: `complete_upload` answers `{ file }`, its URI `files://<file.id>`. */
  completeUpload(scope: OwnerScope, uploadId: string): Promise<{ file: FileRecord }>;
  /**
   * Every URI's answer, in order, in batches of {@link RESOLVE_MAX_URIS}. An answer whose
   * entries are not the URIs asked, position by position, is refused (`answer_invalid`).
   */
  resolve(scope: OwnerScope, uris: readonly string[]): Promise<Resolved[]>;
  read(scope: OwnerScope, id: string, maxBytes: number): Promise<ReadAnswer>;
  list(scope: OwnerScope, args: Record<string, unknown>): Promise<ListPage>;
  delete(scope: OwnerScope, id: string): Promise<void>;
}

/**
 * A tool's `structuredContent` as the shape its output schema states:
 * `BoundServer.call` answers only what holds to that schema.
 */
function answer<T>(structured: Record<string, unknown>): T {
  // biome-ignore lint/plugin/double-cast: `BoundServer.call` checked the `structuredContent` against the tool's output schema, which `T` states
  return structured as unknown as T;
}

/**
 * `resolve`'s entries, when they answer `asked` position by position. The schema
 * bounds each entry; only the request says which URI each must name.
 */
function resolvedFor(contract: string, asked: readonly string[], files: Resolved[]): Resolved[] {
  if (files.length !== asked.length) {
    throw refuseAnswer(contract, "resolve", `${files.length} entries for ${asked.length} URIs`);
  }
  const at = files.findIndex((f, i) => f.uri !== asked[i]);
  if (at !== -1) {
    throw refuseAnswer(contract, "resolve", `entry ${at} names another URI than the one asked`);
  }
  return files;
}

/** The files client over the server bound to {@link FILES_CONTRACT}. */
export function createFilesHost(server: BoundServer): FilesHost {
  const transfer = createTransferClient({ destinations: server.transferDestinations });
  return {
    transfer,
    async beginUpload(scope, args) {
      return answer<OpenUpload>(await server.call("begin_upload", args, scope));
    },
    async completeUpload(scope, uploadId) {
      return answer<{ file: FileRecord }>(
        await server.call("complete_upload", { uploadId }, scope, {
          deadlineMs: FILES_BYTES_DEADLINE_MS,
        }),
      );
    },
    async resolve(scope, uris) {
      const out: Resolved[] = [];
      for (let i = 0; i < uris.length; i += RESOLVE_MAX_URIS) {
        const batch = uris.slice(i, i + RESOLVE_MAX_URIS);
        const { files } = answer<{ files: Resolved[] }>(
          await server.call("resolve", { uris: batch }, scope),
        );
        out.push(...resolvedFor(server.contract, batch, files));
      }
      return out;
    },
    async read(scope, id, maxBytes) {
      return answer<ReadAnswer>(
        await server.call("read", { id, maxBytes }, scope, {
          deadlineMs: FILES_BYTES_DEADLINE_MS,
        }),
      );
    },
    async list(scope, args) {
      return answer<ListPage>(await server.call("list", args, scope));
    },
    async delete(scope, id) {
      await server.call("delete", { id }, scope);
    },
  };
}
