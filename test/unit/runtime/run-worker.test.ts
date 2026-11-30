import { afterEach, describe, expect, it, jest } from "bun:test";
import type { Claim, EnqueueRequest, WorkQueue } from "../../../src/providers/queue/types.ts";
import { createRunAdmission } from "../../../src/runtime/admission.ts";
import { createRunGrants, newRunGrantKey } from "../../../src/runtime/run-grant.ts";
import {
  createRunWorker,
  DUE_BACKSTOP_MS,
  DUE_DEADLINE_MS,
  DUE_HORIZON_MS,
  DUE_JITTER,
  DUE_RETRY_MS,
  RUN_ITEM_KIND,
  type RunOutcome,
  type RunWorker,
  TASKS_CONTRACT,
  type TasksServer,
} from "../../../src/runtime/run-worker.ts";
import { createSpendBalances } from "../../../src/runtime/spend.ts";
import type { TaskRequest, TaskResult } from "../../../src/runtime/types.ts";
import { createFakeClock, type FakeClock } from "../../../src/scheduling/fake-clock.ts";
import { createScheduler } from "../../../src/scheduling/scheduler.ts";
import { MIN_RUN_GAP_MS, type Scheduler } from "../../../src/scheduling/types.ts";
import { emptyUsage } from "../../../src/usage/types.ts";

const WS = "ws-a";
const OWNER = "user-a";
const TASK = "task_1";

