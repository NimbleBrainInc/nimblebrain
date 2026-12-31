/**
 * A run's record and what is derived from it: how an outcome the host
 * reported becomes the stored record (status, error, unrecovered tool
 * failures, the output-schema assessment), the execution every run surface
 * shows (derived, never stored), the run as public outputs carry it,
 * and the notices about runs (CONTRACT.md §4, §8, §11).
 */

import { checkAgainstSchema, parseJsonDeliverable } from "./json-schema.ts";
import type {
  Assessment,
  LastRunOutcome,
  Notice,
  RunRecord,
  RunStatus,
  TaskDef,
  ToolFailure,
} from "./model.ts";
import { sumToolUsage, type ToolUsageRow } from "./tool-usage.ts";
import { runUri, taskUri } from "./uris.ts";

/** How much of the deliverable a run list carries. */
export const RESULT_PREVIEW_CHARS = 500;

/** The host's report of how a run ended (`run_outcome`), as the schema checked it. */
export interface Outcome {
  startedAt: string;
  endedAt: string;
  output: string;
  stopReason: string;
  wrapUpLimit?: string;
  error?: { code: string; transient: boolean; message?: string };
  usage: { inputTokens: number; outputTokens: number; iterations?: number };
  costUsd: number;
  unpricedCalls?: number;
  spendAccountId?: string;
  spendStop?: string;
  limits?: Record<string, number>;
  toolCalls: Array<{ name: string; ok: boolean; errorReason?: string; ms: number }>;
  filesWritten: Array<{ uri: string; name?: string }>;
  skillsDelivered?: Array<{ name: string; loadedBy: string; status?: string }>;
  toolUsage?: ToolUsageRow[];
}

/** A run's whole result, as `run_result` returns it. */
export interface RunResult {
  completedAt: string;
  output: string;
  structured?: unknown;
  error?: string;
  activityLog: Array<{ name: string; ok: boolean; errorReason?: string; ms: number }>;
  outputFiles: Array<{ uri: string; name?: string }>;
  usage: { inputTokens: number; outputTokens: number; iterations: number };
  stopReason?: string;
  skillsDelivered?: Array<{ name: string; loadedBy: string; status?: string }>;
}

/** Stops at a limit, which keep whatever the run produced. */
const LIMIT_STOPS = new Set(["max_iterations", "max_input_tokens", "spend_limit", "length"]);

/** `not_started` codes that mean the run never had its turn, not that it failed. */
const NOT_STARTED_SKIPS = new Set([
  "exclusive_busy",
  "spend_limit",
  "consent_missing",
  "membership_revoked",
]);

/** How a run ended: queued, running, skipped, completed, incomplete, failed or cancelled. */
export function executionOf(
  run: Pick<RunRecord, "status" | "stopReason" | "hasOutput" | "interruptedAt">,
): string {
  if (run.interruptedAt) return "failed";
  switch (run.status) {
    case "queued":
    case "running":
    case "skipped":
    case "cancelled":
      return run.status;
    case "success":
    case "degraded":
      return "completed";
    case "timeout":
      return run.hasOutput ? "incomplete" : "failed";
    default:
      return LIMIT_STOPS.has(run.stopReason ?? "") && run.hasOutput ? "incomplete" : "failed";
  }
}

/**
 * How a run ended, in the fields a reader words it from: its execution, its verdict, and
 * whether it completed with work it may have left undone. No words: those are a screen's.
 */
export function outcomeOf(run: RunRecord): LastRunOutcome {
  const out: LastRunOutcome = { execution: executionOf(run) };
  if (run.assessment?.verdict) out.verdict = run.assessment.verdict;
  if (run.status === "degraded") out.degraded = true;
  if (run.unrecoveredToolFailures?.length) {
    out.unrecoveredToolFailures = [...run.unrecoveredToolFailures];
  }
  return out;
}

