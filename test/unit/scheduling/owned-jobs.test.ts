/**
 * The jobs whose owners register them (`schedule…(scheduler)`), on the fake
 * clock: each runs when and how often it did when the runtime registered it.
 */

import { describe, expect, it } from "bun:test";
import { createFakeClock } from "../../../src/scheduling/fake-clock.ts";
import { createScheduler } from "../../../src/scheduling/scheduler.ts";
import {
  REQUIRED_RECONCILE_INTERVAL_MS,
  scheduleRequiredReconcile,
} from "../../../src/tools/plugin-required.ts";
import {
  schedulePurgeReconcile,
  WORKSPACE_PURGE_INTERVAL_MS,
} from "../../../src/workspace/purge-reconcile.ts";

const SECOND = 1_000;

describe("workspace.purge", () => {
  it("runs at boot and then every hour, exactly, as one exclusive slot", async () => {
    const clock = createFakeClock();
    const scheduler = createScheduler({ clock });
    const passes: number[] = [];
    const start = clock.now();
    schedulePurgeReconcile(scheduler, async () => {
      passes.push(clock.now() - start);
    });
    scheduler.start();
    await clock.flush();
    expect(passes).toEqual([0]);
    await clock.advance(3 * WORKSPACE_PURGE_INTERVAL_MS);
    expect(passes).toEqual([
      0,
      WORKSPACE_PURGE_INTERVAL_MS,
      2 * WORKSPACE_PURGE_INTERVAL_MS,
      3 * WORKSPACE_PURGE_INTERVAL_MS,
    ]);
    const [status] = scheduler.status();
    expect(status).toMatchObject({ name: "workspace.purge", exclusive: true, outcome: "ok" });
    expect(status?.key).toBeUndefined();
    await scheduler.stop(0);
  });
});

describe("plugins.required", () => {
  function setup(anyRequired: boolean) {
    const clock = createFakeClock();
    const scheduler = createScheduler({ clock });
    const passes: Array<{ at: number; wsIds: readonly string[] | undefined }> = [];
    let created: (wsId: string) => void = () => {};
    const start = clock.now();
    const handle = scheduleRequiredReconcile(scheduler, {
      anyRequired,
      workspaceIds: async () => ["ws-a", "ws-b"],
      onWorkspaceCreated: (listener) => {
        created = listener;
      },
      reconcile: async (wsIds) => {
        passes.push({ at: clock.now() - start, wsIds });
      },
    });
    return { clock, scheduler, passes, handle, create: (id: string) => created(id) };
  }

  it("with a required catalog: each workspace at boot and every five minutes, exclusive and keyed", async () => {
    const { clock, scheduler, passes, handle } = setup(true);
    expect(handle).not.toBeNull();
    scheduler.start();
    await clock.flush();
    expect(passes.map((p) => p.wsIds)).toEqual([["ws-a"], ["ws-b"]]);
    await clock.advance(REQUIRED_RECONCILE_INTERVAL_MS);
    expect(passes.filter((p) => p.at === REQUIRED_RECONCILE_INTERVAL_MS).length).toBe(2);
    const slots = scheduler.status();
    expect(slots.map((s) => [s.name, s.key, s.exclusive])).toEqual([
      ["plugins.required", "ws-a", true],
      ["plugins.required", "ws-b", true],
    ]);
    await scheduler.stop(0);
  });

  it("a workspace created later is reconciled at its creation", async () => {
    const { clock, scheduler, passes, create } = setup(true);
    scheduler.start();
    await clock.flush();
    await clock.advance(10 * SECOND);
    create("ws-new");
    await clock.flush();
    expect(passes.at(-1)).toEqual({ at: 10 * SECOND, wsIds: ["ws-new"] });
    await scheduler.stop(0);
  });

  it("with none: one pass over every workspace at once, and no job", async () => {
    const { clock, scheduler, passes, handle } = setup(false);
    expect(handle).toBeNull();
    scheduler.start();
    await clock.advance(2 * REQUIRED_RECONCILE_INTERVAL_MS);
    expect(passes).toEqual([{ at: 0, wsIds: undefined }]);
    expect(scheduler.status()).toEqual([]);
    await scheduler.stop(0);
  });
});
