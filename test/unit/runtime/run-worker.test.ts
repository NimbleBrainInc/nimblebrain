import { afterEach, describe, expect, it, jest, spyOn } from "bun:test";
import type * as metrics from "../../../src/api/metrics.ts";
import { metricsRegistry, TASK_RUN_STATUSES, TASK_RUN_TRIGGERS } from "../../../src/api/metrics.ts";
import { AgentConnectionLostError } from "../../../src/execution/acp/connection-lost.ts";
import {
  AGENT_BUSY_MESSAGE,
  AgentRuntimeError,
} from "../../../src/execution/agent-runtime-error.ts";
import { ModelCallError } from "../../../src/model/model-call-error.ts";
import { log } from "../../../src/observability/log.ts";
import type {
  UnattendedDispatchOptions,
  UnattendedDispatchResult,
} from "../../../src/orchestrator/unattended-dispatch.ts";
import { contractSchemas } from "../../../src/plugins/contract-answers.ts";
import { loadContracts } from "../../../src/plugins/contracts.ts";
import type {
  RunConsent,
  RunConsentKey,
  RunConsents,
} from "../../../src/providers/consent/types.ts";
import type { Claim, EnqueueRequest, WorkQueue } from "../../../src/providers/queue/types.ts";
import { createRunAdmission } from "../../../src/runtime/admission.ts";
import { BudgetNeedsGatewayError, RunLabelsInvalidError } from "../../../src/runtime/errors.ts";
import { createRunConsentLedger } from "../../../src/runtime/run-consent.ts";
import {
  createRecentKeys,
  createRunWorker,
  DUE_BACKSTOP_MS,
  DUE_DEADLINE_MS,
  DUE_HORIZON_MS,
  DUE_JITTER,
  DUE_RETRY_MS,
  type RecordedRun,
  RUN_ITEM_KIND,
  type RunOutcome,
  type RunWorker,
  runStatus,
  serializedSize,
  type TasksServer,
  WORK_INPUT_MAX_BYTES,
  WORK_OUTPUT_SCHEMA_MAX_BYTES,
} from "../../../src/runtime/run-worker.ts";
import { createSpendBalances } from "../../../src/runtime/spend.ts";
import type { TaskRequest, TaskResult } from "../../../src/runtime/types.ts";
import { createFakeClock, type FakeClock } from "../../../src/scheduling/fake-clock.ts";
import { createScheduler } from "../../../src/scheduling/scheduler.ts";
import { MIN_RUN_GAP_MS, type Scheduler } from "../../../src/scheduling/types.ts";
import type { MeteredRun } from "../../../src/usage/aggregate.ts";
import { emptyUsage, type RunToolUsage } from "../../../src/usage/types.ts";

/** The tasks contract's schemas: every fake answer is held to them, as `BoundServer.call` holds a server's. */
const TASKS_DOCUMENT = loadContracts().get("ai.nimblebrain.tasks")?.document;
if (!TASKS_DOCUMENT) throw new Error("the repository has no tasks contract document");
const tasksAnswers = contractSchemas(TASKS_DOCUMENT);

const WS = "ws-a";
const OWNER = "user-a";
const TASK = "task_1";

/** Run consents in memory, keyed as the provider keys them: enough for the ledger's lookups. */
function memoryConsents(): RunConsents {
  const records = new Map<string, RunConsent>();
  const name = (k: RunConsentKey) =>
    JSON.stringify([k.contract, k.workspaceId, k.ownerId, k.subject]);
  return {
    multiProcess: false,
    put: async (key, consent) => {
      records.set(name(key), { tools: [...consent.tools] });
    },
    get: async (key) => records.get(name(key)) ?? null,
    deleteWorkspace: async () => {},
    close: async () => {},
  };
}

/** An in-memory work queue: any pending item is claimable at once; settles are recorded. */
function fakeQueue() {
  interface Item {
    id: string;
    kind: string;
    payload: unknown;
    token: number;
    attempt: number;
    state: "pending" | "claimed" | "done";
  }
  const items: Item[] = [];
  const completed: string[] = [];
  const failed: Array<{ id: string; error: string }> = [];
  let next = 0;
  const queue: WorkQueue = {
    multiProcess: false,
    async enqueue(item: EnqueueRequest) {
      const id = `item-${++next}`;
      items.push({
        id,
        kind: item.kind,
        payload: item.payload,
        token: 0,
        attempt: 0,
        state: "pending",
      });
      return { id, created: true };
    },
    async claim(request) {
      const item = items.find((i) => i.state === "pending" && request.kinds.includes(i.kind));
      if (!item) return null;
      item.state = "claimed";
      item.attempt++;
      item.token++;
      return {
        id: item.id,
        kind: item.kind,
        payload: item.payload,
        attempt: item.attempt,
        token: item.token,
        leaseUntil: new Date(Date.now() + 60_000).toISOString(),
      };
    },
    async extend(claim: Claim) {
      return claim;
    },
    async complete(claim: Claim) {
      const item = items.find((i) => i.id === claim.id);
      if (item) item.state = "done";
      completed.push(claim.id);
    },
    async fail(claim: Claim, options) {
      const item = items.find((i) => i.id === claim.id);
      if (item) item.state = options.retryAt ? "pending" : "done";
      failed.push({ id: claim.id, error: options.error });
    },
    async close() {},
  };
  const add = (ref: string) =>
    queue.enqueue({
      scope: WS,
      kind: RUN_ITEM_KIND,
      payload: { workspaceId: WS, ref },
      idempotencyKey: ref,
    });
  return { queue, items, completed, failed, add };
}

function taskResult(runId: string): TaskResult {
  return {
    output: "done",
    runId,
    toolCalls: [],
    stopReason: "complete",
    usage: { ...emptyUsage(), model: "test", llmMs: 0, iterations: 1 },
    costUsd: 0,
    filesWritten: [],
  };
}

/** What `due` answers when nothing is owed. */
const nothingDue = { occurrences: [], cancel: [], nextCursor: null, nextAt: null };

