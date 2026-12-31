/**
 * The trail the panel sends the host for its breadcrumb: root first, the
 * current screen last. Each entry carries the screen stack it leads back to,
 * so following one is a lookup, not a second copy of the navigation rules.
 */

import { runName } from "../lib/plain.ts";
import type { TaskBatch, TaskRun } from "../types.ts";
import type { Template } from "./templates.ts";

/** A page over the home list. The stack is the trail: one page, one crumb. */
export type Screen =
  | { kind: "task"; taskId: string; taskName: string }
  | { kind: "activity"; taskId?: string; taskName?: string }
  | { kind: "result"; runId: string; taskId?: string; run?: TaskRun }
  | { kind: "batch"; batchId: string; batch?: TaskBatch }
  | {
      kind: "editor";
      /** The task edited; absent for a new one. */
      taskId?: string;
      /** The task a new one copies. */
      copyOf?: string;
      template?: Template | null;
    };

export interface TrailStep {
  id: string;
  label: string;
  /** The stack this entry leads to. */
  stack: Screen[];
}

/** The trail's root: the panel's own placement, as the host knows it. */
export const TRAIL_ROOT_ID = "ui://tasks/panel";

function runLabel(s: Extract<Screen, { kind: "result" }>): string {
  return runName(s.run?.startedAt);
}

/** A loaded task's name; undefined for one not loaded. */
type NameOf = (taskId: string) => string | undefined;

/** The crumb one page adds. A task opened by its address may load after its page does. */
function stepFor(screen: Screen, stack: Screen[], nameOf: NameOf): TrailStep {
  switch (screen.kind) {
    case "task":
      return {
        id: `task/${screen.taskId}`,
        label: nameOf(screen.taskId) ?? screen.taskName,
        stack,
      };
    case "activity":
      return screen.taskId
        ? { id: `runs/${screen.taskId}`, label: "All runs", stack }
        : { id: "activity", label: "Every run", stack };
    case "result":
      return { id: `run/${screen.runId}`, label: runLabel(screen), stack };
    case "batch":
      return {
        id: `batch/${screen.batchId}`,
        label: `Batch ${screen.batchId.slice(6, 10)}`,
        stack,
      };
    case "editor":
      return screen.taskId
        ? { id: `edit/${screen.taskId}`, label: "Edit", stack }
        : { id: "new", label: "New", stack };
  }
}

/**
 * The stack a record's address opens on, or null when it is no address of ours. The host hands
 * one over to open a record named elsewhere (a notice in the inbox); the server writes them
 * (`packages/tasks/src/uris.ts`).
 */
export function stackAt(uri: string, nameOf: NameOf): Screen[] | null {
  const [, kind, id] = /^tasks:\/\/(runs|tasks|batches)\/([^/]+)$/.exec(uri) ?? [];
  if (!kind || !id) return null;
  if (kind === "runs") return [{ kind: "result", runId: id }];
  if (kind === "batches") return [{ kind: "batch", batchId: id }];
  return [{ kind: "task", taskId: id, taskName: nameOf(id) ?? "Scheduled task" }];
}

/**
 * The stack after opening a run: a run already on top gives way to it (a
 * re-run, or a run it links to), and a run of a known task sits under that
 * task's page (added when the stack holds none), so a crumb leads to the task
 * wherever the run was opened.
 */
export function withRun(
  stack: Screen[],
  run: Extract<Screen, { kind: "result" }>,
  task: { id: string; name: string } | undefined,
): Screen[] {
  const base = stack[stack.length - 1]?.kind === "result" ? stack.slice(0, -1) : stack;
  const hasTask = !!task && base.some((s) => s.kind === "task" && s.taskId === task.id);
  const parent =
    task && !hasTask ? [{ kind: "task" as const, taskId: task.id, taskName: task.name }] : [];
  return [...base, ...parent, run];
}

/** The whole trail for the screens open over the home list. */
export function trailFor(stack: Screen[], nameOf: NameOf = () => undefined): TrailStep[] {
  const root: TrailStep = { id: TRAIL_ROOT_ID, label: "Scheduled", stack: [] };
  // Ids are made unique by position, so the same page twice is two crumbs.
  return [
    root,
    ...stack.map((screen, i) => {
      const step = stepFor(screen, stack.slice(0, i + 1), nameOf);
      return { ...step, id: `${i}:${step.id}` };
    }),
  ];
}
