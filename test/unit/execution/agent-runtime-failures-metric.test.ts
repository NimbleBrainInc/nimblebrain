import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { MetricsEventSink } from "../../../src/adapters/metrics-events.ts";
import { StaticToolRouter } from "../../../src/adapters/static-router.ts";
import { agentRuntimeFailuresTotal } from "../../../src/api/metrics.ts";
import { createAcpRuntime } from "../../../src/execution/acp/acp-runtime.ts";
import type {
  AcpConnection,
  AcpConnectionTarget,
  AcpDriver,
} from "../../../src/execution/acp/driver.ts";
import type { ResolvedRun } from "../../../src/execution/types.ts";
import { rejectionOf } from "../../helpers/acp/rejection.ts";
import { createScriptedAgent, scriptedDriver } from "../../helpers/acp/scripted-agent.ts";

// `nb_agent_runtime_failures_total` counts a run its agent runtime failed, once,
// by code, from the run's `run.error`, under source `turn`. Each case runs a real ACP runtime against
// an in-process agent or a broken transport, with the metrics sink as the run's
// event sink, so the count comes from the path every door's run takes.

const CODES = [
  "agent_busy",
  "agent_unreachable",
  "agent_contract_mismatch",
  "agent_model_unavailable",
  "agent_connection_lost",
  "agent_other",
] as const;

/** Each code's count for a turn (`source` `turn`): every run here is one. */
async function counts(): Promise<Record<string, number>> {
  const metric = await agentRuntimeFailuresTotal.get();
  return Object.fromEntries(
    metric.values
      .filter((s) => s.labels.source === "turn")
      .map((s) => [String(s.labels.code), s.value]),
  );
}

/** How each code moved across `act`. */
async function deltas(act: () => Promise<unknown>): Promise<Record<string, number>> {
  const before = await counts();
  await act();
  const after = await counts();
  return Object.fromEntries(CODES.map((c) => [c, (after[c] ?? 0) - (before[c] ?? 0)]));
}

const none = Object.fromEntries(CODES.map((c) => [c, 0]));

function run(signal?: AbortSignal): ResolvedRun {
  return {
    runId: `run_${crypto.randomUUID().slice(0, 8)}`,
    conversationId: null,
    system: "",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    tools: [],
    config: {
      model: "test:echo",
      maxIterations: 1,
      maxInputTokens: 1000,
      maxOutputTokens: 100,
      ...(signal ? { signal } : {}),
    },
  };
}

/** Execute one run with the metrics sink as its event sink; resolves once it settles. */
async function execute(
  driver: AcpDriver,
  connection: AcpConnection,
  signal?: AbortSignal,
): Promise<unknown> {
  const runtime = createAcpRuntime("metric-acp", driver, connection);
  return rejectionOf(
    runtime.execute(run(signal), {
      tools: new StaticToolRouter([], async () => ({ content: [], isError: false })),
      events: new MetricsEventSink(),
      billSummary: () => {},
    }),
  );
}

/** A transport the worker closed before answering anything, marked as `marks` says. */
function closedTransport(marks: Pick<AcpConnectionTarget, "busy" | "lost"> = {}): AcpConnection {
  return {
    async open() {
      const target: acp.Stream = {
        readable: new ReadableStream({ start: (c) => c.close() }),
        writable: new WritableStream(),
      };
      return { target, cwd: tmpdir(), close: async () => {}, ...marks };
    },
  };
}

/** A transport the worker holds open and never answers on, marked as `marks` says. */
function silentTransport(marks: Pick<AcpConnectionTarget, "busy" | "lost"> = {}): AcpConnection {
  return {
    async open() {
      const target: acp.Stream = {
        readable: new ReadableStream(),
        writable: new WritableStream(),
      };
      return { target, cwd: tmpdir(), close: async () => {}, ...marks };
    },
  };
}

/** The scripted agent, in this process. */
function agent(opts: Parameters<typeof createScriptedAgent>[0]): AcpConnection {
  return {
    async open() {
      return { target: createScriptedAgent(opts), cwd: tmpdir(), close: async () => {} };
    },
  };
}

const answers = { script: () => [{ text: "ok" }] };

describe("nb_agent_runtime_failures_total", () => {
  test("a run no worker had room for counts once as agent_busy", async () => {
    const moved = await deltas(() =>
      execute(scriptedDriver(), closedTransport({ busy: () => true })),
    );
    expect(moved).toEqual({ ...none, agent_busy: 1 });
  });

  test("a run whose worker never answered counts once as agent_unreachable", async () => {
    const moved = await deltas(() => execute(scriptedDriver(), closedTransport()));
    expect(moved).toEqual({ ...none, agent_unreachable: 1 });
  });

  test("a run whose agent the driver refuses counts once as agent_contract_mismatch", async () => {
    const driver: AcpDriver = { ...scriptedDriver(), admit: () => "it speaks an older contract" };
    const moved = await deltas(() => execute(driver, agent(answers)));
    expect(moved).toEqual({ ...none, agent_contract_mismatch: 1 });
  });

  test("a run whose worker went away counts once as agent_connection_lost", async () => {
    const moved = await deltas(() =>
      execute(scriptedDriver(), closedTransport({ lost: () => true })),
    );
    expect(moved).toEqual({ ...none, agent_connection_lost: 1 });
  });

  test("a failure the agent classified counts as agent_other, not a series of its own", async () => {
    const driver: AcpDriver = {
      ...scriptedDriver(),
      agentFailure: () => ({ code: "signed_out", message: "Sign in again." }),
    };
    const moved = await deltas(() =>
      execute(driver, agent({ ...answers, failTurn: () => new Error("signed out") })),
    );
    expect(moved).toEqual({ ...none, agent_other: 1 });
  });

  test("a run cancelled by its own signal does not count, even on a worker marked busy", async () => {
    const controller = new AbortController();
    const moved = await deltas(async () => {
      const settled = execute(
        scriptedDriver(),
        silentTransport({ busy: () => true }),
        controller.signal,
      );
      setTimeout(() => controller.abort(), 20);
      await settled;
    });
    expect(moved).toEqual(none);
  });

  test("a failure that is not the agent runtime's does not count", async () => {
    const moved = await deltas(() =>
      execute(scriptedDriver(), agent({ ...answers, failTurn: () => new Error("boom") })),
    );
    expect(moved).toEqual(none);
  });
});
