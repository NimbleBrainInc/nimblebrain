import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import * as acp from "@agentclientprotocol/sdk/unstable";
import type { Counter } from "prom-client";
import { MetricsEventSink } from "../../../src/adapters/metrics-events.ts";
import { StaticToolRouter } from "../../../src/adapters/static-router.ts";
import { llmCallsTotal, llmErrorsTotal } from "../../../src/api/metrics.ts";
import { createAcpRuntime } from "../../../src/execution/acp/acp-runtime.ts";
import type { AcpConnection, AcpDriver } from "../../../src/execution/acp/driver.ts";
import {
  AGENT_MODEL_ERROR_KEY,
  agentModelFailure,
} from "../../../src/execution/acp/drivers/nimblebrain-agent.ts";
import type { ResolvedRun } from "../../../src/execution/types.ts";
import { createScriptedAgent, scriptedDriver } from "../../helpers/acp/scripted-agent.ts";

// Every hosted turn runs on an agent worker, so the LLM error-rate alert reads
// only what the run recorder emits for one: `nb_llm_errors_total` from
// `llm.error`, beside `nb_llm_calls_total` from each priced call's `llm.done`.
// Each case runs a real ACP runtime against an in-process agent, with the
// metrics sink as the run's event sink, so the samples come from the path a
// worker turn takes.

const MODEL = "test:worker-metrics";

function run(): ResolvedRun {
  return {
    runId: `run_${crypto.randomUUID().slice(0, 8)}`,
    conversationId: null,
    system: "",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    tools: [],
    config: {
      model: MODEL,
      maxIterations: 4,
      maxInputTokens: 1000,
      maxOutputTokens: 100,
    },
  };
}

function agent(opts: Parameters<typeof createScriptedAgent>[0]): AcpConnection {
  return {
    async open() {
      return { target: createScriptedAgent(opts), cwd: tmpdir(), close: async () => {} };
    },
  };
}

/** Run one turn with the metrics sink as its event sink; resolves once it settles. */
async function execute(
  driver: AcpDriver,
  opts: Parameters<typeof createScriptedAgent>[0],
): Promise<unknown> {
  const runtime = createAcpRuntime("worker-metrics", driver, agent(opts));
  return runtime
    .execute(run(), {
      tools: new StaticToolRouter([], async () => ({ content: [], isError: false })),
      events: new MetricsEventSink(),
      billSummary: () => {},
    })
    .catch((err: unknown) => err);
}

const answers = { script: () => [{ text: "ok" }] };
const usage = { inputTokens: 10, outputTokens: 2 };

/** nimblebrain-agent's error for a turn whose model call failed with `status`. */
function modelError(status: number, kind?: string): acp.RequestError {
  return new acp.RequestError(-32603, `model call failed with status ${status}`, {
    [AGENT_MODEL_ERROR_KEY]: { status, reason: "overloaded", ...(kind ? { kind } : {}) },
  });
}

/** The driver that reads nimblebrain-agent's model error, on the scripted agent. */
const readsModelErrors: AcpDriver = { ...scriptedDriver(), modelFailure: agentModelFailure };

async function errors(): Promise<number> {
  return counterValue(llmErrorsTotal, { source: "main", model: MODEL });
}

// biome-ignore lint/suspicious/noExplicitAny: prom-client's generic Counter is awkward to type structurally here.
async function counterValue(counter: Counter<any>, labels: Record<string, string>) {
  const metric = await counter.get();
  const series = metric.values.find((s) =>
    Object.entries(labels).every(([k, v]) => s.labels[k] === v),
  );
  return series?.value ?? 0;
}

async function moved<T>(read: () => Promise<T>, act: () => Promise<unknown>) {
  const before = await read();
  await act();
  return { before, after: await read() };
}

describe("a worker turn's model failure", () => {
  test("test_model_call_failure_reported_counts_one_llm_error", async () => {
    const count = await moved(errors, () =>
      execute(readsModelErrors, { ...answers, failTurn: () => modelError(529) }),
    );
    expect(count.after - count.before).toBe(1);
  });

  test("test_key_refusal_counts_one_llm_error", async () => {
    const count = await moved(errors, () =>
      execute(readsModelErrors, { ...answers, failTurn: () => modelError(401, "auth") }),
    );
    expect(count.after - count.before).toBe(1);
  });

  test("test_failure_without_model_error_counts_none", async () => {
    const count = await moved(errors, () =>
      execute(readsModelErrors, { ...answers, failTurn: () => new Error("boom") }),
    );
    expect(count.after - count.before).toBe(0);
  });

  test("test_completed_turn_counts_none", async () => {
    const count = await moved(errors, () => execute(readsModelErrors, answers));
    expect(count.after - count.before).toBe(0);
  });

  test("test_calls_before_failed_call_are_priced", async () => {
    const before = { model: MODEL, purpose: "turn", usage, llmMs: 3_000 } as const;
    const failing: AcpDriver = {
      ...scriptedDriver(),
      modelFailure: () => ({ status: 529, outcome: { calls: [before, before] } }),
    };
    const calls = await moved(
      () => counterValue(llmCallsTotal, { source: "main", model: MODEL }),
      () => execute(failing, { ...answers, failTurn: () => new Error("overloaded") }),
    );
    expect(calls.after - calls.before).toBe(2);
  });
});
