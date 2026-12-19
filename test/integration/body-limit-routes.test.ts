import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_MCP_REQUEST_BODY_BYTES } from "../../src/api/mcp-server.ts";
import type { ApiErrorBody } from "../../src/api/schemas/responses.ts";
import { type ServerHandle, startServer } from "../../src/api/server.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { buildMcpRequest } from "../../web/src/mcp-bridge-client.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { readJson } from "../helpers/http.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../helpers/test-workspace.ts";

let runtime: Runtime;
let handle: ServerHandle;
let baseUrl: string;
const testDir = join(tmpdir(), `nimblebrain-body-limit-test-${Date.now()}`);

const MAX_TOTAL_SIZE = 10 * 1024 * 1024;

function multipartBody(bytes: number) {
  const form = new FormData();
  form.append("message", "please");
  form.append("workspaceId", TEST_WORKSPACE_ID);
  form.append("files", new Blob([new Uint8Array(bytes)], { type: "text/plain" }), "notes.txt");
  return form;
}

/** `bytes` sent with no declared length, so the transfer is chunked. */
function chunked(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset === bytes.length) return controller.close();
      const end = Math.min(offset + 64 * 1024, bytes.length);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  });
}

/** A form's encoded bytes and the content type that names its boundary. */
async function encodeForm(form: FormData): Promise<{ bytes: Uint8Array; contentType: string }> {
  const encoded = new Response(form);
  const contentType = encoded.headers.get("content-type") ?? "";
  return { bytes: new Uint8Array(await encoded.arrayBuffer()), contentType };
}

function uploadForm(bytes: number): FormData {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(bytes)], { type: "text/plain" }), "notes.txt");
  return form;
}

