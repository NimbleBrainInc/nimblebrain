/**
 * The tasks plugin (`packages/tasks/`) on what the black-box runner cannot drive: the
 * store's commit point and crash recovery, the failure policy (streak, backoff, grant
 * refusals), once schedules, budget windows, a batch's budget stops, retention's guards,
 * and internal failures carrying no detail of the medium. Calls go through the server's
 * own dispatch (`callTool`), in process, with a host clock the test sets.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProtocolError } from "@modelcontextprotocol/server";
import {
  matchesNameGlob,
  scheduleProblem,
  windowEnd,
  windowOf,
} from "../../../packages/tasks/src/schedule.ts";
import {
  callTool,
  DEFAULT_RETENTION_MS,
  startRetention,
} from "../../../packages/tasks/src/server.ts";
import { Store } from "../../../packages/tasks/src/store.ts";
import { createRunGrants, newRunGrantKey } from "../../../src/runtime/run-grant.ts";

const WS = "ws_t1t1t1t1t1t1t1t1";
const OWNER = "usr_tasks";
const GRANT = "grant-opaque-1";
const T0 = Date.parse("2031-03-01T00:00:00.000Z");
const MIN = 60_000;
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

let dir: string;
let store: Store;
let token = 1;
/** The host's clock: the `now` stamped on every call's context; `due` and `begin` move it. */
let clock = T0;

/** A tool's answer, read loosely: each was checked against its contract schema. */
// biome-ignore lint/suspicious/noExplicitAny: answers are read field by field in assertions
type Answer = Record<string, any>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tasks-plugin-"));
  store = new Store(dir);
  holdGrants = false;
  token = 1;
  clock = T0;
  ids.clear();
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Result = {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content: Array<{ text: string }>;
};

/** Each task this test saved, by its name in kebab case: ids are the plugin's to mint. */
const ids = new Map<string, string>();
const aliasOf = (name: string) =>
  name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
/** The id of the task this test saved as `name`. */
const idOf = (name: string) => ids.get(aliasOf(name)) ?? name;

/**
 * The tools a grant marks, with the tools their arguments state (CONTRACT.md §9): the host
 * issues a grant only when a call states them.
 */
const STATED: Record<string, (args: Answer) => unknown> = {
  create: (a) => a.manifest?.allowedTools,
  update: (a) => a.manifest?.allowedTools,
  run: (a) => a.definition?.manifest?.allowedTools,
  run_batch: (a) => a.definition?.manifest?.allowedTools,
};

/** When set, the host's `store_grant` after a grant-marked call is held, as if it had not landed yet. */
let holdGrants = false;

/** Store a grant for the task as the host does after a grant-marked call. */
async function storeGrant(taskId: string, grant = GRANT, revision?: number, on: Store = store) {
  const stored = await storeGrantCall(taskId, grant, revision, on);
  if (stored.isError) throw new Error(`store_grant: ${stored.content[0]?.text}`);
}

/** The task's current revision, as `status` answers it. */
async function revisionOf(taskId: string, on: Store = store): Promise<number> {
  const ctx = { principal: "person" as const, workspaceId: WS, ownerId: OWNER, now: iso(clock) };
  const r = (await callTool({ store: on }, "status", { taskId }, ctx)) as Result;
  return Number((r.structuredContent as Answer).task.revision);
}

/** `store_grant` as the host sends it, for the task's current revision unless one is named. */
async function storeGrantCall(
  taskId: string,
  grant = GRANT,
  revision?: number,
  on: Store = store,
): Promise<Result> {
  const ownerCtx = { principal: "host" as const, workspaceId: WS, ownerId: OWNER, now: iso(clock) };
  const at = revision ?? (await revisionOf(taskId, on));
  return (await callTool(
    { store: on },
    "store_grant",
    { version: "1.0", subject: taskId, revision: at, grant },
    ownerCtx,
  )) as Result;
}

/**
 * A call as the host makes it: a person's names a saved task by the name this test gave it,
 * and a definition with no tools runs with every tool; after a person's successful call that
 * stated its tools, the host stores its grant (`store_grant`), as it does.
 */
async function call(
  tool: string,
  args: Record<string, unknown>,
  principal: "host" | "person" = "person",
) {
  const ctx = (who: "host" | "person") =>
    who === "host"
      ? { principal: who, workspaceId: WS, now: iso(clock) }
      : { principal: who, workspaceId: WS, ownerId: OWNER, now: iso(clock) };
  const given = principal === "person" ? asHostWould(tool, args) : args;
  const r = (await callTool({ store }, tool, given, ctx(principal))) as Result;
  const task = (r.structuredContent as { task?: { id?: string } } | undefined)?.task;
  const stated = STATED[tool]?.(given as Answer);
  if (principal === "person" && !r.isError && task?.id) {
    if (tool === "create") ids.set(aliasOf(String((given.manifest as Answer).name)), task.id);
    const revision = (task as { revision?: number }).revision;
    if (stated !== undefined && !holdGrants) await storeGrant(task.id, GRANT, revision);
  }
  return r;
}

function asHostWould(tool: string, args: Record<string, unknown>): Record<string, unknown> {
  const out: Answer = { ...args };
  if (typeof out.taskId === "string") out.taskId = idOf(out.taskId);
  if (tool === "create" && out.manifest && !("allowedTools" in out.manifest)) {
    out.manifest = { ...out.manifest, allowedTools: ["*"] };
  }
  if ((tool === "run" || tool === "run_batch") && out.definition) {
    const manifest = out.definition.manifest ?? {};
    out.definition = {
      ...out.definition,
      manifest: "allowedTools" in manifest ? manifest : { ...manifest, allowedTools: ["*"] },
    };
  }
  return out;
}

