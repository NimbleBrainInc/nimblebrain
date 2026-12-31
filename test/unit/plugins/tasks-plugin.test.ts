/**
 * The tasks plugin (`packages/tasks/`) on what the black-box runner cannot drive: the
 * store's commit point and crash recovery, the failure policy (streak, backoff, the
 * host's consent and membership refusals), once schedules, budget windows, a batch's budget stops, `delete_runs`' guards,
 * internal failures carrying no detail of the medium, and reads of a record's address. Calls go through the server's
 * own dispatch (`callTool`), in process, with a host clock the test sets.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  appendFileSync,
  cpSync,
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
import { InMemoryTransport, ProtocolError } from "@modelcontextprotocol/server";
import type { RunRecord } from "../../../packages/tasks/src/model.ts";
import {
  matchesNameGlob,
  scheduleProblem,
  windowEnd,
  windowOf,
} from "../../../packages/tasks/src/schedule.ts";
import { buildServer, callTool } from "../../../packages/tasks/src/server.ts";
import { LOG_FILE_RUNS, Store } from "../../../packages/tasks/src/store.ts";
import { consentRecord } from "../../../src/plugins/bound-servers.ts";
import { createFilesystemRunConsents } from "../../../src/providers/consent/filesystem.ts";
import { createRunConsentLedger } from "../../../src/runtime/run-consent.ts";

const WS = "ws_t1t1t1t1t1t1t1t1";
const OWNER = "usr_tasks";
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

/** The contract version the host binds the server under, stamped on every call; none when undefined. */
let boundAt: string | undefined = "1.2";

/**
 * A call as the host makes it: a person's names a saved task by the name this test gave it,
 * and a definition with no tools runs with every tool.
 */
