/**
 * The job `runs.retention` on the fake clock: one cutoff a pass, paging until
 * `more` is false, the five-minute yield, a throw on an error or on no
 * progress, and a deleted workspace skipped.
 */

import { describe, expect, it } from "bun:test";
import {
  DELETE_RUNS_DEADLINE_MS,
  RUN_RETENTION_BOOT_DELAY_MS,
  RUN_RETENTION_INTERVAL_MS,
  type RunRetentionDeps,
  scheduleRunRetention,
} from "../../../src/runtime/run-retention.ts";
import { createFakeClock } from "../../../src/scheduling/fake-clock.ts";
import { createScheduler } from "../../../src/scheduling/scheduler.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const START = Date.UTC(2026, 0, 1);

type Answer = { removed: { runs: number; tasks: number }; more: boolean };
const page = (runs: number, more: boolean, tasks = 0): Answer => ({
  removed: { runs, tasks },
  more,
});

interface Call {
  at: number;
  workspaceId: string | undefined;
  endedBefore: unknown;
}

function setup(
  opts: {
    /** What a call answers, given how many came before it; each takes `callMs`. */
    answer?: (n: number, workspaceId: string | undefined) => Answer;
    callMs?: number;
    workspaces?: string[];
    deleted?: Set<string>;
    retentionDays?: number;
  } = {},
) {
  const clock = createFakeClock(START);
  // No spread and no jitter: `u` is 0 for the first, and ±0 for the second at 0.5.
  let random = 0;
  const scheduler = createScheduler({ clock, random: () => random });
  const calls: Call[] = [];
  const options: unknown[] = [];
  let active = 0;
  let mostActive = 0;
  const call: RunRetentionDeps["call"] = async (tool, args, scope, callOpts) => {
    expect(tool).toBe("delete_runs");
    expect(Object.keys(args)).toEqual(["endedBefore"]);
    expect(Object.keys(scope)).toEqual(["workspaceId"]);
    const n = calls.length;
    calls.push({
      at: clock.now() - START,
      workspaceId: scope.workspaceId,
      endedBefore: args.endedBefore,
    });
    options.push({ signal: callOpts?.signal, deadlineMs: callOpts?.deadlineMs });
    active++;
    mostActive = Math.max(mostActive, active);
    if (opts.callMs) await clock.sleep(opts.callMs, new AbortController().signal);
    active--;
    return { ...(opts.answer?.(n, scope.workspaceId) ?? page(0, false)) };
  };
  scheduleRunRetention(scheduler, {
    call,
    retentionDays: opts.retentionDays ?? 90,
    workspaceIds: async () => opts.workspaces ?? ["ws_a"],
    isDeleted: (id) => opts.deleted?.has(id) ?? false,
    now: () => clock.now(),
  });
  scheduler.start();
  return {
    clock,
    scheduler,
    calls,
    options,
    mostActive: () => mostActive,
    centre: () => {
      random = 0.5;
    },
  };
}

