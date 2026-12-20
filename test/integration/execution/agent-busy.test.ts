import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { StaticToolRouter } from "../../../src/adapters/static-router.ts";
import { agentRuntimeFailuresTotal } from "../../../src/api/metrics.ts";
import type { StoredMessage } from "../../../src/conversation/types.ts";
import { createAcpRuntime } from "../../../src/execution/acp/acp-runtime.ts";
import { createNimbleBrainAgentDriver } from "../../../src/execution/acp/drivers/nimblebrain-agent.ts";
import {
  AGENT_BUSY_BACKOFF,
  type BusyBackoff,
  busyDelay,
  createHttpConnection,
} from "../../../src/execution/acp/http-connection.ts";
import {
  AGENT_BUSY_MESSAGE,
  AgentRuntimeError,
} from "../../../src/execution/agent-runtime-error.ts";
import type { ResolvedRun } from "../../../src/execution/types.ts";
import { generateTitle } from "../../../src/history/auto-title.ts";
import { compactConversationMessages } from "../../../src/history/compaction.ts";
import type { EngineEvent } from "../../../src/run/types.ts";
import { completeOnRuntime } from "../../../src/runtime/aux-run.ts";
import { rejectionOf } from "../../helpers/acp/rejection.ts";
import { freePort, type ServedWorker, startWorker } from "../../helpers/acp/worker.ts";
import { type FakeAnthropic, startFakeAnthropic } from "../../helpers/fake-anthropic.ts";

// A worker at its session cap refuses a new connection before anything starts
// (503, `at capacity`, Retry-After). The runtime waits it out with backoff, each
// try a new connection, and fails the run `agent_busy` once the budget is spent.
// A scripted fetch stands in front of a real worker to play the refusals.

const MODEL = "anthropic:claude-sonnet-4-6";

let fake: FakeAnthropic;
let worker: ServedWorker;

beforeAll(async () => {
  fake = startFakeAnthropic({ toolInput: "{}" });
  worker = await startWorker({
    NB_AGENT_AUTH: "none",
    NB_AGENT_MODEL: MODEL,
    ANTHROPIC_API_KEY: "sk-test",
    ANTHROPIC_BASE_URL: fake.baseUrl,
  });
});

afterAll(async () => {
  worker?.proc.kill("SIGKILL");
  await worker?.proc.exited;
  await fake?.close();
});

const run = (signal?: AbortSignal): ResolvedRun => ({
  runId: "run_busy",
  conversationId: null,
  system: "You are an assistant.",
  messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
  tools: [],
  config: {
    model: MODEL,
    maxIterations: 2,
    maxInputTokens: 100_000,
    maxOutputTokens: 1_000,
    ...(signal ? { signal } : {}),
  },
});

const atCapacity = () =>
  new Response("at capacity", {
    status: 503,
    headers: { "retry-after": "1", "content-type": "text/plain" },
  });

/** A fetch that answers a new connection's first request with `refuse` while it returns a response. */
function refusing(refuse: (attempt: number) => Response | undefined): {
  fetch: typeof fetch;
  newConnections: () => number;
} {
  let attempts = 0;
  const handler = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (!new Headers(init?.headers).has("acp-connection-id")) {
      const refusal = refuse(attempts++);
      if (refusal) return refusal;
    }
    return fetch(input, init);
  };
  return { fetch: handler as typeof fetch, newConnections: () => attempts };
}

/** A clock that moves only when the backoff sleeps, recording each wait. */
function fakeClock(): Pick<BusyBackoff, "sleep" | "now"> & { waits: number[] } {
  let now = 0;
  const waits: number[] = [];
  return {
    waits,
    now: () => now,
    sleep: async (ms) => {
      waits.push(ms);
      now += ms;
    },
  };
}