async function ok(
  tool: string,
  args: Record<string, unknown>,
  principal: "host" | "person" = "person",
) {
  const r = await call(tool, args, principal);
  if (r.isError) throw new Error(`${tool}: ${r.content[0]?.text}`);
  return r.structuredContent as Answer;
}

/** Run retention once, as its timer does, with the implementation's clock at `now`. */
function retainAt(now: number): void {
  startRetention(store, DEFAULT_RETENTION_MS, HOUR, () => now)();
}

function due(now: number, until = now) {
  clock = now;
  return ok("due", { version: "1.0", until: iso(until) }, "host");
}

async function begin(ref: string, now: number) {
  clock = now;
  return ok("begin_run", { version: "1.0", ref, token: token++ }, "host");
}

function outcome(start: number, extra: Record<string, unknown> = {}) {
  return {
    startedAt: iso(start),
    endedAt: iso(start + MIN),
    output: "done",
    stopReason: "complete",
    usage: { inputTokens: 10, outputTokens: 5 },
    costUsd: 0.01,
    toolCalls: [],
    filesWritten: [],
    ...extra,
  };
}

async function end(begun: Answer, out: Record<string, unknown>) {
  const t = Number(begun.__token ?? token - 1);
  return ok("end_run", { version: "1.0", runId: begun.runId, token: t, outcome: out }, "host");
}

/** Run a requested run of `taskId` through due, begin and end; the end's answer. */
async function runOnce(taskId: string, now: number, out: Record<string, unknown>) {
  const { runId } = await ok("run", { taskId });
  const listed = (await due(now)).occurrences.find((o: { ref: string }) => o.ref === `r:${runId}`);
  const begun = await begin(listed.ref, now);
  return end(begun, out);
}

const failed = (start: number, transient = false) =>
  outcome(start, { output: "", stopReason: "error", error: { code: "model_error", transient } });

describe("the store", () => {
  test("a call that fails keeps nothing it changed", async () => {
    await ok("create", { manifest: { name: "Keep" }, body: "p" });
    const again = await call("create", { manifest: { name: "Keep" }, body: "p" });
    expect(JSON.parse(again.content[0]!.text).code).toBe("task_exists");
    const listed = await ok("list", {});
    expect(listed.tasks.map((t: { id: string }) => t.id)).toEqual([idOf("keep")]);
  });

  const wsDir = () => join(dir, "workspaces", WS);
  const logOf = () => {
    const files = readdirSync(wsDir()).filter((f) => /^runs(-\d+)?\.jsonl$/.test(f));
    expect(files).toHaveLength(1);
    return join(wsDir(), files[0] as string);
  };

  test("a torn tail, a restart, another run, a restart: both committed runs are there", async () => {
    await ok("create", { manifest: { name: "Torn" }, body: "p" });
    await runOnce("torn", T0, outcome(T0));
    appendFileSync(logOf(), '{"id":"run_half');
    store = new Store(dir);
    await runOnce("torn", T0 + HOUR, outcome(T0 + HOUR));
    store = new Store(dir);
    expect((await ok("runs", { taskId: "torn" })).runs).toHaveLength(2);
  });

  test("an append whose commit never landed is gone after a restart, and the retry records one", async () => {
    await ok("create", { manifest: { name: "Late", schedule: { at: iso(T0 + MIN) } }, body: "p" });
    await ok("list", {});
    const committed = readFileSync(join(wsDir(), "state.json"), "utf-8");
    // The due that finds the once missed appends its skipped run; the crash comes before
    // state.json is replaced, so the previous state is what the disk holds.
    await due(T0 + 2 * HOUR);
    writeFileSync(join(wsDir(), "state.json"), committed);
    store = new Store(dir);
    expect((await ok("status", { taskId: "late" })).recentRuns).toEqual([]);
    await due(T0 + 2 * HOUR);
    store = new Store(dir);
    const { recentRuns } = await ok("status", { taskId: "late", limit: 50 });
    expect(recentRuns.map((r: Answer) => r.execution)).toEqual(["skipped"]);
  });

  test("a compaction is committed by the state that names its log", async () => {
    await ok("create", { manifest: { name: "Old" }, body: "p" });
    await runOnce("old", T0, outcome(T0));
    const before = logOf();
    retainAt(T0 + 100 * 365 * 24 * HOUR);
    expect(logOf()).not.toBe(before);
    store = new Store(dir);
    expect((await ok("runs", { taskId: "old" })).runs).toEqual([]);
  });

  test("a due that changes nothing writes nothing; one that changes something commits", async () => {
    await ok("create", { manifest: { name: "Tick", schedule: { intervalMs: HOUR } }, body: "p" });
    const statePath = join(wsDir(), "state.json");
    // The first due anchors the schedule and stamps the definition's first host instant.
    await due(T0);
    const anchored = readFileSync(statePath, "utf-8");
    const stamp = new Date(T0 - HOUR);
    utimesSync(statePath, stamp, stamp);
    await due(T0 + MIN);
    await due(T0 + 2 * MIN);
    expect(statSync(statePath).mtimeMs).toBe(stamp.getTime());
    expect(readFileSync(statePath, "utf-8")).toBe(anchored);
    await ok("update", { taskId: "tick", manifest: { schedule: { intervalMs: 2 * HOUR } } });
    await due(T0 + 3 * MIN);
    expect(statSync(statePath).mtimeMs).not.toBe(stamp.getTime());
    expect(readFileSync(statePath, "utf-8")).not.toBe(anchored);
  });

  test("a due in a workspace with no state creates no directory", async () => {
    expect((await due(T0)).occurrences).toEqual([]);
    expect(existsSync(wsDir())).toBe(false);
    store = new Store(dir);
    await due(T0 + MIN);
    expect(existsSync(join(dir, "workspaces"))).toBe(false);
  });

  test("a blob no record names is removed on load", async () => {
    await ok("create", { manifest: { name: "Orphan" }, body: "p" });
    const blob = join(dir, "workspaces", WS, "blobs", "input-run_000000000000.json");
    mkdirSync(join(dir, "workspaces", WS, "blobs"), { recursive: true });
    writeFileSync(blob, "{}");
    store = new Store(dir);
    await ok("list", {});
    expect(existsSync(blob)).toBe(false);
  });
});

