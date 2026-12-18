/**
 * The host's side of the datasets contract (`contracts/datasets/CONTRACT.md` §5): before a
 * person's call to a tool marked `loads` reaches the implementation, the host resolves the
 * files it names through the files contract, in the call's own workspace and owner, and
 * streams each body the implementation does not hold from its download URL to an upload URL.
 *
 * The files contract decides what a caller may read, on every call: a file its owner deleted,
 * or another owner's, fails here whatever the implementation still holds. The implementation
 * never sees a files URL, and neither URL reaches a log, an error or an answer.
 */

import { textContent } from "../engine/content-helpers.ts";
import type { ToolResult } from "../engine/types.ts";
import type { FilesHost, OwnerScope, Resolved } from "../files/host.ts";
import { createTransferClient, type TransferClient } from "../files/transfer.ts";
import { uriToFileId } from "../files/uri.ts";
import { log } from "../observability/log.ts";
import type { TransferDestinations } from "../plugins/bound-servers.ts";
import { ContractToolError } from "../plugins/contract-answers.ts";
import type { CallLoaderFactory, LoadingServer } from "../plugins/loads.ts";
import { getRequestContext } from "../runtime/request-context.ts";

/** A file the files contract resolved. */
type Found = Extract<Resolved, { found: true }>;

/** What `begin_load` answers. */
type Begun =
  | { held: true }
  | { held: false; loadId: string; url: string; headers: Record<string, string> };

/** The host's own answer to a call it does not send, or sent to no use. */
interface Failure {
  code: "file_not_found" | "unsupported_type" | "too_large" | "load_failed";
  error: string;
}

/**
 * How bringing a call's files in ended: every one is held, the host answers a failure itself,
 * or the implementation ended a load partway (`repeat`).
 */
type Brought = { held: true } | { held: false; failure: Failure } | { held: false; repeat: true };

const HELD: Brought = { held: true };
const REPEAT: Brought = { held: false, repeat: true };

/** The codes `begin_load` refuses a file with, which the host answers under the same code. */
const REFUSED_FILE = new Set(["unsupported_type", "too_large"]);

/** A failed call as the contract states one: `isError` with text JSON `{ code, error }`. */
function failed(failure: Failure): ToolResult {
  return { content: textContent(JSON.stringify(failure)), isError: true };
}

