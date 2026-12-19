/**
 * The worker the dev launchers start (`scripts/lib/dev-agent-worker.ts`): the
 * pinned nimblebrain-agent, run with the launcher's own argv and env, answers
 * `/healthz` on loopback with no provider key in its environment.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { type Subprocess, spawn } from "bun";
import {
  buildAgentWorkerArgs,
  buildAgentWorkerEnv,
  freePort,
  pinnedAgentBin,
  waitForAgentWorker,
} from "../../scripts/lib/dev-agent-worker.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");

let worker: Subprocess | undefined;

afterAll(async () => {
  worker?.kill("SIGKILL");
  await worker?.exited;
});

describe("the dev launcher's agent worker", () => {
  test("serves /healthz on loopback", async () => {
    const port = await freePort();
    worker = spawn({
      cmd: buildAgentWorkerArgs({}, pinnedAgentBin(REPO_ROOT), process.execPath),
      cwd: REPO_ROOT,
      env: buildAgentWorkerEnv({ PATH: process.env.PATH, HOME: process.env.HOME }, port),
      stdout: "ignore",
      stderr: "pipe",
    });
    let exited = false;
    worker.exited.then(() => {
      exited = true;
    });
    await waitForAgentWorker(port, { timeoutMs: 20_000, exited: () => exited });
    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(res.ok).toBe(true);
  }, 30_000);
});
