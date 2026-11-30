/**
 * The public tools (CONTRACT.md §4): definitions, runs asked for, reads, and
 * batches. Each is called with its arguments already checked against its
 * input schema, walled to one workspace and owner, inside one store
 * transaction. The grant-marked ones (`create`, `update`, and `run` and
 * `run_batch` with an inline definition) answer the task they saved at the
 * document's pointers (`task.id`, `task.allowedTools`), which the host issues a
 * run grant for and stores with `store_grant` (§9). Every instant here is the
 * call's `now`, the host's clock as it sent the call (§6): this plugin reads no
 * clock.
 */

import { createHash } from "node:crypto";
import { toolsOf } from "../../server-sdk/src/index.ts";
import { batchRunCancelled, controlBatch, pumpBatch } from "./batches.ts";
import {
  batchNotFound,
  CONTRACT,
  conflict,
  type Input,
  invalidInput,
  privateError,
  publicError,
  runNotFound,
  taskNotFound,
} from "./contract.ts";
import { MAX_RUN_INPUT_BYTES, runInputProblem, schemaProblem } from "./json-schema.ts";
import type { Batch, DefinitionFields, RunRecord, Schedule, TaskDef } from "./model.ts";
import {
  activeRunOf,
  awaitGrant,
  blobNames,
  clearDisableState,
  findBatch,
  findRun,
  findTask,
  grantStored,
  keyName,
  newBatchId,
  newRunId,
  newTaskId,
  newUid,
  oneoffId,
  own,
  ownerTasks,
  putTask,
  removeTask,
  savedTaskNamed,
} from "./records.ts";
import { executionOf, isEnded, runView } from "./runs.ts";
import { scheduleProblem } from "./schedule.ts";
import type { Tx } from "./store.ts";
import { batchView, resultsPage, taskRecord, taskSummary } from "./views.ts";

/** What a call is walled to, and the instant it is judged at. */
export interface Caller {
  workspaceId: string;
  ownerId: string;
  /** The context's `now`, as an ISO instant: every record and decision of the call uses it. */
  now: string;
}

/** The most saved tasks one owner keeps in a workspace: past it, `create` is `quota_exceeded`. */
export const MAX_SAVED_TASKS = 1000;
/** The most batches one owner has open (running or paused): past it, `run_batch` is `quota_exceeded`. */
export const MAX_OPEN_BATCHES = 20;

type Args = Record<string, unknown>;

const DEFINITION_FIELDS = [
  "description",
  "skills",
  "model",
  "thinkingEffort",
  "allowedTools",
  "maxIterations",
  "maxInputTokens",
  "maxRunDurationMs",
  "tokenBudget",
  "inputSchema",
  "outputSchema",
] as const satisfies readonly (keyof DefinitionFields)[];

/** How a host names this contract's tools to agents (CONTRACT.md §3), and so in `allowedTools`. */
const HOST_PREFIX = "tasks__";

/** This contract's public tools by the host's names, and whether a run may call each (§10). */
const HOST_TOOLS = toolsOf(CONTRACT, "public").map((tool) => ({
  name: `${HOST_PREFIX}${tool}`,
  refused: CONTRACT.tools[tool]?.unattended === "refused",
}));

