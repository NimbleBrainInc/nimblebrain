/**
 * The breadcrumb the panel sends the host maps one to one to its page stack,
 * and picking a crumb pops back to that page.
 */
import { describe, expect, test } from "bun:test";
import { runName } from "../lib/plain.ts";
import type { TaskRun } from "../types.ts";
import { type Screen, stackAt, TRAIL_ROOT_ID, trailFor, withRun } from "./trail.ts";

const labels = (stack: Screen[]) => trailFor(stack).map((s) => s.label);
const TASK: Screen = { kind: "task", taskId: "digest", taskName: "Digest" };
const DIGEST = { id: "digest", name: "Digest" };

describe("trailFor", () => {
  test("the home list is the root alone", () => {
    expect(labels([])).toEqual(["Scheduled"]);
    expect(trailFor([])[0]?.id).toBe(TRAIL_ROOT_ID);
  });

  test("one crumb per page", () => {
    expect(labels([TASK])).toEqual(["Scheduled", "Digest"]);
    expect(labels([{ kind: "activity" }])).toEqual(["Scheduled", "Every run"]);
    expect(labels([TASK, { kind: "activity", taskId: "digest", taskName: "Digest" }])).toEqual([
      "Scheduled",
      "Digest",
      "All runs",
    ]);
    expect(labels([TASK, { kind: "result", runId: "run_abcdef123456", taskId: "digest" }])).toEqual(
      ["Scheduled", "Digest", "Run"],
    );
    expect(labels([TASK, { kind: "editor", taskId: "digest" }])).toEqual([
      "Scheduled",
      "Digest",
      "Edit",
    ]);
    expect(labels([{ kind: "editor" }])).toEqual(["Scheduled", "New"]);
  });

  test("each crumb leads to the stack up to its page: the task crumb to the task page", () => {
    const stack: Screen[] = [TASK, { kind: "result", runId: "run_1", taskId: "digest" }];
    const trail = trailFor(stack);
    expect(trail[0]?.stack).toEqual([]);
    expect(trail[1]?.stack).toEqual([TASK]);
    expect(trail[2]?.stack).toEqual(stack);
  });

  test("a task's crumb takes its name once the task has loaded", () => {
    const opened = stackAt("tasks://tasks/digest", () => undefined) ?? [];
    expect(trailFor(opened).map((s) => s.label)).toEqual(["Scheduled", "Scheduled task"]);
    expect(trailFor(opened, () => "Digest").map((s) => s.label)).toEqual(["Scheduled", "Digest"]);
  });

  test("the same page twice is two crumbs with their own ids", () => {
    const ids = trailFor([TASK, { kind: "activity" }, TASK]).map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("stackAt", () => {
  const nameOf = (id: string) => (id === "digest" ? "Digest" : undefined);

  test("a run, a task and a batch each open on their own page", () => {
    expect(stackAt("tasks://runs/run_1", nameOf)).toEqual([{ kind: "result", runId: "run_1" }]);
    expect(stackAt("tasks://batches/b1", nameOf)).toEqual([{ kind: "batch", batchId: "b1" }]);
    expect(stackAt("tasks://tasks/digest", nameOf)).toEqual([TASK]);
  });

  test("a crumb's id and an address of nothing here are not one", () => {
    for (const id of ["0:task/digest", "tasks://due/ws_1", "tasks://runs/", "tasks://runs/a/b"]) {
      expect(stackAt(id, nameOf)).toBeNull();
    }
  });
});

describe("withRun", () => {
  const run = (runId: string): Extract<Screen, { kind: "result" }> => ({
    kind: "result",
    runId,
    taskId: "digest",
  });

  test("from the home list, the run opens under its task's page", () => {
    expect(withRun([], run("r1"), DIGEST)).toEqual([TASK, run("r1")]);
  });
  test("from the task's page, the run goes on top", () => {
    expect(withRun([TASK], run("r1"), DIGEST)).toEqual([TASK, run("r1")]);
  });
  test("from the task's runs, the task is not added again", () => {
    const runs: Screen = { kind: "activity", taskId: "digest", taskName: "Digest" };
    expect(withRun([TASK, runs], run("r1"), DIGEST)).toEqual([TASK, runs, run("r1")]);
  });
  test("from every run, the task's page comes between", () => {
    expect(withRun([{ kind: "activity" }], run("r1"), DIGEST)).toEqual([
      { kind: "activity" },
      TASK,
      run("r1"),
    ]);
  });
  test("a run on top gives way to the next one (a re-run, a retried run)", () => {
    expect(withRun([TASK, run("r1")], run("r2"), DIGEST)).toEqual([TASK, run("r2")]);
  });
  test("a run of a task the list does not know opens alone", () => {
    expect(withRun([], run("r1"), undefined)).toEqual([run("r1")]);
  });
});

describe("a run's name", () => {
  test("the crumb and the page heading use the same name, never the run id", () => {
    const run = {
      id: "run_470d01aa",
      taskId: "digest",
      execution: "completed",
      startedAt: new Date(Date.now() - 86_400_000).toISOString(),
    } as TaskRun;
    const crumb = trailFor([TASK, { kind: "result", runId: run.id, taskId: "digest", run }])[2]
      ?.label;
    expect(crumb).toBe(runName(run.startedAt));
    expect(crumb).toMatch(/^Run Yesterday /);
    expect(crumb).not.toContain("470d01");
  });
});