function runtimeFor(fetchImpl: typeof fetch, busyBackoff?: Partial<BusyBackoff>, url = worker.url) {
  return createAcpRuntime(
    "pool",
    createNimbleBrainAgentDriver(),
    createHttpConnection({
      url,
      credential: () => "connection-jwt",
      fetch: fetchImpl,
      ...(busyBackoff ? { busyBackoff } : {}),
    }),
  );
}

function execute(runtime: ReturnType<typeof runtimeFor>, signal?: AbortSignal) {
  const events: EngineEvent[] = [];
  const done = runtime.execute(run(signal), {
    tools: new StaticToolRouter([], async () => ({ content: [], isError: false })),
    events: { emit: (e) => events.push(e) },
    billSummary: () => {},
  });
  return { done, events };
}

describe("a run whose workers are at their session cap", () => {
  test("waits out the refusals, honoring Retry-After, and runs on a new connection", async () => {
    const scripted = refusing((attempt) => (attempt < 3 ? atCapacity() : undefined));
    const clock = fakeClock();
    const { done, events } = execute(runtimeFor(scripted.fetch, clock));

    const result = await done;

    expect(result.stopReason).toBe("complete");
    expect(scripted.newConnections()).toBe(4);
    expect(clock.waits).toHaveLength(3);
    // Never sooner than the worker asked.
    for (const wait of clock.waits) expect(wait).toBeGreaterThanOrEqual(1_000);
    expect(events.some((e) => e.type === "execution.bound")).toBe(true);
  }, 30_000);

  test("fails as agent_busy, in words a person reads, once the budget is spent", async () => {
    const scripted = refusing(() => atCapacity());
    const clock = fakeClock();
    const { done, events } = execute(runtimeFor(scripted.fetch, clock));

    const failure = await rejectionOf(done);

    expect(failure).toBeInstanceOf(AgentRuntimeError);
    expect((failure as AgentRuntimeError).code).toBe("agent_busy");
    expect((failure as Error).message).toBe(AGENT_BUSY_MESSAGE);
    const waited = clock.waits.reduce((a, b) => a + b, 0);
    expect(waited).toBeLessThanOrEqual(AGENT_BUSY_BACKOFF.budgetMs);
    expect(waited).toBeGreaterThan(AGENT_BUSY_BACKOFF.budgetMs / 2);
    expect(scripted.newConnections()).toBe(clock.waits.length + 1);
    // No session opened, so nothing ran.
    expect(events.some((e) => e.type === "execution.bound")).toBe(false);
  });

  test("stops waiting at once when the run is aborted during the backoff", async () => {
    const scripted = refusing(() => atCapacity());
    const controller = new AbortController();
    // The real sleep: the abort must cut a wait short, not outlast it.
    const { done } = execute(runtimeFor(scripted.fetch), controller.signal);
    await Bun.sleep(50);
    const aborted = performance.now();
    controller.abort(new DOMException("stopped", "AbortError"));

    const failure = await rejectionOf(done);

    expect(performance.now() - aborted).toBeLessThan(500);
    expect((failure as DOMException).name).toBe("AbortError");
    expect(scripted.newConnections()).toBe(1);
  });

  test("a draining worker's 503 is not waited out: it fails as it did, agent_unreachable", async () => {
    const scripted = refusing(() => new Response("draining", { status: 503 }));
    const clock = fakeClock();

    const failure = await rejectionOf(execute(runtimeFor(scripted.fetch, clock)).done);

    expect((failure as AgentRuntimeError).code).toBe("agent_unreachable");
    expect(clock.waits).toEqual([]);
  });

  test("a worker nothing listens on is still agent_unreachable", async () => {
    const clock = fakeClock();
    const runtime = runtimeFor(fetch, clock, `http://127.0.0.1:${freePort()}/acp`);

    const failure = await rejectionOf(execute(runtime).done);

    expect((failure as AgentRuntimeError).code).toBe("agent_unreachable");
    expect(clock.waits).toEqual([]);
  });

  test("the probe asks once, and reports a full worker as agent_busy", async () => {
    const scripted = refusing(() => atCapacity());
    const clock = fakeClock();
    const runtime = runtimeFor(scripted.fetch, clock);

    const failure = await rejectionOf(runtime.probe?.() ?? Promise.resolve());

    expect((failure as AgentRuntimeError).code).toBe("agent_busy");
    expect(scripted.newConnections()).toBe(1);
    expect(clock.waits).toEqual([]);
  });
});