type Handler = (args: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** A worker over a fake tasks server whose private calls the test answers. */
function harness(
  handlers: { begin_run: Handler; end_run?: Handler; record_delivery?: Handler },
  opts: {
    isMember?: () => Promise<boolean>;
    consent?: (
      workspaceId: string,
      ownerId: string,
      subject: string,
      signal: AbortSignal,
    ) => Promise<RunConsent | null>;
    execute?: (request: TaskRequest) => Promise<TaskResult>;
    workspaceIds?: () => Promise<string[]>;
    onWorkspaceCreated?: (listener: (workspaceId: string) => void) => () => void;
    /** The scheduler's clock and the worker's; default the process's (jest's, under fake timers). */
    clock?: FakeClock;
    /** What `due` answers each workspace; default nothing due and no `nextAt`. */
    due?: (
      workspaceId: string,
      args: Record<string, unknown>,
    ) => Record<string, unknown> | Promise<Record<string, unknown>>;
    queue?: WorkQueue;
    dispatch?: (opts: UnattendedDispatchOptions) => Promise<UnattendedDispatchResult>;
    metered?: () => MeteredRun | undefined;
    /** Waited for before a notice is written, as the kernel's read of its owner is. */
    beforeDeliver?: () => Promise<void>;
  } = {},
) {
  const spend = createSpendBalances();
  const q = fakeQueue();
  const ends: Array<{ runId: string; outcome: RunOutcome }> = [];
  /** Each `record_delivery` the worker made, and each delivery it dispatched, in order. */
  const records: Array<Record<string, unknown>> = [];
  const dispatched: UnattendedDispatchOptions[] = [];
  const delivered: Array<{ workspaceId: string; notices: unknown[] }> = [];
  /** Each owner told a delivery's outcome was recorded, with its workspace. */
  const recorded: Array<{ workspaceId: string; ownerId: string }> = [];
  /** The workspace of each `due` call and each hint watch opened, in order. */
  const dues: string[] = [];
  const watches: string[] = [];
  /** What each call was given beside its arguments, in call order. */
  const callOpts: Array<{ tool: string; signal?: AbortSignal; deadlineMs?: number }> = [];
  let connection = {};
  const reconnectListeners = new Set<() => void>();
  const hintListeners = new Set<(uri: string) => void>();
  const answer = async (tool: string, args: Record<string, unknown>, workspaceId: string) => {
    if (tool === "due") {
      dues.push(workspaceId);
      return opts.due ? opts.due(workspaceId, args) : { ...nothingDue };
    }
    if (tool === "begin_run") return handlers.begin_run(args);
    if (tool === "end_run") {
      ends.push({ runId: args.runId as string, outcome: args.outcome as RunOutcome });
      return handlers.end_run ? handlers.end_run(args) : { notices: [] };
    }
    if (tool === "record_delivery") {
      records.push(args);
      return handlers.record_delivery ? handlers.record_delivery(args) : { notices: [] };
    }
    throw new Error(`unexpected call ${tool}`);
  };
  const server: TasksServer = {
    async call(tool, args, scope, opts) {
      callOpts.push({ tool, ...opts });
      // As `BoundServer.call`: the caller's signal ends the call.
      const signal = opts?.signal;
      const aborted = new Promise<never>((_, reject) => {
        if (signal?.aborted) reject(new Error("call aborted"));
        signal?.addEventListener("abort", () => reject(new Error("call aborted")), { once: true });
      });
      const answered = answer(tool, args, scope.workspaceId);
      return tasksAnswers.answer(
        tool,
        await (signal ? Promise.race([answered, aborted]) : answered),
      );
    },
    async watch(_uri, scope) {
      watches.push(scope.workspaceId);
      return async () => {};
    },
    connection: () => connection,
    onResourceUpdated: (listener) => {
      hintListeners.add(listener);
      return () => hintListeners.delete(listener);
    },
    onReconnected: (listener) => {
      reconnectListeners.add(listener);
      return () => reconnectListeners.delete(listener);
    },
  };
  // On the fake clock, jitter draws its middle: every backstop is exact.
  const scheduler = opts.clock
    ? createScheduler({ clock: opts.clock, random: () => 0.5 })
    : createScheduler();
  scheduler.start();
  schedulers.push(scheduler);
  const worker = createRunWorker({
    server,
    scheduler,
    ...(opts.clock ? { now: opts.clock.now } : {}),
    queue: opts.queue ?? q.queue,
    admission: createRunAdmission({ maxConcurrentRuns: 4, maxQueuedRuns: 0 }),
    spend,
    consent: opts.consent ?? (async () => ({ tools: ["*"] })),
    execute: opts.execute ?? (async (request) => taskResult(request.runId ?? "run")),
    limitsOf: () => ({ maxIterations: 5, maxRunDurationMs: 600_000 }),
    isMember: opts.isMember ?? (async () => true),
    workspaceIds: opts.workspaceIds ?? (async () => [WS]),
    onWorkspaceCreated: opts.onWorkspaceCreated ?? (() => () => {}),
    deliver: async (workspaceId, notices) => {
      await opts.beforeDeliver?.();
      delivered.push({ workspaceId, notices: [...notices] });
    },
    ended: () => {},
    deliveryRecorded: (workspaceId, ownerId) => recorded.push({ workspaceId, ownerId }),
    metered: opts.metered ?? (() => undefined),
    dispatch: async (opts_) => {
      dispatched.push(opts_);
      return opts.dispatch ? opts.dispatch(opts_) : { outcome: "ok" };
    },
    matchesTool: (tool, globs) =>
      globs.some(
        (g) => g === "*" || g === tool || (g.endsWith("*") && tool.startsWith(g.slice(0, -1))),
      ),
    runLink: (workspaceId, runId) => `https://shell.example/w/${workspaceId}/tasks#${runId}`,
    workerId: "worker-test",
  });
  /** The server restarted: a new connection, announced to the worker. */
  const reconnect = () => {
    connection = {};
    for (const listener of reconnectListeners) listener();
  };
  /** The server sent the change hint for a workspace. */
  const hint = (workspaceId: string) => {
    for (const listener of hintListeners) listener(`tasks://due/${workspaceId}`);
  };
  return {
    worker,
    scheduler,
    spend,
    ends,
    records,
    dispatched,
    delivered,
    recorded,
    dues,
    watches,
    callOpts,
    reconnect,
    hint,
    ...q,
  };
}

/** Let every pending microtask (and the fake queue's promises) run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 200; i++) await Promise.resolve();
}

/** Advance fake time in steps, flushing between them. */
async function advance(ms: number, step = 500): Promise<void> {
  for (let t = 0; t < ms; t += step) {
    jest.advanceTimersByTime(step);
    await flush();
  }
}

/** A transport failure, as a bound server's call rejects when its connection drops. */
const transportDown: Handler = async () => {
  throw new Error("connection closed");
};

let current: RunWorker | null = null;
/** Every scheduler a harness made, stopped after each test. */
const schedulers: Scheduler[] = [];
let faked = false;
function useFakeTimers(): void {
  jest.useFakeTimers();
  faked = true;
}
afterEach(async () => {
  const stopping = current?.stop();
  // Under fake time the worker's retry waits and shutdown grace only pass when time does.
  if (faked) await advance(30_000);
  await stopping;
  for (const scheduler of schedulers.splice(0)) await scheduler.stop(0);
  jest.useRealTimers();
  faked = false;
  current = null;
});

/** A task run's model: no conversation holds it. */
const TASK_MODEL = { model: "anthropic:claude-sonnet-4-6", conversationId: null };

describe("run worker — exclusive keys", () => {
  it("two runs of one key whose membership checks resolve together: one runs, one is refused busy", async () => {
    const members: Array<(v: boolean) => void> = [];
    let inFlight = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    const h = harness(
      {
        begin_run: async (args) => ({
          decision: "run",
          runId: `run-${args.ref as string}`,
          taskId: TASK,
          ownerId: OWNER,
          work: { kind: "agent", prompt: "go", allowedTools: ["*"], exclusiveKey: "k" },
        }),
      },
      {
        isMember: () => new Promise<boolean>((resolve) => members.push(resolve)),
        execute: async (request) => {
          inFlight++;
          peak = Math.max(peak, inFlight);
          await new Promise<void>((resolve) => releases.push(resolve));
          inFlight--;
          return taskResult(request.runId ?? "run");
        },
      },
    );
    current = h.worker;
    await h.add("r:a");
    await h.add("r:b");
    await h.worker.start();
    await flush();
    expect(members.length).toBe(2);
    for (const resolve of members) resolve(true);
    await flush();
    const peakWhileHeld = peak;
    for (const release of releases) release();
    await flush();
    expect(peakWhileHeld).toBe(1);
    expect(h.ends.filter((e) => e.outcome.error?.code === "exclusive_busy").length).toBe(1);
  });
});

describe("run worker — tool usage", () => {
  const row = (i: number): RunToolUsage => ({
    server: "acme-search",
    meter: `meter_${i}`,
    unit: "request",
    quantity: `${i}`,
    cost: { amount: "0.01", unit: "USD" },
    entries: 1,
    unpricedEntries: 0,
  });
  const runAnswer = async () => ({
    decision: "run",
    runId: "run-a",
    taskId: TASK,
    ownerId: OWNER,
    work: { kind: "agent", prompt: "go", allowedTools: ["*"] },
  });

  it("the outcome carries what the run's tool calls reported, beside its model cost", async () => {
    const h = harness(
      { begin_run: runAnswer },
      {
        execute: async (request) => ({
          ...taskResult(request.runId ?? "run"),
          costUsd: 0.5,
          toolUsage: [row(1), row(2)],
        }),
      },
    );
    current = h.worker;
    await h.add("r:a");
    await h.worker.start();
    await flush();
    expect(h.ends[0]?.outcome.stopReason).toBe("complete");
    expect(h.ends[0]?.outcome.costUsd).toBe(0.5);
    expect(h.ends[0]?.outcome.toolUsage).toEqual([row(1), row(2)]);
  });

  it("a run with no tool usage sends none", async () => {
    const h = harness({ begin_run: runAnswer });
    current = h.worker;
    await h.add("r:a");
    await h.worker.start();
    await flush();
    expect(h.ends[0]?.outcome.stopReason).toBe("complete");
    expect(h.ends[0]?.outcome).not.toHaveProperty("toolUsage");
  });

  it("keeps the first 64 rows that fit, and never fails the outcome for the rest", async () => {
    const outOfBounds = { ...row(0), quantity: "1".repeat(40) };
    const rows = [outOfBounds, ...Array.from({ length: 70 }, (_, i) => row(i + 1))];
    const h = harness(
      { begin_run: runAnswer },
      { execute: async (request) => ({ ...taskResult(request.runId ?? "run"), toolUsage: rows }) },
    );
    current = h.worker;
    await h.add("r:a");
    await h.worker.start();
    await flush();
    const outcome = h.ends[0]?.outcome;
    expect(outcome?.stopReason).toBe("complete");
    expect(outcome?.toolUsage?.length).toBe(64);
    expect(outcome?.toolUsage?.[0]).toEqual(row(1));
    expect(outcome?.toolUsage?.at(-1)).toEqual(row(64));
  });

  it("an interrupted run's close carries the tool usage the ledger recorded for it", async () => {
    useFakeTimers();
    const h = harness(
      {
        begin_run: async () => ({
          decision: "skip",
          reason: "an earlier claim received this run",
          interrupted: { runId: "run-old", token: 1 },
        }),
      },
      {
        metered: () => ({
          inputTokens: 10,
          outputTokens: 5,
          costUsd: 0.25,
          firstAt: "2026-04-10T12:00:00.000Z",
          toolUsage: [row(1)],
        }),
      },
    );
    current = h.worker;
    await h.add("r:a");
    await h.worker.start();
    await advance(2_000);
    const outcome = h.ends[0]?.outcome;
    expect(outcome?.error?.code).toBe("interrupted");
    expect(outcome?.costUsd).toBe(0.25);
    expect(outcome?.toolUsage).toEqual([row(1)]);
  });
});

describe("run worker — an end that is not acknowledged", () => {
  it("an interrupted skip whose end_run keeps failing leaves the item to be claimed again, never completed", async () => {
    useFakeTimers();
    let endDown = true;
    const h = harness({
      begin_run: async () => ({
        decision: "skip",
        reason: "an earlier claim received this run",
        interrupted: { runId: "run-old", token: 1 },
      }),
      end_run: async (args) => (endDown ? transportDown(args) : { notices: [] }),
    });
    current = h.worker;
    await h.add("r:a");
    await h.worker.start();
    await advance(25_000);
    expect(h.ends.length).toBeGreaterThanOrEqual(4);
    expect(h.completed).toEqual([]);
    expect(h.failed.length).toBeGreaterThanOrEqual(1);
    endDown = false;
    await advance(25_000);
    expect(h.completed).toEqual(["item-1"]);
    expect(h.ends.at(-1)?.outcome.error?.code).toBe("interrupted");
  });

  it("refused work whose end_run keeps failing leaves the item to be claimed again, never completed", async () => {
    useFakeTimers();
    let endDown = true;
    const h = harness({
      begin_run: async () => ({
        decision: "run",
        runId: "run-a",
        taskId: TASK,
        ownerId: OWNER,
        work: { kind: "unknown", prompt: "go" },
      }),
      end_run: async (args) => (endDown ? transportDown(args) : { notices: [] }),
    });
    current = h.worker;
    await h.add("r:a");
    await h.worker.start();
    await advance(25_000);
    expect(h.ends.length).toBeGreaterThanOrEqual(4);
    expect(h.ends[0]?.outcome.error?.code).toBe("work_invalid");
    expect(h.completed).toEqual([]);
    endDown = false;
    await advance(25_000);
    expect(h.completed).toEqual(["item-1"]);
  });

  it("a sibling run opening the same account during recovery draws on the live balance the first run spent", async () => {
    useFakeTimers();
    const account = { id: "acct", unit: "input_tokens" as const, remaining: 10 };
    let siblingSaw: number | undefined;
    let recovered = false;
    let firstToken: number | undefined;
    const h = harness(
      {
        begin_run: async (args) => {
          if (args.ref === "r:b") {
            return {
              decision: "run",
              runId: "run-b",
              taskId: TASK,
              ownerId: OWNER,
              work: { kind: "agent", prompt: "go", allowedTools: ["*"], spendAccounts: [account] },
            };
          }
          // The first claim receives run-a; every later claim reports it interrupted.
          firstToken ??= args.token as number;
          return args.token === firstToken
            ? {
                decision: "run",
                runId: "run-a",
                taskId: TASK,
                ownerId: OWNER,
                work: {
                  kind: "agent",
                  prompt: "go",
                  allowedTools: ["*"],
                  spendAccounts: [account],
                },
              }
            : {
                decision: "skip",
                reason: "an earlier claim received this run",
                interrupted: { runId: "run-a", token: 1 },
              };
        },
        end_run: async (args) =>
          args.runId === "run-a" && !recovered ? transportDown(args) : { notices: [] },
      },
      {
        execute: async (request) => {
          const hold = h.spend.open(request.spendAccounts ?? [], { model: "", rates: null });
          if (request.runId === "run-b") siblingSaw = h.spend.balance("acct");
          else hold.debit({ ...emptyUsage(), inputTokens: 4 });
          hold.release();
          return taskResult(request.runId ?? "run");
        },
      },
    );
    current = h.worker;
    await h.add("r:a");
    await h.worker.start();
    // run-a ran, spent 4, and its end was never acknowledged.
    await advance(25_000);
    expect(h.completed).toEqual([]);
    expect(h.spend.balance("acct")).toBe(6);
    await h.add("r:b");
    await advance(6_000);
    expect(siblingSaw).toBe(6);
    // Recovery lands: run-a's anchor is released with its end.
    recovered = true;
    await advance(25_000);
    expect(h.completed).toContain("item-1");
    expect(h.spend.balance("acct")).toBeUndefined();
  });
});

describe("run worker — a workspace created after start", () => {
  /** A creation hook the test fires, recording the order of subscribe and list. */
  function creationHook() {
    const events: string[] = [];
    let listener: ((workspaceId: string) => void) | null = null;
    const unsubscribe = jest.fn(() => {
      listener = null;
    });
    let releaseList: (ids: string[]) => void = () => {};
    return {
      events,
      unsubscribe,
      create: (workspaceId: string) => listener?.(workspaceId),
      release: (ids: string[]) => releaseList(ids),
      onWorkspaceCreated: (l: (workspaceId: string) => void) => {
        events.push("subscribe");
        listener = l;
        return unsubscribe;
      },
      /** The first listing waits until released; later ones answer at once. */
      workspaceIds: () => {
        events.push("list");
        if (events.filter((e) => e === "list").length > 1) return Promise.resolve([WS]);
        return new Promise<string[]>((resolve) => {
          releaseList = resolve;
        });
      },
    };
  }

  const noRun: Handler = async () => ({ decision: "skip" });

  it("subscribes before the first listing and serves one created during it exactly once", async () => {
    const hook = creationHook();
    const h = harness({ begin_run: noRun }, hook);
    current = h.worker;
    const starting = h.worker.start();
    await flush();
    expect(hook.events).toEqual(["subscribe", "list"]);

    // Created while the first listing is pending, then listed by it too.
    hook.create(WS);
    await flush();
    expect(h.watches).toEqual([WS]);
    expect(h.dues).toEqual([WS]);

    hook.release([WS]);
    await starting;
    await flush();
    expect(h.watches).toEqual([WS]);
    expect(h.dues).toEqual([WS]);
  });

  it("stop unsubscribes, and a creation after stop serves nothing", async () => {
    const hook = creationHook();
    const h = harness({ begin_run: noRun }, hook);
    const starting = h.worker.start();
    await flush();
    hook.release([]);
    await starting;
    await h.worker.stop();
    expect(hook.unsubscribe).toHaveBeenCalledTimes(1);

    hook.create("ws-late");
    // A listener still held past stop must not serve either.
    h.worker.serve("ws-late");
    await flush();
    expect(h.watches).toEqual([]);
    expect(h.dues).toEqual([]);
  });
});

describe("run worker — a bound server that reconnects", () => {
  const noRun: Handler = async () => ({ decision: "skip" });

  it("watches every served workspace again and asks due at once", async () => {
    const clock = createFakeClock();
    const h = harness({ begin_run: noRun }, { workspaceIds: async () => [WS, "ws-b"], clock });
    current = h.worker;
    await h.worker.start();
    await clock.flush();
    expect(h.watches.sort()).toEqual(["ws-a", "ws-b"]);
    // Past the scheduler's floor between two runs of one workspace.
    await clock.advance(MIN_RUN_GAP_MS);
    const duesBefore = h.dues.length;

    h.reconnect();
    await clock.flush();
    expect(h.watches.sort()).toEqual(["ws-a", "ws-a", "ws-b", "ws-b"]);
    expect(h.dues.length).toBe(duesBefore + 2);
  });

  it("listens no more once stopped", async () => {
    const h = harness({ begin_run: noRun });
    await h.worker.start();
    await flush();
    await h.worker.stop();
    const dues = h.dues.length;
    h.reconnect();
    await flush();
    expect(h.dues.length).toBe(dues);
  });
});

describe("run worker — the interval", () => {
  const noRun: Handler = async () => ({ decision: "skip" });

  it("polls what is served without listing workspaces again", async () => {
    useFakeTimers();
    let created: (workspaceId: string) => void = () => {};
    const workspaceIds = jest.fn(async () => [WS]);
    const h = harness(
      { begin_run: noRun },
      {
        workspaceIds,
        onWorkspaceCreated: (listener) => {
          created = listener;
          return () => {};
        },
      },
    );
    current = h.worker;
    await h.worker.start();
    await flush();
    created("ws-later");
    await flush();
    const before = (id: string) => h.dues.filter((d) => d === id).length;
    const atStart = { a: before(WS), later: before("ws-later") };

    await advance(3 * DUE_BACKSTOP_MS * (1 + DUE_JITTER), 30_000);
    expect(workspaceIds).toHaveBeenCalledTimes(1);
    expect(before(WS)).toBeGreaterThanOrEqual(atStart.a + 3);
    expect(before("ws-later")).toBeGreaterThanOrEqual(atStart.later + 3);
  });

  it("stops polling a dropped workspace", async () => {
    useFakeTimers();
    const h = harness({ begin_run: noRun });
    current = h.worker;
    await h.worker.start();
    await flush();
    await h.worker.drop(WS);
    const atDrop = h.dues.length;

    await advance(3 * DUE_BACKSTOP_MS * (1 + DUE_JITTER), 30_000);
    expect(h.dues.length).toBe(atDrop);
  });
});

describe("run worker — run consent", () => {
  /** Run one item answered with `answer` under `consent`, and return its end, the door and the lookups. */
  async function runAnswered(
    answer: Record<string, unknown>,
    opts: {
      consent?: (
        workspaceId: string,
        ownerId: string,
        subject: string,
        signal: AbortSignal,
      ) => Promise<RunConsent | null>;
      isMember?: () => Promise<boolean>;
      /** What the door does with the run; default: complete it. */
      execute?: (request: TaskRequest) => Promise<TaskResult>;
    } = {},
  ) {
    const doors: TaskRequest[] = [];
    const { execute, ...rest } = opts;
    const h = harness(
      { begin_run: async () => answer },
      {
        ...rest,
        execute: async (request) => {
          doors.push(request);
          return execute ? execute(request) : taskResult(request.runId ?? "run");
        },
      },
    );
    current = h.worker;
    await h.add("r:a");
    await h.worker.start();
    await flush();
    return { end: h.ends[0], doors };
  }

  const run = (work: Record<string, unknown> = {}, taskId = TASK, ownerId = OWNER) => ({
    decision: "run",
    runId: "run-a",
    taskId,
    ownerId,
    work: { kind: "agent", prompt: "go", allowedTools: ["files__*"], ...work },
  });
  const consented = (tools: string[]) => async () => ({ tools });

  it("looks the record up by the run's workspace and the answer's owner and taskId, and acts as that owner", async () => {
    const asked: Array<[string, string, string]> = [];
    const { end, doors } = await runAnswered(run({}, "task_9", "usr_owner"), {
      consent: async (workspaceId, ownerId, subject) => {
        asked.push([workspaceId, ownerId, subject]);
        return { tools: ["files__*"] };
      },
    });
    expect(asked).toEqual([[WS, "usr_owner", "task_9"]]);
    expect(end?.outcome.stopReason).toBe("complete");
    expect(doors[0]?.identity?.id).toBe("usr_owner");
  });

  it("two owners sharing a subject hold independent records, and each run acts as its own owner", async () => {
    const ledger = createRunConsentLedger(memoryConsents());
    const subject = "task_shared";
    const key = (ownerId: string) => ({
      contract: "ai.example",
      workspaceId: WS,
      ownerId,
      subject,
    });
    await ledger.record(key("usr_a"), { tools: ["files__*"] });
    await ledger.record(key("usr_b"), { tools: ["gmail__*"] });
    const consent = (workspaceId: string, ownerId: string, s: string) =>
      ledger.lookup({ contract: "ai.example", workspaceId, ownerId, subject: s });
    const a = await runAnswered(run({ allowedTools: ["*"] }, subject, "usr_a"), { consent });
    const b = await runAnswered(run({ allowedTools: ["*"] }, subject, "usr_b"), { consent });
    expect(a.doors[0]?.identity?.id).toBe("usr_a");
    expect(a.doors[0]?.consentedTools).toEqual(["files__*"]);
    expect(b.doors[0]?.identity?.id).toBe("usr_b");
    expect(b.doors[0]?.consentedTools).toEqual(["gmail__*"]);
  });

  it("an answer naming an owner with no record for the task ends consent_missing, never another owner's", async () => {
    const ledger = createRunConsentLedger(memoryConsents());
    const subject = "task_shared";
    await ledger.record(
      { contract: "ai.example", workspaceId: WS, ownerId: "usr_a", subject },
      { tools: ["*"] },
    );
    const { end, doors } = await runAnswered(run({}, subject, "usr_mallory"), {
      consent: (workspaceId, ownerId, s) =>
        ledger.lookup({ contract: "ai.example", workspaceId, ownerId, subject: s }),
    });
    expect(end?.outcome.stopReason).toBe("not_started");
    expect(end?.outcome.error).toMatchObject({ code: "consent_missing", transient: false });
    expect(doors).toEqual([]);
  });

  it("hands the door both lists: the work's tools and the consent's", async () => {
    const { doors } = await runAnswered(run({ allowedTools: ["files__*", "gmail__*"] }), {
      consent: consented(["files__read"]),
    });
    expect(doors[0]?.allowedTools).toEqual(["files__*", "gmail__*"]);
    expect(doors[0]?.consentedTools).toEqual(["files__read"]);
  });

  it('a ["*"] list on either side narrows nothing on that side', async () => {
    const both = await runAnswered(run({ allowedTools: ["*"] }), { consent: consented(["*"]) });
    expect(both.doors[0]?.allowedTools).toBeUndefined();
    expect(both.doors[0]?.consentedTools).toBeUndefined();
    const work = await runAnswered(run({ allowedTools: ["*"] }), { consent: consented(["a__*"]) });
    expect(work.doors[0]?.allowedTools).toBeUndefined();
    expect(work.doors[0]?.consentedTools).toEqual(["a__*"]);
  });

  it("no record ends the run not_started, consent_missing, and nothing reaches the door", async () => {
    const { end, doors } = await runAnswered(run(), { consent: async () => null });
    expect(end?.outcome.stopReason).toBe("not_started");
    expect(end?.outcome.error).toMatchObject({ code: "consent_missing", transient: false });
    expect(doors).toEqual([]);
  });

  it("a stop while the lookup waits ends the run internal and transient, never consent_missing", async () => {
    // A transient end is the host's own fault, which never disables the task (tasks §8).
    let waiting = false;
    const h = harness(
      { begin_run: async () => run() },
      {
        consent: (_workspaceId, _ownerId, _subject, signal) =>
          new Promise((resolve) => {
            waiting = true;
            signal.addEventListener("abort", () => resolve(null), { once: true });
          }),
      },
    );
    await h.add("r:a");
    await h.worker.start();
    await flush();
    expect(waiting).toBe(true);
    await h.worker.stop();
    const end = h.ends[0];
    expect(end?.outcome.stopReason).toBe("not_started");
    expect(end?.outcome.error).toMatchObject({ code: "internal", transient: true });
  });

  it("an owner who left the workspace ends the run membership_revoked, and nothing reaches the door", async () => {
    const { end, doors } = await runAnswered(run(), { isMember: async () => false });
    expect(end?.outcome.stopReason).toBe("not_started");
    expect(end?.outcome.error?.code).toBe("membership_revoked");
    expect(doors).toEqual([]);
  });

  it("a run every agent worker refused at its cap ends not_started, a transient failure", async () => {
    const { end } = await runAnswered(run(), {
      execute: async () => {
        throw new AgentRuntimeError("agent_busy", AGENT_BUSY_MESSAGE);
      },
    });
    expect(end?.outcome.stopReason).toBe("not_started");
    expect(end?.outcome.error).toEqual({
      code: "internal",
      transient: true,
      message: AGENT_BUSY_MESSAGE,
    });
  });

  it("a run whose agent worker went away mid-turn ends interrupted, a transient failure", async () => {
    const { end } = await runAnswered(run(), {
      execute: async () => {
        throw new AgentConnectionLostError(new Error("socket closed"));
      },
    });
    expect(end?.outcome.stopReason).toBe("error");
    expect(end?.outcome.error).toMatchObject({ code: "interrupted", transient: true });
  });

  it("a run whose model call the provider rate-limited ends model_error, a transient failure", async () => {
    const { end } = await runAnswered(run(), {
      execute: async () => {
        throw new ModelCallError(429, TASK_MODEL, {
          cause: new Error('{"type":"rate_limit_error"}'),
        });
      },
    });
    expect(end?.outcome.stopReason).toBe("error");
    expect(end?.outcome.error).toEqual({
      code: "model_error",
      transient: true,
      message: "The model provider is rate-limiting requests. Try again in a moment.",
    });
  });

  it("a run whose model call the provider refused ends model_error, a lasting failure", async () => {
    const { end } = await runAnswered(run(), {
      execute: async () => {
        throw new ModelCallError(400, TASK_MODEL);
      },
    });
    expect(end?.outcome.stopReason).toBe("error");
    expect(end?.outcome.error).toMatchObject({ code: "model_error", transient: false });
  });

  it("a run whose model the provider does not find ends model_error, naming what a task can change", async () => {
    const { end } = await runAnswered(run(), {
      execute: async () => {
        throw new ModelCallError(404, TASK_MODEL);
      },
    });
    expect(end?.outcome.error).toEqual({
      code: "model_error",
      transient: false,
      message:
        'The model provider answered "not found" (status 404) for the model "anthropic:claude-sonnet-4-6". It may have been retired, or the provider\'s address may be wrong. To go on, change the run\'s model.',
    });
  });

  it("a budget the installation has no gateway to hold ends not_started, a lasting failure", async () => {
    const refusal = new BudgetNeedsGatewayError("spend_accounts");
    const { end } = await runAnswered(run(), {
      execute: async () => {
        throw refusal;
      },
    });
    expect(end?.outcome.stopReason).toBe("not_started");
    expect(end?.outcome.error).toEqual({
      code: "internal",
      transient: false,
      message: refusal.message,
    });
  });

  it("the work's labels reach the door as given, unread; work naming none gives the door none", async () => {
    const labels = { task: TASK, batch: "batch_1", lead: "lead-7" };
    const { doors } = await runAnswered(run({ labels }), { consent: consented(["*"]) });
    expect(doors[0]?.labels).toEqual(labels);
    const { doors: bare } = await runAnswered(run(), { consent: consented(["*"]) });
    expect(bare[0]).not.toHaveProperty("labels");
  });

  it("work naming labels outside the contract's bounds ends not_started, work_invalid", async () => {
    const { end, doors } = await runAnswered(run({ labels: { "Not A Key": "x" } }));
    expect(end?.outcome.stopReason).toBe("not_started");
    expect(end?.outcome.error?.code).toBe("work_invalid");
    expect(doors).toEqual([]);
  });

  it("labels the door refuses end the run not_started, work_invalid, a lasting failure", async () => {
    const refusal = new RunLabelsInvalidError('label "Campaign" has a key outside [a-z0-9._-]');
    const { end } = await runAnswered(run(), {
      execute: async () => {
        throw refusal;
      },
    });
    expect(end?.outcome.stopReason).toBe("not_started");
    expect(end?.outcome.error).toEqual({
      code: "work_invalid",
      transient: false,
      message: refusal.message,
    });
  });

  it("an unreachable agent worker stays a lasting failure", async () => {
    const { end } = await runAnswered(run(), {
      execute: async () => {
        throw new AgentRuntimeError("agent_unreachable", "The agent isn't answering.");
      },
    });
    expect(end?.outcome.error).toMatchObject({ code: "internal", transient: false });
  });

  it("work whose input is over its serialized bound ends not_started, work_invalid", async () => {
    // Two UTF-8 bytes a character: under the bound in characters, over it in bytes.
    const { end, doors } = await runAnswered(run({ input: "é".repeat(WORK_INPUT_MAX_BYTES / 2) }));
    expect(end?.outcome.stopReason).toBe("not_started");
    expect(end?.outcome.error?.code).toBe("work_invalid");
    expect(doors).toEqual([]);
  });

  it("work whose outputSchema is over its serialized bound ends not_started, work_invalid", async () => {
    const outputSchema = { type: "string", description: "x".repeat(WORK_OUTPUT_SCHEMA_MAX_BYTES) };
    const { end, doors } = await runAnswered(run({ outputSchema }));
    expect(end?.outcome.stopReason).toBe("not_started");
    expect(end?.outcome.error?.code).toBe("work_invalid");
    expect(doors).toEqual([]);
  });

  it("work exactly at its serialized bounds runs", async () => {
    const input = "x".repeat(WORK_INPUT_MAX_BYTES - 2);
    expect(serializedSize(input)).toBe(WORK_INPUT_MAX_BYTES);
    const { doors } = await runAnswered(run({ input }), { consent: consented(["*"]) });
    expect(doors.length).toBe(1);
  });

  it("serialized size is UTF-8 bytes of JSON with no whitespace and only required escapes", () => {
    expect(serializedSize({ a: [1, "é"] })).toBe('{"a":[1,"é"]}'.length + 1);
    // "/" is written as it is; a newline as its two-character escape.
    expect(serializedSize("a/b\n")).toBe(7);
    expect(serializedSize("\n")).toBe(4);
  });

  it("a run answer carrying a grant is outside the closed schema: work_invalid", async () => {
    const { end, doors } = await runAnswered({ ...run(), grant: "g" });
    expect(end?.outcome.error?.code).toBe("work_invalid");
    expect(doors).toEqual([]);
  });
});

/** A work queue on the fake clock: an item is claimable once its `notBefore` (or retry) has come. */
function timedQueue(clock: FakeClock) {
  interface Item {
    id: string;
    key: string;
    kind: string;
    payload: unknown;
    notBefore: number;
    token: number;
    state: "pending" | "claimed" | "done";
  }
  const items: Item[] = [];
  /** Each claim taken: the item's key and the clock's time. */
  const claims: Array<{ key: string; at: number }> = [];
  const queue: WorkQueue = {
    multiProcess: false,
    async enqueue(item: EnqueueRequest) {
      const known = items.find((i) => i.key === item.idempotencyKey);
      if (known) return { id: known.id, created: false };
      const id = `item-${items.length + 1}`;
      const notBefore = item.notBefore ? Date.parse(item.notBefore) : 0;
      items.push({
        id,
        key: item.idempotencyKey ?? id,
        kind: item.kind,
        payload: item.payload,
        notBefore,
        token: 0,
        state: "pending",
      });
      return { id, created: true };
    },
    async claim(request) {
      const item = items.find(
        (i) =>
          i.state === "pending" && i.notBefore <= clock.now() && request.kinds.includes(i.kind),
      );
      if (!item) return null;
      item.state = "claimed";
      item.token++;
      claims.push({ key: item.key, at: clock.now() });
      return {
        id: item.id,
        kind: item.kind,
        payload: item.payload,
        attempt: item.token,
        token: item.token,
        leaseUntil: new Date(clock.now() + 60_000).toISOString(),
      };
    },
    async extend(claim: Claim) {
      return claim;
    },
    async complete(claim: Claim) {
      const item = items.find((i) => i.id === claim.id);
      if (item) item.state = "done";
    },
    async fail(claim: Claim, options) {
      const item = items.find((i) => i.id === claim.id);
      if (!item) return;
      item.state = options.retryAt ? "pending" : "done";
      if (options.retryAt) item.notBefore = Date.parse(options.retryAt);
    },
    async close() {},
  };
  return { queue, claims };
}

describe("run worker — tasks.due on the scheduler", () => {
  const noRun: Handler = async () => ({ decision: "skip" });

  it("lists each workspace served as its own slot, at start and at every backstop", async () => {
    const clock = createFakeClock();
    const h = harness({ begin_run: noRun }, { workspaceIds: async () => [WS, "ws-b"], clock });
    current = h.worker;
    await h.worker.start();
    await clock.flush();
    expect(h.dues.sort()).toEqual([WS, "ws-b"]);
    await clock.advance(DUE_BACKSTOP_MS);
    expect(h.dues.filter((d) => d === WS).length).toBe(2);
    expect(h.dues.filter((d) => d === "ws-b").length).toBe(2);
    const slots = h.scheduler.status().filter((s) => s.name === "tasks.due");
    expect(slots.map((s) => [s.key, s.exclusive])).toEqual([
      [WS, false],
      ["ws-b", false],
    ]);
  });

  it("never calls due twice at once for a workspace: hints during a call cause one more", async () => {
    const clock = createFakeClock();
    let inFlight = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    const h = harness(
      { begin_run: noRun },
      {
        clock,
        due: async () => {
          inFlight++;
          peak = Math.max(peak, inFlight);
          await new Promise<void>((resolve) => releases.push(resolve));
          inFlight--;
          return nothingDue;
        },
      },
    );
    current = h.worker;
    await h.worker.start();
    await clock.flush();
    expect(h.dues).toEqual([WS]);
    h.hint(WS);
    h.hint(WS);
    h.reconnect();
    await clock.flush();
    expect(h.dues).toEqual([WS]);
    releases.shift()?.();
    await clock.advance(MIN_RUN_GAP_MS);
    expect(h.dues).toEqual([WS, WS]);
    releases.shift()?.();
    await clock.advance(MIN_RUN_GAP_MS);
    expect(h.dues).toEqual([WS, WS]);
    expect(peak).toBe(1);
  });

  it("is woken at once by the change hint and by the server's reconnect", async () => {
    const clock = createFakeClock();
    const h = harness({ begin_run: noRun }, { clock });
    current = h.worker;
    await h.worker.start();
    await clock.flush();
    await clock.advance(5_000);
    h.hint(WS);
    await clock.flush();
    expect(h.dues.length).toBe(2);
    await clock.advance(5_000);
    h.reconnect();
    await clock.flush();
    expect(h.dues.length).toBe(3);
  });

  it("asks a dropped workspace no more, and its slot leaves the job at the next listing", async () => {
    const clock = createFakeClock();
    const live = [WS, "ws-b"];
    const h = harness({ begin_run: noRun }, { workspaceIds: async () => [...live], clock });
    current = h.worker;
    await h.worker.start();
    await clock.flush();
    // Deleted: the store lists it no more, and the worker drops it.
    live.shift();
    await h.worker.drop(WS);
    const atDrop = h.dues.filter((d) => d === WS).length;
    h.hint(WS);
    h.reconnect();
    await clock.advance(3 * DUE_BACKSTOP_MS);
    expect(h.dues.filter((d) => d === WS).length).toBe(atDrop);
    expect(h.dues.filter((d) => d === "ws-b").length).toBeGreaterThanOrEqual(3);
    const keys = h.scheduler
      .status()
      .filter((s) => s.name === "tasks.due")
      .map((s) => s.key);
    expect(keys).toEqual(["ws-b"]);
  });
});

describe("run worker — each call's deadline and signal", () => {
  const never = () => new Promise<Record<string, unknown>>(() => {});

  it("due runs under the job's deadline and signal: the scheduler's stop aborts a call in flight", async () => {
    const clock = createFakeClock();
    const h = harness({ begin_run: async () => ({ decision: "skip" }) }, { clock, due: never });
    current = h.worker;
    await h.worker.start();
    await clock.flush();
    const due = h.callOpts.find((c) => c.tool === "due");
    expect(due?.deadlineMs).toBe(DUE_DEADLINE_MS);
    expect(due?.signal?.aborted).toBe(false);
    await h.scheduler.stop(0);
    expect(due?.signal?.aborted).toBe(true);
  });

  it("begin_run runs under the claim deadline and ends at the worker's stop", async () => {
    let begun: () => void = () => {};
    const beginning = new Promise<void>((resolve) => {
      begun = resolve;
    });
    const h = harness({
      begin_run: () => {
        begun();
        return never();
      },
    });
    current = h.worker;
    await h.add("ref-1");
    await h.worker.start();
    await beginning;
    const begin = h.callOpts.find((c) => c.tool === "begin_run");
    expect(begin?.deadlineMs).toBeGreaterThan(0);
    expect(begin?.signal?.aborted).toBe(false);
    await h.worker.stop();
    expect(begin?.signal?.aborted).toBe(true);
  });

  it("end_run carries a deadline and no signal, so a run stopped at shutdown still reports", async () => {
    const h = harness({
      begin_run: async () => ({
        decision: "run",
        runId: "run-1",
        taskId: TASK,
        ownerId: OWNER,
        work: { kind: "agent", prompt: "go", allowedTools: ["*"] },
      }),
    });
    current = h.worker;
    await h.add("ref-1");
    await h.worker.start();
    for (let i = 0; i < 50 && h.ends.length === 0; i++) await Bun.sleep(5);
    const end = h.callOpts.find((c) => c.tool === "end_run");
    expect(end?.deadlineMs).toBeGreaterThan(0);
    expect(end?.signal).toBeUndefined();
  });

  const NOTICE = { id: "n-1", title: "t", body: "b", level: "attention" };
  const runAnswer = {
    decision: "run",
    runId: "run-1",
    taskId: TASK,
    ownerId: OWNER,
    work: { kind: "agent", prompt: "go", allowedTools: ["*"] },
  };
  const deliveringAnswer = {
    ...runAnswer,
    work: { ...runAnswer.work, deliver: [{ tool: "mail__send", input: {} }] },
  };
  const answersNotice: Handler = async () => ({ notices: [NOTICE] });
  for (const [from, handlers] of [
    ["a run's end", { begin_run: async () => runAnswer, end_run: answersNotice }],
    ["a skip", { begin_run: async () => ({ decision: "skip", reason: "r", notices: [NOTICE] }) }],
    [
      "an interrupted run's close",
      {
        begin_run: async () => ({
          decision: "skip",
          reason: "r",
          interrupted: { runId: "run-1", token: 1 },
        }),
        end_run: answersNotice,
      },
    ],
    [
      "a delivery's record",
      { begin_run: async () => deliveringAnswer, record_delivery: answersNotice },
    ],
  ] as Array<[string, Parameters<typeof harness>[0]]>) {
    it(`stopping waits for the notice of ${from} to be written`, async () => {
      let write = () => {};
      let asked = () => {};
      const reached = new Promise<void>((resolve) => {
        asked = resolve;
      });
      const h = harness(handlers, {
        beforeDeliver: () => {
          asked();
          return new Promise<void>((resolve) => {
            write = resolve;
          });
        },
      });
      current = h.worker;
      await h.add("ref-1");
      await h.worker.start();
      await reached;
      let stopped = false;
      const stopping = h.worker.stop().then(() => {
        stopped = true;
      });
      await Bun.sleep(20);
      expect([stopped, h.delivered.length]).toEqual([false, 0]);
      write();
      await stopping;
      expect(h.delivered).toEqual([{ workspaceId: WS, notices: [NOTICE] }]);
    });
  }
});

describe("run worker — work.claim on the scheduler", () => {
  const SECOND = 1_000;

  /** A worker whose `due` lists `occurrences` once, over a queue on the fake clock. */
  function claimHarness(
    begin: Handler,
    occurrences: (start: number) => Array<{ key: string; ref: string; notBefore?: string }>,
  ) {
    const clock = createFakeClock();
    const start = clock.now();
    const timed = timedQueue(clock);
    let listed = false;
    const h = harness(
      { begin_run: begin },
      {
        clock,
        queue: timed.queue,
        due: () => {
          if (listed) return nothingDue;
          listed = true;
          return { ...nothingDue, occurrences: occurrences(start) };
        },
      },
    );
    current = h.worker;
    const claimedAt = () => timed.claims.map((c) => [c.key, c.at - start] as const);
    return { clock, start, h, claimedAt };
  }

  const at = (start: number, ms: number) => new Date(start + ms).toISOString();

  it("claims an item at once when it is enqueued, and each future one at its notBefore", async () => {
    const { clock, h, claimedAt } = claimHarness(
      async () => ({ decision: "skip" }),
      (start) => [
        { key: "now", ref: "r:now" },
        { key: "later", ref: "r:later", notBefore: at(start, 3_300) },
        { key: "latest", ref: "r:latest", notBefore: at(start, 5_800) },
      ],
    );
    await h.worker.start();
    await clock.advance(MIN_RUN_GAP_MS);
    // At its enqueue, or the scheduler's floor after the claim run before it.
    expect(claimedAt().length).toBe(1);
    expect(claimedAt()[0]?.[0]).toBe("now");
    await clock.advance(5 * SECOND);
    // Both future items at their exact times, before the backstop would find them:
    // the one timer is armed at the earliest, and each run asks for the next.
    expect(claimedAt().slice(1)).toEqual([
      ["later", 3_300],
      ["latest", 5_800],
    ]);
  });

  it("claims an item whose begin_run failed again at its retry time", async () => {
    let begins = 0;
    const { clock, h, claimedAt } = claimHarness(
      async () => {
        begins++;
        if (begins === 1) throw new Error("connection closed");
        return { decision: "skip" };
      },
      (start) => [
        { key: "a", ref: "r:a", notBefore: at(start, 2_500) },
        // Moves the 5 s backstop off the retry's time: it runs at 10.9 s, 15.9 s, …
        { key: "b", ref: "r:b", notBefore: at(start, 4_900) },
      ],
    );
    await h.worker.start();
    await clock.advance(40 * SECOND);
    expect(claimedAt()).toEqual([
      ["a", 2_500],
      ["b", 4_900],
      ["a", 32_500],
    ]);
  });

  it("is woken when a run frees its slot", async () => {
    const releases: Array<() => void> = [];
    const clock = createFakeClock();
    const timed = timedQueue(clock);
    const h = harness(
      {
        begin_run: async (args) => ({
          decision: "run",
          runId: `run-${args.ref as string}`,
          taskId: TASK,
          ownerId: OWNER,
          work: { kind: "agent", prompt: "go", allowedTools: ["*"] },
        }),
      },
      {
        clock,
        queue: timed.queue,
        execute: async (request) => {
          await new Promise<void>((resolve) => releases.push(resolve));
          return taskResult(request.runId ?? "run");
        },
      },
    );
    current = h.worker;
    // Four slots; five items.
    for (const ref of ["r:1", "r:2", "r:3", "r:4", "r:5"]) {
      await timed.queue.enqueue({
        scope: WS,
        kind: RUN_ITEM_KIND,
        payload: { workspaceId: WS, ref },
        idempotencyKey: ref,
      });
    }
    await h.worker.start();
    await clock.flush();
    expect(timed.claims.length).toBe(4);
    await clock.advance(2 * SECOND);
    releases.shift()?.();
    await clock.flush();
    expect(timed.claims.map((c) => c.at - timed.claims[0]!.at)).toEqual([0, 0, 0, 0, 2 * SECOND]);
    for (const release of releases.splice(0)) release();
    await clock.flush();
  });
});

describe("run worker — due sleeps until nextAt", () => {
  const noRun: Handler = async () => ({ decision: "skip" });
  const MINUTE = 60_000;

  /**
   * A tasks implementation holding occurrences at fixed times, answering `due` as
   * the contract says: those at or before `until` listed, the earliest after it
   * as `nextAt`. Records each call's time and `until`.
   */
  function plugin(clock: FakeClock) {
    const owed: Array<{ key: string; at: number }> = [];
    const calls: Array<{ at: number; until: number; listed: string[] }> = [];
    const due = (_ws: string, args: Record<string, unknown>) => {
      const until = Date.parse(args.until as string);
      const listed = owed.filter((o) => o.at <= until);
      const later = owed.filter((o) => o.at > until).map((o) => o.at);
      calls.push({ at: clock.now(), until, listed: listed.map((o) => o.key) });
      return {
        occurrences: listed.map((o) => ({
          key: o.key,
          ref: o.key,
          notBefore: new Date(o.at).toISOString(),
        })),
        cancel: [],
        nextCursor: null,
        nextAt: later.length > 0 ? new Date(Math.min(...later)).toISOString() : null,
      };
    };
    return { owed, calls, due };
  }

  it("keeps the contract's rule: the horizon outlasts the longest backstop and a call's deadline", () => {
    expect(DUE_HORIZON_MS).toBeGreaterThan(DUE_BACKSTOP_MS * (1 + DUE_JITTER) + DUE_DEADLINE_MS);
  });

  it("asks an idle workspace at the backstop only, each call before the last one's until", async () => {
    const clock = createFakeClock();
    const start = clock.now();
    const p = plugin(clock);
    const h = harness({ begin_run: noRun }, { clock, due: p.due });
    current = h.worker;
    await h.worker.start();
    await clock.advance(35 * MINUTE);
    expect(p.calls.map((c) => (c.at - start) / MINUTE)).toEqual([0, 10, 20, 30]);
    for (let i = 1; i < p.calls.length; i++) {
      expect(p.calls[i]?.at).toBeLessThan(p.calls[i - 1]?.until ?? 0);
    }
  });

  it("lists an occurrence past the horizon one horizon before it is due, ahead of the backstop", async () => {
    const clock = createFakeClock();
    const start = clock.now();
    const p = plugin(clock);
    // Due 3 minutes past the first call's horizon.
    const dueAt = start + DUE_HORIZON_MS + 3 * MINUTE;
    p.owed.push({ key: "s:1", at: dueAt });
    const h = harness({ begin_run: noRun }, { clock, due: p.due });
    current = h.worker;
    await h.worker.start();
    await clock.flush();
    expect(p.calls[0]?.listed).toEqual([]);
    await clock.advance(3 * MINUTE);
    expect(p.calls.map((c) => [(c.at - start) / MINUTE, c.listed])).toEqual([
      [0, []],
      [3, ["s:1"]],
    ]);
    expect(p.calls[1]?.at).toBeLessThan(dueAt);
  });

  it("lists a run due in 3 minutes at once when the hint announces it, and runs it at its time", async () => {
    const clock = createFakeClock();
    const start = clock.now();
    const p = plugin(clock);
    const timed = timedQueue(clock);
    const h = harness({ begin_run: noRun }, { clock, due: p.due, queue: timed.queue });
    current = h.worker;
    await h.worker.start();
    await clock.advance(5 * MINUTE);
    // A schedule saved now, due in 3 minutes: the save sends the hint.
    p.owed.push({ key: "s:soon", at: clock.now() + 3 * MINUTE });
    h.hint(WS);
    await clock.flush();
    expect(p.calls.map((c) => [(c.at - start) / MINUTE, c.listed])).toEqual([
      [0, []],
      [5, ["s:soon"]],
    ]);
    await clock.advance(3 * MINUTE);
    expect(timed.claims.map((c) => [c.key, (c.at - start) / MINUTE])).toEqual([["s:soon", 8]]);
  });

  it("calls every workspace again before its last until, with more workspaces than any cap and slow calls", async () => {
    const clock = createFakeClock();
    // Each call takes most of its deadline; 80 workspaces at 4 at a time would
    // wait 20 calls' time for their turn, past the horizon.
    const CALL_MS = DUE_DEADLINE_MS - 10_000;
    const workspaces = Array.from({ length: 80 }, (_, i) => `ws-${i}`);
    const calls = new Map<string, Array<{ at: number; until: number }>>();
    const h = harness(
      { begin_run: noRun },
      {
        clock,
        workspaceIds: async () => workspaces,
        due: async (ws, args) => {
          const list = calls.get(ws) ?? [];
          list.push({ at: clock.now(), until: Date.parse(args.until as string) });
          calls.set(ws, list);
          await clock.sleep(CALL_MS, new AbortController().signal);
          return nothingDue;
        },
      },
    );
    current = h.worker;
    await h.worker.start();
    await clock.advance(3 * DUE_HORIZON_MS);
    expect([...calls.keys()].sort()).toEqual([...workspaces].sort());
    for (const ws of workspaces) {
      const list = calls.get(ws) ?? [];
      for (let i = 1; i < list.length; i++) {
        expect((list[i]?.at ?? 0) - (list[i - 1]?.at ?? 0)).toBeLessThan(DUE_HORIZON_MS);
        expect(list[i]?.at).toBeLessThan(list[i - 1]?.until ?? 0);
      }
      expect(list.length).toBeGreaterThanOrEqual(4);
    }
  });

  it("asks a workspace whose due call failed again after the retry wait, not the backstop", async () => {
    const clock = createFakeClock();
    const start = clock.now();
    const times: number[] = [];
    let down = true;
    const h = harness(
      { begin_run: noRun },
      {
        clock,
        due: () => {
          times.push(clock.now() - start);
          if (down) throw new Error("connection closed");
          return nothingDue;
        },
      },
    );
    current = h.worker;
    await h.worker.start();
    await clock.advance(DUE_RETRY_MS);
    down = false;
    await clock.advance(DUE_RETRY_MS);
    expect(times).toEqual([0, DUE_RETRY_MS, 2 * DUE_RETRY_MS]);
  });
});

describe("run worker — deliveries", () => {
  const work = (extra: Record<string, unknown> = {}) => ({
    kind: "agent",
    prompt: "go",
    allowedTools: ["mail__*", "files__*"],
    deliver: [
      {
        tool: "mail__send_to_me",
        input: {
          subject: "Brief: {{headline}}",
          markdown_body: "{{output}}",
          link: "{{link}}",
        },
      },
    ],
    ...extra,
  });
  const answer = (extra: Record<string, unknown> = {}) => ({
    decision: "run",
    runId: "run-a",
    taskId: TASK,
    ownerId: OWNER,
    work: work(extra),
  });
  const output = "# Today in brief\n\nThree things happened.";
  const execute = async (request: TaskRequest) => ({
    ...taskResult(request.runId ?? "run"),
    output,
  });

  async function deliver(
    opts: Parameters<typeof harness>[1] = {},
    handlers: { record_delivery?: Handler } = {},
    begin: Record<string, unknown> = answer(),
  ) {
    useFakeTimers();
    const h = harness({ begin_run: async () => begin, ...handlers }, { execute, ...opts });
    current = h.worker;
    await h.add("r:a");
    await h.worker.start();
    // The run's end wakes the claim job, which runs again after the scheduler's floor.
    await advance(3_000);
    return h;
  }

  it("calls each target as the owner after a complete run, rendered, and records it delivered", async () => {
    const h = await deliver();
    expect(h.dispatched).toEqual([
      {
        principalId: OWNER,
        workspaceId: WS,
        tool: "mail__send_to_me",
        input: {
          subject: "Brief: Today in brief",
          markdown_body: output,
          link: `https://shell.example/w/${WS}/tasks#run-a`,
        },
        reason: "task-run:run-a",
      },
    ]);
    expect(h.records).toEqual([
      { runId: "run-a", index: 0, tool: "mail__send_to_me", status: "delivered", attempts: 1 },
    ]);
    // The owner's views re-read, so a page already open shows the outcome.
    expect(h.recorded).toEqual([{ workspaceId: WS, ownerId: OWNER }]);
  });

  it("delivers nothing after a run that did not complete", async () => {
    const h = await deliver({
      execute: async (request) => ({ ...taskResult(request.runId ?? "run"), stopReason: "error" }),
    });
    expect(h.dispatched).toEqual([]);
    expect(h.records).toEqual([]);
  });

  it("refuses a tool the run consent does not cover, without calling it", async () => {
    const h = await deliver({ consent: async () => ({ tools: ["files__*"] }) });
    expect(h.dispatched).toEqual([]);
    expect(h.records[0]).toMatchObject({ status: "denied", error: "tool_not_consented" });
  });

  it("refuses a tool the work's allowedTools do not cover", async () => {
    const h = await deliver({}, {}, answer({ allowedTools: ["files__*"] }));
    expect(h.dispatched).toEqual([]);
    expect(h.records[0]).toMatchObject({ status: "denied", error: "tool_not_consented" });
  });

  it("records the door's skip for an owner who is no longer a member", async () => {
    const h = await deliver({
      dispatch: async () => ({
        outcome: "skipped",
        classification: "owner_not_member",
        error: "not a member",
      }),
    });
    expect(h.records[0]).toMatchObject({ status: "skipped", error: "owner_not_member" });
  });

  it("retries a call that did not complete on the ladder, then records it failed and delivers its notice", async () => {
    const notice = { id: "delivery-failed:run-a:0", title: "t", body: "b", level: "attention" };
    const clock = createFakeClock();
    const timed = timedQueue(clock);
    const calls: number[] = [];
    const h = harness(
      {
        begin_run: async () => answer(),
        record_delivery: async () => ({ notices: [notice] }),
      },
      {
        clock,
        queue: timed.queue,
        execute,
        dispatch: async () => {
          calls.push(clock.now());
          return { outcome: "error", classification: "timeout", error: "slow" };
        },
      },
    );
    current = h.worker;
    await timed.queue.enqueue({
      scope: WS,
      kind: RUN_ITEM_KIND,
      payload: { workspaceId: WS, ref: "r:a" },
      idempotencyKey: "r:a",
    });
    const start = clock.now();
    await h.worker.start();
    await clock.advance(10 * 60_000);
    // Three calls: at once, a minute later, four minutes after that.
    expect(calls.map((t) => Math.round((t - start) / 60_000))).toEqual([0, 1, 5]);
    expect(h.records).toEqual([
      {
        runId: "run-a",
        index: 0,
        tool: "mail__send_to_me",
        status: "failed",
        attempts: 3,
        error: "timeout",
      },
    ]);
    expect(h.delivered.at(-1)).toEqual({ workspaceId: WS, notices: [notice] });
  });

  it("records a tool error marked not retryable failed on its first attempt", async () => {
    const calls: number[] = [];
    const h = await deliver({
      dispatch: async () => {
        calls.push(1);
        return {
          outcome: "error",
          classification: "tool_error",
          error: "subject too long",
          result: {
            content: [{ type: "text", text: "subject too long" }],
            isError: true,
            structuredContent: { error: { code: "bad_input", retryable: false } },
          },
        };
      },
    });
    await advance(10 * 60_000);
    expect(calls).toHaveLength(1);
    expect(h.records).toEqual([
      {
        runId: "run-a",
        index: 0,
        tool: "mail__send_to_me",
        status: "failed",
        attempts: 1,
        error: "tool_error",
      },
    ]);
  });

  it("delivers from a later claim's skip when the completed run's end was never acknowledged, and frees its key", async () => {
    let begun = false;
    const skip = {
      decision: "skip",
      reason: "an earlier claim received this run, and it has ended",
      completed: {
        runId: "run-a",
        taskId: TASK,
        ownerId: OWNER,
        work: work({ exclusiveKey: "k" }),
        output,
      },
    };
    useFakeTimers();
    const h = harness(
      {
        begin_run: async (args) => {
          if (args.ref === "r:b") {
            const { deliver: _, ...plain } = work({ exclusiveKey: "k" });
            return { ...answer(), runId: "run-b", work: plain };
          }
          if (begun) return skip;
          begun = true;
          return answer({ exclusiveKey: "k" });
        },
        // run-a's end lands, and every acknowledgement of it is lost.
        end_run: async (args) => {
          if (args.runId === "run-a") throw new Error("connection reset");
          return { notices: [] };
        },
      },
      { execute },
    );
    current = h.worker;
    await h.add("r:a");
    await h.worker.start();
    await advance(30_000);
    // A later run of the same key runs: the recovered run's hold is released.
    await h.add("r:b");
    await advance(30_000);
    expect(h.ends.find((e) => e.runId === "run-b")?.outcome.stopReason).toBe("complete");
    expect(h.dispatched.map((d) => d.input)).toEqual([
      {
        subject: "Brief: Today in brief",
        markdown_body: output,
        link: `https://shell.example/w/${WS}/tasks#run-a`,
      },
    ]);
    expect(h.records).toEqual([
      { runId: "run-a", index: 0, tool: "mail__send_to_me", status: "delivered", attempts: 1 },
    ]);
  });
});

describe("run worker — nb_task_runs_total", () => {
  /** Every series of the counter, as the registry holds them now. */
  async function series() {
    const metric = await metricsRegistry.getSingleMetric("nb_task_runs_total")?.get();
    return metric?.values ?? [];
  }
  /** The counter's value for one status and trigger. */
  async function count(status: string, trigger: string): Promise<number> {
    const found = (await series()).find(
      (v) => v.labels.status === status && v.labels.trigger === trigger,
    );
    return found?.value ?? 0;
  }
  /** The counter summed over every series. */
  const total = async () => (await series()).reduce((sum, v) => sum + v.value, 0);

  const begin =
    (trigger = "scheduled", runId = "run-a") =>
    async () => ({
      decision: "run",
      runId,
      taskId: TASK,
      ownerId: OWNER,
      work: { kind: "agent", prompt: "go", allowedTools: ["*"], trigger },
    });
  /** A run as `end_run` answers it recorded; a completed scheduled run unless `over` says otherwise. */
  const recordedRun = (over: Partial<RecordedRun> = {}): RecordedRun => ({
    taskId: TASK,
    trigger: "scheduled",
    execution: "completed",
    stopReason: "complete",
    ...over,
  });
  /** An `end_run` that answers the run recorded as `over`, on every call, as an implementation does. */
  const recording =
    (over: Partial<RecordedRun> = {}): Handler =>
    async () => ({ notices: [], recorded: recordedRun(over) });
  const failedRun = { execution: "failed", stopReason: "error" } as const;
  /** A run that executes until the worker stops it, then returns as the door does: aborted. */
  const untilStopped = (request: TaskRequest) =>
    new Promise<TaskResult>((resolve) => {
      request.signal?.addEventListener(
        "abort",
        () => resolve({ ...taskResult(request.runId ?? "run"), stopReason: "aborted" }),
        { once: true },
      );
    });
  /** The fields of each failed-run line the worker logged. */
  const failedLines = (warn: { mock: { calls: unknown[][] } }) =>
    warn.mock.calls
      .filter(([msg]) => msg === "[run-worker] a run did not complete")
      .map(([, fields]) => fields);

  it("holds a series at 0 for every status and trigger before any run is counted", async () => {
    // A copy of the module no test has counted in: the query makes the import its own instance.
    const fresh = (await import(`../../../src/api/metrics.ts?${Date.now()}`)) as typeof metrics;
    const values = (await fresh.taskRunsTotal.get()).values;
    const seeded = values.map((v) => `${v.labels.status}/${v.labels.trigger}=${v.value}`);
    expect(seeded.sort()).toEqual(
      TASK_RUN_STATUSES.flatMap((s) => TASK_RUN_TRIGGERS.map((t) => `${s}/${t}=0`)).sort(),
    );
  });

  it("names a recorded run by the implementation's reading, and a time limit apart", () => {
    const read = (execution: RecordedRun["execution"], stopReason: string, degraded?: boolean) =>
      runStatus(recordedRun({ execution, stopReason, degraded }));
    expect(read("completed", "complete")).toBe("success");
    expect(read("completed", "complete", true)).toBe("degraded");
    expect(read("incomplete", "spend_limit")).toBe("incomplete");
    expect(read("incomplete", "max_iterations")).toBe("incomplete");
    expect(read("incomplete", "timeout")).toBe("timeout");
    expect(read("failed", "timeout")).toBe("timeout");
    expect(read("failed", "error")).toBe("failure");
    expect(read("failed", "complete")).toBe("failure");
    expect(read("failed", "spend_limit")).toBe("failure");
    expect(read("cancelled", "cancelled")).toBe("cancelled");
    expect(read("skipped", "not_started")).toBe("skipped");
  });

  it("remembers the last keys added and forgets the oldest past its bound", () => {
    const recent = createRecentKeys(2);
    expect(recent.add("a")).toBe(true);
    expect(recent.add("b")).toBe(true);
    expect(recent.add("a")).toBe(false);
    // A third key drops the oldest, "a": it is new again, and "c", added after it, is not.
    expect(recent.add("c")).toBe(true);
    expect(recent.add("c")).toBe(false);
    expect(recent.add("a")).toBe(true);
  });

  it("a scheduled run stopped at its time allowance counts as a timeout, and is logged", async () => {
    useFakeTimers();
    const warn = spyOn(log, "warn").mockImplementation(() => {});
    try {
      const before = await count("timeout", "scheduled");
      const h = harness(
        {
          begin_run: begin(),
          end_run: recording({ execution: "incomplete", stopReason: "timeout" }),
        },
        { execute: untilStopped },
      );
      current = h.worker;
      await h.add("r:a");
      await h.worker.start();
      // The harness's run allowance is 600 s.
      await advance(601_000, 1_000);
      expect(h.ends[0]?.outcome.stopReason).toBe("timeout");
      expect(await count("timeout", "scheduled")).toBe(before + 1);
      expect(failedLines(warn)).toEqual([
        {
          workspaceId: WS,
          runId: "run-a",
          taskId: TASK,
          trigger: "scheduled",
          status: "timeout",
          stopReason: "timeout",
        },
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it("a failed run's log line names the recorded error code and never a message", async () => {
    const warn = spyOn(log, "warn").mockImplementation(() => {});
    try {
      const before = await count("failure", "manual");
      const h = harness(
        {
          begin_run: begin("manual"),
          end_run: recording({
            trigger: "manual",
            execution: "failed",
            stopReason: "not_started",
            error: { code: "internal", transient: false },
          }),
        },
        {
          execute: async () => {
            throw new Error("a failure that quotes what the run was given");
          },
        },
      );
      current = h.worker;
      await h.add("r:a");
      await h.worker.start();
      await flush();
      expect(h.ends[0]?.outcome.error?.message).toBe(
        "a failure that quotes what the run was given",
      );
      expect(await count("failure", "manual")).toBe(before + 1);
      expect(failedLines(warn)).toEqual([
        {
          workspaceId: WS,
          runId: "run-a",
          taskId: TASK,
          trigger: "manual",
          status: "failure",
          stopReason: "not_started",
          errorCode: "internal",
          transient: false,
        },
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it("counts and logs the record, not the outcome this call sent", async () => {
    const warn = spyOn(log, "warn").mockImplementation(() => {});
    try {
      // The door completed the run; the record is another end's, which stopped at its time limit.
      const before = await count("timeout", "event");
      const h = harness({
        begin_run: begin(),
        end_run: recording({ trigger: "event", execution: "failed", stopReason: "timeout" }),
      });
      current = h.worker;
      await h.add("r:a");
      await h.worker.start();
      await flush();
      expect(h.ends[0]?.outcome.stopReason).toBe("complete");
      expect(await count("timeout", "event")).toBe(before + 1);
      expect(failedLines(warn)).toEqual([
        {
          workspaceId: WS,
          runId: "run-a",
          taskId: TASK,
          trigger: "event",
          status: "timeout",
          stopReason: "timeout",
        },
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it("a run the door completed and the implementation read as failed or degraded counts as that", async () => {
    const warn = spyOn(log, "warn").mockImplementation(() => {});
    try {
      const failures = await count("failure", "scheduled");
      const failed = harness({
        begin_run: begin(),
        end_run: recording({ execution: "failed" }),
      });
      current = failed.worker;
      await failed.add("r:a");
      await failed.worker.start();
      await flush();
      expect(await count("failure", "scheduled")).toBe(failures + 1);
      expect(failedLines(warn).length).toBe(1);
      await failed.worker.stop();

      const degraded = await count("degraded", "scheduled");
      const left = harness({ begin_run: begin(), end_run: recording({ degraded: true }) });
      current = left.worker;
      await left.add("r:a");
      await left.worker.start();
      await flush();
      expect(await count("degraded", "scheduled")).toBe(degraded + 1);
      expect(failedLines(warn).length).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("a completed run counts as a success and logs nothing", async () => {
    const warn = spyOn(log, "warn").mockImplementation(() => {});
    try {
      const before = await count("success", "scheduled");
      const h = harness({ begin_run: begin(), end_run: recording() });
      current = h.worker;
      await h.add("r:a");
      await h.worker.start();
      await flush();
      expect(await count("success", "scheduled")).toBe(before + 1);
      expect(warn.mock.calls).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it("a run with no owner to run as is still counted", async () => {
    const before = await count("skipped", "scheduled");
    const h = harness(
      {
        begin_run: begin(),
        end_run: recording({ execution: "skipped", stopReason: "not_started" }),
      },
      { consent: async () => null },
    );
    current = h.worker;
    await h.add("r:a");
    await h.worker.start();
    await flush();
    expect(h.ends[0]?.outcome.error?.code).toBe("consent_missing");
    expect(await count("skipped", "scheduled")).toBe(before + 1);
  });

  it("a run closed after an earlier claim was lost counts under the trigger and task recorded", async () => {
    useFakeTimers();
    const warn = spyOn(log, "warn").mockImplementation(() => {});
    try {
      const before = await count("failure", "scheduled");
      const h = harness({
        begin_run: async () => ({
          decision: "skip",
          reason: "an earlier claim received this run",
          interrupted: { runId: "run-old", token: 1 },
        }),
        end_run: recording({ ...failedRun, error: { code: "interrupted", transient: true } }),
      });
      current = h.worker;
      await h.add("r:a");
      await h.worker.start();
      await advance(2_000);
      expect(h.ends[0]?.outcome.error?.code).toBe("interrupted");
      expect(await count("failure", "scheduled")).toBe(before + 1);
      expect(failedLines(warn)).toEqual([
        {
          workspaceId: WS,
          runId: "run-old",
          taskId: TASK,
          trigger: "scheduled",
          status: "failure",
          stopReason: "error",
          errorCode: "interrupted",
          transient: true,
        },
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it("an end whose first reply was lost is counted from the retry that is answered", async () => {
    useFakeTimers();
    const warn = spyOn(log, "warn").mockImplementation(() => {});
    try {
      const before = await total();
      const failures = await count("failure", "scheduled");
      let calls = 0;
      const h = harness({
        begin_run: begin(),
        // The end lands on the first call; its reply never arrives. The retry is a repeat.
        end_run: async (args) => (++calls === 1 ? transportDown(args) : recording(failedRun)(args)),
      });
      current = h.worker;
      await h.add("r:a");
      await h.worker.start();
      await advance(5_000);
      expect(h.ends.length).toBe(2);
      expect(h.completed).toEqual(["item-1"]);
      expect(await count("failure", "scheduled")).toBe(failures + 1);
      expect(await total()).toBe(before + 1);
      expect(failedLines(warn).length).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("a run two acknowledged ends name is counted once, and logged once", async () => {
    const warn = spyOn(log, "warn").mockImplementation(() => {});
    try {
      const before = await total();
      // Two items the implementation answers with one run: both ends are acknowledged with its record.
      const h = harness({ begin_run: begin(), end_run: recording(failedRun) });
      current = h.worker;
      await h.add("r:a");
      await h.add("r:b");
      await h.worker.start();
      await flush();
      expect(h.ends.map((e) => e.runId)).toEqual(["run-a", "run-a"]);
      expect(await total()).toBe(before + 1);
      expect(failedLines(warn).length).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("runs of one id in two workspaces are each counted", async () => {
    const before = await count("failure", "scheduled");
    const other = "ws-b";
    const h = harness(
      { begin_run: begin(), end_run: recording(failedRun) },
      { workspaceIds: async () => [WS, other] },
    );
    current = h.worker;
    await h.add("r:a");
    await h.queue.enqueue({
      scope: other,
      kind: RUN_ITEM_KIND,
      payload: { workspaceId: other, ref: "r:a" },
      idempotencyKey: "r:a",
    });
    await h.worker.start();
    await flush();
    expect(h.ends.map((e) => e.runId)).toEqual(["run-a", "run-a"]);
    expect(await count("failure", "scheduled")).toBe(before + 2);
  });

  it("an end acknowledged without `recorded` (an implementation bound below 1.1) counts nothing", async () => {
    const before = await total();
    const h = harness({ begin_run: begin(), end_run: async () => ({ notices: [] }) });
    current = h.worker;
    await h.add("r:a");
    await h.worker.start();
    await flush();
    expect(h.completed).toEqual(["item-1"]);
    expect(await total()).toBe(before);
  });

  it("an end whose answer is outside its schema is acknowledged and counts nothing", async () => {
    const before = await total();
    const h = harness({
      begin_run: begin(),
      end_run: async () => ({ notices: [], recorded: { execution: "finished" } }),
    });
    current = h.worker;
    await h.add("r:a");
    await h.worker.start();
    await flush();
    expect(h.completed).toEqual(["item-1"]);
    expect(await total()).toBe(before);
  });

  it("an end the implementation refuses as ended under another token is not counted", async () => {
    const before = await total();
    const h = harness({
      begin_run: begin(),
      end_run: async () => {
        throw Object.assign(new Error("a newer claim ended the run"), { code: "token_stale" });
      },
    });
    current = h.worker;
    await h.add("r:a");
    await h.worker.start();
    await flush();
    expect(h.ends.length).toBe(1);
    expect(await total()).toBe(before);
  });

  it("an end that is never acknowledged is not counted", async () => {
    useFakeTimers();
    const before = await total();
    const h = harness({ begin_run: begin(), end_run: transportDown });
    current = h.worker;
    await h.add("r:a");
    await h.worker.start();
    await advance(25_000);
    expect(h.ends.length).toBeGreaterThanOrEqual(4);
    expect(await total()).toBe(before);
  });
});