beforeAll(async () => {
  mkdirSync(testDir, { recursive: true });
  runtime = await Runtime.start({
    identityProvider: devProvider,
    ...onScriptedAgent(),
    logging: { disabled: true },
    workDir: testDir,
    files: {
      // Lowered from the default 100 MB so the tests don't need to allocate
      // huge buffers to prove the multipart cap is distinct from JSON, but
      // deliberately kept ABOVE the middleware's 8 MB drain overrun so a
      // refusal here drains on the same terms a default deployment's does.
      // At 4 MB it did not: the refusal sat under a flat ceiling that the
      // 100 MB default never reached, so the suite agreed with itself while
      // every real multipart refusal went out undrained.
      maxTotalSize: MAX_TOTAL_SIZE,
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

describe("per-route body limits", () => {
  it("rejects a chunked MCP body over its limit and serves the next request", async () => {
    const oversized = buildMcpRequest("1", "tasks/get", { taskId: "missing" });
    const bytes = new TextEncoder().encode(oversized.body.padEnd(2 * MAX_MCP_REQUEST_BODY_BYTES));
    let offset = 0;
    const res = await fetch(`${baseUrl}/mcp/${TEST_WORKSPACE_ID}`, {
      method: "POST",
      headers: oversized.headers,
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset === bytes.length) return controller.close();
          const end = Math.min(offset + 4096, bytes.length);
          controller.enqueue(bytes.subarray(offset, end));
          offset = end;
        },
      }),
      signal: AbortSignal.timeout(5_000),
    });
    expect(res.status).toBe(413);
    expect((await readJson<ApiErrorBody>(res)).error).toBe("payload_too_large");

    const valid = buildMcpRequest("2", "tools/list", {});
    const followUp = await fetch(`${baseUrl}/mcp/${TEST_WORKSPACE_ID}`, {
      method: "POST",
      ...valid,
      signal: AbortSignal.timeout(5_000),
    });
    expect(followUp.status).toBe(200);
    expect(await followUp.text()).toContain('"tools":');
  });

  it("rejects >1MB JSON on /v1/workspaces/:wsId/tools/call with structured details", async () => {
    const oversized = "x".repeat(1_100_000);
    const res = await fetch(`${baseUrl}/v1/workspaces/${TEST_WORKSPACE_ID}/tools/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "x", tool: "y", arguments: { blob: oversized } }),
    });
    expect(res.status).toBe(413);
    const body = await readJson<ApiErrorBody>(res);
    expect(body.error).toBe("payload_too_large");
    expect(body.details?.limit).toBe(1_048_576);
    expect(typeof body.details?.received).toBe("number");
    expect(body.details?.received).toBeGreaterThan(1_048_576);
    expect(body.details?.contentType).toContain("application/json");
  });

  it("rejects a chunked JSON body over 1 MB on /v1/workspaces/:wsId/tools/call", async () => {
    const body = JSON.stringify({
      server: "x",
      tool: "y",
      arguments: { blob: "x".repeat(3_000_000) },
    });
    const res = await fetch(`${baseUrl}/v1/workspaces/${TEST_WORKSPACE_ID}/tools/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: chunked(new TextEncoder().encode(body)),
      signal: AbortSignal.timeout(10_000),
    });
    expect(res.status).toBe(413);
    const error = await readJson<ApiErrorBody>(res);
    expect(error.error).toBe("payload_too_large");
    expect(error.details?.limit).toBe(1_048_576);
  });

  it("rejects a chunked JSON message over 1 MB on /v1/workspaces/:wsId/chat/start", async () => {
    const body = JSON.stringify({ message: "x".repeat(3_000_000) });
    const res = await fetch(`${baseUrl}/v1/workspaces/${TEST_WORKSPACE_ID}/chat/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: chunked(new TextEncoder().encode(body)),
      signal: AbortSignal.timeout(10_000),
    });
    expect(res.status).toBe(413);
    expect((await readJson<ApiErrorBody>(res)).error).toBe("payload_too_large");
  });

  it("rejects a chunked upload over filesConfig.maxTotalSize on /v1/workspaces/:wsId/resources", async () => {
    const { bytes, contentType } = await encodeForm(uploadForm(12 * 1024 * 1024));
    const res = await fetch(`${baseUrl}/v1/workspaces/${TEST_WORKSPACE_ID}/resources`, {
      method: "POST",
      headers: { "Content-Type": contentType },
      body: chunked(bytes),
      signal: AbortSignal.timeout(10_000),
    });
    expect(res.status).toBe(413);
    const error = await readJson<ApiErrorBody>(res);
    expect(error.error).toBe("payload_too_large");
    expect(error.details?.limit).toBe(MAX_TOTAL_SIZE);
    // Refused by the route's limit as the bytes arrived, not by the upload
    // handler after reading the whole form.
    expect(error.details?.contentType).toContain("multipart/form-data");
  });

  it("stores a chunked upload within filesConfig.maxTotalSize on /v1/workspaces/:wsId/resources", async () => {
    // Over the 1 MB JSON cap, under the upload limit: the route reads it whole.
    const { bytes, contentType } = await encodeForm(uploadForm(2 * 1024 * 1024));
    const res = await fetch(`${baseUrl}/v1/workspaces/${TEST_WORKSPACE_ID}/resources`, {
      method: "POST",
      headers: { "Content-Type": contentType },
      body: chunked(bytes),
      signal: AbortSignal.timeout(10_000),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('"size":2097152');
  });

  // Routes that chain no `bodyLimit` are still bounded: the server itself
  // refuses a body past the largest route limit plus the drain overrun.
  it("refuses a chunked body past the server's ceiling on a route without its own limit", async () => {
    const res = await fetch(`${baseUrl}/v1/mcp-auth/initiate-identity`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: chunked(new Uint8Array(MAX_TOTAL_SIZE + 9 * 1024 * 1024).fill(32)),
      signal: AbortSignal.timeout(10_000),
    });
    expect(res.status).toBe(413);
  });

  it("rejects >1MB JSON on /v1/workspaces/:wsId/chat/start", async () => {
    const oversized = "x".repeat(1_100_000);
    const res = await fetch(`${baseUrl}/v1/workspaces/${TEST_WORKSPACE_ID}/chat/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: oversized, workspaceId: TEST_WORKSPACE_ID }),
    });
    expect(res.status).toBe(413);
  });

  it("rejects multipart on /v1/workspaces/:wsId/chat/start when over filesConfig.maxTotalSize", async () => {
    // maxTotalSize was configured to 10 MB above; a 12 MB multipart body must 413.
    const res = await fetch(`${baseUrl}/v1/workspaces/${TEST_WORKSPACE_ID}/chat/start`, {
      method: "POST",
      body: multipartBody(12 * 1024 * 1024),
    });
    expect(res.status).toBe(413);
    const body = await readJson<ApiErrorBody>(res);
    expect(body.error).toBe("payload_too_large");
    expect(body.details?.limit).toBe(MAX_TOTAL_SIZE);
    expect(body.details?.contentType).toContain("multipart/form-data");
  });

  it("allows in-budget multipart on /v1/workspaces/:wsId/chat/start past the 1MB JSON cap", async () => {
    // 2 MB multipart — under the 10 MB multipart budget but well over the 1 MB
    // JSON cap. Middleware must let this through so the ingest layer (which
    // enforces per-file/MIME rules) sees it.
    const res = await fetch(`${baseUrl}/v1/workspaces/${TEST_WORKSPACE_ID}/chat/start`, {
      method: "POST",
      body: multipartBody(2 * 1024 * 1024),
    });
    expect(res.status).not.toBe(413);
  });

  // The failure this guards is not the refusal — that part always worked — but
  // what the refusal does to the connection underneath it. An undrained body
  // leaves a pooled keep-alive connection desynchronized, and the request that
  // pays for it is the NEXT one, which on a shared pool belongs to somebody
  // else. Measured at 26 hung follow-ups in 30 pairs before the drain reached
  // multipart, 0 after, so a single pair would usually catch a regression and
  // five make it near-certain.
  it("leaves the connection usable after a multipart refusal", async () => {
    for (let i = 0; i < 5; i++) {
      const refused = await fetch(`${baseUrl}/v1/workspaces/${TEST_WORKSPACE_ID}/chat/start`, {
        method: "POST",
        body: multipartBody(12 * 1024 * 1024),
      });
      expect(refused.status).toBe(413);
      await refused.arrayBuffer();

      // Same origin, so this rides the pooled connection the refusal just used.
      // A regression presents as a hang here, not as a wrong status.
      const followUp = await fetch(`${baseUrl}/v1/workspaces/${TEST_WORKSPACE_ID}/chat/start`, {
        method: "POST",
        body: multipartBody(1024),
        signal: AbortSignal.timeout(5_000),
      });
      expect(followUp.status).not.toBe(413);
      await followUp.body?.cancel();
    }
  });
});