/** Whether `name` matches an `allowedTools` entry, where `*` is any run of characters. */
function globMatches(entry: string, name: string): boolean {
  if (!entry.includes("*")) return entry === name;
  const source = entry.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${source}$`).test(name);
}

/**
 * The `allowedTools` entries that name only tools a run can never call: under the
 * host's names for this contract's tools, they match some, every one refused
 * unattended (§4, §10). The rest of the list is opaque: only the host matches it.
 */
export function unrunnableTools(allowedTools: readonly string[] | undefined): string[] {
  return (allowedTools ?? []).filter((entry) => {
    if (!entry.startsWith(HOST_PREFIX)) return false;
    const matched = HOST_TOOLS.filter((t) => globMatches(entry, t.name));
    return matched.length > 0 && matched.every((t) => t.refused);
  });
}

/** Why a list naming `entries` is refused, in words the person reads in chat. */
function unrunnableProblem(entries: string[]): string {
  const named = entries.map((e) => `"${e}"`).join(", ");
  return (
    `allowedTools names ${named}, which a scheduled run can never call: runs cannot create, ` +
    "edit, delete, run or cancel scheduled tasks. Remove " +
    (entries.length === 1 ? "it" : "them") +
    `, and leave that step out of the instructions; "${HOST_PREFIX}*" still lets a run read tasks.`
  );
}

/**
 * Refuse an `allowedTools` list that names only tools a run can never call. An
 * update checks the list it is given, so a task saved before keeps changing.
 */
function checkAllowedTools(tool: string, allowedTools: unknown): void {
  if (!Array.isArray(allowedTools)) return;
  const unrunnable = unrunnableTools(allowedTools as string[]);
  if (unrunnable.length > 0) throw invalidInput(tool, unrunnableProblem(unrunnable));
}

/**
 * Refuse a once at or before the call's `now`: the host's clock has passed it, so it could
 * only be recorded missed. A later time is judged on the `due` that would list it, which
 * runs it within its grace (CONTRACT.md §6).
 */
function checkOnceAhead(caller: Caller, tool: string, schedule: Schedule | undefined): void {
  if (!schedule || !("at" in schedule)) return;
  if (Date.parse(schedule.at) > Date.parse(caller.now)) return;
  throw invalidInput(
    tool,
    `the one-time schedule's at (${schedule.at}) has already passed by the host's clock ` +
      `(${caller.now}). Give a later time, or use run to run it now.`,
  );
}

/** Refuse a definition the schema cannot judge: an unplaceable schedule, a schema that does not compile, an empty prompt with no skills. */
function checkDefinition(
  tool: string,
  task: Pick<TaskDef, "schedule" | "prompt" | "skills" | "inputSchema" | "outputSchema">,
): void {
  const problem =
    (task.schedule ? scheduleProblem(task.schedule) : null) ??
    (task.inputSchema ? schemaProblem(task.inputSchema, "inputSchema") : null) ??
    (task.outputSchema ? schemaProblem(task.outputSchema, "outputSchema") : null) ??
    (task.prompt === "" && !task.skills?.length
      ? "the prompt (body) may be empty only with skills"
      : null);
  if (problem) throw invalidInput(tool, problem);
}

/** Refuse a name another of the owner's saved tasks has (§4). */
function checkNameFree(tx: Tx, caller: Caller, name: string, exceptId?: string): void {
  const taken = savedTaskNamed(tx.ws.state, caller.ownerId, name, exceptId);
  if (taken) {
    throw publicError(
      "task_exists",
      `named "${name}" already exists (id: ${taken.id}). Change it with update, or give another name.`,
    );
  }
}

/**
 * The saved task's run grant fields as the grant marking reads them: `task.id`,
 * `task.revision`, `task.allowedTools`.
 */
function grantSubject(task: TaskDef): { id: string; revision: number; allowedTools: string[] } {
  return { id: task.id, revision: task.revision ?? 0, allowedTools: [...task.allowedTools] };
}

function requireTask(tx: Tx, caller: Caller, taskId: string): TaskDef {
  const task = findTask(tx.ws.state, caller.ownerId, taskId);
  if (!task) throw taskNotFound(taskId);
  return task;
}

function newTask(
  caller: Caller,
  fields: Partial<TaskDef> & Pick<TaskDef, "id" | "name" | "prompt" | "kind" | "allowedTools">,
): TaskDef {
  const now = caller.now;
  return {
    uid: newUid(),
    ownerId: caller.ownerId,
    enabled: true,
    createdAt: now,
    updatedAt: now,
    runCount: 0,
    consecutiveErrors: 0,
    usage: { window: "", input: 0, output: 0 },
    ...fields,
  };
}

// ── create / update / delete ─────────────────────────────────────────────

export function create(tx: Tx, caller: Caller, args: Input<"create">) {
  const manifest = args.manifest as Args;
  const fields = Object.fromEntries(
    DEFINITION_FIELDS.filter((f) => manifest[f] !== undefined).map((f) => [f, manifest[f]]),
  );
  const task = newTask(caller, {
    ...fields,
    id: newTaskId(),
    name: args.manifest.name,
    prompt: args.body,
    kind: "saved",
    allowedTools: args.manifest.allowedTools,
    enabled: manifest.enabled !== false,
    ...(manifest.schedule ? { schedule: manifest.schedule as Schedule } : {}),
  });
  checkAllowedTools("create", task.allowedTools);
  checkDefinition("create", task);
  checkOnceAhead(caller, "create", task.schedule);
  checkNameFree(tx, caller, task.name);
  const saved = Object.values(ownerTasks(tx.ws.state, caller.ownerId)).filter(
    (t) => t.kind === "saved",
  );
  if (saved.length >= MAX_SAVED_TASKS) {
    throw publicError(
      "quota_exceeded",
      `you have ${saved.length} saved tasks in this workspace, the most this server keeps for one owner; delete one first.`,
    );
  }
  putTask(tx.ws.state, task);
  // The call states its tools, so the host issues its grant next (§9): it waits for it.
  awaitGrant(tx.ws.state, task, tx.instance);
  tx.changed();
  return {
    task: taskRecord(task, caller.workspaceId, Date.parse(caller.now)),
    message: `Task "${task.name}" created (id: ${task.id}).`,
  };
}

/** Apply a manifest patch: `null` clears a field, an omitted one is kept. Whether anything was given. */
function applyPatch(task: TaskDef, manifest: Args): boolean {
  let changed = false;
  // biome-ignore lint/plugin/double-cast: a patch writes through a string-keyed view of the same task
  const record = task as unknown as Record<string, unknown>;
  for (const field of [...DEFINITION_FIELDS, "schedule"] as const) {
    if (!(field in manifest)) continue;
    if (manifest[field] === null) delete record[field];
    else record[field] = manifest[field];
    changed = true;
  }
  return changed;
}

export function update(tx: Tx, caller: Caller, args: Input<"update">) {
  const task = requireTask(tx, caller, args.taskId);
  const manifest = (args.manifest ?? {}) as Args;
  const before = { budget: JSON.stringify(task.tokenBudget), retired: task.onceDone !== undefined };
  checkAllowedTools("update", manifest.allowedTools);
  let updated = applyPatch(task, manifest);
  const rename = args.manifest?.name;
  if (rename !== undefined && rename !== task.name) {
    if (task.kind === "saved") checkNameFree(tx, caller, rename, task.id);
    task.name = rename;
    updated = true;
  }
  if (args.body !== undefined) {
    task.prompt = args.body;
    updated = true;
  }
  checkDefinition("update", task);
  if (manifest.schedule) checkOnceAhead(caller, "update", task.schedule);
  if ("schedule" in manifest) rescheduled(task, manifest, before.retired);
  if (manifest.enabled !== undefined) setEnabled(task, manifest.enabled === true);
  if (JSON.stringify(task.tokenBudget) !== before.budget)
    task.usage = { window: "", input: 0, output: 0 };
  task.updatedAt = caller.now;
  // Only a call that states its tools makes the host issue a grant (§9): the task then waits
  // for it. One that does not keeps the grant it has, which still covers its tools.
  if (manifest.allowedTools !== undefined) awaitGrant(tx.ws.state, task, tx.instance);
  tx.changed();
  return {
    task: taskRecord(task, caller.workspaceId, Date.parse(caller.now)),
    updated: updated || manifest.enabled !== undefined,
    message: `Task "${task.name}" updated.`,
  };
}

/** A new schedule (or none): placed in time on the next `due`; a new `at` re-arms a retired once. */
function rescheduled(task: TaskDef, manifest: Args, wasRetired: boolean): void {
  delete task.nextRunAt;
  delete task.onceDone;
  delete task.onceListed;
  if (wasRetired && task.schedule && "at" in task.schedule && manifest.enabled !== false) {
    task.enabled = true;
    clearDisableState(task);
  }
}

function setEnabled(task: TaskDef, enabled: boolean): void {
  if (enabled && task.onceDone) {
    throw conflict(
      `"${task.id}" ran its one time already; give it a new \`at\` to run it again, or use run.`,
    );
  }
  if (enabled && !task.enabled) clearDisableState(task);
  task.enabled = enabled;
}