describe("the wait between tries", () => {
  const at = (random: number): BusyBackoff => ({ ...AGENT_BUSY_BACKOFF, random: () => random });

  test("doubles from the base up to the cap, plus up to half again of jitter", () => {
    expect([0, 1, 2, 3, 4, 5].map((n) => busyDelay(at(0), n, 0))).toEqual([
      250, 500, 1_000, 2_000, 4_000, 4_000,
    ]);
    expect(busyDelay(at(0.999), 4, 0)).toBe(5_998);
  });

  test("is never shorter than the worker's Retry-After, held to the cap", () => {
    expect(busyDelay(at(0), 0, 1_000)).toBe(1_000);
    expect(busyDelay(at(0), 0, 60_000)).toBe(4_000);
  });
});

/** `nb_agent_runtime_failures_total{code="agent_busy", source}`. */
async function busyCount(source: string): Promise<number> {
  const metric = await agentRuntimeFailuresTotal.get();
  return (
    metric.values.find((v) => v.labels.code === "agent_busy" && v.labels.source === source)
      ?.value ?? 0
  );
}

// The door's own model work (ADR-0088) runs as an internal run, which never
// waits for a worker: a full pool fails it at once, the title falls back to one
// cut from the message, the fold is skipped, and the failure counts under its
// work's source.
describe("the door's own model work on a full pool", () => {
  test("a title tries each worker once, waits for none, and falls back", async () => {
    const scripted = refusing(() => atCapacity());
    const clock = fakeClock();
    const before = await busyCount("title");
    const started = performance.now();

    const title = await generateTitle(
      completeOnRuntime({
        runtime: runtimeFor(scripted.fetch, clock),
        model: MODEL,
        source: "title",
      }),
      "Plan the quarterly review with the finance team",
      "",
    );

    expect(title).toBe("Plan the quarterly review with the finance team");
    expect(clock.waits).toEqual([]);
    expect(scripted.newConnections()).toBe(1);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(await busyCount("title")).toBe(before + 1);
  });

  test("a fold is skipped, and the turn keeps its full history", async () => {
    const scripted = refusing(() => atCapacity());
    const clock = fakeClock();
    const before = { compaction: await busyCount("compaction"), turn: await busyCount("turn") };
    const history: StoredMessage[] = [];
    for (let i = 0; i < 6; i++) {
      history.push({
        role: "user",
        content: [{ type: "text", text: `question ${i} ${"x".repeat(4_000)}` }],
        timestamp: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      });
      history.push({
        role: "assistant",
        content: [{ type: "text", text: `answer ${i} ${"y".repeat(4_000)}` }],
        timestamp: new Date(Date.UTC(2026, 0, 1, 0, i, 30)).toISOString(),
      });
    }
    const errors: unknown[] = [];
    const folded: unknown[] = [];

    const out = await compactConversationMessages(
      completeOnRuntime({
        runtime: runtimeFor(scripted.fetch, clock),
        model: MODEL,
        source: "compaction",
      }),
      history,
      {
        budget: 2_000,
        now: new Date().toISOString(),
        onEvent: (e) => folded.push(e),
        onError: (err) => errors.push(err),
      },
    );

    expect(out).toBe(history);
    expect(folded).toEqual([]);
    expect((errors[0] as AgentRuntimeError).code).toBe("agent_busy");
    expect(clock.waits).toEqual([]);
    expect(await busyCount("compaction")).toBe(before.compaction + 1);
    expect(await busyCount("turn")).toBe(before.turn);
  });
});
