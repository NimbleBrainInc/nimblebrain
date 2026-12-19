/**
 * The host's side of the datasets contract's load sequence
 * (`contracts/datasets/CONTRACT.md` §5), against a scripted files host and a
 * scripted implementation: what is resolved, what is streamed, each failure the
 * host answers itself, and the one repeat.
 */

import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test";
import { createDatasetsLoader, type LoadingFiles } from "../../../src/datasets/loader.ts";
import type { ToolResult } from "../../../src/engine/types.ts";
import type { Resolved } from "../../../src/files/host.ts";
import { TransferError } from "../../../src/files/transfer.ts";
import type { FileRecord } from "../../../src/files/types.ts";
import { log } from "../../../src/observability/log.ts";
import type { HostScope } from "../../../src/plugins/bound-servers.ts";
import { ContractToolError } from "../../../src/plugins/contract-answers.ts";
import type { LoadingServer } from "../../../src/plugins/loads.ts";
import { runWithRequestContext } from "../../../src/runtime/request-context.ts";

const WS = "ws_0123456789abcdef";
const OWNER = {
  id: "usr_owner",
  email: "owner@example.com",
  displayName: "Owner",
  orgRole: "member" as const,
  preferences: {},
};
const DOWNLOAD = "http://127.0.0.1:41001/down/secret-capability";
const UPLOAD = "http://127.0.0.1:41002/up/secret-capability";

function record(id: string, over: Partial<FileRecord> = {}): FileRecord {
  return {
    id,
    filename: `${id}.csv`,
    mimeType: "text/csv",
    kind: "data",
    size: 4,
    tags: [],
    source: "manual",
    conversationId: null,
    runId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    description: null,
    folderId: null,
    ...over,
  };
}

function body(text: string): ReadableStream<Uint8Array> {
  return new Blob([text]).stream();
}

interface Script {
  /** The ids the files host holds for the caller. */
  owned: Set<string>;
  /** Each host call made on the implementation, in order. */
  calls: Array<{ tool: string; args: Record<string, unknown>; scope: HostScope }>;
  /** What `begin_load` does for a file id; default: not held. */
  begin: (id: string) => Record<string, unknown>;
  /** What `complete_load` does; default: held. */
  complete: (loadId: string) => Record<string, unknown>;
  resolves: Array<{ scope: HostScope; uris: string[] }>;
  downloads: string[];
  uploads: Array<{ url: string; size: number; bytes: string }>;
  download: (url: string) => ReadableStream<Uint8Array>;
}

function script(over: Partial<Script> = {}): Script {
  return {
    owned: new Set(["fl_a", "fl_b"]),
    calls: [],
    begin: (id) => ({ held: false, loadId: `ld_${id}`, url: UPLOAD, method: "PUT", headers: {} }),
    complete: () => ({ held: true }),
    resolves: [],
    downloads: [],
    uploads: [],
    download: () => body("a,b\n"),
    ...over,
  };
}

function loaderOver(s: Script) {
  const files: LoadingFiles = {
    transfer: {
      async download(url: string, expect: { size: number }) {
        s.downloads.push(url);
        return { status: 200 as const, length: expect.size, body: s.download(url) };
      },
    },
    async resolve(scope: HostScope, uris: readonly string[]): Promise<Resolved[]> {
      s.resolves.push({ scope, uris: [...uris] });
      return uris.map((uri): Resolved => {
        const id = uri.slice("files://".length);
        return s.owned.has(id)
          ? { uri, found: true, file: record(id), download: { url: DOWNLOAD, expiresAt: "" } }
          : { uri, found: false };
      });
    },
  };
  const server: LoadingServer = {
    contract: "ai.nimblebrain.datasets",
    transferDestinations: { serverOrigin: null, listed: [], loopback: true },
    async call(tool, args, scope) {
      s.calls.push({ tool, args, scope });
      if (tool === "begin_load") return s.begin((args.file as { id: string }).id);
      if (tool === "complete_load") return s.complete(args.loadId as string);
      throw new Error(`unexpected host call ${tool}`);
    },
  };
  return createDatasetsLoader({
    files: () => files,
    uploadsTo: () => ({
      async upload(url, upload) {
        s.uploads.push({ url, size: upload.size, bytes: await new Response(upload.body).text() });
      },
    }),
  })(server);
}

const OK: ToolResult = { content: [{ type: "text", text: "{}" }], isError: false };
const error = (code: string): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify({ code, error: code }) }],
  isError: true,
});
const codeOf = (result: ToolResult) =>
  result.isError
    ? (JSON.parse((result.content[0] as { text: string }).text) as { code: string; error: string })
    : null;

/** Run `fn` as OWNER's call in WS. */
function asOwner<T>(fn: () => Promise<T>): Promise<T> {
  return runWithRequestContext({ identity: OWNER, workspaceId: WS, conversationId: "cv_1" }, fn);
}