export function remove(tx: Tx, caller: Caller, args: Input<"delete">) {
  const task = findTask(tx.ws.state, caller.ownerId, args.taskId);
  if (!task)
    return { deleted: false, id: args.taskId, message: `No task "${args.taskId}" to delete.` };
  const stopped = cancelOpenRuns(tx, task, caller.now);
  removeTask(tx.ws.state, task);
  tx.changed();
  return {
    deleted: true,
    id: task.id,
    message:
      `Task "${task.name}" deleted. Its run history stays.` +
      (stopped > 0 ? ` ${stopped} open run(s) cancelled.` : ""),
  };
}

/**
 * Cancel what a deleted task has open (§4): its running or paused batches, then each of its
 * other runs, a queued one ended at once and a begun one asked to stop. Answers how many.
 */
function cancelOpenRuns(tx: Tx, task: TaskDef, at: string): number {
  let stopped = 0;
  for (const found of Object.values(tx.ws.state.batches)) {
    if (found.taskUid !== task.uid) continue;
    if (found.state !== "running" && found.state !== "paused") continue;
    stopped += controlBatch(tx, found, "cancel", undefined, at).affected;
  }
  for (const open of Object.values(tx.ws.state.open)) {
    if (open.taskUid !== task.uid || open.batchId !== undefined) continue;
    if (open.status === "queued") {
      endQueuedCancelled(tx, open, "Cancelled: its task was deleted", at);
      stopped++;
    } else if (open.status === "running" && !open.cancelRequested && !open.interruptedAt) {
      open.cancelRequested = true;
      stopped++;
    }
  }
  return stopped;
}