/** The contract code of a failed call's result, or undefined for a success or any other text. */
function codeOf(result: ToolResult): string | undefined {
  if (!result.isError) return undefined;
  const first = result.content[0];
  if (first?.type !== "text") return undefined;
  try {
    const code = (JSON.parse(first.text) as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  } catch {
    return undefined;
  }
}

/** A tool's `structuredContent`, already held to its output schema by `BoundServer.call`. */
function answer<T>(structured: Record<string, unknown>): T {
  // biome-ignore lint/plugin/double-cast: `BoundServer.call` checked the `structuredContent` against the tool's output schema, which `T` states
  return structured as unknown as T;
}

/** The host's own failure of one file, by code. */
function fails(code: Failure["code"], error: string): Brought {
  return { held: false, failure: { code, error } };
}

/** Why a step did not finish, for the log: never a URL (a `TransferError` names none). */
function why(err: unknown): string {
  if (err instanceof ContractToolError) return err.code;
  return err instanceof Error ? err.message : String(err);
}

/** A file that could not be brought in: logged with the step, answered `load_failed`. */
function loadFailed(uri: string, step: string, err: unknown): Brought {
  log.warn("[datasets] a file was not loaded", { file: uri, step, error: why(err) });
  return fails("load_failed", `${uri} could not be loaded: try again`);
}

/** The scope of the person's call being sent, when it has a workspace and an owner. */
function callerScope(): OwnerScope | null {
  const ctx = getRequestContext();
  const workspaceId = ctx?.workspaceId;
  const ownerId = ctx?.identity?.id;
  if (!workspaceId || !ownerId) return null;
  return {
    workspaceId,
    ownerId,
    ...(ctx.conversationId ? { conversationId: ctx.conversationId } : {}),
    ...(ctx.runId ? { runId: ctx.runId } : {}),
  };
}

/** What the loader uses of the kernel's files client: who may read a file, and its bytes. */
export interface LoadingFiles {
  resolve: FilesHost["resolve"];
  transfer: Pick<TransferClient, "download">;
}

export interface DatasetsLoaderDeps {
  /** The kernel's client of the files contract, read on each call; null while files are off. */
  files: () => LoadingFiles | null;
  /** The client upload URLs are sent to. Default: the transfer client, for the binding's destinations. */
  uploadsTo?: (destinations: TransferDestinations) => Pick<TransferClient, "upload">;
}

/** The loader of the datasets contract, for the server bound to it. */
export function createDatasetsLoader(deps: DatasetsLoaderDeps): CallLoaderFactory {
  const uploadsTo = deps.uploadsTo ?? ((destinations) => createTransferClient({ destinations }));
  return (server: LoadingServer) => {
    const uploads = uploadsTo(server.transferDestinations);
    /** The loads in flight, by workspace, owner and file: calls that arrive together share one. */
    const loading = new Map<string, Promise<Brought>>();

    /** Step 3: whether the file is held, or where its bytes go; a refusal is the host's answer. */
    async function begin(scope: OwnerScope, found: Found): Promise<Begun | Brought> {
      const { id, filename, mimeType, size } = found.file;
      try {
        return answer<Begun>(
          await server.call("begin_load", { file: { id, filename, mimeType, size } }, scope),
        );
      } catch (err) {
        if (err instanceof ContractToolError && REFUSED_FILE.has(err.code)) {
          return fails(err.code as Failure["code"], `${found.uri}: ${err.message}`);
        }
        return loadFailed(found.uri, "begin_load", err);
      }
    }

    /** Step 4: stream the body from its download URL to the upload URL, then complete the load. */
    async function stream(
      files: LoadingFiles,
      scope: OwnerScope,
      found: Found,
      open: Extract<Begun, { held: false }>,
    ): Promise<Brought> {
      const { size } = found.file;
      try {
        const download = await files.transfer.download(found.download.url, { size });
        await uploads.upload(open.url, { headers: open.headers, size, body: download.body });
      } catch (err) {
        return loadFailed(found.uri, "transfer", err);
      }
      try {
        await server.call("complete_load", { loadId: open.loadId }, scope);
        return HELD;
      } catch (err) {
        // The implementation ended the load (a restart drops what it holds open).
        if (err instanceof ContractToolError && err.code === "load_not_found") return REPEAT;
        return loadFailed(found.uri, "complete_load", err);
      }
    }

    /** One file: ask whether it is held, and if not stream it in. */
    async function load(files: LoadingFiles, scope: OwnerScope, found: Found): Promise<Brought> {
      const begun = await begin(scope, found);
      if (begun.held || !("loadId" in begun)) return begun;
      return stream(files, scope, found, begun);
    }

    /**
     * `load`, shared by every call for the same file of the same owner while it runs. It is
     * bounded by its calls' deadlines and not by any one caller's signal, since what it brings
     * in serves the others and the next call.
     */
    function loadOnce(files: LoadingFiles, scope: OwnerScope, found: Found): Promise<Brought> {
      const key = JSON.stringify([scope.workspaceId, scope.ownerId, found.file.id]);
      const running = loading.get(key);
      if (running) return running;
      const started = load(files, scope, found).finally(() => loading.delete(key));
      loading.set(key, started);
      return started;
    }

    /** Step 2: every URI resolved as the caller, or the host's answer for the first that is absent. */
    async function resolve(
      files: LoadingFiles,
      scope: OwnerScope,
      uris: readonly string[],
    ): Promise<Found[] | Brought> {
      let resolved: Resolved[];
      try {
        resolved = await files.resolve(scope, uris);
      } catch (err) {
        return loadFailed(uris[0] ?? "", "resolve", err);
      }
      const absent = resolved.find((entry) => !entry.found);
      if (absent) {
        return fails("file_not_found", `${absent.uri} is not a file of yours in this workspace`);
      }
      return resolved.filter((entry): entry is Found => entry.found);
    }

    /** Steps 2 to 4: resolve every URI, then bring in each file not held. */
    async function bring(scope: OwnerScope, uris: readonly string[]): Promise<Brought> {
      const files = deps.files();
      if (!files) return fails("load_failed", "files are off on this instance");
      const found = await resolve(files, scope, uris);
      if (!Array.isArray(found)) return found;
      // One at a time: a call names at most a few, and the implementation reads one at a time.
      for (const entry of found) {
        const brought = await loadOnce(files, scope, entry);
        if (!brought.held) return brought;
      }
      return HELD;
    }

    /** Steps 2 to 5 once: the call's answer, the host's own failure, or null to repeat them. */
    async function once(
      scope: OwnerScope,
      uris: readonly string[],
      send: () => Promise<ToolResult>,
    ): Promise<ToolResult | null> {
      const brought = await bring(scope, uris);
      if ("failure" in brought) return failed(brought.failure);
      if (!brought.held) return null;
      const result = await send();
      // The implementation dropped the bytes between the load and the call.
      return codeOf(result) === "not_loaded" ? null : result;
    }

    return async (call, send) => {
      const scope = callerScope();
      // Only what names a file is resolved: any other string is the implementation's to refuse.
      const uris = call.uris.filter((uri) => uriToFileId(uri) !== null);
      // A call outside a workspace and an owner, or naming no file, is the implementation's
      // to refuse (`scope_missing`, `invalid_input`).
      if (!scope || uris.length === 0) return send();
      // Once, and once more for the whole call.
      const result = (await once(scope, uris, send)) ?? (await once(scope, uris, send));
      if (result) return result;
      log.warn("[datasets] a call's files were dropped twice", { tool: call.tool });
      return failed({
        code: "load_failed",
        error: `${uris.join(", ")} could not be loaded: try again`,
      });
    };
  };
}
