import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApiErrorBody, UploadResourceResponse } from "../../src/api/schemas/responses.ts";
import { type ServerHandle, startServer } from "../../src/api/server.ts";
import { DEV_IDENTITY } from "../../src/identity/providers/dev.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { readJson } from "../helpers/http.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../helpers/test-workspace.ts";

/** The upload route's body: the stored entries, plus the per-file rejections when some failed. */

let runtime: Runtime;
let handle: ServerHandle;
let baseUrl: string;
const testDir = join(tmpdir(), `nimblebrain-resource-upload-test-${Date.now()}`);
const PER_FILE_LIMIT = 256 * 1024;
const TOTAL_LIMIT = 1 * 1024 * 1024;

beforeAll(async () => {
  mkdirSync(testDir, { recursive: true });
  runtime = await Runtime.start({
    identityProvider: devProvider,
    ...onScriptedAgent(),
    logging: { disabled: true },
    workDir: testDir,
    files: {
      maxFileSize: PER_FILE_LIMIT,
      maxTotalSize: TOTAL_LIMIT,
      maxFilesPerMessage: 5,
    },
  });
  await provisionTestWorkspace(runtime);
  handle = startServer({ runtime, port: 0 });
  baseUrl = `http://localhost:${handle.port}`;
});

afterAll(async () => {
  handle.stop(true);
  await runtime.shutdown();
  rmSync(testDir, { recursive: true, force: true });
});

