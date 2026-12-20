import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import * as acp from "@agentclientprotocol/sdk/unstable";
import type { Counter, Histogram } from "prom-client";
import { MetricsEventSink } from "../../../src/adapters/metrics-events.ts";
import { StaticToolRouter } from "../../../src/adapters/static-router.ts";
import { llmErrorsTotal, llmTtftSeconds } from "../../../src/api/metrics.ts";
import { createAcpRuntime } from "../../../src/execution/acp/acp-runtime.ts";
import type {
  AcpConnection,
  AcpDriver,
  ReportedModelCall,
} from "../../../src/execution/acp/driver.ts";
import {
  AGENT_MODEL_ERROR_KEY,
  agentModelFailure,
} from "../../../src/execution/acp/drivers/nimblebrain-agent.ts";
import type { ResolvedRun } from "../../../src/execution/types.ts";
import { createScriptedAgent, scriptedDriver } from "../../helpers/acp/scripted-agent.ts";

// Every hosted turn runs on an agent worker, so the LLM alerts read only what
// the run recorder emits for one: `nb_llm_errors_total` from `llm.error`, and
// `nb_llm_ttft_seconds` from the `ttftMs` on each call's `llm.done`. Each case
// runs a real ACP runtime against an in-process agent, with the metrics sink as
// the run's event sink, so the samples come from the path a worker turn takes.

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

/** A driver that reads the agent's calls as `calls`, whatever the response carries. */
function reporting(calls: ReportedModelCall[]): AcpDriver {
  return { ...scriptedDriver(), outcome: () => ({ calls }) };
}

/** nimblebrain-agent's error for a turn whose model call failed with `status`. */
function modelError(status: number): acp.RequestError {
  return new acp.RequestError(-32603, `model call failed with status ${status}`, {
    [AGENT_MODEL_ERROR_KEY]: { status, reason: "overloaded" },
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

/** The TTFT histogram's `sum` or `count` for the test model. */
async function ttft(suffix: "sum" | "count"): Promise<number> {
  // biome-ignore lint/suspicious/noExplicitAny: prom-client's generic Histogram is awkward to type structurally here.
  const metric = await (llmTtftSeconds as Histogram<any>).get();
  const want = `nb_llm_ttft_seconds_${suffix}`;
  const series = metric.values.find(
    (s) =>
      (s as { metricName?: string }).metricName === want &&
      s.labels.model === MODEL &&
      s.labels.source === "main",
  );
  return series?.value ?? 0;
}

async function moved<T>(read: () => Promise<T>, act: () => Promise<unknown>) {
  const before = await read();
  await act();
  return { before, after: await read() };
}

describe("a worker turn's time to first token", () => {
  test("test_reported_ttft_each_call_observed", async () => {
    const calls: ReportedModelCall[] = [
      { model: MODEL, purpose: "turn", usage, llmMs: 4_000, ttftMs: 1_200 },
      { model: MODEL, purpose: "turn", usage, llmMs: 2_000, ttftMs: 300 },
    ];
    const count = await moved(
      () => ttft("count"),
      () => execute(reporting(calls), answers),
    );
    expect(count.after - count.before).toBe(2);
  });

  test("test_reported_ttft_value_observed_in_seconds", async () => {
    const calls: ReportedModelCall[] = [
      { model: MODEL, purpose: "turn", usage, llmMs: 4_000, ttftMs: 1_500 },
    ];
    const sum = await moved(
      () => ttft("sum"),
      () => execute(reporting(calls), answers),
    );
    expect(sum.after - sum.before).toBeCloseTo(1.5, 5);
  });

  test("test_call_without_ttft_not_observed", async () => {
    const calls: ReportedModelCall[] = [
      { model: MODEL, purpose: "turn", usage, llmMs: 4_000 },
      { model: MODEL, purpose: "turn", usage, llmMs: 4_000, ttftMs: -5 },
      { model: MODEL, purpose: "summary", usage, llmMs: 900, ttftMs: 100 },
    ];
    const count = await moved(
      () => ttft("count"),
      () => execute(reporting(calls), answers),
    );
    expect(count.after - count.before).toBe(0);
  });
});

describe("a worker turn's model failure", () => {
  test("test_model_call_failure_reported_counts_one_llm_error", async () => {
    const count = await moved(errors, () =>
      execute(readsModelErrors, { ...answers, failTurn: () => modelError(529) }),
    );
    expect(count.after - count.before).toBe(1);
  });

  test("test_key_refusal_counts_one_llm_error", async () => {
    const count = await moved(errors, () =>
      execute(readsModelErrors, { ...answers, failTurn: () => modelError(401) }),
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

  test("test_calls_before_failed_call_are_counted_and_timed", async () => {
    const before = { model: MODEL, purpose: "turn", usage, llmMs: 3_000, ttftMs: 700 } as const;
    const failing: AcpDriver = {
      ...scriptedDriver(),
      modelFailure: () => ({ status: 529, outcome: { calls: [before, before] } }),
    };
    const ttftCount = await moved(
      () => ttft("count"),
      () => execute(failing, { ...answers, failTurn: () => new Error("overloaded") }),
    );
    expect(ttftCount.after - ttftCount.before).toBe(2);
  });
});