/** End a run still queued as cancelled, settling its batch item. */
function endQueuedCancelled(tx: Tx, open: RunRecord, error: string, at: string): void {
  const ended: RunRecord = { ...open, status: "cancelled", error, completedAt: at };
  delete ended.events;
  tx.endRun(ended);
  const batch = ended.batchId ? tx.ws.state.batches[ended.batchId] : undefined;
  if (batch) batchRunCancelled(tx, batch, ended, at);
}

// ── list / status ────────────────────────────────────────────────────────

const LIST_DEFAULT = 100;

export function list(tx: Tx, caller: Caller, args: Input<"list">) {
  const kind = args.kind ?? "saved";
  const tasks = Object.values(ownerTasks(tx.ws.state, caller.ownerId))
    .filter(
      (t) =>
        (args.enabled === undefined || t.enabled === args.enabled) &&
        (kind === "all" || t.kind === kind),
    )
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const after = args.cursor === undefined ? undefined : listPosition(args.cursor);
  const rest = after === undefined ? tasks : tasks.filter((t) => t.id > after);
  const limit = args.limit ?? LIST_DEFAULT;
  const page = rest.slice(0, limit);
  const hasMore = rest.length > limit;
  const last = page[page.length - 1];
  return {
    tasks: page.map(taskSummary),
    nextCursor: hasMore && last ? Buffer.from(last.id, "utf-8").toString("base64url") : null,
    total: tasks.length,
    hasMore,
    ...(hasMore
      ? {
          truncated: `Showing ${page.length} of ${tasks.length}; pass nextCursor as cursor for the rest.`,
        }
      : {}),
  };
}

/** The task id a `list` cursor encodes; `invalid_input` for one this server did not give. */
function listPosition(cursor: string): string {
  const id = Buffer.from(cursor, "base64url").toString("utf-8");
  if (/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id) && Buffer.from(id).toString("base64url") === cursor) {
    return id;
  }
  throw invalidInput("list", "cursor is not one a list answer gave; omit it for the first page");
}

/** The `[startedAt, id]` a `runs` cursor encodes; `invalid_input` for one this server did not give. */
function runsPosition(cursor: string): [string, string] {
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf-8")) as unknown;
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === "string" &&
      typeof value[1] === "string"
    ) {
      return [value[0], value[1]];
    }
  } catch {
    // not a cursor this server minted
  }
  throw invalidInput("runs", "cursor is not one a runs answer gave; omit it for the first page");
}