/** Whether the run left a deliverable: it completed, or stopped at a limit with one. */
export function isAssessable(run: RunRecord): boolean {
  const execution = executionOf(run);
  return execution === "completed" || execution === "incomplete";
}

/** Whether the run has ended (or reads as ended: interrupted, provisionally). */
export function isEnded(run: RunRecord): boolean {
  const execution = executionOf(run);
  return execution !== "queued" && execution !== "running";
}

/** A run as every public surface returns it. `input` only where asked. */
export function runView(run: RunRecord, input?: unknown): Record<string, unknown> {
  const execution = executionOf(run);
  const completedAt = run.interruptedAt ?? run.completedAt;
  const startedAt = run.startedAt ?? (execution !== "queued" ? completedAt : undefined);
  const view: Record<string, unknown> = {
    id: run.id,
    taskId: run.taskId,
    execution,
    trigger: run.trigger,
    inputTokens: run.inputTokens,
    outputTokens: run.outputTokens,
    iterations: run.iterations,
    toolCalls: run.toolCalls,
  };
  const optional: Record<string, unknown> = {
    startedAt,
    completedAt: execution === "queued" || execution === "running" ? undefined : completedAt,
    error: run.error,
    transient: run.transient,
    resultPreview: run.resultPreview,
    assessment: run.assessment,
    degraded: run.status === "degraded" ? true : undefined,
    unrecoveredToolFailures: run.unrecoveredToolFailures,
    toolFailures: run.toolFailures,
    costUsd: run.costUsd,
    unpricedCalls: run.unpricedCalls,
    toolUsage: run.toolUsage,
    spendAccountId: run.spendAccountId,
    input,
    idempotencyKey: run.idempotencyKey,
    batchId: run.batchId,
    batchIndex: run.batchIndex,
  };
  for (const [k, v] of Object.entries(optional)) if (v !== undefined) view[k] = v;
  return view;
}

// ── Outcome → record ─────────────────────────────────────────────────────

/** The status and error an outcome reads as, before what its tool calls say. */
function baseStatus(
  outcome: Outcome,
  askedDurationMs: number | undefined,
): { status: RunStatus; error?: string; transient?: boolean } {
  const err = outcome.error;
  const message = err ? `${err.code}${err.message ? `: ${err.message}` : ""}` : undefined;
  switch (outcome.stopReason) {
    case "complete":
      return { status: "success" };
    case "cancelled":
      return { status: "cancelled", error: message ?? "Cancelled" };
    case "timeout":
      return {
        status: "timeout",
        error: message ?? timeoutMessage(outcome, askedDurationMs),
        transient: false,
      };
    case "not_started":
      return {
        status: NOT_STARTED_SKIPS.has(err?.code ?? "") ? "skipped" : "failure",
        error: message,
        transient: err?.transient,
      };
    case "spend_limit":
      return spendStatus(outcome, message);
    default:
      return {
        status: "failure",
        error: message ?? `Stopped: ${outcome.stopReason}`,
        transient: err?.transient,
      };
  }
}

/**
 * What a run stopped at its time limit says: the limit it ran under, and the
 * one its task asked for when the host lowered it, so a reader can tell a task
 * that needs a longer limit from a host that allows no more.
 */
function timeoutMessage(outcome: Outcome, askedDurationMs: number | undefined): string {
  const ranUnder = outcome.limits?.maxRunDurationMs;
  if (ranUnder === undefined) return "The run used its whole time allowance";
  const used = `The run used its whole time allowance of ${durationText(ranUnder)}`;
  return askedDurationMs !== undefined && askedDurationMs > ranUnder
    ? `${used}. The task asks for ${durationText(askedDurationMs)}, and this installation allows ${durationText(ranUnder)}`
    : used;
}

/**
 * A duration in the largest unit that states it exactly (minutes, seconds, then
 * milliseconds), so two limits that differ never read the same.
 */
