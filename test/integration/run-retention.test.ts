/**
 * Run retention through the runtime: the job `Runtime.start` registers, the
 * operator's `runs.retentionDays`, and the bound tasks plugin. A run that ended
 * before the cutoff is deleted, a later one stays, and the saved task reads as
 * it did. With tasks off there is no job.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEV_IDENTITY } from "../../src/identity/providers/dev.ts";
import {
  RUN_RETENTION_BOOT_DELAY_MS,
  RUN_RETENTION_BOOT_SPREAD_MS,
} from "../../src/runtime/run-retention.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import type { RuntimeConfig } from "../../src/runtime/types.ts";
import type { Job } from "../../src/scheduling/types.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { answer, callTasks, type RunView, waitForRun } from "../helpers/tasks-plugin.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../helpers/test-workspace.ts";

const WS = TEST_WORKSPACE_ID;
const OWNER = DEV_IDENTITY;
const DAY = 24 * 60 * 60_000;
let testDir: string;
let runtime: Runtime;

const config = (extra: Partial<RuntimeConfig> = {}): RuntimeConfig => ({
  identityProvider: devProvider,
  ...onScriptedAgent(),
  logging: { disabled: true },
  workDir: testDir,
  ...extra,
});

const tasks = async <T>(tool: string, input: Record<string, unknown>) =>
  answer<T>(await callTasks(runtime, OWNER, WS, tool, input));

/** The job as the runtime registered it, its dependencies included. */
function registeredJob(): Job {
  // biome-ignore lint/plugin/double-cast: the scheduler keeps its entries private, and no public call runs a job before its time
  const scheduler = runtime.getScheduler() as unknown as { entries: Map<string, { job: Job }> };
  const job = scheduler.entries.get("runs.retention")?.job;
  if (!job) throw new Error("runs.retention is not registered");
  return job;
}

const slots = () =>
  runtime
    .getScheduler()
    .status()
    .filter((slot) => slot.name === "runs.retention");

/** Move a stored run's end `days` back, with the runtime stopped. */
function age(runId: string, days: number): void {
  const dir = join(testDir, "plugin-data", "tasks", "workspaces", WS);
  const file = join(dir, readdirSync(dir).find((f) => f.endsWith(".jsonl")) as string);
  const ended = new Date(Date.now() - days * DAY).toISOString();
  const lines = readFileSync(file, "utf-8")
    .trim()
    .split("\n")
    .map((line) => {
      const run = JSON.parse(line);
      return JSON.stringify(run.id === runId ? { ...run, completedAt: ended } : run);
    });
  const text = `${lines.join("\n")}\n`;
  writeFileSync(file, text);
  const statePath = join(dir, "state.json");
  const state = JSON.parse(readFileSync(statePath, "utf-8"));
  state.log.length = Buffer.byteLength(text);
  writeFileSync(statePath, JSON.stringify(state));
}

beforeEach(() => {
  testDir = join(tmpdir(), `nimblebrain-run-retention-${Date.now()}-${Math.random()}`);
  mkdirSync(testDir, { recursive: true });
});

afterEach(async () => {
  await runtime?.shutdown();
  rmSync(testDir, { recursive: true, force: true });
}, 30_000);

describe("runs.retention", () => {
  it("deletes the bound plugin's runs past runs.retentionDays and leaves the task's state", async () => {
    runtime = await Runtime.start(config());
    await provisionTestWorkspace(runtime);
    await runtime.ensureWorkspaceRegistry(WS);
    const { task } = await tasks<{ task: { id: string } }>("create", {
      manifest: { name: "Aging", allowedTools: ["*"] },
      body: "say hello",
    });
    const runIds: string[] = [];
    for (let i = 0; i < 2; i++) {
      const { runId } = await tasks<{ runId: string }>("run", { taskId: task.id });
      await waitForRun(runtime, OWNER, WS, runId);
      runIds.push(runId);
    }
    const [old, recent] = runIds as [string, string];
    await runtime.shutdown();
    age(old, 31);
    age(recent, 29);

    runtime = await Runtime.start(config({ runs: { retentionDays: 30 } }));
    await runtime.ensureWorkspaceRegistry(WS);
    const status = () => tasks<{ task: unknown }>("status", { taskId: task.id });
    const runs = async () =>
      (await tasks<{ runs: RunView[] }>("runs", { taskId: task.id })).runs.map((r) => r.id).sort();
    const before = (await status()).task;
    expect(await runs()).toEqual([old, recent].sort());

    const job = registeredJob();
    expect(await job.keys?.()).toEqual([WS]);
    await job.run({
      key: WS,
      signal: new AbortController().signal,
      reason: "boot",
      failures: 0,
    });
    expect(await runs()).toEqual([recent]);
    expect((await status()).task).toEqual(before);
    expect((await callTasks(runtime, OWNER, WS, "run_result", { runId: old })).isError).toBe(true);
  }, 60_000);

  it("waits out the boot delay for each live workspace", async () => {
    const started = Date.now();
    runtime = await Runtime.start(config());
    await provisionTestWorkspace(runtime);
    await runtime.shutdown();
    runtime = await Runtime.start(config());
    for (let i = 0; i < 200 && slots().length === 0; i++) await Bun.sleep(10);
    const [slot] = slots();
    expect(slot).toMatchObject({ key: WS, exclusive: true, lastStart: null });
    expect(slot?.nextAt).toBeGreaterThanOrEqual(started + RUN_RETENTION_BOOT_DELAY_MS);
    expect(slot?.nextAt).toBeLessThan(
      Date.now() + RUN_RETENTION_BOOT_DELAY_MS + RUN_RETENTION_BOOT_SPREAD_MS,
    );
  }, 60_000);

  it("is not registered when no tasks contract is bound", async () => {
    runtime = await Runtime.start(config({ plugins: { tasks: false } }));
    await provisionTestWorkspace(runtime);
    expect(() => registeredJob()).toThrow("not registered");
  }, 60_000);
});