async function call(
  tool: string,
  args: Record<string, unknown>,
  principal: "host" | "person" = "person",
) {
  const version = boundAt === undefined ? {} : { contractVersion: boundAt };
  const ctx = (who: "host" | "person") =>
    who === "host"
      ? { principal: who, workspaceId: WS, now: iso(clock), ...version }
      : { principal: who, workspaceId: WS, ownerId: OWNER, now: iso(clock), ...version };
  const given = principal === "person" ? asHostWould(tool, args) : args;
  const r = (await callTool({ store }, tool, given, ctx(principal))) as Result;
  const task = (r.structuredContent as { task?: { id?: string } } | undefined)?.task;
  if (principal === "person" && !r.isError && task?.id && tool === "create") {
    ids.set(aliasOf(String((given.manifest as Answer).name)), task.id);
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

/** Delete the runs that ended before `cutoff`, as the host does: until no more; the calls' counts. */
async function deleteRuns(cutoff: number): Promise<Array<{ runs: number; tasks: number }>> {
  clock = Math.max(clock, cutoff);
  const removed: Array<{ runs: number; tasks: number }> = [];
  for (;;) {
    const answer = await ok("delete_runs", { endedBefore: iso(cutoff) }, "host");
    removed.push(answer.removed);
    if (!answer.more) return removed;
  }
}

function due(now: number, until = now) {
  clock = now;
  return ok("due", { until: iso(until) }, "host");
}

async function begin(ref: string, now: number) {
  clock = now;
  return ok("begin_run", { ref, token: token++ }, "host");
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
  return ok("end_run", { runId: begun.runId, token: t, outcome: out }, "host");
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

  /** Two ended runs an hour apart, and a copy of the workspace as the disk holds it. */
  async function twoRuns(): Promise<{ old: string; recent: string; copy: string }> {
    await ok("create", { manifest: { name: "Old" }, body: "p" });
    await runOnce("old", T0, outcome(T0));
    await runOnce("old", T0 + 2 * HOUR, outcome(T0 + 2 * HOUR));
    const [recent, old] = (await ok("runs", { taskId: "old" })).runs.map((r: Answer) => r.id);
    const copy = join(dir, "copy");
    cpSync(wsDir(), copy, { recursive: true });
    return { old, recent, copy };
  }
  const blobsOf = (id: string) =>
    readdirSync(join(wsDir(), "blobs")).filter((f) => f.includes(id)).length;

  test("a removal that crashed before its commit is undone; the host's repeat applies it whole", async () => {
    const { old, recent, copy } = await twoRuns();
    await deleteRuns(T0 + HOUR);
    const rewritten = logOf();
    // The crash comes after the new log file is written and before state.json is replaced.
    cpSync(rewritten, join(copy, "runs-1.jsonl"));
    rmSync(wsDir(), { recursive: true });
    cpSync(copy, wsDir(), { recursive: true });
    store = new Store(dir);
    expect((await ok("runs", { taskId: "old" })).runs.map((r: Answer) => r.id)).toEqual([
      recent,
      old,
    ]);
    expect((await ok("run_result", { runId: old })).result.output).toBe("done");
    expect(await deleteRuns(T0 + HOUR)).toEqual([{ runs: 1, tasks: 0 }]);
    store = new Store(dir);
    expect((await ok("runs", { taskId: "old" })).runs.map((r: Answer) => r.id)).toEqual([recent]);
  });

  test("a removal that crashed after its commit stands; the load removes the files it left", async () => {
    const { old, recent, copy } = await twoRuns();
    const before = logOf();
    await deleteRuns(T0 + HOUR);
    expect(blobsOf(old)).toBe(0);
    // The crash comes before the old log file and the dropped blobs are unlinked.
    cpSync(copy, wsDir(), { recursive: true, filter: (src) => !src.endsWith("state.json") });
    expect([existsSync(before), blobsOf(old) > 0]).toEqual([true, true]);
    store = new Store(dir);
    expect((await ok("runs", { taskId: "old" })).runs.map((r: Answer) => r.id)).toEqual([recent]);
    expect([existsSync(before), blobsOf(old), blobsOf(recent) > 0]).toEqual([false, 0, true]);
  });

  test("a removal rewrites only the log files that hold a removed run", async () => {
    await ok("create", { manifest: { name: "Many" }, body: "p" });
    const total = 2 * LOG_FILE_RUNS + 10;
    for (let i = 0; i < total; i++) {
      const { runId } = await ok("run", { taskId: "many" });
      clock = T0 + i;
      await ok("cancel", { runId });
    }
    const files = () => readdirSync(wsDir()).filter((f) => f.endsWith(".jsonl"));
    expect(files().sort()).toEqual(["runs-0.jsonl", "runs-1.jsonl", "runs-2.jsonl"]);
    const version = () => JSON.parse(readFileSync(join(wsDir(), "state.json"), "utf-8")).version;
    expect(version()).toBe(2);
    expect(await deleteRuns(T0 + 5)).toEqual([{ runs: 5, tasks: 0 }]);
    expect(files().sort()).toEqual(["runs-1.jsonl", "runs-2.jsonl", "runs-3.jsonl"]);
    const all = () => store.read(WS, (ws) => ws.ended.size);
    expect(all()).toBe(total - 5);
    store = new Store(dir);
    expect(all()).toBe(total - 5);
    // A run ended after a restart joins the last file, whatever was rewritten before it.
    await ok("run", { taskId: "many" }).then(({ runId }) => ok("cancel", { runId }));
    expect(files()).toHaveLength(3);
    expect(await deleteRuns(T0 + total + HOUR)).toEqual([
      { runs: 1000, tasks: 0 },
      { runs: 1000, tasks: 0 },
      { runs: 6, tasks: 0 },
    ]);
    store = new Store(dir);
    expect([all(), files()]).toEqual([0, []]);
  }, 60_000);

  test("a call that ends more runs than a log file has room for fills the next, as one commit", async () => {
    await ok("create", { manifest: { name: "Seed" }, body: "p" });
    await runOnce("seed", T0, outcome(T0));
    const seed = store.read(WS, (ws) => [...ws.ended.values()][0]) as RunRecord;
    let next = 0;
    const endRuns = (count: number) =>
      store.mutate(WS, (tx) => {
        for (let i = 0; i < count; i++) {
          tx.endRun({ ...seed, id: `run_${next++}`, completedAt: iso(T0 + next) });
        }
      });
    const lines = () =>
      readdirSync(wsDir())
        .filter((f) => f.endsWith(".jsonl"))
        .sort()
        .map((f) => readFileSync(join(wsDir(), f), "utf-8").trim().split("\n").length);
    endRuns(LOG_FILE_RUNS - 2);
    expect(lines()).toEqual([LOG_FILE_RUNS - 1]);
    const before = readFileSync(join(wsDir(), "state.json"), "utf-8");
    endRuns(2);
    expect(lines()).toEqual([LOG_FILE_RUNS, 1]);
    endRuns(2 * LOG_FILE_RUNS);
    expect(lines()).toEqual([LOG_FILE_RUNS, LOG_FILE_RUNS, LOG_FILE_RUNS, 1]);
    store = new Store(dir);
    expect(store.read(WS, (ws) => ws.ended.size)).toBe(3 * LOG_FILE_RUNS + 1);
    // A crash before state.json is replaced: every file the calls touched is undone.
    writeFileSync(join(wsDir(), "state.json"), before);
    store = new Store(dir);
    expect(store.read(WS, (ws) => ws.ended.size)).toBe(LOG_FILE_RUNS - 1);
    expect(lines()).toEqual([LOG_FILE_RUNS - 1]);
  });

  test("a workspace of an unknown version is refused, and none of its files is touched", async () => {
    await twoRuns();
    const statePath = join(wsDir(), "state.json");
    const state = JSON.parse(readFileSync(statePath, "utf-8"));
    // A newer layout: a log file and a blob this build would not see named.
    writeFileSync(join(wsDir(), "runs-7.jsonl"), "{}\n");
    writeFileSync(join(wsDir(), "blobs", "result-run_unseen.json"), "{}");
    const every = () =>
      readdirSync(wsDir(), { recursive: true, withFileTypes: true })
        .filter((f) => f.isFile())
        .map((f) => [f.name, readFileSync(join(f.parentPath, f.name), "utf-8")])
        .sort();
    const log = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      for (const version of [3, "2", undefined]) {
        writeFileSync(statePath, JSON.stringify({ ...state, version }));
        const before = every();
        store = new Store(dir);
        for (const [tool, args] of [
          ["due", { until: iso(clock) }],
          ["delete_runs", { endedBefore: iso(clock) }],
          ["delete_workspace", {}],
        ] as const) {
          const refused = await call(tool, args, "host");
          expect(JSON.parse(refused.content[0]!.text).code).toBe("internal_error");
        }
        expect(every()).toEqual(before);
      }
      expect(log.mock.calls.join("")).toContain("layout version 3, which this build does not know");
    } finally {
      log.mockRestore();
    }
  });

  test("a version 1 workspace loads", async () => {
    const { old, recent } = await twoRuns();
    expect(JSON.parse(readFileSync(join(wsDir(), "state.json"), "utf-8")).version).toBe(1);
    store = new Store(dir);
    expect((await ok("runs", { taskId: "old" })).runs.map((r: Answer) => r.id)).toEqual([
      recent,
      old,
    ]);
  });

  test("a log written as one long file is split by its first removal", async () => {
    await ok("create", { manifest: { name: "Long" }, body: "p" });
    await runOnce("long", T0, outcome(T0));
    const [line] = readFileSync(logOf(), "utf-8").split("\n");
    const record = JSON.parse(line as string);
    const count = 2 * LOG_FILE_RUNS + 1;
    const text = Array.from({ length: count }, (_, i) =>
      JSON.stringify({ ...record, id: `run_${i}`, completedAt: iso(T0 + i) }),
    ).join("\n");
    writeFileSync(logOf(), `${text}\n`);
    const statePath = join(wsDir(), "state.json");
    const state = JSON.parse(readFileSync(statePath, "utf-8"));
    state.log.length = Buffer.byteLength(text) + 1;
    writeFileSync(statePath, JSON.stringify(state));
    store = new Store(dir);
    expect(await deleteRuns(T0 + 1)).toEqual([{ runs: 1, tasks: 0 }]);
    expect(readdirSync(wsDir()).filter((f) => f.endsWith(".jsonl"))).toHaveLength(2);
    store = new Store(dir);
    expect(store.read(WS, (ws) => ws.ended.size)).toBe(count - 1);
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

describe("an outputSchema's size", () => {
  test("a definition's outputSchema over 64 KiB serialized is invalid_input, so every work spec fits", async () => {
    const big = { type: "object", description: "d".repeat(64 * 1024) };
    const r = await call("create", { manifest: { name: "Large", outputSchema: big }, body: "p" });
    expect(r.isError).toBe(true);
    const body = JSON.parse(r.content[0]?.text ?? "{}") as { code: string; error: string };
    expect(body.code).toBe("invalid_input");
    expect(body.error).toContain("outputSchema");
    const fits = { type: "object", description: "d".repeat(1000) };
    await ok("create", { manifest: { name: "Fits", outputSchema: fits }, body: "p" });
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
    // True of this task too, which has no trigger to turn on: it still runs when asked.
    expect(last.notices[0].body).toBe(
      "It failed too many times in a row. The person who set it up can open it to see what went wrong and start it again.",
    );
    const { task } = await ok("status", { taskId: "broken" });
    expect(task.enabled).toBe(false);
    const { runId } = await ok("run", { taskId: "broken" });
    expect((await begin(`r:${runId}`, T0 + 11 * HOUR)).decision).toBe("run");
  });

  test("transient failures back off but do not disable at ten", async () => {
    await ok("create", { manifest: { name: "Outage" }, body: "p" });
    for (let i = 0; i < 12; i++)
      await runOnce("outage", T0 + i * HOUR, failed(T0 + i * HOUR, true));
    expect((await ok("status", { taskId: "outage" })).task.enabled).toBe(true);
  });

  for (const code of ["consent_missing", "membership_revoked"]) {
    test(`${code} disables the definition at once with a notice; an update with its tools re-enables it`, async () => {
      await ok("create", { manifest: { name: "Signed" }, body: "p" });
      const answer = await runOnce(
        "signed",
        T0,
        outcome(T0, {
          output: "",
          stopReason: "not_started",
          error: { code, transient: false },
          usage: { inputTokens: 0, outputTokens: 0 },
          costUsd: 0,
        }),
      );
      expect(answer.notices[0].id).toMatch(/^task-disabled:/);
      // An owner who left cannot open the task until they are a member again.
      expect(answer.notices[0].body).toContain(
        "If they have left, they must be added back to the workspace first.",
      );
      expect(JSON.stringify(answer.notices)).not.toContain("Signed");
      const disabled = (await ok("status", { taskId: "signed" })).task;
      expect(disabled.enabled).toBe(false);
      expect(disabled.consecutiveErrors ?? 0).toBe(0);
      expect(
        (await ok("update", { taskId: "signed", manifest: { allowedTools: ["*"], enabled: true } }))
          .task.enabled,
      ).toBe(true);
    });
  }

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

describe("what end_run recorded (CONTRACT.md §5.4)", () => {
  afterEach(() => {
    boundAt = "1.2";
  });

  const interrupted = (at: number) =>
    outcome(at, {
      output: "",
      stopReason: "error",
      error: { code: "interrupted", transient: true, message: "the claim was lost" },
    });

  test("a completed run is answered with its task, its trigger, how it reads and how it stopped", async () => {
    await ok("create", { manifest: { name: "Plain" }, body: "p" });
    const answer = await runOnce("plain", T0, outcome(T0));
    expect(answer.recorded).toEqual({
      taskId: idOf("plain"),
      trigger: "manual",
      execution: "completed",
      stopReason: "complete",
    });
    const [run] = (await ok("runs", { taskId: "plain" })).runs;
    expect(run).toMatchObject({ execution: "completed", trigger: "manual" });
  });

  test("a completed run that left work undone is answered degraded, as the run list reads it", async () => {
    await ok("create", { manifest: { name: "Sender" }, body: "p" });
    const answer = await runOnce(
      "sender",
      T0,
      outcome(T0, {
        toolCalls: [{ name: "gmail__send", ok: false, errorReason: "tool_error", ms: 1 }],
      }),
    );
    expect(answer.recorded).toMatchObject({ execution: "completed", degraded: true });
    const [run] = (await ok("runs", { taskId: "sender" })).runs;
    expect(run).toMatchObject({ execution: "completed", degraded: true });
  });

  test("a run stopped at its time limit is answered incomplete with output and failed without", async () => {
    await ok("create", { manifest: { name: "Kept" }, body: "p" });
    const kept = await runOnce("kept", T0, outcome(T0, { stopReason: "timeout" }));
    expect(kept.recorded).toMatchObject({ execution: "incomplete", stopReason: "timeout" });
    await ok("create", { manifest: { name: "Empty" }, body: "p" });
    const empty = await runOnce("empty", T0, outcome(T0, { output: "", stopReason: "timeout" }));
    expect(empty.recorded).toMatchObject({ execution: "failed", stopReason: "timeout" });
  });

  test("an error is answered by its code and transient, never its message", async () => {
    await ok("create", { manifest: { name: "Broke" }, body: "p" });
    const answer = await runOnce("broke", T0, interrupted(T0));
    expect(answer.recorded).toEqual({
      taskId: idOf("broke"),
      trigger: "manual",
      execution: "failed",
      stopReason: "error",
      error: { code: "interrupted", transient: true },
    });
  });

  test("an error's transient is the host's own, whatever the failure policy reads it as", async () => {
    // The plugin's failure policy reads a time limit and a spend stop as not transient, and a
    // cancel as neither; the answer states what the host sent, on the first call and a repeat.
    const stops: Array<[string, Record<string, unknown>]> = [
      ["timeout", {}],
      ["cancelled", {}],
      ["spend_limit", { spendAccountId: "acct", spendStop: "exhausted" }],
    ];
    for (const [stopReason, extra] of stops) {
      const name = `Stopped ${stopReason}`;
      await ok("create", { manifest: { name }, body: "p" });
      const { runId } = await ok("run", { taskId: name });
      const begun = { ...(await begin(`r:${runId}`, T0)), __token: token - 1 };
      const sent = outcome(T0, {
        output: "",
        stopReason,
        error: { code: "internal", transient: true, message: "the door threw" },
        ...extra,
      });
      const first = await end(begun, sent);
      expect(first.recorded).toMatchObject({
        stopReason,
        error: { code: "internal", transient: true },
      });
      expect(await end(begun, outcome(T0))).toEqual(first);
    }
  });

  test("a retry of an end whose reply was lost is answered what the first was", async () => {
    await ok("create", { manifest: { name: "Retried" }, body: "p" });
    const { runId } = await ok("run", { taskId: "retried" });
    const begun = { ...(await begin(`r:${runId}`, T0)), __token: token - 1 };
    const first = await end(begun, interrupted(T0));
    const retry = await end(begun, interrupted(T0));
    expect(first.recorded).toMatchObject({ execution: "failed", stopReason: "error" });
    expect(retry).toEqual(first);
  });

  test("of two ends under one token, both are answered the one that stands", async () => {
    await ok("create", { manifest: { name: "Raced" }, body: "p" });
    const { runId } = await ok("run", { taskId: "raced" });
    await begin(`r:${runId}`, T0);
    const skip = await begin(`r:${runId}`, T0 + MIN);
    const claim = { runId, __token: skip.interrupted.token };
    // The original claim's end lands first: it stands.
    const first = await end(claim, outcome(T0));
    expect(first.recorded).toMatchObject({ execution: "completed", stopReason: "complete" });
    // The later claim's interrupted close repeats under the same token and records nothing.
    const repeat = await end(claim, interrupted(T0 + 2 * MIN));
    expect(repeat).toEqual(first);
    expect((await ok("run_result", { runId })).run.execution).toBe("completed");
  });

  test("an interrupted close that lands first stands, and the run's own end is answered it", async () => {
    await ok("create", { manifest: { name: "Lost" }, body: "p" });
    const { runId } = await ok("run", { taskId: "lost" });
    await begin(`r:${runId}`, T0);
    const skip = await begin(`r:${runId}`, T0 + MIN);
    const claim = { runId, __token: skip.interrupted.token };
    const first = await end(claim, interrupted(T0 + 2 * MIN));
    expect(first.recorded).toEqual({
      taskId: idOf("lost"),
      trigger: "manual",
      execution: "failed",
      stopReason: "error",
      error: { code: "interrupted", transient: true },
    });
    const repeat = await end(claim, outcome(T0));
    expect(repeat).toEqual(first);
    expect((await ok("run_result", { runId })).run.execution).toBe("failed");
  });

  test("a call bound under 1.0, or under no version, is answered without it", async () => {
    await ok("create", { manifest: { name: "Older" }, body: "p" });
    boundAt = "1.0";
    expect(await runOnce("older", T0, outcome(T0))).toEqual({ notices: [] });
    boundAt = undefined;
    expect(await runOnce("older", T0 + 10 * MIN, outcome(T0 + 10 * MIN))).toEqual({ notices: [] });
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

  test("a skip's notices keep their subjects for a later answer when a host below 1.2 asks first", async () => {
    await ok("create", {
      manifest: { name: "Bulk", tokenBudget: { maxOutputTokens: 5, period: "daily" } },
      body: "p",
    });
    await ok("run_batch", { taskId: "bulk", items: [{ i: 1 }, { i: 2 }], concurrency: 2 });
    const [a, b] = (await due(T0)).occurrences;
    // The first item spends the task's budget, so the second's begin pauses the batch.
    await end(await begin(a.ref, T0), outcome(T0));
    boundAt = "1.1";
    const older = await begin(b.ref, T0);
    boundAt = "1.2";
    expect(older.decision).toBe("skip");
    expect(Object.keys(older.notices[0]).sort()).toEqual(["body", "id", "level", "title"]);
    const again = await ok("begin_run", { ref: b.ref, token: token - 1 }, "host");
    expect(again.notices[0].resource).toMatch(/^tasks:\/\/batches\//);
    expect(again.notices[0].ownerId).toBe(OWNER);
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

describe("tool usage (CONTRACT.md §8)", () => {
  const usd = (amount: string) => ({ amount, unit: "USD" });
  const searches = (quantity: string, amount: string) => ({
    server: "acme-search",
    meter: "search.request",
    unit: "request",
    quantity,
    cost: usd(amount),
    entries: 1,
    unpricedEntries: 0,
  });
  const pages = (quantity: string) => ({
    server: "acme-search",
    meter: "page.render",
    unit: "page",
    quantity,
    entries: 1,
    unpricedEntries: 1,
  });

  test("a run keeps the outcome's tool usage, apart from its model cost, on every read", async () => {
    await ok("create", { manifest: { name: "Digest" }, body: "p" });
    const { runId } = await ok("run", { taskId: "digest" });
    const begun = await begin(`r:${runId}`, T0);
    const toolUsage = [searches("3", "0.0042"), pages("2")];
    await end(begun, outcome(T0, { costUsd: 0.25, toolUsage }));
    const read = await ok("run_result", { runId });
    expect(read.run.toolUsage).toEqual(toolUsage);
    expect(read.run.costUsd).toBe(0.25);
    const listed = await ok("runs", { taskId: "digest" });
    expect(listed.runs[0].toolUsage).toEqual(toolUsage);
    const status = await ok("status", { taskId: "digest" });
    expect(status.recentRuns[0].toolUsage).toEqual(toolUsage);
  });

  test("a run whose outcome reports none carries no tool usage", async () => {
    await ok("create", { manifest: { name: "Quiet" }, body: "p" });
    const { runId } = await ok("run", { taskId: "quiet" });
    await end(await begin(`r:${runId}`, T0), outcome(T0));
    const read = await ok("run_result", { runId });
    expect(read.run).not.toHaveProperty("toolUsage");
  });

  test("a batch item sums its runs' across reruns, and the batch sums its items', exactly", async () => {
    await ok("create", { manifest: { name: "Bulk" }, body: "p" });
    const { batch } = await ok("run_batch", {
      taskId: "bulk",
      items: [{ i: 0 }, { i: 1 }],
      concurrency: 2,
    });
    const batchId = batch.id as string;
    const occurrences = (await due(T0)).occurrences;
    const begunA = { ...(await begin(occurrences[0].ref, T0)), __token: token - 1 };
    const begunB = { ...(await begin(occurrences[1].ref, T0)), __token: token - 1 };
    // One item fails, having used something; the other completes.
    await end(begunA, { ...failed(T0), toolUsage: [searches("0.1", "0.1")] });
    await end(begunB, outcome(T0, { toolUsage: [searches("0.2", "0.2"), pages("1")] }));
    await ok("batch_control", { batchId, action: "rerun_failed" });
    const [again] = (await due(T0 + HOUR)).occurrences;
    const rerun = { ...(await begin(again.ref, T0 + HOUR)), __token: token - 1 };
    await end(rerun, outcome(T0 + HOUR, { toolUsage: [searches("0.7", "0.0000001")] }));

    const page = await ok("batch", { batchId, results: true });
    const rerunItem = page.results.find((r: Answer) => r.previousRunIds?.length === 1);
    const onceItem = page.results.find((r: Answer) => !r.previousRunIds);
    expect(rerunItem.toolUsage).toEqual([{ ...searches("0.8", "0.1000001"), entries: 2 }]);
    expect(onceItem.toolUsage).toEqual([searches("0.2", "0.2"), pages("1")]);
    expect(page.batch.toolUsage).toEqual([
      { ...searches("1", "0.3000001"), entries: 3 },
      pages("1"),
    ]);
    expect(page.batch.costUsd).toBeCloseTo(0.03);
  });
});

describe("delete_runs", () => {
  test("is the only thing that removes a run: due removes nothing however old", async () => {
    await ok("create", { manifest: { name: "Aged" }, body: "p" });
    await runOnce("aged", T0, outcome(T0));
    const far = T0 + 100 * 365 * 24 * HOUR;
    await due(far);
    expect((await ok("runs", { taskId: "aged" })).runs).toHaveLength(1);
    await deleteRuns(far);
    expect((await ok("runs", { taskId: "aged" })).runs).toEqual([]);
    expect((await ok("status", { taskId: "aged" })).task.lastRun.execution).toBe("completed");
  });

  test("never removes a run of a batch that is not settled", async () => {
    await ok("create", { manifest: { name: "Held" }, body: "p" });
    const { batch } = await ok("run_batch", { taskId: "held", items: [1, 2], concurrency: 1 });
    const [occ] = (await due(T0)).occurrences;
    const begun = await begin(occ.ref, T0);
    await end(begun, outcome(T0));
    await ok("batch_control", { batchId: batch.id, action: "pause" });
    await deleteRuns(T0 + 100 * 365 * 24 * HOUR);
    expect((await ok("run_result", { runId: begun.runId })).run.id).toBe(begun.runId);
  });

  test("removes the run's fence and key, and skip fences as old", async () => {
    await ok("create", { manifest: { name: "Fenced" }, body: "p" });
    const { runId } = await ok("run", { taskId: "fenced", idempotencyKey: "k" });
    const [occ] = (await due(T0)).occurrences;
    await end(await begin(occ.ref, T0), outcome(T0));
    await begin("r:run_absent", T0);
    const held = () => store.read(WS, ({ state }) => ({ ...state.fences, ...state.keys }));
    expect(Object.keys(held())).toHaveLength(3);
    await deleteRuns(T0 + HOUR);
    expect(held()).toEqual({});
    expect((await call("run_result", { runId })).isError).toBe(true);
    // A claim of the removed run's occurrence, however late, never runs it again.
    expect((await begin(occ.ref, T0 + HOUR)).decision).toBe("skip");
  });

  test("a call with nothing to remove writes nothing, in a workspace with or without storage", async () => {
    expect(await deleteRuns(T0)).toEqual([{ runs: 0, tasks: 0 }]);
    expect(existsSync(join(dir, "workspaces"))).toBe(false);
    await ok("create", { manifest: { name: "Still" }, body: "p" });
    const statePath = join(dir, "workspaces", WS, "state.json");
    const stamp = new Date(T0 - HOUR);
    utimesSync(statePath, stamp, stamp);
    await deleteRuns(T0);
    expect(statSync(statePath).mtimeMs).toBe(stamp.getTime());
  });

  test("another workspace's call runs between the files one call unlinks", async () => {
    await ok("create", { manifest: { name: "Bulky" }, body: "p" });
    for (let i = 0; i < 60; i++) await runOnce("bulky", T0 + i, outcome(T0 + i));
    clock = T0 + HOUR;
    const deleting = call("delete_runs", { endedBefore: iso(clock) }, "host");
    let answered = false;
    void deleting.then(() => {
      answered = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(answered).toBe(false);
    expect((await ok("runs", { taskId: "bulky" })).runs).toEqual([]);
    await deleting;
    expect(readdirSync(join(dir, "workspaces", WS, "blobs"))).toEqual([]);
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
    const priv = await call("begin_run", { ref: `r:${runId}`, token: 1 }, "host");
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
    const due = { until: iso(T0) };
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
    const first = await ok("due", { until: iso(T0 + HOUR), limit: 1 }, "host");
    expect(first.nextCursor).toBeString();
    // Saved between the pages: the next page anchors it, at the listing's one instant.
    clock = T0 + 5 * MIN;
    await ok("create", { manifest: { name: "Tick", schedule: { intervalMs: HOUR } }, body: "p" });
    const later = await ok(
      "due",
      { until: iso(T0 + HOUR), limit: 10, cursor: first.nextCursor },
      "host",
    );
    const tick = later.occurrences.find((o: { ref: string }) => o.ref.startsWith("s:"));
    expect(tick.notBefore).toBe(iso(T0));
    const forged = await call("due", { until: iso(T0), cursor: "bm90LWEtY3Vyc29y" }, "host");
    expect(codeOf(forged)).toBe("invalid_input");
  });
});

describe("run consent is the host's (CONTRACT.md §9)", () => {
  /** The first occurrence `due` lists whose ref names the run. */
  async function listed(runId: string, now: number) {
    return (await due(now)).occurrences.find((o: { ref: string }) =>
      o.ref.startsWith(`r:${runId}`),
    );
  }

  test("a definition saved with its tools is listed at once; its run answers its owner and no grant", async () => {
    const { runId, taskId } = await ok("run", {
      definition: { body: "once", manifest: { name: "One-off", allowedTools: ["files__*"] } },
    });
    const occurrence = await listed(runId, T0);
    expect(occurrence.ref).toBe(`r:${runId}`);
    const begun = await begin(occurrence.ref, T0);
    expect(begun).toEqual({ decision: "run", runId, taskId, ownerId: OWNER, work: begun.work });
    expect(begun.work.allowedTools).toEqual(["files__*"]);
    // A repeat of the same claim answers the same owner.
    const again = await ok("begin_run", { ref: occurrence.ref, token: token - 1 }, "host");
    expect(again.ownerId).toBe(OWNER);
  });

  test("an update of its tools while a run is queued: the queued claim runs with the new tools", async () => {
    await ok("create", { manifest: { name: "Report", allowedTools: ["files__*"] }, body: "p" });
    const { runId } = await ok("run", { taskId: "report" });
    const old = await listed(runId, T0);
    await ok("update", { taskId: "report", manifest: { allowedTools: ["gmail__*"] } });
    expect((await listed(runId, T0)).ref).toBe(old.ref);
    const begun = await begin(old.ref, T0);
    expect(begun).toMatchObject({ decision: "run", runId });
    expect(begun.work.allowedTools).toEqual(["gmail__*"]);
  });

  test("a restart keeps a definition's work runnable: nothing waits on the host", async () => {
    await ok("create", {
      manifest: { name: "Restarted", allowedTools: ["files__*"], schedule: { intervalMs: HOUR } },
      body: "p",
    });
    store = new Store(dir);
    const [occurrence] = (await due(T0, T0 + 2 * HOUR)).occurrences;
    expect(occurrence).toBeDefined();
    expect(await begin(occurrence.ref, T0 + 2 * HOUR)).toMatchObject({ decision: "run" });
  });

  test("two owners' inline runs under one idempotencyKey keep their own consent", async () => {
    const ledger = createRunConsentLedger(
      createFilesystemRunConsents({ dir: join(dir, "consent") }),
      { waitMs: 0 },
    );
    const marks = {
      scope: "definition",
      subject: "/task/id",
      statedTools: "/definition/manifest/allowedTools",
    };
    const contract = "ai.nimblebrain.tasks";
    const as = (ownerId: string) => ({
      principal: "person" as const,
      workspaceId: WS,
      ownerId,
      now: iso(T0),
    });
    const saved: Record<string, string> = {};
    for (const tool of ["run", "run_batch"]) {
      for (const [ownerId, tools] of [
        ["usr_bob", ["*"]],
        ["usr_alice", ["mail__*"]],
      ] as const) {
        const args = {
          idempotencyKey: `daily-report-${tool}`,
          definition: { manifest: { allowedTools: tools }, body: `${ownerId}'s prompt` },
          ...(tool === "run_batch" ? { items: [1] } : {}),
        };
        const r = (await callTool({ store }, tool, args, as(ownerId))) as Result;
        expect(r.isError).toBeFalsy();
        const made = consentRecord(
          contract,
          marks,
          { tool, args, workspaceId: WS, ownerId },
          r.structuredContent,
        );
        if (!made) throw new Error(`${tool}: no consent record`);
        await ledger.record(made.key, made.consent);
        saved[`${tool}:${ownerId}`] = made.key.subject;
      }
      expect(saved[`${tool}:usr_bob`]).not.toBe(saved[`${tool}:usr_alice`]);
    }
    for (const [who, taskId] of Object.entries(saved)) {
      const [, ownerId = ""] = who.split(":");
      const found = await ledger.lookup({ contract, workspaceId: WS, ownerId, subject: taskId });
      expect(found?.tools).toEqual(ownerId === "usr_bob" ? ["*"] : ["mail__*"]);
    }
  });

  test("no task output carries a revision or a grant", async () => {
    const created = await ok("create", { manifest: { name: "Plain" }, body: "p" });
    const status = await ok("status", { taskId: "plain" });
    for (const task of [created.task, status.task]) {
      expect(task).not.toHaveProperty("revision");
      expect(task).not.toHaveProperty("grant");
    }
  });
});

describe("delivery (CONTRACT.md §5.9)", () => {
  const send = {
    tool: "mail__send_to_me",
    input: { subject: "{{ task }}: {{headline}}", markdown_body: "{{output}}", link: "{{link}}" },
  };
  const manifest = (extra: Record<string, unknown> = {}) => ({
    name: "Brief",
    allowedTools: ["mail__*"],
    deliver: [send],
    ...extra,
  });
  const errorOf = (r: Result) => JSON.parse(r.content[0]?.text ?? "{}") as Answer;

  test("a save refuses a target its allowedTools do not reach, a glob, or an unknown placeholder", async () => {
    for (const bad of [
      manifest({ allowedTools: ["files__*"] }),
      manifest({ deliver: [{ tool: "mail__*" }] }),
      manifest({ deliver: [{ tool: "mail__send", input: { body: "{{title}}" } }] }),
    ]) {
      const r = await call("create", { manifest: bad, body: "p" });
      expect(errorOf(r).code).toBe("invalid_input");
    }
  });

  test("the work spec carries the targets with {{task}} filled in, and the host's placeholders left", async () => {
    await ok("create", { manifest: manifest(), body: "p" });
    expect((await ok("status", { taskId: "brief" })).task.deliver).toEqual([send]);
    const { runId } = await ok("run", { taskId: "brief" });
    const begun = await begin(`r:${runId}`, T0);
    expect(begun.work.deliver).toEqual([
      {
        tool: "mail__send_to_me",
        input: { subject: "Brief: {{headline}}", markdown_body: "{{output}}", link: "{{link}}" },
      },
    ]);
  });

  test("a batch's runs deliver nothing", async () => {
    await ok("create", { manifest: manifest(), body: "p" });
    await ok("run_batch", { taskId: "brief", items: [1] });
    const occ = (await due(T0)).occurrences[0];
    expect((await begin(occ.ref, T0)).work.deliver).toBeUndefined();
  });

  test("record_delivery keeps the first outcome per target, raises a content-free notice when it failed, and run_result carries it", async () => {
    await ok("create", { manifest: manifest(), body: "p" });
    const { runId } = await ok("run", { taskId: "brief" });
    const begun = await begin(`r:${runId}`, T0);
    const early = await call(
      "record_delivery",
      { runId, index: 0, tool: send.tool, status: "delivered", attempts: 1 },
      "host",
    );
    expect(errorOf(early).code).toBe("invalid_input");
    await end(begun, outcome(T0));
    const failedOnce = {
      runId,
      index: 0,
      tool: send.tool,
      status: "failed",
      attempts: 3,
      error: "timeout",
    };
    const first = await ok("record_delivery", failedOnce, "host");
    expect(first.notices).toHaveLength(1);
    expect(JSON.stringify(first.notices)).not.toContain("Brief");
    expect(JSON.stringify(first.notices)).not.toContain(send.tool);
    // What it is about and whose are fields; the words carry no id.
    expect(first.notices[0].resource).toBe(`tasks://runs/${runId}`);
    expect(first.notices[0].ownerId).toBeTruthy();
    const words = first.notices[0].title + first.notices[0].body;
    expect(words).not.toContain(runId);
    expect(words).not.toContain(first.notices[0].ownerId);
    const repeat = await ok("record_delivery", { ...failedOnce, status: "delivered" }, "host");
    expect(repeat.notices).toEqual(first.notices);
    // A host bound before 1.2 would refuse a field it does not know.
    boundAt = "1.1";
    const older = await ok("record_delivery", failedOnce, "host");
    boundAt = "1.2";
    expect(Object.keys(older.notices[0]).sort()).toEqual(["body", "id", "level", "title"]);
    const beyond = await call("record_delivery", { ...failedOnce, index: 1 }, "host");
    expect(errorOf(beyond).code).toBe("invalid_input");
    const read = await ok("run_result", { runId });
    expect(read.result.deliveries).toEqual([
      { tool: send.tool, status: "failed", attempts: 3, error: "timeout" },
    ]);
  });

  test("a later claim of a completed run's ref hands its unrecorded deliveries over, until each is recorded", async () => {
    await ok("create", { manifest: manifest(), body: "p" });
    const { runId } = await ok("run", { taskId: "brief" });
    const begun = await begin(`r:${runId}`, T0);
    await end(begun, outcome(T0));
    const later = await begin(`r:${runId}`, T0);
    expect(later.decision).toBe("skip");
    expect(later.completed).toEqual({
      runId,
      taskId: begun.taskId,
      ownerId: OWNER,
      work: begun.work,
      output: "done",
    });
    const again = await ok("begin_run", { ref: `r:${runId}`, token: token - 1 }, "host");
    expect(again).toEqual(later);
    expect((await begin(`r:${runId}`, T0)).completed).toEqual(later.completed);
    await ok(
      "record_delivery",
      { runId, index: 0, tool: send.tool, status: "delivered", attempts: 1 },
      "host",
    );
    expect((await begin(`r:${runId}`, T0)).completed).toBeUndefined();
  });

  test("a run that did not complete hands nothing over", async () => {
    await ok("create", { manifest: manifest(), body: "p" });
    const { runId } = await ok("run", { taskId: "brief" });
    const begun = await begin(`r:${runId}`, T0);
    await end(
      begun,
      outcome(T0, {
        stopReason: "error",
        error: { code: "internal", transient: false, message: "x" },
      }),
    );
    const later = await begin(`r:${runId}`, T0);
    expect(later.decision).toBe("skip");
    expect(later.completed).toBeUndefined();
  });
});

describe("a read of a record's address", () => {
  /** One request over the wire, under `context`, as the host sends it. */
  async function request(method: string, params: Answer, context: Answer): Promise<Answer> {
    const [client, serverSide] = InMemoryTransport.createLinkedPair();
    const server = buildServer({ store });
    await server.connect(serverSide);
    const answered = new Promise<Answer>((resolve) => {
      client.onmessage = (message) => resolve(message as Answer);
    });
    await client.start();
    const _meta = { "ai.nimblebrain/context": context };
    await client.send({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta } });
    const answer = await answered;
    await server.close();
    return answer;
  }

  const owner = () => ({
    principal: "person",
    workspaceId: WS,
    ownerId: OWNER,
    now: iso(clock),
    contractVersion: "1.2",
  });

  /** A task, a run of it and a batch of it: each address with the public read it stands for. */
  async function records() {
    await ok("create", { manifest: { name: "Brief" }, body: "p" });
    const { batch } = await ok("run_batch", { taskId: "brief", items: [{ i: 1 }] });
    const { runId } = await ok("run", { taskId: "brief" });
    const taskId = idOf("brief");
    return [
      { uri: `tasks://runs/${runId}`, tool: "run_result", args: { runId } },
      { uri: `tasks://tasks/${taskId}`, tool: "status", args: { taskId } },
      { uri: `tasks://batches/${batch.id}`, tool: "batch", args: { batchId: batch.id } },
    ];
  }

  test("answers its owner what the public read answers, for every advertised shape", async () => {
    const all = await records();
    const { result } = await request("resources/templates/list", {}, owner());
    expect(
      result.resourceTemplates.map((t: Answer) => t.uriTemplate.replace(/\{.*\}$/, "")),
    ).toEqual(all.map(({ uri }) => uri.slice(0, uri.lastIndexOf("/") + 1)));
    for (const { uri, tool, args } of all) {
      const read = await request("resources/read", { uri }, owner());
      expect(read.result.contents).toHaveLength(1);
      expect(read.result.contents[0]).toMatchObject({ uri, mimeType: "application/json" });
      expect(JSON.parse(read.result.contents[0].text)).toEqual(await ok(tool, args));
    }
  });

  test("is the same not-found error for an absent record and for anyone but its owner", async () => {
    const { ownerId: _, ...unowned } = owner();
    const refused: Array<[string, Answer]> = [
      ["another owner", { ...owner(), ownerId: "usr_other" }],
      ["another workspace", { ...owner(), workspaceId: "ws_t2t2t2t2t2t2t2t2" }],
      ["the host", { ...unowned, principal: "host" }],
      ["no owner", unowned],
    ];
    for (const { uri } of await records()) {
      const notFound = (at: string) => ({
        code: -32602,
        message: `Resource not found: ${at}`,
        data: { uri: at },
      });
      const absent = `${uri}0`;
      expect((await request("resources/read", { uri: absent }, owner())).error).toEqual(
        notFound(absent),
      );
      for (const [who, context] of refused) {
        const { error } = await request("resources/read", { uri }, context);
        expect({ who, error }).toEqual({ who, error: notFound(uri) });
      }
    }
  });
});

describe("a run stopped at its time limit", () => {
  async function timedOut(name: string, asked: number | undefined, ranUnder: number | undefined) {
    const limits = asked === undefined ? {} : { maxRunDurationMs: asked };
    await ok("create", { manifest: { name, ...limits }, body: "p" });
    const { runId } = await ok("run", { taskId: name.toLowerCase() });
    const begun = await begin(`r:${runId}`, T0);
    await end(
      begun,
      outcome(T0, {
        output: "",
        stopReason: "timeout",
        ...(ranUnder === undefined ? {} : { limits: { maxRunDurationMs: ranUnder } }),
      }),
    );
    return (await ok("run_result", { runId })).run.error as string;
  }

  test("names the limit it ran under and the task's own when the host lowered it", async () => {
    expect(await timedOut("Long", 1_800_000, 600_000)).toBe(
      "The run used its whole time allowance of 10 minutes. The task asks for 30 minutes, and this installation allows 10 minutes",
    );
  });

  test("names only the limit it ran under when that is the task's own", async () => {
    expect(await timedOut("Exact", 90_000, 90_000)).toBe(
      "The run used its whole time allowance of 90 seconds",
    );
  });

  test("states a limit exactly when it is no whole number of seconds", async () => {
    expect(await timedOut("Brief", 250, 250)).toBe(
      "The run used its whole time allowance of 250 milliseconds",
    );
    expect(await timedOut("Over", 600_001, 600_000)).toBe(
      "The run used its whole time allowance of 10 minutes. The task asks for 600001 milliseconds, and this installation allows 10 minutes",
    );
  });

  test("names no limit when the host reported none", async () => {
    expect(await timedOut("Bare", undefined, undefined)).toBe(
      "The run used its whole time allowance",
    );
  });
});
