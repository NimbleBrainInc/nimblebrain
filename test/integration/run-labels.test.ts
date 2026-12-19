/**
 * Run labels, end to end (ADR-0084): a run started through the door with
 * labels writes them on every ledger line it produces, its model calls and its
 * connector call and that call's usage report alike, and `usage__report` reads
 * them back filtered and grouped. A run whose labels are out of bounds is
 * refused before it writes anything. A task's runs, through the real tasks
 * plugin and run worker, carry the labels its work spec names: `task`, `batch`
 * for a batch's runs, and each input property its definition maps.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { textContent } from "../../src/engine/content-helpers.ts";
import type { ToolResult } from "../../src/engine/types.ts";
import { DEV_IDENTITY } from "../../src/identity/providers/dev.ts";
import { RunLabelsInvalidError } from "../../src/runtime/errors.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import type { Tool, ToolSource } from "../../src/tools/types.ts";
import { aggregateUsage } from "../../src/usage/aggregate.ts";
import { usageMonthDir, usageMonthOf } from "../../src/usage/paths.ts";
import { USAGE_META_KEY } from "../../src/usage/tool-report.ts";
import type { UsageLedgerEntry } from "../../src/usage/types.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { createEchoModel } from "../helpers/echo-model.ts";
import { answer, callTasks, eventually, waitForRun } from "../helpers/tasks-plugin.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../helpers/test-workspace.ts";

const SOURCE = "metered";
const TOOL = `${SOURCE}__search`;
const LABELS = { campaign: "spring", lead: "acme" };

/** A connector whose results carry a usage report. */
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
          items: [{ meter: "search.request", quantity: "1", unit: "request", status: "final" }],
        },
      },
    };
  }
}

let runtime: Runtime;
let workDir: string;

beforeAll(async () => {
  workDir = mkdtempSync(join(tmpdir(), "nb-run-labels-"));
  runtime = await Runtime.start({
    identityProvider: devProvider,
    ...onScriptedAgent(
      createEchoModel({
        responses: [
          { toolCalls: [{ toolCallId: "call-1", toolName: TOOL, input: "{}" }] },
          { text: "done" },
        ],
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

/** Every ledger line this month, across shards. */
function ledgerLines(): UsageLedgerEntry[] {
  const dir = usageMonthDir(workDir, usageMonthOf(new Date()));
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .flatMap((f) =>
      readFileSync(join(dir, f), "utf-8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as UsageLedgerEntry),
    );
}

describe("a run started with labels", () => {
  it("writes them on its model, tool usage and call lines", async () => {
    const result = await runtime.executeTask({
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      prompt: "search",
      trigger: "schedule",
      allowedTools: [`${SOURCE}__*`],
      labels: LABELS,
    });
    expect(result.toolCalls.find((c) => c.name === TOOL)?.ok).toBe(true);

    const lines = ledgerLines().filter((l) => l.runId === result.runId);
    const kinds = new Set(lines.map((l) => l.kind ?? "model"));
    expect(kinds).toEqual(new Set(["model", "tool", "call"]));
    for (const line of lines) expect(line.labels).toEqual(LABELS);

    const report = await aggregateUsage(workDir, "month", "label", {
      labelKey: "campaign",
      toolGroupBy: "label",
      toolLabelKey: "lead",
      filters: { labels: { campaign: "spring" } },
    });
    expect(report.labelKeys).toEqual(["campaign", "lead"]);
    expect(report.breakdown.map((r) => r.key)).toEqual(["spring"]);
    expect(report.tools.map((r) => [r.key, r.server, r.quantity])).toEqual([["acme", SOURCE, "1"]]);
    expect(report.calls.map((r) => [r.key, r.server, r.calls])).toEqual([["acme", SOURCE, 1]]);
  });

  it("is refused before it starts when its labels are out of bounds", async () => {
    const before = ledgerLines().length;
    const refusal = await runtime
      .executeTask({
        identity: DEV_IDENTITY,
        workspaceId: TEST_WORKSPACE_ID,
        prompt: "search",
        labels: { Campaign: "spring" },
      })
      .catch((err: unknown) => err);
    expect(refusal).toBeInstanceOf(RunLabelsInvalidError);
    expect(ledgerLines()).toHaveLength(before);
  });
});

describe("a task's runs", () => {
  const tasks = (tool: string, input: Record<string, unknown>) =>
    callTasks(runtime, DEV_IDENTITY, TEST_WORKSPACE_ID, tool, input);
  const id = { type: "string", minLength: 1, maxLength: 64 };

  async function labelledTask(name: string): Promise<string> {
    const saved = answer<{ task: { id: string } }>(
      await tasks("create", {
        manifest: {
          name,
          allowedTools: ["*"],
          inputSchema: {
            type: "object",
            properties: { leadId: id, campaignId: id, note: { type: "string" } },
            required: ["leadId"],
          },
          labels: { lead: "leadId", campaign: "campaignId" },
        },
        body: "follow up",
      }),
    );
    return saved.task.id;
  }

  it("carry task and each mapped input property on every ledger line", async () => {
    const taskId = await labelledTask("Follow up a lead");
    const { runId } = answer<{ runId: string }>(
      await tasks("run", { taskId, input: { leadId: "lead-7", note: "not a label" } }),
    );
    const { run } = await waitForRun(runtime, DEV_IDENTITY, TEST_WORKSPACE_ID, runId);
    expect(run.execution).toBe("completed");
    const lines = ledgerLines().filter((l) => l.runId === runId);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line.labels).toEqual({ task: taskId, lead: "lead-7" });
  }, 30_000);

  it("of a batch carry batch too", async () => {
    const taskId = await labelledTask("Follow up each lead");
    const started = answer<{ batch: { id: string } }>(
      await tasks("run_batch", {
        taskId,
        items: [
          { leadId: "lead-1", campaignId: "spring" },
          { leadId: "lead-2", campaignId: "spring" },
        ],
      }),
    );
    const batchId = started.batch.id;
    await eventually(
      async () =>
        answer<{ batch: { state: string } }>(await tasks("batch", { batchId })).batch.state ===
        "completed",
      30_000,
      "the batch to complete",
    );
    const lines = ledgerLines().filter((l) => l.labels?.batch === batchId);
    const leads = new Set(lines.map((l) => l.labels?.lead));
    expect(leads).toEqual(new Set(["lead-1", "lead-2"]));
    for (const line of lines) {
      expect(line.labels).toEqual({
        task: taskId,
        batch: batchId,
        lead: String(line.labels?.lead),
        campaign: "spring",
      });
    }
  }, 40_000);
});