const warn = spyOn(log, "warn").mockImplementation(() => {});
afterEach(() => warn.mockClear());
// `bun test` runs every file in one process, so a spy left on the shared `log`
// keeps counting into whichever file spies on it next.
afterAll(() => warn.mockRestore());

describe("the datasets loader", () => {
  it("resolves as the caller, loads what is not held, then sends the call", async () => {
    const s = script();
    let sent = 0;
    const result = await asOwner(() =>
      loaderOver(s)({ tool: "describe", uris: ["files://fl_a"] }, async () => {
        sent++;
        return OK;
      }),
    );
    expect(result).toBe(OK);
    expect(sent).toBe(1);
    expect(s.resolves).toEqual([
      {
        scope: { workspaceId: WS, ownerId: OWNER.id, conversationId: "cv_1" },
        uris: ["files://fl_a"],
      },
    ]);
    expect(s.calls.map((c) => c.tool)).toEqual(["begin_load", "complete_load"]);
    expect(s.calls[0]?.args).toEqual({
      file: { id: "fl_a", filename: "fl_a.csv", mimeType: "text/csv", size: 4 },
    });
    expect(s.calls[0]?.scope).toEqual({
      workspaceId: WS,
      ownerId: OWNER.id,
      conversationId: "cv_1",
    });
    expect(s.calls[1]?.args).toEqual({ loadId: "ld_fl_a" });
    expect(s.downloads).toEqual([DOWNLOAD]);
    expect(s.uploads).toEqual([{ url: UPLOAD, size: 4, bytes: "a,b\n" }]);
  });

  it("moves no byte for a file already held, and still resolves it", async () => {
    const s = script({ begin: () => ({ held: true }) });
    const load = loaderOver(s);
    await asOwner(() => load({ tool: "describe", uris: ["files://fl_a"] }, async () => OK));
    await asOwner(() => load({ tool: "describe", uris: ["files://fl_a"] }, async () => OK));
    expect(s.resolves).toHaveLength(2);
    expect(s.calls.map((c) => c.tool)).toEqual(["begin_load", "begin_load"]);
    expect(s.uploads).toEqual([]);
  });

  it("answers file_not_found itself, naming the URI, and sends nothing", async () => {
    const s = script();
    let sent = 0;
    const result = await asOwner(() =>
      loaderOver(s)({ tool: "query", uris: ["files://fl_a", "files://fl_gone"] }, async () => {
        sent++;
        return OK;
      }),
    );
    expect(codeOf(result)).toEqual({
      code: "file_not_found",
      error: "files://fl_gone is not a file of yours in this workspace",
    });
    expect(sent).toBe(0);
    expect(s.calls).toEqual([]);
  });

  it("fails a file its owner deleted between two calls, whatever is still held", async () => {
    const s = script({ begin: () => ({ held: true }) });
    const load = loaderOver(s);
    const call = () =>
      asOwner(() => load({ tool: "describe", uris: ["files://fl_a"] }, async () => OK));
    expect((await call()).isError).toBe(false);
    s.owned.delete("fl_a");
    expect(codeOf(await call())?.code).toBe("file_not_found");
  });

  it("answers unsupported_type and too_large under the same code, before any byte moves", async () => {
    for (const code of ["unsupported_type", "too_large"]) {
      const s = script({
        begin: () => {
          throw new ContractToolError(code, "what the implementation said");
        },
      });
      const result = await asOwner(() =>
        loaderOver(s)({ tool: "describe", uris: ["files://fl_a"] }, async () => OK),
      );
      expect(codeOf(result)).toEqual({
        code,
        error: "files://fl_a: what the implementation said",
      });
      expect(s.downloads).toEqual([]);
    }
  });

  it("repeats the whole sequence once when the implementation ended the load", async () => {
    let completes = 0;
    const s = script({
      complete: () => {
        if (++completes === 1) throw new ContractToolError("load_not_found", "no such open load");
        return { held: true };
      },
    });
    let sent = 0;
    const result = await asOwner(() =>
      loaderOver(s)({ tool: "describe", uris: ["files://fl_a"] }, async () => {
        sent++;
        return OK;
      }),
    );
    expect(result).toBe(OK);
    expect(sent).toBe(1);
    expect(s.resolves).toHaveLength(2);
    expect(s.calls.map((c) => c.tool)).toEqual([
      "begin_load",
      "complete_load",
      "begin_load",
      "complete_load",
    ]);
  });

  it("repeats once when the call answers not_loaded, and never passes that code on", async () => {
    const s = script();
    const answers = [error("not_loaded"), OK];
    const result = await asOwner(() =>
      loaderOver(s)(
        { tool: "describe", uris: ["files://fl_a"] },
        async () => answers.shift() ?? OK,
      ),
    );
    expect(result).toBe(OK);
    expect(s.resolves).toHaveLength(2);

    const twice = script();
    let sent = 0;
    const failed = await asOwner(() =>
      loaderOver(twice)({ tool: "describe", uris: ["files://fl_a"] }, async () => {
        sent++;
        return error("not_loaded");
      }),
    );
    expect(sent).toBe(2);
    expect(codeOf(failed)?.code).toBe("load_failed");
    expect(codeOf(failed)?.error).toContain("files://fl_a");
  });

  it("answers load_failed, with no repeat, for a second ended load", async () => {
    const s = script({
      complete: () => {
        throw new ContractToolError("load_not_found", "no such open load");
      },
    });
    let sent = 0;
    const result = await asOwner(() =>
      loaderOver(s)({ tool: "describe", uris: ["files://fl_a"] }, async () => {
        sent++;
        return OK;
      }),
    );
    expect(codeOf(result)?.code).toBe("load_failed");
    expect(sent).toBe(0);
    expect(s.calls.filter((c) => c.tool === "complete_load")).toHaveLength(2);
  });

  it("answers load_failed, with no repeat, for every other failure to load", async () => {
    const failures: Array<Partial<Script>> = [
      {
        download: () => {
          throw new TransferError("the download answered 404");
        },
      },
      {
        complete: () => {
          throw new ContractToolError("load_incomplete", "no body of 4 bytes is stored");
        },
      },
      {
        begin: () => {
          throw new ContractToolError("internal_error", "boom");
        },
      },
      {
        begin: () => {
          throw new Error("the server is not running");
        },
      },
    ];
    for (const failure of failures) {
      const s = script(failure);
      let sent = 0;
      const result = await asOwner(() =>
        loaderOver(s)({ tool: "describe", uris: ["files://fl_a"] }, async () => {
          sent++;
          return OK;
        }),
      );
      expect(codeOf(result)).toEqual({
        code: "load_failed",
        error: "files://fl_a could not be loaded: try again",
      });
      expect(sent).toBe(0);
      expect(s.resolves).toHaveLength(1);
    }
  });

  it("puts no transfer URL in an answer or a log", async () => {
    const s = script({
      download: () => {
        throw new TransferError("the download answered 500");
      },
    });
    const result = await asOwner(() =>
      loaderOver(s)({ tool: "describe", uris: ["files://fl_a"] }, async () => OK),
    );
    const said = JSON.stringify([result, warn.mock.calls]);
    expect(warn).toHaveBeenCalled();
    expect(said).not.toContain("secret-capability");
    expect(said).not.toContain("127.0.0.1");
  });

  it("loads a file once when calls for it arrive together", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const s = script();
    const begin = s.begin;
    let begun = 0;
    s.begin = (id) => {
      begun++;
      return begin(id);
    };
    s.download = () =>
      new ReadableStream<Uint8Array>({
        async start(controller) {
          await gate;
          controller.enqueue(new TextEncoder().encode("a,b\n"));
          controller.close();
        },
      });
    const load = loaderOver(s);
    const calls = [1, 2, 3].map(() =>
      asOwner(() => load({ tool: "describe", uris: ["files://fl_a"] }, async () => OK)),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    expect((await Promise.all(calls)).every((r) => !r.isError)).toBe(true);
    expect(begun).toBe(1);
    expect(s.uploads).toHaveLength(1);
    // Each call still resolved its own file.
    expect(s.resolves).toHaveLength(3);
  });

  it("keeps one owner's load apart from another's of the same id", async () => {
    const s = script();
    const load = loaderOver(s);
    const other = { ...OWNER, id: "usr_other" };
    await Promise.all([
      asOwner(() => load({ tool: "describe", uris: ["files://fl_a"] }, async () => OK)),
      runWithRequestContext({ identity: other, workspaceId: WS }, () =>
        load({ tool: "describe", uris: ["files://fl_a"] }, async () => OK),
      ),
    ]);
    expect(
      s.calls
        .filter((c) => c.tool === "begin_load")
        .map((c) => c.scope.ownerId)
        .sort(),
    ).toEqual([OWNER.id, "usr_other"].sort());
  });

  it("brings in each of a query's files, each once", async () => {
    const s = script();
    await asOwner(() =>
      loaderOver(s)({ tool: "query", uris: ["files://fl_a", "files://fl_b"] }, async () => OK),
    );
    expect(s.resolves[0]?.uris).toEqual(["files://fl_a", "files://fl_b"]);
    expect(s.uploads).toHaveLength(2);
  });

  it("sends a call it cannot load for as it is, for the implementation to refuse", async () => {
    const s = script();
    const load = loaderOver(s);
    let sent = 0;
    const send = async () => {
      sent++;
      return error("invalid_input");
    };
    // No workspace or owner in the request.
    await load({ tool: "describe", uris: ["files://fl_a"] }, send);
    // Nothing that names a file.
    await asOwner(() =>
      load({ tool: "describe", uris: ["https://example.com/x", "files://"] }, send),
    );
    await asOwner(() => load({ tool: "describe", uris: [] }, send));
    expect(sent).toBe(3);
    expect(s.resolves).toEqual([]);
    expect(s.calls).toEqual([]);
  });
});