describe("runs.retention", () => {
  it("first runs after the boot delay, then every 24 hours, exclusive and keyed by workspace", async () => {
    const t = setup();
    await t.clock.advance(RUN_RETENTION_BOOT_DELAY_MS - 1);
    expect(t.calls).toEqual([]);
    t.centre();
    await t.clock.advance(1);
    expect(t.calls.map((c) => c.at)).toEqual([RUN_RETENTION_BOOT_DELAY_MS]);
    await t.clock.advance(RUN_RETENTION_INTERVAL_MS);
    expect(t.calls.map((c) => c.at)).toEqual([
      RUN_RETENTION_BOOT_DELAY_MS,
      RUN_RETENTION_BOOT_DELAY_MS + RUN_RETENTION_INTERVAL_MS,
    ]);
    expect(t.scheduler.status()).toEqual([
      expect.objectContaining({
        name: "runs.retention",
        key: "ws_a",
        exclusive: true,
        outcome: "ok",
      }),
    ]);
    await t.scheduler.stop(0);
  });

  it("uses one cutoff for every call of a pass, the period before the pass began", async () => {
    const t = setup({
      retentionDays: 90,
      callMs: 1000,
      answer: (n) => page(n < 2 ? 1000 : 7, n < 2),
    });
    await t.clock.advance(RUN_RETENTION_BOOT_DELAY_MS + 10_000);
    const cutoff = new Date(START + RUN_RETENTION_BOOT_DELAY_MS - 90 * DAY).toISOString();
    expect(t.calls.map((c) => c.endedBefore)).toEqual([cutoff, cutoff, cutoff]);
    for (const opts of t.options) {
      expect(opts).toEqual({
        signal: expect.any(AbortSignal),
        deadlineMs: DELETE_RUNS_DEADLINE_MS,
      });
    }
    await t.scheduler.stop(0);
  });

  it("takes one workspace at a time", async () => {
    const t = setup({ workspaces: ["ws_a", "ws_b", "ws_c"], callMs: MINUTE });
    await t.clock.advance(RUN_RETENTION_BOOT_DELAY_MS + 5 * MINUTE);
    expect(t.calls.map((c) => c.workspaceId)).toEqual(["ws_a", "ws_b", "ws_c"]);
    expect(t.mostActive()).toBe(1);
    await t.scheduler.stop(0);
  });

  it("yields after five minutes with more to delete, and resumes a minute later", async () => {
    const t = setup({ callMs: 50_000, answer: (n) => page(1000, n < 6) });
    await t.clock.advance(RUN_RETENTION_BOOT_DELAY_MS + 5 * MINUTE);
    expect(t.calls).toHaveLength(6);
    expect(t.scheduler.status()[0]).toMatchObject({ running: false, outcome: "ok" });
    await t.clock.advance(MINUTE);
    expect(t.calls.map((c) => c.at).at(-1)).toBe(RUN_RETENTION_BOOT_DELAY_MS + 6 * MINUTE);
    await t.clock.advance(MINUTE);
    expect(t.calls).toHaveLength(7);
    await t.scheduler.stop(0);
  });

  it("throws when a call fails, and the next day's pass tries again", async () => {
    const t = setup({
      answer: (n) => {
        if (n === 1) throw new Error("the server failed");
        return page(1000, n === 0);
      },
    });
    await t.clock.advance(RUN_RETENTION_BOOT_DELAY_MS);
    expect(t.calls).toHaveLength(2);
    expect(t.scheduler.status()[0]).toMatchObject({ outcome: "error", failures: 1 });
    await t.clock.advance(2 * RUN_RETENTION_INTERVAL_MS);
    expect(t.calls.length).toBeGreaterThan(2);
    expect(t.scheduler.status()[0]).toMatchObject({ outcome: "ok", failures: 0 });
    await t.scheduler.stop(0);
  });

  it("throws on more with nothing removed, instead of calling forever", async () => {
    const t = setup({ answer: () => page(0, true) });
    await t.clock.advance(RUN_RETENTION_BOOT_DELAY_MS);
    expect(t.calls).toHaveLength(1);
    expect(t.scheduler.status()[0]).toMatchObject({ outcome: "error" });
    await t.scheduler.stop(0);
  });

  it("keeps going while only one-offs are removed", async () => {
    const t = setup({ answer: (n) => page(0, n < 1, 5) });
    await t.clock.advance(RUN_RETENTION_BOOT_DELAY_MS);
    expect(t.calls).toHaveLength(2);
    await t.scheduler.stop(0);
  });

  it("skips a workspace deleted since the listing, and stops one deleted during its pass", async () => {
    const deleted = new Set<string>(["ws_b"]);
    const t = setup({
      workspaces: ["ws_a", "ws_b"],
      deleted,
      answer: () => {
        deleted.add("ws_a");
        return page(1000, true);
      },
    });
    await t.clock.advance(RUN_RETENTION_BOOT_DELAY_MS);
    expect(t.calls.map((c) => c.workspaceId)).toEqual(["ws_a"]);
    await t.scheduler.stop(0);
  });
});