describe("allowedTools that name only tools a run can never call", () => {
  const refusal = async (tool: string, args: Record<string, unknown>) => {
    const r = await call(tool, args);
    expect(r.isError).toBe(true);
    return JSON.parse(r.content[0]?.text ?? "{}") as { code: string; error: string };
  };

  test("create refuses them with invalid_input, naming each and why", async () => {
    const body = await refusal("create", {
      manifest: { name: "Loop", allowedTools: ["gmail__*", "tasks__create", "tasks__cancel"] },
      body: "p",
    });
    expect(body.code).toBe("invalid_input");
    expect(body.error).toContain('"tasks__create", "tasks__cancel"');
    expect(body.error).toContain("runs cannot create, edit, delete, run or cancel scheduled tasks");
    expect(body.error).not.toContain("gmail__*");
    expect((await ok("list", { kind: "all" })).tasks).toEqual([]);
  });

  test("a glob that reaches only refused tools is refused; one that reaches a read is kept", async () => {
    expect(
      (
        await refusal("create", {
          manifest: { name: "B", allowedTools: ["tasks__batch_*"] },
          body: "p",
        })
      ).code,
    ).toBe("invalid_input");
    const kept = ["tasks__*", "tasks__run*", "other__create", "create", "tasks__nothing"];
    const saved = await ok("create", {
      manifest: { name: "Reads", allowedTools: kept },
      body: "p",
    });
    expect(saved.task.allowedTools).toEqual(kept);
  });

  test("update checks the list it is given, so a task saved earlier still changes", async () => {
    await ok("create", { manifest: { name: "Digest", allowedTools: ["tasks__list"] }, body: "p" });
    const body = await refusal("update", {
      taskId: "digest",
      manifest: { allowedTools: ["tasks__update"] },
    });
    expect(body.code).toBe("invalid_input");
    expect((await ok("status", { taskId: "digest" })).task.allowedTools).toEqual(["tasks__list"]);
    await ok("update", { taskId: "digest", manifest: { enabled: false } });
  });

  test("an inline one-off is refused the same way", async () => {
    const body = await refusal("run", {
      definition: { manifest: { name: "Once", allowedTools: ["tasks__run"] }, body: "p" },
    });
    expect(body.code).toBe("invalid_input");
  });
});

describe("a run's tool failures", () => {
  test("keep each tool's last failure reason on the run and in stats", async () => {
    await ok("create", { manifest: { name: "Author" }, body: "p" });
    await runOnce(
      "author",
      T0,
      outcome(T0, {
        toolCalls: [
          { name: "tasks__create", ok: false, errorReason: "denied", ms: 1 },
          { name: "gmail__send", ok: false, errorReason: "timeout", ms: 1 },
          { name: "gmail__send", ok: false, errorReason: "tool_error", ms: 1 },
          { name: "files__read", ok: false, errorReason: "tool_error", ms: 1 },
          { name: "files__read", ok: true, ms: 1 },
        ],
      }),
    );
    const [run] = (await ok("runs", { taskId: "author" })).runs;
    expect(run.label).toBeUndefined();
    expect(run.execution).toBe("completed");
    expect(run.degraded).toBe(true);
    expect(run.toolFailures).toEqual([
      { name: "tasks__create", errorReason: "denied" },
      { name: "gmail__send", errorReason: "tool_error" },
    ]);
    const stats = (await ok("stats", {})).tasks[0];
    expect(stats.recent[0].toolFailures).toEqual(run.toolFailures);
    expect(stats.recent[0]).toMatchObject({ execution: "completed", degraded: true });
    expect(stats.recent[0].label).toBeUndefined();
  });
});