describe("POST /v1/workspaces/:wsId/resources", () => {
  it("stores an uploaded file and returns its FileEntry", async () => {
    const form = new FormData();
    form.append("file", new Blob(["hello world"], { type: "text/plain" }), "hello.txt");

    const res = await fetch(`${baseUrl}/v1/workspaces/${TEST_WORKSPACE_ID}/resources`, {
      method: "POST",
      body: form,
    });

    expect(res.status).toBe(200);
    const body = await readJson<UploadResourceResponse>(res);
    expect(body.files).toHaveLength(1);
    const entry = body.files[0];
    expect(entry.id).toMatch(/^fl_[0-9a-f]{24}$/);
    expect(entry.filename).toBe("hello.txt");
    // The record keeps the type as sent, parameters and all (CONTRACT.md §5).
    expect(entry.mimeType).toBe("text/plain;charset=utf-8");
    expect(entry.size).toBe(11);

    // The files plugin holds the body; the workspace in the request path serves it,
    // under the recorded type: the allowlist is judged on the bare type.
    const served = await fetch(`${baseUrl}/v1/workspaces/${TEST_WORKSPACE_ID}/files/${entry.id}`);
    expect(served.headers.get("content-type")).toBe("text/plain;charset=utf-8");
    expect(await served.text()).toBe("hello world");
  });

  it("accepts multiple files in a single request", async () => {
    const form = new FormData();
    form.append("file", new Blob(["a"], { type: "text/plain" }), "a.txt");
    form.append("file", new Blob(["bb"], { type: "text/plain" }), "b.txt");

    const res = await fetch(`${baseUrl}/v1/workspaces/${TEST_WORKSPACE_ID}/resources`, {
      method: "POST",
      body: form,
    });
    expect(res.status).toBe(200);
    const body = await readJson<UploadResourceResponse>(res);
    expect(body.files).toHaveLength(2);
    expect(body.files.map((f: { filename: string }) => f.filename).sort()).toEqual([
      "a.txt",
      "b.txt",
    ]);
  });

  it("stores more files than a chat message may carry: an upload is not a message", async () => {
    const form = new FormData();
    for (let i = 0; i < 12; i++) {
      form.append("files", new Blob([`file ${i}`], { type: "text/plain" }), `f${i}.txt`);
    }
    const res = await fetch(`${baseUrl}/v1/workspaces/${TEST_WORKSPACE_ID}/resources`, {
      method: "POST",
      body: form,
    });
    expect(res.status).toBe(200);
    const body = await readJson<UploadResourceResponse>(res);
    expect(body.files).toHaveLength(12);
  });

  it("refuses an upload past the per-upload file cap, naming the count and the limit", async () => {
    const form = new FormData();
    for (let i = 0; i < 101; i++) {
      form.append("files", new Blob(["x"], { type: "text/plain" }), `f${i}.txt`);
    }
    const res = await fetch(`${baseUrl}/v1/workspaces/${TEST_WORKSPACE_ID}/resources`, {
      method: "POST",
      body: form,
    });
    expect(res.status).toBe(413);
    const body = await readJson<ApiErrorBody>(res);
    expect(body.error).toBe("payload_too_large");
    expect(body.message).toBe("Too many files: 101 in one upload; the limit is 100.");
    expect(body.details).toEqual({ count: 101, limit: 100 });
  });

  it("rejects an over-per-file-cap upload with structured details", async () => {
    const big = new Blob([new Uint8Array(PER_FILE_LIMIT + 1)], { type: "text/plain" });
    const form = new FormData();
    form.append("file", big, "too-big.txt");

    const res = await fetch(`${baseUrl}/v1/workspaces/${TEST_WORKSPACE_ID}/resources`, {
      method: "POST",
      body: form,
    });
    // Per-file enforcement happens after middleware: middleware passes
    // (single file is under the multipart total cap), then the handler
    // catches and replies 400 with file_upload_error.
    expect(res.status).toBe(400);
    const body = await readJson<ApiErrorBody>(res);
    expect(body.error).toBe("file_upload_error");
    expect((body.details?.errors as string[] | undefined)?.[0]).toContain("exceeds per-file limit");
  });

  it("rejects an upload over the multipart total cap at the middleware (413)", async () => {
    const big = new Blob([new Uint8Array(TOTAL_LIMIT + 1024)], { type: "text/plain" });
    const form = new FormData();
    form.append("file", big, "too-big.txt");

    const res = await fetch(`${baseUrl}/v1/workspaces/${TEST_WORKSPACE_ID}/resources`, {
      method: "POST",
      body: form,
    });
    expect(res.status).toBe(413);
    const body = await readJson<ApiErrorBody>(res);
    expect(body.error).toBe("payload_too_large");
    expect(body.details?.contentType).toContain("multipart/form-data");
  });

  it("rejects a disallowed MIME type with 400 file_upload_error", async () => {
    const form = new FormData();
    form.append("file", new Blob(["MZ\x90\x00"], { type: "application/x-msdownload" }), "evil.exe");

    const res = await fetch(`${baseUrl}/v1/workspaces/${TEST_WORKSPACE_ID}/resources`, {
      method: "POST",
      body: form,
    });
    expect(res.status).toBe(400);
    const body = await readJson<ApiErrorBody>(res);
    expect(body.error).toBe("file_upload_error");
    expect((body.details?.errors as string[] | undefined)?.[0]).toContain("disallowed type");
  });

  it("stores a .csv a browser on Windows typed as a legacy Excel workbook, as text/csv", async () => {
    const form = new FormData();
    const csv = new Blob(["site,amount\nNorth,12.50\n"], { type: "application/vnd.ms-excel" });
    form.append("file", csv, "ledger.csv");

    const res = await fetch(`${baseUrl}/v1/workspaces/${TEST_WORKSPACE_ID}/resources`, {
      method: "POST",
      body: form,
    });
    expect(res.status).toBe(200);
    const body = await readJson<UploadResourceResponse>(res);
    expect(body.files[0]?.filename).toBe("ledger.csv");
    expect(body.files[0]?.mimeType).toBe("text/csv");
  });

  it("rejects a multipart request with no files", async () => {
    const res = await fetch(`${baseUrl}/v1/workspaces/${TEST_WORKSPACE_ID}/resources`, {
      method: "POST",
      body: new FormData(),
    });
    expect(res.status).toBe(400);
    const body = await readJson<ApiErrorBody>(res);
    expect(body.error).toBe("bad_request");
  });

  it("persists tags / description / conversationId metadata onto the FileEntry", async () => {
    const { conversationId } = await runtime.chat({
      identity: DEV_IDENTITY,
      message: "a conversation to attach to",
      workspaceId: TEST_WORKSPACE_ID,
    });
    const form = new FormData();
    form.append("file", new Blob(["x"], { type: "text/plain" }), "x.txt");
    form.append("tags", JSON.stringify(["report", "q2"]));
    form.append("description", "Quarterly numbers");
    form.append("conversationId", conversationId);

    const res = await fetch(`${baseUrl}/v1/workspaces/${TEST_WORKSPACE_ID}/resources`, {
      method: "POST",
      body: form,
    });
    expect(res.status).toBe(200);
    const body = await readJson<UploadResourceResponse>(res);
    const entry = body.files[0];
    expect(entry.tags).toEqual(["report", "q2"]);
    expect(entry.description).toBe("Quarterly numbers");
    expect(entry.conversationId).toBe(conversationId);
    expect(entry.source).toBe("app");
  });

  it("rejects malformed tags JSON with 400 bad_request", async () => {
    const form = new FormData();
    form.append("file", new Blob(["x"], { type: "text/plain" }), "x.txt");
    form.append("tags", "{not json"); // unterminated brace

    const res = await fetch(`${baseUrl}/v1/workspaces/${TEST_WORKSPACE_ID}/resources`, {
      method: "POST",
      body: form,
    });
    expect(res.status).toBe(400);
    const body = await readJson<ApiErrorBody>(res);
    expect(body.error).toBe("bad_request");
    expect(body.message).toContain("tags");
  });

  it("rejects tags that aren't a JSON array of strings (e.g. mixed types)", async () => {
    const form = new FormData();
    form.append("file", new Blob(["x"], { type: "text/plain" }), "x.txt");
    form.append("tags", JSON.stringify(["ok", 42])); // number in array

    const res = await fetch(`${baseUrl}/v1/workspaces/${TEST_WORKSPACE_ID}/resources`, {
      method: "POST",
      body: form,
    });
    expect(res.status).toBe(400);
    const body = await readJson<ApiErrorBody>(res);
    expect(body.error).toBe("bad_request");
  });

  it("ignores non-file form entries under non-`file` keys (no silent uploads)", async () => {
    // A Blob accidentally appended under `tags` (instead of as a string)
    // must NOT be saved as a file. The handler scans only `file` /
    // `files` keys; everything else is form metadata.
    const form = new FormData();
    form.append("file", new Blob(["legit"], { type: "text/plain" }), "legit.txt");
    form.append("tags", new Blob(["impostor"], { type: "text/plain" }), "impostor.txt");

    const res = await fetch(`${baseUrl}/v1/workspaces/${TEST_WORKSPACE_ID}/resources`, {
      method: "POST",
      body: form,
    });
    expect(res.status).toBe(200);
    const body = await readJson<UploadResourceResponse>(res);
    expect(body.files).toHaveLength(1);
    expect(body.files[0].filename).toBe("legit.txt");
  });

  it("accepts the canonical `files` (plural) field the bridge sends", async () => {
    // streamChatMultipart and the new uploadResource both use `files`;
    // pin both spellings as supported so a future tightening doesn't
    // silently break the bridge.
    const form = new FormData();
    form.append("files", new Blob(["plural"], { type: "text/plain" }), "p.txt");

    const res = await fetch(`${baseUrl}/v1/workspaces/${TEST_WORKSPACE_ID}/resources`, {
      method: "POST",
      body: form,
    });
    expect(res.status).toBe(200);
    const body = await readJson<UploadResourceResponse>(res);
    expect(body.files).toHaveLength(1);
    expect(body.files[0].filename).toBe("p.txt");
  });

  it("rejects upload to a workspace the caller is not a member of (404)", async () => {
    // Provision a second workspace with no member added — DEV_IDENTITY is
    // not in its member list, so the workspace gate answers as if it did not exist.
    const wsStore = runtime.getWorkspaceStore();
    const other = await wsStore.create("Other Workspace");

    const form = new FormData();
    form.append("file", new Blob(["nope"], { type: "text/plain" }), "nope.txt");

    const res = await fetch(`${baseUrl}/v1/workspaces/${other.id}/resources`, {
      method: "POST",
      body: form,
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "workspace_error", message: "Workspace not found" });

    // And no `fl_*` file landed in the foreign workspace's files dir.
    // The dir itself exists (scaffoldWorkspace creates it with a .gitkeep)
    // — what we're proving is that no upload bytes were written there.
    const otherFilesDir = join(testDir, "workspaces", other.id, "files");
    const onDisk = existsSync(otherFilesDir) ? readdirSync(otherFilesDir) : [];
    expect(onDisk.some((name) => name.startsWith("fl_"))).toBe(false);
  });
});