/** The owner's runs, open and ended, of one task or all, newest first. */
function ownerRuns(tx: Tx, caller: Caller, taskId?: string): RunRecord[] {
  return [...Object.values(tx.ws.state.open), ...tx.ws.ended.values()]
    .filter((r) => r.ownerId === caller.ownerId && (taskId === undefined || r.taskId === taskId))
    .sort(newestFirst);
}

function startOf(run: RunRecord): string {
  return run.startedAt ?? run.completedAt ?? run.requestedAt ?? "";
}

function newestFirst(a: RunRecord, b: RunRecord): number {
  const at = startOf(b).localeCompare(startOf(a));
  return at !== 0 ? at : b.id.localeCompare(a.id);
}

export function status(tx: Tx, caller: Caller, args: Input<"status">) {
  const task = requireTask(tx, caller, args.taskId);
  const limit = args.limit ?? 5;
  const runs = ownerRuns(tx, caller, task.id)
    .filter((r) => r.taskUid === task.uid)
    .slice(0, limit);
  return {
    task: taskRecord(task, caller.workspaceId, Date.parse(caller.now)),
    recentRuns: runs.map((r) => runView(r)),
  };
}

// ── run / run_result / runs / cancel ─────────────────────────────────────

/** The fields of a one-off that make up its definition, for comparing two of them. */
function canonical(value: unknown): string {
  const normalize = (v: unknown): unknown => {
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map(normalize);
    const entries = Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined);
    return Object.fromEntries(
      entries.sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, normalize(x)]),
    );
  };
  return JSON.stringify(normalize(value)) ?? "null";
}

function definitionOf(task: Pick<TaskDef, "prompt"> & Partial<DefinitionFields>): string {
  return canonical({
    prompt: task.prompt,
    ...Object.fromEntries(
      DEFINITION_FIELDS.filter((f) => f !== "description").map((f) => [f, task[f]]),
    ),
  });
}

/**
 * The one-off an inline definition names: found by the id its idempotency key derives
 * (a repeat with another definition is `conflict`), else created.
 */
function ensureOneoff(
  tx: Tx,
  caller: Caller,
  tool: string,
  def: NonNullable<Input<"run">["definition"]>,
  seed: string | undefined,
): TaskDef {
  const { name, ...fields } = def.manifest as Args;
  const id = oneoffId(
    seed ? createHash("sha256").update(seed, "utf-8").digest("hex").slice(0, 20) : undefined,
  );
  const candidate = newTask(caller, {
    ...(fields as Partial<DefinitionFields>),
    id,
    name: (name as string | undefined) ?? id,
    prompt: (def.body as string | undefined) ?? "",
    kind: "oneoff",
    allowedTools: def.manifest.allowedTools,
  });
  checkAllowedTools(tool, candidate.allowedTools);
  checkDefinition(tool, candidate);
  const existing = findTask(tx.ws.state, caller.ownerId, id);
  if (!existing) {
    putTask(tx.ws.state, candidate);
    return candidate;
  }
  if (definitionOf(existing) !== definitionOf(candidate)) {
    throw conflict(
      "idempotencyKey reused with a different definition. Use a new key for a new definition.",
    );
  }
  return existing;
}

/** The task a `run` or `run_batch` names: `taskId` or an inline `definition`, exactly one. */
function targetOf(
  tx: Tx,
  caller: Caller,
  tool: string,
  args: Input<"run"> | Input<"run_batch">,
): TaskDef {
  const { taskId, definition } = args;
  if (taskId !== undefined && definition === undefined) return requireTask(tx, caller, taskId);
  if (taskId === undefined && definition !== undefined) {
    const seed = args.idempotencyKey === undefined ? undefined : `${tool}:${args.idempotencyKey}`;
    return ensureOneoff(tx, caller, tool, definition, seed);
  }
  throw invalidInput(
    tool,
    "give `taskId` (a task to run) or `definition` (a one-off), not both and not neither",
  );
}