describe("the failure policy", () => {
  test("the first failure of a stretch notifies once; a success ends the stretch", async () => {
    await ok("create", { manifest: { name: "Flaky" }, body: "p" });
    expect(
      (await runOnce("flaky", T0, failed(T0))).notices.map((n: { id: string }) => n.id)[0],
    ).toMatch(/^run-failed:/);
    expect((await runOnce("flaky", T0 + HOUR, failed(T0 + HOUR))).notices).toEqual([]);
    await runOnce("flaky", T0 + 2 * HOUR, outcome(T0 + 2 * HOUR));
    expect((await runOnce("flaky", T0 + 3 * HOUR, failed(T0 + 3 * HOUR))).notices).toHaveLength(1);
  });

  test("ten non-transient failures in a streak disable the task, with a notice", async () => {
    await ok("create", { manifest: { name: "Broken" }, body: "p" });
    let last: Answer = {};
    for (let i = 0; i < 10; i++)
      last = await runOnce("broken", T0 + i * HOUR, failed(T0 + i * HOUR));
    expect(last.notices.map((n: { id: string }) => n.id)[0]).toMatch(/^task-disabled:/);
    const { task } = await ok("status", { taskId: "broken" });
    expect(task.enabled).toBe(false);
  });

  test("transient failures back off but do not disable at ten", async () => {
    await ok("create", { manifest: { name: "Outage" }, body: "p" });
    for (let i = 0; i < 12; i++)
      await runOnce("outage", T0 + i * HOUR, failed(T0 + i * HOUR, true));
    expect((await ok("status", { taskId: "outage" })).task.enabled).toBe(true);
  });

  test("grant_invalid disables the definition at once; a grant-marked update re-enables it", async () => {
    await ok("create", { manifest: { name: "Signed" }, body: "p" });
    const answer = await runOnce(
      "signed",
      T0,
      outcome(T0, {
        output: "",
        stopReason: "not_started",
        error: { code: "grant_invalid", transient: false },
        usage: { inputTokens: 0, outputTokens: 0 },
        costUsd: 0,
      }),
    );
    expect(answer.notices[0].id).toMatch(/^task-disabled:/);
    expect(JSON.stringify(answer.notices)).not.toContain("Signed");
    expect((await ok("status", { taskId: "signed" })).task.enabled).toBe(false);
    expect(
      (await ok("update", { taskId: "signed", manifest: { allowedTools: ["*"], enabled: true } }))
        .task.enabled,
    ).toBe(true);
  });

  test("exclusive_busy never counts toward the streak", async () => {
    await ok("create", { manifest: { name: "Busy" }, body: "p" });
    for (let i = 0; i < 12; i++) {
      await runOnce(
        "busy",
        T0 + i * HOUR,
        outcome(T0 + i * HOUR, {
          output: "",
          stopReason: "not_started",
          error: { code: "exclusive_busy", transient: true },
          usage: { inputTokens: 0, outputTokens: 0 },
          costUsd: 0,
        }),
      );
    }
    const { task } = await ok("status", { taskId: "busy" });
    expect([task.enabled, task.consecutiveErrors]).toEqual([true, 0]);
  });
});

describe("schedules", () => {
  test("an interval fires at due's now, then the interval after its run's start; a failure backs off", async () => {
    await ok("create", { manifest: { name: "Tick", schedule: { intervalMs: HOUR } }, body: "p" });
    const first = (await due(T0)).occurrences[0];
    expect(first.notBefore).toBe(iso(T0));
    const begun = await begin(first.ref, T0);
    await end(begun, outcome(T0));
    const next = (await due(T0 + 2 * HOUR)).occurrences[0];
    expect(next.notBefore).toBe(iso(T0 + HOUR));
    await end(await begin(next.ref, T0 + 2 * HOUR), failed(T0 + 2 * HOUR));
    const backedOff = (await due(T0 + 10 * HOUR, T0 + 10 * HOUR)).occurrences[0];
    // The streak's backoff (30 s) is shorter than the interval, so the interval wins.
    expect(Date.parse(backedOff.notBefore)).toBe(T0 + 3 * HOUR);
  });

  test("a once that ran is retired; one past its grace at due's now is missed and recorded skipped", async () => {
    await ok("create", { manifest: { name: "Once", schedule: { at: iso(T0 + HOUR) } }, body: "p" });
    const occ = (await due(T0, T0 + HOUR)).occurrences[0];
    await end(await begin(occ.ref, T0 + HOUR), outcome(T0 + HOUR));
    const ran = (await ok("status", { taskId: "once" })).task;
    expect([ran.enabled, ran.onceDone.outcome]).toEqual([false, "ran"]);

    // Ahead of the call's now when saved; the host is down until long past it.
    await ok("create", {
      manifest: { name: "Late", schedule: { at: iso(T0 + 2 * HOUR) } },
      body: "p",
    });
    expect((await due(T0 + 4 * HOUR)).occurrences.map((o: { ref: string }) => o.ref)).toEqual([]);
    const late = await ok("status", { taskId: "late" });
    expect(late.task.onceDone.outcome).toBe("missed");
    expect(late.recentRuns[0].execution).toBe("skipped");
  });

  test("a once at or before the call's now is refused at create and update, with no due before", async () => {
    clock = T0 + HOUR;
    const past = await call("create", {
      manifest: { name: "Gone", schedule: { at: iso(T0) } },
      body: "p",
    });
    expect(JSON.parse(past.content[0]?.text ?? "{}").code).toBe("invalid_input");
    await ok("create", {
      manifest: { name: "Soon", schedule: { at: iso(T0 + 2 * HOUR) } },
      body: "p",
    });
    const moved = await call("update", {
      taskId: "soon",
      manifest: { schedule: { at: iso(T0 + HOUR) } },
    });
    expect(JSON.parse(moved.content[0]?.text ?? "{}").code).toBe("invalid_input");
    // A task saved before keeps changing in other ways.
    await ok("update", { taskId: "soon", manifest: { description: "d" } });
  });

  test("schedule checks need no clock", () => {
    expect(scheduleProblem({ cron: "0 9 31 2 *", timezone: "UTC" })).toMatch(/matches no date/);
    expect(scheduleProblem({ cron: "0 9 * * *", timezone: "Mars/Olympus" })).toMatch(/timezone/);
    expect(scheduleProblem({ cron: "0 9 * * *", timezone: "Pacific/Honolulu" })).toBeNull();
  });

  test("event names match by dotted glob", () => {
    expect(matchesNameGlob("domain.active", "domain.*")).toBe(true);
    expect(matchesNameGlob("domain.dns.ready", "domain.*")).toBe(false);
    expect(matchesNameGlob("domain.dns.ready", "domain.**")).toBe(true);
    expect(matchesNameGlob("x".repeat(200), "*a*a*a*a*a")).toBe(false);
  });
});

