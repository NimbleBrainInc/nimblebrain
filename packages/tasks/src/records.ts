/**
 * Lookups and small mutations over one workspace's records, shared by the
 * public and private tools.
 */

import { randomBytes } from "node:crypto";
import type { Batch, RunRecord, TaskDef, WorkspaceState } from "./model.ts";
import type { Workspace } from "./store.ts";

export function newRunId(): string {
  return `run_${randomBytes(6).toString("hex")}`;
}

export function newBatchId(): string {
  return `batch_${randomBytes(6).toString("hex")}`;
}

export function newUid(): string {
  return randomBytes(8).toString("hex");
}

/**
 * A saved task's id, minted when it is created: in the grammar every contract's ids share
 * (`^[a-z0-9][a-z0-9_-]{0,63}$`) and never derived from its name.
 */
export function newTaskId(): string {
  return `task_${randomBytes(8).toString("hex")}`;
}

/** A one-off's id: derived from its idempotency key's hash when it has one, else fresh. */
export function oneoffId(keyHash?: string): string {
  return `oneoff_${keyHash ?? randomBytes(8).toString("hex")}`;
}

/**
 * The value at `key` of a map keyed by caller input, only when the map holds it itself. A key
 * such as `__proto__` or `constructor` names a property of every object, never a record.
 */
export function own<T>(map: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

/** Set `key` of a map keyed by caller input as an own property, whatever the key. */
export function setOwn<T>(map: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(map, key, { value, enumerable: true, writable: true, configurable: true });
}

/** The owner's tasks by id (empty when the owner has none). */
export function ownerTasks(state: WorkspaceState, ownerId: string): Record<string, TaskDef> {
  return own(state.tasks, ownerId) ?? {};
}

/** The owner's task by id, or undefined. */
export function findTask(
  state: WorkspaceState,
  ownerId: string,
  taskId: string,
): TaskDef | undefined {
  return own(ownerTasks(state, ownerId), taskId);
}

/** The owner's saved task named `name`, other than `exceptId`. */
export function savedTaskNamed(
  state: WorkspaceState,
  ownerId: string,
  name: string,
  exceptId?: string,
): TaskDef | undefined {
  return Object.values(ownerTasks(state, ownerId)).find(
    (t) => t.kind === "saved" && t.name === name && t.id !== exceptId,
  );
}

export function allTasks(state: WorkspaceState): TaskDef[] {
  return Object.values(state.tasks).flatMap((byId) => Object.values(byId));
}

/** The definition with this uid, whoever owns it. */
export function taskByUid(state: WorkspaceState, uid: string): TaskDef | undefined {
  return allTasks(state).find((t) => t.uid === uid);
}

export function putTask(state: WorkspaceState, task: TaskDef): void {
  const byId = own(state.tasks, task.ownerId) ?? {};
  setOwn(byId, task.id, task);
  setOwn(state.tasks, task.ownerId, byId);
}

export function removeTask(state: WorkspaceState, task: TaskDef): void {
  const byId = own(state.tasks, task.ownerId);
  if (!byId || !Object.hasOwn(byId, task.id)) return;
  delete byId[task.id];
  if (Object.keys(byId).length === 0) delete state.tasks[task.ownerId];
}

/** A run by id, open or ended, in the owner's scope (any owner when `ownerId` is undefined). */
export function findRun(ws: Workspace, runId: string, ownerId?: string): RunRecord | undefined {
  const run = Object.hasOwn(ws.state.open, runId) ? ws.state.open[runId] : ws.ended.get(runId);
  if (!run) return undefined;
  return ownerId === undefined || run.ownerId === ownerId ? run : undefined;
}

export function findBatch(
  state: WorkspaceState,
  ownerId: string,
  batchId: string,
): Batch | undefined {
  const batch = Object.hasOwn(state.batches, batchId) ? state.batches[batchId] : undefined;
  return batch && batch.ownerId === ownerId ? batch : undefined;
}

/** The task's non-batch run that is running now, other than `exceptId`. */
export function runningRunOf(
  state: WorkspaceState,
  uid: string,
  exceptId?: string,
): RunRecord | undefined {
  return Object.values(state.open).find(
    (r) =>
      r.taskUid === uid &&
      r.id !== exceptId &&
      r.batchId === undefined &&
      r.status === "running" &&
      !r.interruptedAt,
  );
}

/**
 * The run that keeps `run` from asking for another of the task: one outside a batch
 * running (whatever started it), or asked for by a person and still queued. An event
 * run waiting out its debounce is not one: a run asked for now goes before it.
 */
export function activeRunOf(state: WorkspaceState, uid: string): RunRecord | undefined {
  return (
    runningRunOf(state, uid) ??
    Object.values(state.open).find(
      (r) =>
        r.taskUid === uid &&
        r.batchId === undefined &&
        r.status === "queued" &&
        r.trigger === "manual",
    )
  );
}

/** Turn a task off with a reason. Returns whether it was on. */
export function disable(task: TaskDef, reason: string, at: string): boolean {
  if (!task.enabled) return false;
  task.enabled = false;
  task.disabledAt = at;
  task.disabledReason = reason;
  return true;
}

/** Clear what a failing stretch or an auto-disable left on a task being turned back on. */
export function clearDisableState(task: TaskDef): void {
  task.consecutiveErrors = 0;
  delete task.transientErrors;
  delete task.failureNoticeRunId;
  delete task.disabledAt;
  delete task.disabledReason;
}

/** The idempotency-key index entry name for an owner's key on one tool. */
export function keyName(ownerId: string, tool: string, key: string): string {
  return `${ownerId}\u0000${tool}\u0000${key}`;
}

export const blobNames = {
  input: (runId: string) => `input-${runId}`,
  answer: (runId: string) => `answer-${runId}`,
  result: (runId: string) => `result-${runId}`,
  batch: (batchId: string) => `batch-${batchId}`,
};

// ── Grants pending ───────────────────────────────────────────────────────

/**
 * Whether `task` waits for a grant its saves issued (CONTRACT.md §9): marked by this server
 * process and not yet stored. A marker an earlier process left is not pending.
 */
export function grantPending(task: TaskDef, instance: string): boolean {
  return task.grantPending?.instance === instance && task.grantPending.awaiting > 0;
}

/**
 * A save that stated `allowedTools` succeeded, so the host issues a grant for it: the
 * definition waits for one more grant. When it has work a `due` may already have listed (a
 * queued run, a placed occurrence), that work is listed under a new generation once the
 * grant lands, so a claim of it made before then skips without ending it and its old key,
 * settled by that skip, is not the one listed again.
 */
export function awaitGrant(state: WorkspaceState, task: TaskDef, instance: string): void {
  const awaiting = grantPending(task, instance) ? (task.grantPending?.awaiting ?? 0) : 0;
  task.grantPending = { instance, awaiting: awaiting + 1 };
  const listed =
    task.nextRunAt !== undefined ||
    Object.values(state.open).some((r) => r.taskUid === task.uid && r.status === "queued");
  if (listed) task.generation = (task.generation ?? 0) + 1;
}

/** `store_grant` landed: keep the grant, and wait for one fewer. */
export function grantStored(task: TaskDef, grant: string, instance: string): void {
  task.grant = grant;
  const awaiting = grantPending(task, instance) ? (task.grantPending?.awaiting ?? 1) - 1 : 0;
  if (awaiting > 0) task.grantPending = { instance, awaiting };
  else delete task.grantPending;
}