export function run(tx: Tx, caller: Caller, args: Input<"run">) {
  const task = targetOf(tx, caller, "run", args);
  const problem = runInputProblem(task.inputSchema, args.input);
  if (problem) throw invalidInput("run", problem);
  // With an inline definition, the one-off it saved, which the host grants (§9): it moves to a
  // new revision and waits for that grant. A failure below writes nothing, this mark included.
  if (args.definition !== undefined) awaitGrant(tx.ws.state, task, tx.instance);
  const saved = args.definition !== undefined ? { task: grantSubject(task) } : {};
  const keyed =
    args.idempotencyKey === undefined
      ? undefined
      : keyName(caller.ownerId, "run", args.idempotencyKey);
  const existing = keyed ? tx.ws.state.keys[keyed] : undefined;
  if (existing?.runId && findRun(tx.ws, existing.runId, caller.ownerId)) {
    if (existing.taskId !== task.id)
      throw conflict("idempotencyKey already asked for a run of another task.");
    return { runId: existing.runId, taskId: task.id, ...saved, existing: true };
  }
  const active = activeRunOf(tx.ws.state, task.uid);
  if (active) {
    const where = active.status === "running" ? "running" : "queued";
    throw conflict(
      `"${task.id}" already has a run ${where} (${active.id}). Follow it with run_result, ` +
        "or cancel it to ask for a new one.",
    );
  }
  const record: RunRecord = {
    id: newRunId(),
    taskId: task.id,
    taskUid: task.uid,
    ownerId: caller.ownerId,
    trigger: "manual",
    status: "queued",
    requestedAt: caller.now,
    inputTokens: 0,
    outputTokens: 0,
    iterations: 0,
    toolCalls: 0,
    ...(args.idempotencyKey !== undefined ? { idempotencyKey: args.idempotencyKey } : {}),
  };
  if (args.input !== undefined) {
    record.hasInput = true;
    tx.putBlob(blobNames.input(record.id), { input: args.input });
  }
  tx.ws.state.open[record.id] = record;
  if (keyed) tx.ws.state.keys[keyed] = { runId: record.id, taskId: task.id };
  tx.changed();
  return { runId: record.id, taskId: task.id, ...saved };
}

export function runResult(tx: Tx, caller: Caller, args: Input<"run_result">) {
  const run = findRun(tx.ws, args.runId, caller.ownerId);
  if (!run) throw runNotFound(args.runId);
  const input = inputOfRun(tx, run);
  const view = runView(run, input);
  if (!isEnded(run)) {
    return {
      run: view,
      message: `Run "${run.id}" is ${view.execution}; call run_result again until it has ended, or stop it with cancel.`,
    };
  }
  const result = tx.readBlob<Record<string, unknown>>(blobNames.result(run.id));
  return { run: view, ...(result ? { result } : {}) };
}

function inputOfRun(tx: Tx, run: RunRecord): unknown {
  if (run.batchId !== undefined && run.batchIndex !== undefined) {
    return tx.readBlob<unknown[]>(blobNames.batch(run.batchId))?.[run.batchIndex];
  }
  return run.hasInput ? tx.readBlob<{ input: unknown }>(blobNames.input(run.id))?.input : undefined;
}

const RUNS_DEFAULT = 20;

function runsFilter(args: Input<"runs">): (r: RunRecord) => boolean {
  return (r) =>
    isEnded(r) &&
    (args.execution === undefined || executionOf(r) === args.execution) &&
    (args.verdict === undefined || r.assessment?.verdict === args.verdict) &&
    (args.since === undefined || Date.parse(startOf(r)) >= Date.parse(args.since)) &&
    !(args.excludeBatchRuns === true && r.batchId !== undefined);
}

export function runs(tx: Tx, caller: Caller, args: Input<"runs">) {
  const all = ownerRuns(tx, caller, args.taskId).filter(runsFilter(args));
  const after = args.cursor === undefined ? undefined : runsPosition(args.cursor);
  const rest = after
    ? all.filter((r) => startOf(r) < after[0] || (startOf(r) === after[0] && r.id < after[1]))
    : all;
  const limit = args.limit ?? RUNS_DEFAULT;
  const page = rest.slice(0, limit);
  const last = page[page.length - 1];
  return {
    runs: page.map((r) => runView(r)),
    nextCursor:
      rest.length > limit && last
        ? Buffer.from(JSON.stringify([startOf(last), last.id])).toString("base64url")
        : null,
    total: page.length,
  };
}