describe("an interrupted run", () => {
  test("closed by a later claim, keeps the start its begin_run recorded", async () => {
    await ok("create", { manifest: { name: "Crashy" }, body: "p" });
    const { runId } = await ok("run", { taskId: "crashy" });
    const begun = await begin(`r:${runId}`, T0);
    // A restart: the next claim reports it interrupted, and the host closes it later.
    const skip = await begin(`r:${runId}`, T0 + MIN);
    expect(skip.interrupted).toEqual({ runId, token: begun.__token ?? token - 2 });
    const closedAt = T0 + 2 * MIN;
    await end(
      { runId, __token: skip.interrupted.token },
      outcome(closedAt, {
        output: "",
        stopReason: "error",
        error: { code: "interrupted", transient: true },
      }),
    );
    const { run } = await ok("run_result", { runId });
    expect(run.startedAt).toBe(iso(T0));
    expect(run.completedAt).toBe(iso(closedAt + MIN));
  });
});

describe("one run per task", () => {
  test("run refuses a task with a run queued or running, naming it, and asks for nothing", async () => {
    await ok("create", { manifest: { name: "Solo" }, body: "p" });
    const { runId } = await ok("run", { taskId: "solo" });
    const queued = await call("run", { taskId: "solo" });
    expect(queued.isError).toBe(true);
    expect(JSON.parse(queued.content[0]?.text ?? "{}")).toMatchObject({ code: "conflict" });
    expect(queued.content[0]?.text).toContain(runId);
    expect((await due(T0)).occurrences).toHaveLength(1);
    const begun = await begin(`r:${runId}`, T0);
    expect((await call("run", { taskId: "solo" })).content[0]?.text).toContain("running");
    await end(begun, outcome(T0));
    expect((await ok("run", { taskId: "solo" })).runId).not.toBe(runId);
  });

  test("a scheduled run in flight refuses run too", async () => {
    await ok("create", { manifest: { name: "Ticker", schedule: { intervalMs: HOUR } }, body: "p" });
    const occ = (await due(T0)).occurrences[0];
    await begin(occ.ref, T0);
    expect(
      JSON.parse((await call("run", { taskId: "ticker" })).content[0]?.text ?? "{}").code,
    ).toBe("conflict");
  });
});

describe("token budgets", () => {
  test("windows are UTC calendar days and months", () => {
    const at = Date.parse("2031-03-31T23:30:00-10:00"); // 2031-04-01 09:30 UTC
    expect(windowOf({ period: "daily" }, at)).toBe("2031-04-01");
    expect(windowOf({ period: "monthly" }, at)).toBe("2031-04");
    expect(windowOf(undefined, at)).toBe("lifetime");
    expect(windowEnd("2031-04")).toBe("2031-05-01T00:00:00.000Z");
  });

  test("a spent window disables the task, refuses its runs, and opens again the next UTC day", async () => {
    await ok("create", {
      manifest: { name: "Thrifty", tokenBudget: { maxOutputTokens: 5, period: "daily" } },
      body: "p",
    });
    const answer = await runOnce("thrifty", T0, outcome(T0));
    expect(answer.notices[0].id).toMatch(/^task-disabled:/);
    const { runId } = await ok("run", { taskId: "thrifty" });
    const refused = await begin(`r:${runId}`, T0 + HOUR);
    expect(refused.decision).toBe("skip");
    const next = await ok("run", { taskId: "thrifty" });
    const begun = await begin(`r:${next.runId}`, T0 + 25 * HOUR);
    expect(begun.decision).toBe("run");
    expect(begun.work.spendAccounts[0].remaining).toBe(5);
  });
});

describe("a batch's budget stops", () => {
  const spend = (
    start: number,
    accountId: string,
    stop: "exhausted" | "reserved",
    cost: number,
    tokens = 10,
  ) =>
    outcome(start, {
      output: "",
      stopReason: "spend_limit",
      spendAccountId: accountId,
      spendStop: stop,
      costUsd: cost,
      usage: { inputTokens: tokens, outputTokens: 0 },
      error: { code: "spend_limit", transient: false },
    });

  async function startBatch(items: number, concurrency: number, budgetUsd: number) {
    await ok("create", { manifest: { name: "Bulk" }, body: "p" });
    const { batch } = await ok("run_batch", {
      taskId: "bulk",
      items: Array.from({ length: items }, (_, i) => ({ i })),
      concurrency,
      budgetUsd,
    });
    return batch.id as string;
  }

  async function beginAll(now: number) {
    const begun = [];
    for (const occ of (await due(now)).occurrences)
      begun.push({ ...(await begin(occ.ref, now)), __token: token - 1 });
    return begun;
  }

  test("a run sharing the budget that is stopped after a call halves the sharing and goes back to pending", async () => {
    const batchId = await startBatch(4, 4, 1);
    const [first] = await beginAll(T0);
    await end(first, spend(T0, `task-batch:${batchId}`, "exhausted", 0.1));
    const { batch } = await ok("batch", { batchId });
    expect(batch.sharing).toBe(2);
    expect(batch.counts.pending).toBe(1);
  });

  test("a run holding the whole of what was left, stopped exhausted after a call, settles exceeds_share", async () => {
    const batchId = await startBatch(3, 1, 1);
    const [first] = await beginAll(T0);
    await end(first, outcome(T0, { costUsd: 0.1 }));
    const [second] = await beginAll(T0 + HOUR);
    await end(second, spend(T0 + HOUR, `task-batch:${batchId}`, "exhausted", 0.5));
    const page = await ok("batch", { batchId, results: true });
    expect(page.results[1].errorCode).toBe("exceeds_share");
    expect(page.batch.state).toBe("running");
  });

  test("a stop with nothing left pauses the batch with a notice naming no task content", async () => {
    const batchId = await startBatch(3, 1, 1);
    const [first] = await beginAll(T0);
    const answer = await end(first, spend(T0, `task-batch:${batchId}`, "exhausted", 1, 0));
    expect(answer.notices[0].id).toMatch(/^batch-paused:/);
    expect(JSON.stringify(answer.notices)).not.toContain("Bulk");
    const { batch } = await ok("batch", { batchId });
    expect([batch.state, batch.pause.reason, batch.counts.pending]).toEqual([
      "paused",
      "budget",
      3,
    ]);
  });

  test("a budget too small for one call pauses the batch once, asking for no run again", async () => {
    const batchId = await startBatch(4, 2, 0.0001);
    const [a, b] = await beginAll(T0);
    // The door reads both exhausted: no reservation held what either needed.
    const first = await end(a, spend(T0, `task-batch:${batchId}`, "exhausted", 0, 0));
    await end(b, spend(T0, `task-batch:${batchId}`, "exhausted", 0, 0));
    expect(first.notices[0].id).toMatch(/^batch-paused:/);
    expect((await due(T0)).occurrences).toEqual([]);
    const page = await ok("batch", { batchId, results: true });
    expect([page.batch.state, page.batch.pause.reason]).toEqual(["paused", "budget"]);
    expect(page.results.every((r: Answer) => (r.previousRunIds ?? []).length <= 1)).toBe(true);
  });

  test("a reserved stop puts the item back and waits for another run of the batch to end", async () => {
    const batchId = await startBatch(3, 2, 1);
    const [a, b] = await beginAll(T0);
    await end(a, spend(T0, `task-batch:${batchId}`, "reserved", 0, 0));
    expect((await due(T0)).occurrences).toEqual([]);
    await end(b, outcome(T0, { costUsd: 0.1 }));
    expect((await due(T0)).occurrences.length).toBeGreaterThan(0);
  });
});