/** An in-memory work queue: any pending item is claimable at once; settles are recorded. */
function fakeQueue() {
  interface Item {
    id: string;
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
      items.push({ id, payload: item.payload, token: 0, attempt: 0, state: "pending" });
      return { id, created: true };
    },
    async claim() {
      const item = items.find((i) => i.state === "pending");
      if (!item) return null;
      item.state = "claimed";
      item.attempt++;
      item.token++;
      return {
        id: item.id,
        kind: RUN_ITEM_KIND,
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
  return { queue, completed, failed, add };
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
  handlers: { begin_run: Handler; end_run?: Handler },
  opts: {
    isMember?: () => Promise<boolean>;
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
  } = {},
) {
  const grants = createRunGrants(newRunGrantKey());
  const grant = grants.sign({
    contract: TASKS_CONTRACT,
    workspaceId: WS,
    ownerId: OWNER,
    grantScope: "definition",
    subject: TASK,
    revision: 1,
    tools: ["*"],
  });
  const spend = createSpendBalances();
  const q = fakeQueue();
  const ends: Array<{ runId: string; outcome: RunOutcome }> = [];
  /** The workspace of each `due` call and each hint watch opened, in order. */
  const dues: string[] = [];
  const watches: string[] = [];
  let connection = {};
  const reconnectListeners = new Set<() => void>();
  const hintListeners = new Set<(uri: string) => void>();
  const server: TasksServer = {
    hostVersion: "1.0",
    async call(tool, args, scope) {
      if (tool === "due") {
        dues.push(scope.workspaceId);
        return opts.due ? opts.due(scope.workspaceId, args) : { ...nothingDue };
      }
      if (tool === "begin_run") return handlers.begin_run(args);
      if (tool === "end_run") {
        ends.push({ runId: args.runId as string, outcome: args.outcome as RunOutcome });
        return handlers.end_run ? handlers.end_run(args) : { notices: [] };
      }
      throw new Error(`unexpected call ${tool}`);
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
    grants,
    execute: opts.execute ?? (async (request) => taskResult(request.runId ?? "run")),
    limitsOf: () => ({ maxIterations: 5, maxRunDurationMs: 600_000 }),
    isMember: opts.isMember ?? (async () => true),
    workspaceIds: opts.workspaceIds ?? (async () => [WS]),
    onWorkspaceCreated: opts.onWorkspaceCreated ?? (() => () => {}),
    deliver: () => {},
    ended: () => {},
    metered: () => undefined,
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
  return { worker, scheduler, grant, grants, spend, ends, dues, watches, reconnect, hint, ...q };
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
          grant: h.grant,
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
        grant: h.grant,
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
              grant: h.grant,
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
                grant: h.grant,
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

describe("run worker — a run its grant does not cover", () => {
  /** Run one item answered with `answer(h)` and return its end and what the door received. */
  async function runAnswered(
    answer: (h: ReturnType<typeof harness>) => Record<string, unknown>,
  ): Promise<{ end: { runId: string; outcome: RunOutcome } | undefined; doors: TaskRequest[] }> {
    const doors: TaskRequest[] = [];
    const h = harness(
      { begin_run: async () => answer(h) },
      {
        execute: async (request) => {
          doors.push(request);
          return taskResult(request.runId ?? "run");
        },
      },
    );
    current = h.worker;
    await h.add("r:a");
    await h.worker.start();
    await flush();
    return { end: h.ends[0], doors };
  }

  const signed = (h: ReturnType<typeof harness>, claims: Partial<Record<string, unknown>>) =>
    h.grants.sign({
      contract: TASKS_CONTRACT,
      workspaceId: WS,
      ownerId: OWNER,
      grantScope: "definition",
      subject: TASK,
      revision: 1,
      tools: ["files__*"],
      ...claims,
    } as Parameters<typeof h.grants.sign>[0]);

  const run = (grant: string, work: Record<string, unknown> = {}, taskId = TASK) => ({
    decision: "run",
    runId: "run-a",
    taskId,
    grant,
    work: { kind: "agent", prompt: "go", allowedTools: ["files__*"], ...work },
  });

  it("runs the work when the grant names its task and its tools, as a set", async () => {
    const { end, doors } = await runAnswered((h) =>
      run(signed(h, { tools: ["gmail__*", "files__*"] }), {
        allowedTools: ["files__*", "gmail__*", "files__*"],
      }),
    );
    expect(end?.outcome.stopReason).toBe("complete");
    expect(doors[0]?.identity?.id).toBe(OWNER);
  });

  it('runs ["*"] as every tool: the door narrows nothing', async () => {
    const { end, doors } = await runAnswered((h) =>
      run(signed(h, { tools: ["*"] }), { allowedTools: ["*"] }),
    );
    expect(end?.outcome.stopReason).toBe("complete");
    expect(doors[0]?.allowedTools).toBeUndefined();
  });

  const refusals: Array<[string, (h: ReturnType<typeof harness>) => Record<string, unknown>]> = [
    ["another task", (h) => run(signed(h, {}), {}, "task_2")],
    ["other tools", (h) => run(signed(h, {}), { allowedTools: ["files__*", "gmail__*"] })],
    ["a wider tool list", (h) => run(signed(h, { tools: ["files__*"] }), { allowedTools: ["*"] })],
    ["a scope this host does not know", (h) => run(signed(h, { grantScope: "workspace" }))],
    ["another workspace", (h) => run(signed(h, { workspaceId: "ws-b" }))],
    ["another contract", (h) => run(signed(h, { contract: "ai.nimblebrain.other" }))],
    ["a forged grant", () => run("v1.forged.grant")],
  ];
  for (const [what, answer] of refusals) {
    it(`refuses a grant naming ${what}: not_started, grant_invalid, and no door`, async () => {
      const { end, doors } = await runAnswered(answer);
      expect(end?.outcome.stopReason).toBe("not_started");
      expect(end?.outcome.error?.code).toBe("grant_invalid");
      expect(doors).toEqual([]);
    });
  }
});

/** A work queue on the fake clock: an item is claimable once its `notBefore` (or retry) has come. */
function timedQueue(clock: FakeClock) {
  interface Item {
    id: string;
    key: string;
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
        payload: item.payload,
        notBefore,
        token: 0,
        state: "pending",
      });
      return { id, created: true };
    },
    async claim() {
      const item = items.find((i) => i.state === "pending" && i.notBefore <= clock.now());
      if (!item) return null;
      item.state = "claimed";
      item.token++;
      claims.push({ key: item.key, at: clock.now() });
      return {
        id: item.id,
        kind: RUN_ITEM_KIND,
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
    const grantsOf: { h?: ReturnType<typeof harness> } = {};
    const h = harness(
      {
        begin_run: async (args) => ({
          decision: "run",
          runId: `run-${args.ref as string}`,
          taskId: TASK,
          grant: grantsOf.h?.grant ?? "",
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
    grantsOf.h = h;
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
