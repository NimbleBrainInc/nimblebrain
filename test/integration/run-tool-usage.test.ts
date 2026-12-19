/**
 * A task run's tool usage, end to end (ADR-0084): a connector reports what each
 * call used on its result, the run sums it per server, meter, unit and
 * currency, the run worker sends it in the outcome, and the real tasks plugin
 * returns it on the run (`run_result`, `runs`), on each batch item and summed
 * on the batch, apart from the run's model cost.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { textContent } from "../../src/engine/content-helpers.ts";
import type { ToolResult } from "../../src/engine/types.ts";
import { DEV_IDENTITY } from "../../src/identity/providers/dev.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import type { Tool, ToolSource } from "../../src/tools/types.ts";
import { USAGE_META_KEY } from "../../src/usage/tool-report.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { createEchoModel } from "../helpers/echo-model.ts";
import { answer, callTasks, eventually, waitForRun } from "../helpers/tasks-plugin.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../helpers/test-workspace.ts";

const SOURCE = "acme-search";
const TOOL = `${SOURCE}__search`;

/** A connector whose every result reports one priced request and two unpriced pages. */
class MeteredSource implements ToolSource {
  readonly name = SOURCE;
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async tools(): Promise<Tool[]> {
    return [
      {
        name: TOOL,
        description: "Searches",
        inputSchema: { type: "object", properties: {} },
        source: `mcp:${SOURCE}`,
      },
    ];
  }
  async execute(): Promise<ToolResult> {
    return {
      content: textContent("found"),
      isError: false,
      _meta: {
        [USAGE_META_KEY]: {
          items: [
            {
              meter: "search.request",
              quantity: "1",
              unit: "request",
              status: "final",
              cost: { amount: "0.0021", unit: "USD" },
            },
            { meter: "page.render", quantity: "2", unit: "page", status: "estimated" },
          ],
        },
      },
    };
  }
}

const search = { toolCalls: [{ toolCallId: "call", toolName: TOOL, input: "{}" }] };
const done = { text: "done" };

let runtime: Runtime;
let workDir: string;

beforeAll(async () => {
  workDir = mkdtempSync(join(tmpdir(), "nb-run-tool-usage-"));
  runtime = await Runtime.start({
    identityProvider: devProvider,
    // The task's run searches twice; each batch item's run once.
    ...onScriptedAgent(
      createEchoModel({
        responses: [search, search, done, search, done, search, done],
      }),
    ),
    logging: { disabled: true },
    workDir,
    telemetry: { enabled: false },
  });
  await provisionTestWorkspace(runtime);
  runtime.getRegistryForWorkspace(TEST_WORKSPACE_ID).addSource(new MeteredSource());
});

afterAll(async () => {
  await runtime.shutdown();
  rmSync(workDir, { recursive: true, force: true });
});

const tasks = (tool: string, input: Record<string, unknown>) =>
  callTasks(runtime, DEV_IDENTITY, TEST_WORKSPACE_ID, tool, input);

/** The rows `n` calls of the source sum to. */
const rows = (n: number) => [
  {
    server: SOURCE,
    meter: "search.request",
    unit: "request",
    quantity: String(n),
    cost: { amount: (0.0021 * n).toFixed(4), unit: "USD" },
    entries: n,
    unpricedEntries: 0,
  },
  {
    server: SOURCE,
    meter: "page.render",
    unit: "page",
    quantity: String(2 * n),
    entries: n,
    unpricedEntries: n,
  },
];

describe("a task run whose connector reports usage", () => {
  it("ends with its tool usage on the run, apart from its model cost", async () => {
    const { task } = answer<{ task: { id: string } }>(
      await tasks("create", { manifest: { name: "Search", allowedTools: ["*"] }, body: "search" }),
    );
    const { runId } = answer<{ runId: string }>(await tasks("run", { taskId: task.id }));
    const { run } = await waitForRun(runtime, DEV_IDENTITY, TEST_WORKSPACE_ID, runId);
    expect(run.execution).toBe("completed");
    const read = answer<{ run: { toolUsage?: unknown; costUsd?: number } }>(
      await tasks("run_result", { runId }),
    );
    expect(read.run.toolUsage).toEqual(rows(2));
    expect(typeof read.run.costUsd).toBe("number");
    const listed = answer<{ runs: Array<{ id: string; toolUsage?: unknown }> }>(
      await tasks("runs", { taskId: task.id }),
    );
    expect(listed.runs.find((r) => r.id === runId)?.toolUsage).toEqual(rows(2));
  }, 30_000);

  it("of a batch sums each item's runs, and the batch its items'", async () => {
    const { task } = answer<{ task: { id: string } }>(
      await tasks("create", { manifest: { name: "Search each", allowedTools: ["*"] }, body: "go" }),
    );
    const { batch } = answer<{ batch: { id: string } }>(
      await tasks("run_batch", { taskId: task.id, items: [{}, {}], concurrency: 1 }),
    );
    await eventually(
      async () =>
        answer<{ batch: { state: string } }>(await tasks("batch", { batchId: batch.id })).batch
          .state === "completed",
      30_000,
      "the batch to complete",
    );
    const page = answer<{
      batch: { toolUsage?: unknown };
      results: Array<{ toolUsage?: unknown }>;
    }>(await tasks("batch", { batchId: batch.id, results: true }));
    expect(page.results.map((r) => r.toolUsage)).toEqual([rows(1), rows(1)]);
    expect(page.batch.toolUsage).toEqual(rows(2));
  }, 40_000);
});