describe("retention", () => {
  test("is no call's decision: due removes nothing however old; its own timer does", async () => {
    await ok("create", { manifest: { name: "Aged" }, body: "p" });
    await runOnce("aged", T0, outcome(T0));
    const far = T0 + 100 * 365 * 24 * HOUR;
    await due(far);
    expect((await ok("runs", { taskId: "aged" })).runs).toHaveLength(1);
    retainAt(far);
    expect((await ok("runs", { taskId: "aged" })).runs).toEqual([]);
  });

  test("never removes a run of a batch that is not settled", async () => {
    await ok("create", { manifest: { name: "Held" }, body: "p" });
    const { batch } = await ok("run_batch", { taskId: "held", items: [1, 2], concurrency: 1 });
    const [occ] = (await due(T0)).occurrences;
    const begun = await begin(occ.ref, T0);
    await end(begun, outcome(T0));
    await ok("batch_control", { batchId: batch.id, action: "pause" });
    retainAt(T0 + 100 * 365 * 24 * HOUR);
    expect((await ok("run_result", { runId: begun.runId })).run.id).toBe(begun.runId);
    expect(DEFAULT_RETENTION_MS).toBe(180 * 24 * HOUR);
  });
});

describe("limits of the plugin's own", () => {
  test("a run_batch past 20 open batches is quota_exceeded and writes nothing", async () => {
    await ok("create", { manifest: { name: "Many" }, body: "p" });
    for (let i = 0; i < 20; i++) await ok("run_batch", { taskId: "many", items: [i] });
    const refused = await call("run_batch", { taskId: "many", items: [20] });
    expect(JSON.parse(refused.content[0]?.text ?? "{}").code).toBe("quota_exceeded");
    expect((await ok("batches", { limit: 100 })).batches).toHaveLength(20);
  });

  test("an owner named like an object key keeps its own tasks, walled from another", async () => {
    const as = (ownerId: string) => ({
      principal: "person" as const,
      workspaceId: WS,
      ownerId,
      now: iso(clock),
    });
    const create = { manifest: { name: "Mine", allowedTools: ["*"] }, body: "p" };
    for (const owner of ["__proto__", "constructor"]) {
      const made = (await callTool({ store }, "create", create, as(owner))) as Result;
      expect(made.isError).toBeFalsy();
      const listed = (await callTool({ store }, "list", {}, as(owner))) as Result;
      expect((listed.structuredContent as Answer).tasks).toHaveLength(1);
    }
    const other = (await callTool({ store }, "list", {}, as(OWNER))) as Result;
    expect((other.structuredContent as Answer).tasks).toEqual([]);
    expect(({} as Record<string, unknown>).Mine).toBeUndefined();
  });
});

describe("an internal failure", () => {
  let logged: string[] = [];
  let spy: ReturnType<typeof spyOn> | undefined;
  afterEach(() => spy?.mockRestore());

  test("answers without the medium's detail; the log has it", async () => {
    await ok("create", { manifest: { name: "Held" }, body: "p" });
    const { runId } = await ok("run", { taskId: "held" });
    // The workspace directory becomes a file, so nothing more can be stored under it.
    rmSync(join(dir, "workspaces", WS), { recursive: true, force: true });
    writeFileSync(join(dir, "workspaces", WS), "not a directory");
    logged = [];
    spy = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      logged.push(String(chunk));
      return true;
    });
    const priv = await call("begin_run", { version: "1.0", ref: `r:${runId}`, token: 1 }, "host");
    expect(JSON.parse(priv.content[0]!.text).code).toBe("internal_error");
    expect(priv.content[0]!.text).not.toContain(dir);
    let thrown: unknown;
    try {
      await call("create", { manifest: { name: "X" }, body: "p" });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ProtocolError);
    expect((thrown as Error).message).not.toContain(dir);
    expect(logged.join("")).toContain(dir);
  });
});