export function cancel(tx: Tx, caller: Caller, args: Input<"cancel">) {
  const run = findRun(tx.ws, args.runId, caller.ownerId);
  if (!run) throw runNotFound(args.runId);
  const answer = (cancelled: boolean, message: string) => ({
    cancelled,
    runId: run.id,
    taskId: run.taskId,
    message,
  });
  const open = own(tx.ws.state.open, run.id);
  if (!open || isEnded(open))
    return answer(false, `Run "${run.id}" has ended; there is nothing to cancel.`);
  if (open.status === "queued") {
    endQueuedCancelled(tx, open, "Cancelled while queued", caller.now);
    tx.changed();
    return answer(true, `Run "${run.id}" cancelled before it started.`);
  }
  open.cancelRequested = true;
  tx.changed();
  return answer(true, `Run "${run.id}" is being stopped; it ends cancelled.`);
}

// ── run_batch / batch / batches / batch_control ──────────────────────────

const MAX_BATCH_INPUT_BYTES = 16 * 1024 * 1024;
const BAD_ITEMS_NAMED = 5;
/** The batch's concurrency when the caller names none. */
export const DEFAULT_BATCH_CONCURRENCY = 2;

/** Refuse the batch when any item cannot be a run's input, naming the first few. */
function checkItems(task: TaskDef, items: unknown[]): void {
  const total = Buffer.byteLength(JSON.stringify(items) ?? "", "utf-8");
  if (total > MAX_BATCH_INPUT_BYTES) {
    throw invalidInput(
      "run_batch",
      `the items are ${total} bytes serialized; a batch's items may be at most ${MAX_BATCH_INPUT_BYTES} together`,
    );
  }
  const bad: string[] = [];
  items.forEach((input, index) => {
    const problem = runInputProblem(task.inputSchema, input);
    if (problem && bad.length < BAD_ITEMS_NAMED) bad.push(`item ${index}: ${problem}`);
  });
  if (bad.length > 0) throw invalidInput("run_batch", `nothing was created; ${bad.join("; ")}`);
}

/** Refuse a batch past the owner's open-batch limit: `quota_exceeded`, nothing written. */
function checkOpenBatches(tx: Tx, caller: Caller): void {
  const open = Object.values(tx.ws.state.batches).filter(
    (b) => b.ownerId === caller.ownerId && (b.state === "running" || b.state === "paused"),
  );
  if (open.length >= MAX_OPEN_BATCHES) {
    throw publicError(
      "quota_exceeded",
      `you have ${open.length} batches running or paused, the most this server holds open for one owner; let one finish or cancel it first.`,
    );
  }
}

/** A new running batch of `task` over the call's items, none started yet. */
function newBatch(caller: Caller, task: TaskDef, args: Input<"run_batch">): Batch {
  return {
    id: newBatchId(),
    taskId: task.id,
    taskUid: task.uid,
    ownerId: caller.ownerId,
    concurrency: args.concurrency ?? DEFAULT_BATCH_CONCURRENCY,
    state: "running",
    createdAt: caller.now,
    updatedAt: caller.now,
    items: args.items.map(() => ({ state: "pending" as const })),
    ...(args.definition?.manifest?.name ? { name: args.definition.manifest.name } : {}),
    ...(args.budgetUsd !== undefined ? { budgetUsd: args.budgetUsd } : {}),
    ...(args.stopWhen ? { stopWhen: args.stopWhen } : {}),
    ...(args.idempotencyKey !== undefined ? { idempotencyKey: args.idempotencyKey } : {}),
  };
}

