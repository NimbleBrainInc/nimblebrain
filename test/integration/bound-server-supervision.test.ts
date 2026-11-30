/**
 * A bound server whose process exits is restarted by its supervisor, with backoff,
 * and its consumers learn of the new connection (`BoundServer.onReconnected`).
 *
 * - Killed, the tasks server comes back on its own; the run worker watches its change
 *   hint again and asks `due` at once, so "Run now" ends promptly on the new process,
 *   well inside the worker's poll interval (`DUE_INTERVAL_MS`).
 * - Killed again at once, it waits longer before its restart (`restartDelayMs`).
 * - Killed and then shut down before its restart, it stays down.
 * - Shut down while its restart is stopping or starting it, it stays down.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEV_IDENTITY } from "../../src/identity/providers/dev.ts";
import { type BoundServer, restartDelayMs } from "../../src/plugins/bound-servers.ts";
import { DUE_INTERVAL_MS, TASKS_CONTRACT } from "../../src/runtime/run-worker.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { MIN_RUN_GAP_MS } from "../../src/scheduling/types.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { createEchoModel } from "../helpers/echo-model.ts";
import { answer, callTasks, waitForRun } from "../helpers/tasks-plugin.ts";

const OWNER = DEV_IDENTITY;
/** Well under the worker's poll interval: a run that waited for it fails. */
const PROMPT_MS = 2_000;

async function boot(workDir: string): Promise<Runtime> {
  return Runtime.start({
    identityProvider: devProvider,
    languageModel: createEchoModel(),
    logging: { disabled: true },
    workDir,
  });
}

function tasksServer(runtime: Runtime): BoundServer {
  // biome-ignore lint/complexity/useLiteralKeys: the bound servers are private to the runtime
  const server = runtime["_boundServers"].get(TASKS_CONTRACT);
  if (!server) throw new Error("no tasks server is bound");
  return server;
}

/** The pid of the server's current process. */
function pidOf(server: BoundServer): number {
  // biome-ignore lint/complexity/useLiteralKeys: the transport is private to the source
  const transport = server.source["transport"] as { pid?: number | null } | null;
  const pid = transport?.pid;
  if (!pid) throw new Error("the server has no process");
  return pid;
}

/** Kill the server's process and wait for its reconnect; how long that took. */
async function killAndWaitForReconnect(server: BoundServer): Promise<number> {
  const back = new Promise<void>((resolve) => {
    const off = server.onReconnected(() => {
      off();
      resolve();
    });
  });
  const pid = pidOf(server);
  const killed = Date.now();
  process.kill(pid, "SIGKILL");
  await back;
  expect(pidOf(server)).not.toBe(pid);
  return Date.now() - killed;
}

describe("a bound server that exits", () => {
  let workDir: string;
  let runtime: Runtime;

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "nb-bound-supervision-"));
    runtime = await boot(workDir);
  }, 60_000);

  afterAll(async () => {
    await runtime?.shutdown();
    rmSync(workDir, { recursive: true, force: true });
  }, 30_000);

  test("is restarted, and the run worker watches again and runs a task promptly", async () => {
    expect(PROMPT_MS).toBeLessThan(DUE_INTERVAL_MS);
    const ws = await runtime.getWorkspaceStore().create("Supervised", {
      members: [{ userId: OWNER.id, role: "admin" }],
    });
    const taskId = answer<{ task: { id: string } }>(
      await callTasks(runtime, OWNER, ws.id, "create", {
        manifest: { name: "Echo", allowedTools: ["*"] },
        body: "say hello",
      }),
    ).task.id;

    const server = tasksServer(runtime);
    const calls = spyOn(server, "call");
    const watches = spyOn(server, "watch");
    try {
      await killAndWaitForReconnect(server);
      const deadline = Date.now() + PROMPT_MS;
      const watched = () => watches.mock.calls.some(([, scope]) => scope.workspaceId === ws.id);
      const asked = () =>
        calls.mock.calls.some(([tool, , scope]) => tool === "due" && scope.workspaceId === ws.id);
      while (!(watched() && asked()) && Date.now() < deadline) await Bun.sleep(20);
      expect(watched()).toBe(true);
      expect(asked()).toBe(true);

      // The hint reaches the worker on the new connection: the run ends promptly.
      const started = Date.now();
      const { runId } = answer<{ runId: string }>(
        await callTasks(runtime, OWNER, ws.id, "run", { taskId }),
      );
      const ended = await waitForRun(runtime, OWNER, ws.id, runId, PROMPT_MS * 5);
      expect(ended.run.execution).toBe("completed");
      expect(Date.now() - started).toBeLessThan(PROMPT_MS);
    } finally {
      calls.mockRestore();
      watches.mockRestore();
    }
  }, 30_000);

  test("waits longer before each restart when it exits again at once", async () => {
    const server = tasksServer(runtime);
    // A reconnect wakes the worker, whose calls would start a dead server themselves;
    // let them settle, so only the supervisor brings it back. The scheduler runs a
    // woken workspace no sooner than its floor after its last run.
    const settled = () => Bun.sleep(MIN_RUN_GAP_MS + 300);
    // The test above was this connection's first exit; this one is the second in a row.
    await settled();
    const second = await killAndWaitForReconnect(server);
    await settled();
    const third = await killAndWaitForReconnect(server);
    expect(second).toBeGreaterThanOrEqual(restartDelayMs(2));
    expect(third).toBeGreaterThanOrEqual(restartDelayMs(3));
    expect(restartDelayMs(3)).toBeGreaterThan(restartDelayMs(2));
  }, 30_000);
});

describe("a bound server that exits as the runtime shuts down", () => {
  test("is not restarted", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "nb-bound-supervision-stop-"));
    try {
      const runtime = await boot(workDir);
      const server = tasksServer(runtime);
      let reconnects = 0;
      server.onReconnected(() => {
        reconnects += 1;
      });
      process.kill(pidOf(server), "SIGKILL");
      await runtime.shutdown();
      await Bun.sleep(restartDelayMs(1) + 1_000);
      expect(reconnects).toBe(0);
      expect(server.source.isStopped()).toBe(true);
      expect(server.source.getClient()).toBeNull();
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("a bound server shut down while its restart is under way", () => {
  // The restart is stop() then start(); the shutdown's stop() lands in each in turn.
  for (const during of ["stop", "start"] as const) {
    test(`stays down when the shutdown lands during the restart's ${during}`, async () => {
      const workDir = mkdtempSync(join(tmpdir(), `nb-bound-supervision-${during}-`));
      try {
        const runtime = await boot(workDir);
        const server = tasksServer(runtime);
        const source = server.source;
        let reconnects = 0;
        server.onReconnected(() => {
          reconnects += 1;
        });
        const original = source[during].bind(source);
        let shutdownStop: Promise<void> | null = null;
        const restarted = new Promise<boolean>((resolve) => {
          const spy = spyOn(source, "restart").mockImplementationOnce(async () => {
            spy.mockRestore();
            const phase = spyOn(source, during).mockImplementationOnce(async () => {
              phase.mockRestore();
              const running = original();
              shutdownStop = source.stop();
              await running;
            });
            const ok = await source.restart();
            resolve(ok);
            return ok;
          });
        });
        const pid = pidOf(server);
        process.kill(pid, "SIGKILL");
        expect(await restarted).toBe(false);
        await shutdownStop;
        await Bun.sleep(500);
        expect(source.isStopped()).toBe(true);
        expect(source.getClient()).toBeNull();
        expect(reconnects).toBe(0);
        await runtime.shutdown();
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    }, 30_000);
  }
});