describe("the clock", () => {
  const codeOf = (r: Result) => JSON.parse(r.content[0]?.text ?? "{}").code;

  test("a call with no now, or a now that names no date, reads and writes nothing", async () => {
    const person = { principal: "person" as const, workspaceId: WS, ownerId: OWNER };
    const host = { principal: "host" as const, workspaceId: WS };
    const create = { manifest: { name: "Never", allowedTools: ["*"] }, body: "p" };
    expect(codeOf((await callTool({ store }, "create", create, person)) as Result)).toBe(
      "scope_missing",
    );
    const monthless = { ...person, now: "2031-13-01T00:00:00Z" };
    expect(codeOf((await callTool({ store }, "create", create, monthless)) as Result)).toBe(
      "scope_missing",
    );
    const due = { version: "1.0", until: iso(T0) };
    expect(codeOf((await callTool({ store }, "due", due, host)) as Result)).toBe("scope_missing");
    expect((await ok("list", {})).tasks).toEqual([]);
  });

  test("records and reads take the call's now", async () => {
    clock = T0 + 7 * MIN;
    const { task } = await ok("create", { manifest: { name: "Stamped" }, body: "p" });
    expect([task.createdAt, task.updatedAt]).toEqual([iso(clock), iso(clock)]);
    clock = T0 + 9 * MIN;
    const { runId } = await ok("run", { taskId: "stamped" });
    const { queued } = await ok("upcoming", {});
    expect(queued.find((q: Answer) => q.runId === runId).queuedAt).toBe(iso(clock));
    expect((await ok("stats", {})).since).toBe(iso(clock - 30 * 24 * HOUR));
  });

  test("a later due page is judged at the first page's now, whatever its own", async () => {
    await ok("create", { manifest: { name: "A" }, body: "p" });
    await ok("create", { manifest: { name: "B" }, body: "p" });
    await ok("run", { taskId: "a" });
    await ok("run", { taskId: "b" });
    clock = T0;
    const first = await ok("due", { version: "1.0", until: iso(T0 + HOUR), limit: 1 }, "host");
    expect(first.nextCursor).toBeString();
    // Saved between the pages: the next page anchors it, at the listing's one instant.
    clock = T0 + 5 * MIN;
    await ok("create", { manifest: { name: "Tick", schedule: { intervalMs: HOUR } }, body: "p" });
    const later = await ok(
      "due",
      { version: "1.0", until: iso(T0 + HOUR), limit: 10, cursor: first.nextCursor },
      "host",
    );
    const tick = later.occurrences.find((o: { ref: string }) => o.ref.startsWith("s:"));
    expect(tick.notBefore).toBe(iso(T0));
    const forged = await call(
      "due",
      { version: "1.0", until: iso(T0), cursor: "bm90LWEtY3Vyc29y" },
      "host",
    );
    expect(codeOf(forged)).toBe("invalid_input");
  });
});