export function runBatch(tx: Tx, caller: Caller, args: Input<"run_batch">) {
  const task = targetOf(tx, caller, "run_batch", args);
  // With an inline definition, the one-off it saved, which the host grants (§9): it moves to a
  // new revision and waits for that grant. A failure below writes nothing, this mark included.
  if (args.definition !== undefined) awaitGrant(tx.ws.state, task, tx.instance);
  const saved = args.definition !== undefined ? { task: grantSubject(task) } : {};
  const keyed =
    args.idempotencyKey === undefined
      ? undefined
      : keyName(caller.ownerId, "run_batch", args.idempotencyKey);
  const existing = keyed ? tx.ws.state.keys[keyed] : undefined;
  const found = existing?.batchId
    ? findBatch(tx.ws.state, caller.ownerId, existing.batchId)
    : undefined;
  if (found) {
    if (found.taskUid !== task.uid || found.items.length !== args.items.length) {
      throw conflict(`idempotencyKey already made batch "${found.id}" of another task or size.`);
    }
    return {
      batch: batchView(found),
      ...saved,
      existing: true,
      message: `An earlier call with this key made batch "${found.id}".`,
    };
  }
  checkOpenBatches(tx, caller);
  checkItems(task, args.items);
  if (args.stopWhen && !task.outputSchema) {
    throw invalidInput(
      "run_batch",
      "stopWhen needs runs that are assessed, but the task has no outputSchema",
    );
  }
  const now = caller.now;
  const batch = newBatch(caller, task, args);
  tx.putBlob(blobNames.batch(batch.id), args.items);
  tx.ws.state.batches[batch.id] = batch;
  if (keyed) tx.ws.state.keys[keyed] = { batchId: batch.id, taskId: task.id };
  pumpBatch(tx, batch, now);
  tx.changed();
  return {
    batch: batchView(batch),
    ...saved,
    existing: false,
    message: `Batch "${batch.id}" started: ${batch.items.length} item(s), at most ${batch.concurrency} at once.`,
  };
}

function requireBatch(tx: Tx, caller: Caller, batchId: string): Batch {
  const batch = findBatch(tx.ws.state, caller.ownerId, batchId);
  if (!batch) throw batchNotFound(batchId);
  return batch;
}

export function batch(tx: Tx, caller: Caller, args: Input<"batch">) {
  const found = requireBatch(tx, caller, args.batchId);
  const wantResults =
    args.results === true ||
    args.filter !== undefined ||
    args.cursor !== undefined ||
    args.limit !== undefined ||
    args.output !== undefined;
  if (!wantResults) return { batch: batchView(found) };
  const inputs = tx.readBlob<unknown[]>(blobNames.batch(found.id)) ?? [];
  const page = resultsPage(
    found,
    inputs,
    {
      filter: args.filter,
      start: args.cursor ?? 0,
      limit: args.limit ?? 50,
      full: args.output === "full",
    },
    (runId) => tx.readBlob<{ structured?: unknown }>(blobNames.result(runId))?.structured,
  );
  return {
    batch: batchView(found),
    results: page.results,
    ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
  };
}

export function batches(tx: Tx, caller: Caller, args: Input<"batches">) {
  const found = Object.values(tx.ws.state.batches)
    .filter(
      (b) =>
        b.ownerId === caller.ownerId &&
        (args.taskId === undefined || b.taskId === args.taskId) &&
        (args.state === undefined || b.state === args.state),
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
    .slice(0, args.limit ?? 20);
  return { batches: found.map(batchView) };
}

export function batchControl(tx: Tx, caller: Caller, args: Input<"batch_control">) {
  const found = requireBatch(tx, caller, args.batchId);
  const result = controlBatch(tx, found, args.action, args.budgetUsd, caller.now);
  return { batch: batchView(found), affected: result.affected, message: result.message };
}

/**
 * `store_grant` (§9): keep the run grant the host issued for the caller's task, verbatim,
 * replacing the one stored before. A task of another owner reads as absent.
 */
export function storeGrant(
  tx: Tx,
  caller: Caller,
  args: { subject: string; revision: number; grant: string },
): { stored: true } {
  const task = findTask(tx.ws.state, caller.ownerId, args.subject);
  if (!task) throw privateError("task_not_found", `no task "${args.subject}" of this owner`);
  if (args.revision !== (task.revision ?? 0)) {
    throw privateError(
      "grant_stale",
      `revision ${args.revision} is not the task's current revision ${task.revision ?? 0}: a later save superseded it`,
    );
  }
  // The definition's work, held while it waited, is the host's to claim now.
  if (grantStored(task, args.grant, args.revision)) tx.changed();
  return { stored: true };
}

export { MAX_RUN_INPUT_BYTES };
