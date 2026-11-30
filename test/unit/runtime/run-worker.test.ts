import { afterEach, describe, expect, it, jest } from "bun:test";
import type {
  RunConsent,
  RunConsentKey,
  RunConsents,
} from "../../../src/providers/consent/types.ts";
import type { Claim, EnqueueRequest, WorkQueue } from "../../../src/providers/queue/types.ts";
import { createRunAdmission } from "../../../src/runtime/admission.ts";
import { createRunConsentLedger } from "../../../src/runtime/run-consent.ts";
import {
  createRunWorker,
  DUE_INTERVAL_MS,
  RUN_ITEM_KIND,
  type RunOutcome,
  type RunWorker,
  type TasksServer,
} from "../../../src/runtime/run-worker.ts";
import { createSpendBalances } from "../../../src/runtime/spend.ts";
import type { TaskRequest, TaskResult } from "../../../src/runtime/types.ts";
import { emptyUsage } from "../../../src/usage/types.ts";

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

type Handler = (args: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** A worker over a fake tasks server whose private calls the test answers. */
function harness(
  handlers: { begin_run: Handler; end_run?: Handler },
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
  } = {},
) {
  const spend = createSpendBalances();
  const q = fakeQueue();
  const ends: Array<{ runId: string; outcome: RunOutcome }> = [];
  /** The workspace of each `due` call and each hint watch opened, in order. */
  const dues: string[] = [];
  const watches: string[] = [];
  let connection = {};
  const reconnectListeners = new Set<() => void>();
  const server: TasksServer = {
    hostVersion: "1.0",
    async call(tool, args, scope) {
      if (tool === "due") {
        dues.push(scope.workspaceId);
        return { occurrences: [], cancel: [], nextCursor: null, nextAt: null };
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
    onResourceUpdated: () => () => {},
    onReconnected: (listener) => {
      reconnectListeners.add(listener);
      return () => reconnectListeners.delete(listener);
    },
  };
  const worker = createRunWorker({
    server,
    queue: q.queue,
    admission: createRunAdmission({ maxConcurrentRuns: 4, maxQueuedRuns: 0 }),
    spend,
    consent: opts.consent ?? (async () => ({ tools: ["*"] })),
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
  return { worker, spend, ends, dues, watches, reconnect, ...q };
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
    const h = harness({ begin_run: noRun }, { workspaceIds: async () => [WS, "ws-b"] });
    current = h.worker;
    await h.worker.start();
    await flush();
    expect(h.watches.sort()).toEqual(["ws-a", "ws-b"]);
    const duesBefore = h.dues.length;

    h.reconnect();
    await flush();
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

    await advance(3 * DUE_INTERVAL_MS, 5_000);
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

    await advance(3 * DUE_INTERVAL_MS, 5_000);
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
    } = {},
  ) {
    const doors: TaskRequest[] = [];
    const h = harness(
      { begin_run: async () => answer },
      {
        ...opts,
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

  it("a run answer carrying a grant is outside the closed schema: work_invalid", async () => {
    const { end, doors } = await runAnswered({ ...run(), grant: "g" });
    expect(end?.outcome.error?.code).toBe("work_invalid");
    expect(doors).toEqual([]);
  });
});
