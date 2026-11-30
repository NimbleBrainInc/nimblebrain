/**
 * `GET /jobs`, the operator's job list: authorized as `/metrics` is. It answers
 * without a credential at the bare path, which the web proxy never forwards
 * (it forwards `/v1/*`, `/mcp*` and `/.well-known/*`), and nothing answers it
 * under `/v1`, so it is reachable only from inside the cluster.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobsResponse } from "../../src/api/schemas/responses.ts";
import type { ServerHandle } from "../../src/api/server.ts";
import { startServer } from "../../src/api/server.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { createEchoModel } from "../helpers/echo-model.ts";
import { testAuthAdapter } from "../helpers/test-auth-adapter.ts";

const API_KEY = "jobs-endpoint-test-key-1234";
let runtime: Runtime;
let handle: ServerHandle;
let baseUrl: string;
const workDir = join(tmpdir(), `nimblebrain-jobs-${Date.now()}`);

beforeAll(async () => {
  mkdirSync(workDir, { recursive: true });
  runtime = await Runtime.start({
    identityProvider: testAuthAdapter(API_KEY),
    languageModel: createEchoModel(),
    logging: { disabled: true },
    workDir,
  });
  handle = startServer({ runtime, port: 0 });
  baseUrl = `http://localhost:${handle.port}`;
});

afterAll(async () => {
  handle?.stop(true);
  await runtime?.shutdown();
  rmSync(workDir, { recursive: true, force: true });
});

describe("GET /jobs", () => {
  test("answers without a credential with every job the scheduler holds", async () => {
    const res = await fetch(`${baseUrl}/jobs`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as JobsResponse;
    const names = new Set(body.jobs.map((j) => j.name));
    for (const name of ["workspace.purge", "connectors.health", "work.claim"]) {
      expect(names.has(name)).toBe(true);
    }
    const purge = body.jobs.find((j) => j.name === "workspace.purge");
    expect(purge).toMatchObject({ exclusive: true, keyed: false, slots: 1 });
    // One entry per job, never one per slot.
    expect(body.jobs.length).toBe(names.size);
  });

  test("never names a key, though a keyed job serves workspaces", async () => {
    const ws = await runtime.getWorkspaceStore().create("Jobs", {
      members: [{ userId: "usr_jobs", role: "admin" }],
    });
    // The admin view names the workspace as a key of the tasks job.
    const keyed = runtime
      .getScheduler()
      .status()
      .filter((s) => s.key !== undefined);
    expect(keyed.some((s) => s.key === ws.id)).toBe(true);

    const res = await fetch(`${baseUrl}/jobs`);
    const text = await res.text();
    expect(text).not.toContain(ws.id);
    expect(text).not.toContain('"key"');
    const due = (JSON.parse(text) as JobsResponse).jobs.find((j) => j.name === "tasks.due");
    expect(due?.keyed).toBe(true);
    expect(due?.slots).toBeGreaterThanOrEqual(1);
  });

  test("is not served under /v1, the prefix the web proxy forwards", async () => {
    const res = await fetch(`${baseUrl}/v1/jobs`, {
      headers: { Authorization: `Bearer ${API_KEY}` },
    });
    expect(res.status).toBe(404);
  });
});