function durationText(ms: number): string {
  const [count, unit] =
    ms % 60_000 === 0
      ? [ms / 60_000, "minute"]
      : ms % 1000 === 0
        ? [ms / 1000, "second"]
        : [ms, "millisecond"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** A spend stop before the first model call never ran; one after it stopped at a limit. */
function spendStatus(outcome: Outcome, message: string | undefined) {
  const madeCall = outcome.usage.inputTokens > 0 || outcome.usage.outputTokens > 0;
  const error =
    message ??
    `Stopped by spend account ${outcome.spendAccountId ?? "(unnamed)"} (${outcome.spendStop ?? "exhausted"})`;
  return { status: (madeCall ? "failure" : "skipped") as RunStatus, error, transient: false };
}

/**
 * Tools whose failed calls no later call made good. A call refused for its
 * arguments (`bad_input`) ran nothing, so the next call to that tool is its retry.
 */
export function unresolvedFailures(calls: Outcome["toolCalls"]): string[] {
  const out = new Set<string>();
  calls.forEach((call, i) => {
    if (call.ok) return;
    const later = calls.slice(i + 1).filter((c) => c.name === call.name);
    const resolved =
      call.errorReason === "bad_input"
        ? later.find((c) => c.errorReason !== "bad_input")?.ok === true
        : later.some((c) => c.ok);
    if (!resolved) out.add(call.name);
  });
  return [...out];
}

/** A tool that failed for good, with the reason the host gave for its last failed call. */
function failureOf(calls: Outcome["toolCalls"], name: string): ToolFailure {
  const last = calls.findLast((c) => c.name === name && !c.ok);
  return last?.errorReason ? { name, errorReason: last.errorReason } : { name };
}

/** The fewest calls to one tool, all failed, that say the tool never worked. */
const ABANDONED_MIN_CALLS = 3;

/**
 * What the tool calls say about a run the model called complete: a call that
 * could not be reached, or a tool every call of which failed, is a failure; an
 * unresolved failure, or a limit that told the run to wrap up, leaves it
 * degraded. Null when they agree with `complete`.
 */
function completeVerdict(outcome: Outcome): { status: RunStatus; error: string } | null {
  const calls = outcome.toolCalls;
  const unreachable = [
    ...new Set(calls.filter((c) => c.errorReason === "unavailable").map((c) => c.name)),
  ];
  if (unreachable.length > 0) {
    return {
      status: "failure",
      error: `A tool could not be reached during the run: ${unreachable.join(", ")}`,
    };
  }
  const abandoned = abandonedTools(calls);
  if (abandoned.length > 0) {
    return {
      status: "failure",
      error: `Every call to ${abandoned.join(", ")} failed, so that work did not happen`,
    };
  }
  const unresolved = unresolvedFailures(calls);
  if (unresolved.length > 0) {
    return {
      status: "degraded",
      error: `Tool calls failed and were not retried to success: ${unresolved.join(", ")}`,
    };
  }
  if (outcome.wrapUpLimit) {
    return {
      status: "degraded",
      error: `Told to wrap up at its ${outcome.wrapUpLimit} limit; part of its work may be undone`,
    };
  }
  return null;
}

function abandonedTools(calls: Outcome["toolCalls"]): string[] {
  const total = new Map<string, number>();
  const failed = new Map<string, number>();
  for (const c of calls) {
    total.set(c.name, (total.get(c.name) ?? 0) + 1);
    if (!c.ok) failed.set(c.name, (failed.get(c.name) ?? 0) + 1);
  }
  return [...total]
    .filter(([n, t]) => t >= ABANDONED_MIN_CALLS && failed.get(n) === t)
    .map(([n]) => n);
}

/** The schema check of a deliverable, and its parsed value when it parsed. */
function assess(
  outputSchema: Record<string, unknown> | undefined,
  output: string,
  at: string,
): { assessment: Assessment; structured?: unknown } {
  if (!outputSchema) {
    return {
      assessment: {
        verdict: "not_assessed",
        reason: { code: "nothing_to_check", message: "The task has no output schema." },
        assessedAt: at,
      },
    };
  }
  const parsed = parseJsonDeliverable(output);
  if (!parsed) {
    const errors = ["(root): the deliverable is not JSON"];
    return { assessment: schemaFail(errors, at) };
  }
  const check = checkAgainstSchema(outputSchema, parsed.value);
  return check.valid
    ? {
        assessment: { verdict: "pass", schema: { valid: true }, assessedAt: at },
        structured: parsed.value,
      }
    : { assessment: schemaFail(check.errors, at), structured: parsed.value };
}

function schemaFail(errors: string[], at: string): Assessment {
  return {
    verdict: "fail",
    reason: {
      code: "schema_invalid",
      message: "The deliverable does not match the output schema.",
    },
    schema: { valid: false, errors },
    assessedAt: at,
  };
}

/**
 * When the run started: the outcome's `startedAt`, except for an interrupted run the host
 * closes after its claim was lost. That host saw nothing of the run, so it reports an
 * instant of its own; the run's start is the `now` its `begin_run` recorded.
 */
function startOf(run: RunRecord, outcome: Outcome): string {
  return outcome.error?.code === "interrupted" && run.startedAt ? run.startedAt : outcome.startedAt;
}

/**
 * The ended record of `run` from the host's outcome, and its result. `outputSchema` and
 * `askedDurationMs` (its `limits.maxRunDurationMs`) are the ones its work spec carried.
 */
export function recordOutcome(
  run: RunRecord,
  outcome: Outcome,
  outputSchema: Record<string, unknown> | undefined,
  askedDurationMs?: number,
): { record: RunRecord; result: RunResult } {
  let { status, error, transient } = baseStatus(outcome, askedDurationMs);
  if (status === "success") {
    const verdict = completeVerdict(outcome);
    if (verdict) ({ status, error } = verdict);
  }
  const unrecovered = unresolvedFailures(outcome.toolCalls);
  const record: RunRecord = {
    ...run,
    status,
    startedAt: startOf(run, outcome),
    completedAt: outcome.endedAt,
    stopReason: outcome.stopReason,
    inputTokens: outcome.usage.inputTokens,
    outputTokens: outcome.usage.outputTokens,
    iterations: outcome.usage.iterations ?? 0,
    toolCalls: outcome.toolCalls.length,
    costUsd: outcome.costUsd,
  };
  for (const field of [
    "interruptedAt",
    "cancelRequested",
    "error",
    "outcomeError",
    "transient",
    "resultPreview",
    "hasOutput",
    "assessment",
    "unrecoveredToolFailures",
    "toolFailures",
    "events",
    "spendAccountId",
    "spendStop",
    "unpricedCalls",
    "toolUsage",
  ] as const) {
    delete record[field];
  }
  if (error !== undefined) record.error = error;
  if (outcome.error) {
    record.outcomeError = { code: outcome.error.code, transient: outcome.error.transient };
  }
  if (transient !== undefined) record.transient = transient;
  if (outcome.output) {
    record.hasOutput = true;
    record.resultPreview = outcome.output.slice(0, RESULT_PREVIEW_CHARS);
  }
  if (unrecovered.length > 0) {
    record.unrecoveredToolFailures = unrecovered;
    record.toolFailures = unrecovered.map((name) => failureOf(outcome.toolCalls, name));
  }
  if (outcome.spendAccountId) record.spendAccountId = outcome.spendAccountId;
  if (outcome.spendStop) record.spendStop = outcome.spendStop;
  if (outcome.unpricedCalls) record.unpricedCalls = outcome.unpricedCalls;
  const toolUsage = sumToolUsage(outcome.toolUsage);
  if (toolUsage) record.toolUsage = toolUsage;
  let structured: unknown;
  if (isAssessable(record)) {
    const assessed = assess(outputSchema, outcome.output, outcome.endedAt);
    record.assessment = assessed.assessment;
    structured = assessed.structured;
  }
  return { record, result: resultOf(record, outcome, structured) };
}

function resultOf(record: RunRecord, outcome: Outcome, structured: unknown): RunResult {
  const result: RunResult = {
    completedAt: outcome.endedAt,
    output: outcome.output,
    activityLog: outcome.toolCalls.map((c) => ({ ...c })),
    outputFiles: outcome.filesWritten.map((f) => ({ ...f })),
    usage: {
      inputTokens: record.inputTokens,
      outputTokens: record.outputTokens,
      iterations: record.iterations,
    },
    stopReason: outcome.stopReason,
  };
  if (structured !== undefined) result.structured = structured;
  if (record.error) result.error = record.error;
  if (outcome.skillsDelivered) result.skillsDelivered = outcome.skillsDelivered;
  return result;
}

/** The result of a run that ended without an outcome (skipped, cancelled while queued). */
export function resultOfRecord(run: RunRecord): RunResult {
  return {
    completedAt: run.completedAt ?? run.startedAt ?? "",
    output: "",
    activityLog: [],
    outputFiles: [],
    usage: {
      inputTokens: run.inputTokens,
      outputTokens: run.outputTokens,
      iterations: run.iterations,
    },
    ...(run.error ? { error: run.error } : {}),
  };
}

/** A run that ended without starting: skipped or cancelled, at `at`. */
export function endedUnstarted(
  run: RunRecord,
  status: "skipped" | "cancelled",
  reason: string,
  at: string,
): RunRecord {
  const record: RunRecord = { ...run, status, error: reason, completedAt: at };
  delete record.cancelRequested;
  delete record.events;
  return record;
}

// ── Notices ──────────────────────────────────────────────────────────────
//
// The inbox is the workspace's and a task is its owner's, so a notice says what happened,
// never the task's name, prompt, input, output or error text. Its words are for a person and
// carry no id: `resource` is what it is about and `ownerId` whose, which the host shows as a
// link and a name (CONTRACT.md §11).

export function runFailedNotice(run: RunRecord): Notice {
  return {
    id: `run-failed:${run.id}`,
    title: "A scheduled task didn't work",
    body: "The run stopped before it had a result. The person who set it up can open the run to see why.",
    level: "attention",
    resource: runUri(run.id),
    ownerId: run.ownerId,
  };
}

export function poorResultNotice(run: RunRecord): Notice {
  return {
    id: `poor-result:${run.id}`,
    title: "A scheduled task's result needs a look",
    body: "The run finished, but its result is not in the format the task asks for. The person who set it up can open the run to check it.",
    level: "attention",
    resource: runUri(run.id),
    ownerId: run.ownerId,
  };
}

/** Why a task was turned off. */
export type DisableCause = "failures" | "budget" | "consent" | "fire_ceiling";

/**
 * Each names nothing of the task, and is true of one that runs only when asked, which has no
 * switch and can still be started: "start it again" covers both.
 */
const DISABLE_BODIES: Record<DisableCause, string> = {
  failures:
    "It failed too many times in a row. The person who set it up can open it to see what went wrong and start it again.",
  budget:
    "It used up its token budget. The person who set it up can open it to raise the budget and start it again.",
  consent:
    "It no longer has permission to run: its tools need approving again, or the person who set it up has left the workspace. The person who set it up can open it to approve its tools and start it again. If they have left, they must be added back to the workspace first.",
  fire_ceiling:
    "Notifications started it more often than its hourly limit allows, which usually means it is setting itself off. The person who set it up can fix that and turn it back on.",
};

/** A task turned itself off. It opens the task, which is where it is turned back on. */
export function disabledNotice(
  id: string,
  task: Pick<TaskDef, "id" | "ownerId">,
  cause: DisableCause,
): Notice {
  return {
    id: `task-disabled:${id}`,
    title: "A scheduled task was turned off",
    body: DISABLE_BODIES[cause],
    level: "attention",
    resource: taskUri(task.id),
    ownerId: task.ownerId,
  };
}