describe("grants pending (CONTRACT.md §9)", () => {
  /** The first occurrence `due` lists whose ref names the run. */
  async function listed(runId: string, now: number) {
    return (await due(now)).occurrences.find((o: { ref: string }) =>
      o.ref.startsWith(`r:${runId}`),
    );
  }

  test("a rename states no tools: no grant is issued, nothing waits, the old grant still runs", async () => {
    await ok("create", { manifest: { name: "Digest", allowedTools: ["files__*"] }, body: "p" });
    holdGrants = true;
    await ok("update", { taskId: "digest", manifest: { name: "Morning digest" } });
    const { runId } = await ok("run", { taskId: "digest" });
    const occurrence = await listed(runId, T0);
    expect(occurrence.ref).toBe(`r:${runId}`);
    const begun = await begin(occurrence.ref, T0);
    expect(begun).toMatchObject({ decision: "run", grant: GRANT });
    expect(begun.work.allowedTools).toEqual(["files__*"]);
  });

  test("an inline run polled before its store_grant is not listed, skips grant_pending, and is not disabled", async () => {
    holdGrants = true;
    const { runId, taskId } = await ok("run", {
      definition: { body: "once", manifest: { name: "One-off", allowedTools: ["files__*"] } },
    });
    expect((await due(T0)).occurrences).toEqual([]);
    // A claim of its work made anyway (a listing that raced the save) ends nothing.
    const skipped = await begin(`r:${runId}`, T0);
    expect(skipped).toEqual({ decision: "skip", reason: "grant_pending" });
    expect((await ok("status", { taskId })).task.enabled).toBe(true);
    expect((await ok("run_result", { runId })).run.execution).toBe("queued");
    await storeGrant(taskId);
    const occurrence = await listed(runId, T0);
    expect(occurrence).toBeDefined();
    expect(await begin(occurrence.ref, T0)).toMatchObject({ decision: "run", runId, grant: GRANT });
  });

  test("an update with new tools while a run is queued: the queued claim waits, then runs with the new tools", async () => {
    await ok("create", { manifest: { name: "Report", allowedTools: ["files__*"] }, body: "p" });
    const { runId } = await ok("run", { taskId: "report" });
    const old = await listed(runId, T0);
    expect(old.ref).toBe(`r:${runId}`);
    holdGrants = true;
    await ok("update", { taskId: "report", manifest: { allowedTools: ["gmail__*"] } });
    expect(await begin(old.ref, T0)).toEqual({ decision: "skip", reason: "grant_pending" });
    expect((await due(T0)).occurrences).toEqual([]);
    expect((await ok("status", { taskId: "report" })).task.enabled).toBe(true);
    await storeGrant(idOf("report"), "grant-opaque-2", await revisionOf(idOf("report")));
    const relisted = await listed(runId, T0);
    expect(relisted.ref).not.toBe(old.ref);
    expect(relisted.key).not.toBe(old.key);
    const begun = await begin(relisted.ref, T0);
    expect(begun).toMatchObject({ decision: "run", runId, grant: "grant-opaque-2" });
    expect(begun.work.allowedTools).toEqual(["gmail__*"]);
  });

  test("overlapping saves: the first save's grant stored late is stale and releases nothing", async () => {
    await ok("create", { manifest: { name: "Twice", allowedTools: ["files__*"] }, body: "p" });
    holdGrants = true;
    const first = (
      await ok("update", { taskId: "twice", manifest: { allowedTools: ["files__read"] } })
    ).task.revision;
    const second = (
      await ok("update", { taskId: "twice", manifest: { allowedTools: ["files__list"] } })
    ).task.revision;
    expect(second).toBeGreaterThan(first);
    const { runId } = await ok("run", { taskId: "twice" });
    for (let i = 0; i < 2; i++) {
      const stale = await storeGrantCall(idOf("twice"), "grant-read", first);
      expect(JSON.parse(stale.content[0]?.text ?? "{}").code).toBe("grant_stale");
    }
    expect(await listed(runId, T0)).toBeUndefined();
    await storeGrant(idOf("twice"), "grant-list", second);
    const begun = await begin((await listed(runId, T0)).ref, T0);
    expect(begun).toMatchObject({ decision: "run", grant: "grant-list" });
    expect(begun.work.allowedTools).toEqual(["files__list"]);
  });

  test("a lost issuance is superseded by the next save, whose grant releases the work", async () => {
    await ok("create", { manifest: { name: "Lost", allowedTools: ["files__*"] }, body: "p" });
    holdGrants = true;
    await ok("update", { taskId: "lost", manifest: { allowedTools: ["gmail__*"] } });
    const { runId } = await ok("run", { taskId: "lost" });
    expect(await listed(runId, T0)).toBeUndefined();
    // The owner saves it again with its tools; this save's grant lands.
    holdGrants = false;
    await ok("update", { taskId: "lost", manifest: { allowedTools: ["gmail__*"] } });
    const begun = await begin((await listed(runId, T0)).ref, T0);
    expect(begun).toMatchObject({ decision: "run", grant: GRANT });
  });

  test("storing the same grant again is a no-op: the work still runs with it", async () => {
    holdGrants = true;
    await ok("create", { manifest: { name: "Again", allowedTools: ["files__*"] }, body: "p" });
    const revision = await revisionOf(idOf("again"));
    await storeGrant(idOf("again"), "grant-once", revision);
    await storeGrant(idOf("again"), "grant-once", revision);
    const { runId } = await ok("run", { taskId: "again" });
    expect(await begin((await listed(runId, T0)).ref, T0)).toMatchObject({
      decision: "run",
      grant: "grant-once",
    });
  });

  test("a restart with a grant for an earlier save: skipped grant_invalid and disabled, never run", async () => {
    await ok("create", { manifest: { name: "Earlier", allowedTools: ["files__*"] }, body: "p" });
    holdGrants = true;
    await ok("update", { taskId: "earlier", manifest: { allowedTools: ["gmail__*"] } });
    const { runId } = await ok("run", { taskId: "earlier" });
    store = new Store(dir);
    const occurrence = await listed(runId, T0);
    const skipped = await begin(occurrence.ref, T0);
    expect(skipped).toMatchObject({ decision: "skip", reason: "grant_invalid" });
    expect((await ok("status", { taskId: "earlier" })).task.enabled).toBe(false);
  });

  test("a restart before store_grant: the definition is no longer pending, and with no grant is grant_missing", async () => {
    holdGrants = true;
    await ok("create", {
      manifest: { name: "Crashed", allowedTools: ["files__*"], schedule: { intervalMs: HOUR } },
      body: "p",
    });
    expect((await due(T0, T0 + 2 * HOUR)).occurrences).toEqual([]);
    store = new Store(dir);
    const [occurrence] = (await due(T0, T0 + 2 * HOUR)).occurrences;
    expect(occurrence).toBeDefined();
    const skipped = await begin(occurrence.ref, T0 + 2 * HOUR);
    expect(skipped).toMatchObject({ decision: "skip", reason: "grant_missing" });
    expect(skipped.notices[0].id).toMatch(/^task-disabled:/);
    expect((await ok("status", { taskId: "crashed" })).task.enabled).toBe(false);
  });

  test("a grant over the most tools allowedTools accepts round-trips through store_grant and begin_run", async () => {
    const tools = Array.from(
      { length: 100 },
      (_, i) => `${String(i).padStart(3, "0")}${"x".repeat(253)}`,
    );
    const grants = createRunGrants(newRunGrantKey());
    holdGrants = true;
    await ok("create", { manifest: { name: "Wide", allowedTools: tools }, body: "p" });
    const grant = grants.sign({
      contract: "ai.nimblebrain.tasks",
      workspaceId: WS,
      ownerId: OWNER,
      grantScope: "definition",
      subject: idOf("wide"),
      revision: await revisionOf(idOf("wide")),
      tools,
    });
    expect(grant.length).toBeGreaterThan(4096);
    await storeGrant(idOf("wide"), grant);
    const { runId } = await ok("run", { taskId: "wide" });
    const begun = await begin((await listed(runId, T0)).ref, T0);
    expect(begun.grant).toBe(grant);
    expect(grants.verify(begun.grant)?.tools).toHaveLength(100);
  });
});
