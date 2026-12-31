/**
 * The run worker: how the kernel runs the work the tasks contract
 * (`ai.nimblebrain.tasks`, `contracts/tasks/CONTRACT.md` §5) says is owed.
 *
 * The bound implementation decides what runs and when it is due; the kernel
 * owns the clock, the work queue and the door. It serves each workspace from
 * the moment it exists (those listed at start, each one created later at its
 * creation, a restored one at its restore) until it is deleted. Its timing is
 * two scheduler jobs (`src/scheduling/`): `tasks.due`, keyed by the workspaces
 * it serves, and `work.claim`. For every workspace it serves:
 *
 * 1. **Due.** The job `tasks.due` calls private `due` for the workspace one
 *    horizon before the answer's `nextAt`, at a 10-minute backstop, and at
 *    once on the change hint (`tasks://due/<workspaceId>`,
 *    watched per workspace as `host`), on a serve and on the bound server's
 *    reconnect, with an `until` past the next call; the implementation judges
 *    it at the `now` the transport stamps on the call's host context. Each
 *    occurrence is enqueued on the work queue under its key, scoped to the
 *    workspace, not before its `notBefore`; each run in `cancel` this process
 *    holds is stopped.
 * 2. **Claim.** The job `work.claim` claims, woken by an enqueue, by a run
 *    slot freed, and at each `notBefore` or retry time it knows of. A claim is
 *    taken only while a run slot is free, and the slot is taken in the turn the
 *    claim returns. `begin_run` is called with the claim's
 *    fencing token. A skip settles the item (an `interrupted` earlier run is
 *    ended with the host's own `end_run`, usage from metering).
 * 3. **Run.** The run consent recorded in this workspace for the answer's
 *    `ownerId` and `taskId` must exist (§9); the run acts as that owner, if they
 *    are a member now, and reaches only tools that match both the consent's
 *    globs and the work's `allowedTools`. At most one run per
 *    `exclusiveKey` per workspace is in flight: an in-process set, which is the
 *    whole of it because the filesystem queue serves one process
 *    (`multiProcess: false`); a queue for several processes brings the Leases
 *    provider with it. The work goes through the door (`executeTask`), which
 *    contains its input and notes, renders its output-schema instruction,
 *    lowers its limits to the operator's ceilings and enforces its spend
 *    accounts beside the host's own.
 * 4. **End.** `end_run` carries the closed outcome; its notices go to the
 *    workspace's inbox. The run's spend accounts stay open (an anchor that never
 *    spends) until that `end_run` is acknowledged, so the implementation's next
 *    balance includes the run's cost. A claim that is lost stops the run.
 * 5. **Deliver.** A run that ended `complete` whose work names `deliver` has
 *    each target enqueued, rendered, once its end is acknowledged; each is
 *    claimed beside the runs (no run slot), held to the run consent and the
 *    work's `allowedTools`, called through the unattended dispatch door as the
 *    owner, retried by the queue, and its outcome reported with
 *    `record_delivery` (`task-delivery.ts`).
 *
 * Generic parts (claiming only with a free slot, leases, the lost claim, the
 * anchor) know nothing of tasks; the contract appears only in the private
 * calls and the outcome mapping. The kernel never names the plugin.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ValidateFunction } from "ajv/dist/2020";
import { recordTaskRun, type TaskRunStatus } from "../api/metrics.ts";
import type { EffectiveRunLimits } from "../config/runs.ts";
import { AgentConnectionLostError } from "../execution/acp/connection-lost.ts";
import { AgentRuntimeError } from "../execution/agent-runtime-error.ts";
import type { UserIdentity } from "../identity/provider.ts";
import { ModelCallError } from "../model/model-call-error.ts";
import { log } from "../observability/log.ts";
import type {
  UnattendedDispatchOptions,
  UnattendedDispatchResult,
} from "../orchestrator/unattended-dispatch.ts";
import { AnswerInvalidError, contractSchemas } from "../plugins/contract-answers.ts";
import { CONTRACTS_DIR } from "../plugins/contracts.ts";
import type { RunConsent } from "../providers/consent/types.ts";
import {
  type Claim,
  LeaseLostError,
  MAX_WORK_PAYLOAD_BYTES,
  type WorkQueue,
} from "../providers/queue/types.ts";
import type { JobHandle, JobResult, Scheduler } from "../scheduling/types.ts";
import type { MeteredRun } from "../usage/aggregate.ts";
import type { RunToolUsage } from "../usage/types.ts";
import { deliveryRetryDelayMs, MAX_DELIVERY_ATTEMPTS } from "../util/delivery-attempts.ts";
import type { AdmissionLease, RunAdmission } from "./admission.ts";
import {
  BudgetNeedsGatewayError,
  BudgetNeedsGrantsError,
  DeclaredSkillsUnavailableError,
  DeclaredToolsUnavailableError,
  ModelNotAllowedError,
  RunDeadlineExceededError,
  RunLabelsInvalidError,
  WorkspaceMembershipRevokedError,
} from "./errors.ts";
import type { SpendBalances, SpendHold } from "./spend.ts";
import {
  type AttemptSettlement,
  DELIVERY_ITEM_KIND,
  type DeliverTarget,
  type DeliveryItem,
  deliveryItemOf,
  renderDelivery,
  settleAttempt,
} from "./task-delivery.ts";
import type { TaskRequest, TaskResult } from "./types.ts";

/** The tasks contract's permanent name: what the kernel asks its plugins' bindings for. */
export const TASKS_CONTRACT = "ai.nimblebrain.tasks";

/** The work queue item kind of an occurrence: its payload is `{ workspaceId, ref }`. */
export const RUN_ITEM_KIND = "tasks.run";

/**
 * The backstop of `tasks.due`: the longest a workspace goes without a `due`
 * call. Between calls the job sleeps until the answer's `nextAt`, less the
 * horizon, and the change hint wakes it for any write that owes work sooner.
 */
export const DUE_BACKSTOP_MS = 10 * 60_000;
/** The fraction the backstop varies by, so workspaces served together spread out. */
export const DUE_JITTER = 0.1;
/**
 * How long one `due` listing may take before its run counts as an overrun, and the
 * deadline of each `due` call in it: the job's signal reaches the call too.
 */
export const DUE_DEADLINE_MS = 60_000;
/**
 * How far past `now` a `due` lists. Longer than the longest backstop and a
 * listing's deadline together, so the next call always comes before `until`
 * (§5.1). That sum is the whole wait only because no workspace waits on
 * another: `tasks.due` has no concurrency cap.
 */
export const DUE_HORIZON_MS = 15 * 60_000;
/** When a `due` call fails (the server restarting), how soon it is asked again. */
export const DUE_RETRY_MS = 30_000;
/** A claim's lease, extended while its run is in flight. */
const LEASE_MS = 60_000;
const EXTEND_MS = 20_000;
/** The backstop of `work.claim`: how often it looks for an item nothing in this process announced. */
export const CLAIM_INTERVAL_MS = 5_000;
/**
 * How long one claim pass may take before its run counts as an overrun, and the
 * deadline of each `begin_run` and `end_run` call.
 */
const CLAIM_DEADLINE_MS = 60_000;
/** Waits between attempts to report a run's end before the claim is let go. */
const END_RUN_RETRY_MS = [1_000, 5_000, 15_000];
/** How long an item whose run's end is not acknowledged waits before it is claimed again. */
const END_PENDING_RETRY_MS = 1_000;
/** How long a `begin_run` that failed waits before its item is claimed again. */
const BEGIN_RETRY_MS = 30_000;
/** The most deliveries this process calls at once. Each is one tool call, bounded by the door's timeout. */
const MAX_DELIVERIES_IN_FLIGHT = 4;
/** How long a delivery's claim holds; it is extended while the call is in flight. */
const DELIVERY_LEASE_MS = 90_000;
/** How long shutdown waits for stopped runs to report their end. */
const SHUTDOWN_GRACE_MS = 10_000;
/** How far back the ledger is read for an interrupted run's usage. */
const METER_WINDOW_MS = 31 * 24 * 60 * 60 * 1000;

const OUTCOME_MESSAGE_MAX = 2_000;
const MAX_TOOL_CALLS = 1_000;
const MAX_FILES = 100;

/** The change hint's URI for a workspace (CONTRACT.md §5.1). */
export function dueHintUri(workspaceId: string): string {
  return `tasks://due/${workspaceId}`;
}

/** A notice an implementation answers (CONTRACT.md §11). */
export interface RunNotice {
  id: string;
  title: string;
  body: string;
  level: "info" | "attention" | "urgent";
  /** What it is about, as a URI the implementation's screen opens. */
  resource?: string;
  /** Whose task it is about. */
  ownerId?: string;
}

/** The outcome `end_run` carries (`run_outcome`). */
export interface RunOutcome {
  startedAt: string;
  endedAt: string;
  output: string;
  stopReason: string;
  error?: { code: string; transient: boolean; message?: string };
  usage: { inputTokens: number; outputTokens: number; iterations?: number };
  costUsd: number;
  toolCalls: Array<{ name: string; ok: boolean; errorReason?: string; ms: number }>;
  filesWritten: Array<{ uri: string; name?: string }>;
  wrapUpLimit?: string;
  unpricedCalls?: number;
  spendAccountId?: string;
  spendStop?: "exhausted" | "reserved";
  limits?: { maxIterations?: number; maxInputTokens?: number; maxRunDurationMs?: number };
  skillsDelivered?: Array<{ name: string; loadedBy: string; status?: string }>;
  /** What its tool calls reported using, summed per server, meter, unit and currency. */
  toolUsage?: RunToolUsage[];
}

/** A run as `end_run` answers it recorded (`end_run_output`'s `recorded`). */
export interface RecordedRun {
  taskId: string;
  trigger: "scheduled" | "manual" | "event";
  execution: "skipped" | "completed" | "incomplete" | "failed" | "cancelled";
  degraded?: boolean;
  /** The stop reason and error of the outcome that stands, which may not be the one this host sent. */
  stopReason: string;
  error?: { code: string; transient: boolean };
}

/**
 * How many counted runs the worker remembers, the oldest dropped first. A run's ends reach the
 * implementation within one run's duration and an end's retries of each other, and far fewer
 * runs than this end in that time.
 */
export const COUNTED_RUNS_MAX = 10_000;

/**
 * The last `max` keys added, for telling a first from a repeat: `add` answers whether the key
 * is new, and drops the oldest key past `max`.
 */
export function createRecentKeys(max: number): { add(key: string): boolean } {
  const keys = new Set<string>();
  return {
    add(key) {
      if (keys.has(key)) return false;
      keys.add(key);
      if (keys.size > max) {
        const oldest = keys.values().next();
        if (!oldest.done) keys.delete(oldest.value);
      }
      return true;
    },
  };
}

/** The work spec of a run answer (`work_spec`, kind `agent`). */
interface WorkSpec {
  kind: "agent";
  prompt: string;
  input?: unknown;
  notes?: string[];
  outputSchema?: Record<string, unknown>;
  allowedTools: string[];
  skills?: string[];
  limits?: { maxIterations?: number; maxInputTokens?: number; maxRunDurationMs?: number };
  model?: string;
  thinkingEffort?: TaskRequest["thinkingEffort"];
  spendAccounts?: Array<{
    id: string;
    unit: "usd" | "input_tokens" | "output_tokens";
    remaining: number;
    sharedBy?: number;
  }>;
  exclusiveKey?: string;
  trigger?: "scheduled" | "manual" | "event";
  deliver?: DeliverTarget[];
  /** What the run is about, named by the implementation; the door checks them, the worker reads none. */
  labels?: Record<string, string>;
}

type BeginAnswer =
  | {
      decision: "skip";
      reason: string;
      interrupted?: { runId: string; token: number };
      notices?: RunNotice[];
      completed?: RunAnswer & { output: string };
    }
  | ({ decision: "run" } & RunAnswer);

/** A run as `begin_run` answers it: what its deliveries are made from. */
interface RunAnswer {
  runId: string;
  taskId: string;
  ownerId: string;
  work: WorkSpec;
}

/**
 * The bound server, as the worker reaches it: as `host`, by contract. `call` answers
 * only what holds to the tool's output schema in the contract document, and throws
 * `AnswerInvalidError` otherwise (`BoundServer.call`), so the worker reads answers as
 * the schema states them.
 */
export interface TasksServer {
  call(
    tool: string,
    args: Record<string, unknown>,
    scope: { workspaceId: string; ownerId?: string },
    opts?: { signal?: AbortSignal; deadlineMs?: number },
  ): Promise<Record<string, unknown>>;
  watch(uri: string, scope: { workspaceId: string }): Promise<(() => Promise<void>) | null>;
  /** An identity for the server's current connection, which changes when it restarts. */
  connection(): object | null;
  /** Listen for `notifications/resources/updated`; returns an unsubscribe. */
  onResourceUpdated(listener: (uri: string) => void): () => void;
  /** Listen for the server coming back on a new connection after it exited; returns an unsubscribe. */
  onReconnected(listener: () => void): () => void;
}

export interface RunWorkerDeps {
  server: TasksServer;
  /** The process's scheduler: `start` registers `tasks.due` and `work.claim` on it. */
  scheduler: Scheduler;
  /** The clock `until`, `notBefore` and retry times are read on: the scheduler's. Default `Date.now`. */
  now?: () => number;
  queue: WorkQueue;
  admission: RunAdmission;
  spend: SpendBalances;
  /**
   * The run consent `ownerId` recorded for `subject` in `workspaceId` under this contract, or
   * null when there is none (`RunConsentLedger.lookup`). `signal` aborts as the worker stops,
   * ending the wait for a save in flight.
   */
  consent(
    workspaceId: string,
    ownerId: string,
    subject: string,
    signal?: AbortSignal,
  ): Promise<RunConsent | null>;
  /** The door: `Runtime.executeTask`. */
  execute(request: TaskRequest): Promise<TaskResult>;
  /** The caps a run executes under: its work's, lowered to the operator's ceilings. */
  limitsOf(limits: WorkSpec["limits"]): EffectiveRunLimits;
  /** Whether `ownerId` is a member of `workspaceId` now. */
  isMember(workspaceId: string, ownerId: string): Promise<boolean>;
  /** Every workspace the kernel serves now: read at start and on a hint for one not served. */
  workspaceIds(): Promise<string[]>;
  /** Listen for each workspace created from now on; returns an unsubscribe. */
  onWorkspaceCreated(listener: (workspaceId: string) => void): () => void;
  /**
   * Put notices in the workspace's inbox, once each; never rejects. Awaited, so a claim stays
   * in flight, and shutdown waits for it, until its notices are written.
   */
  deliver(workspaceId: string, notices: readonly RunNotice[]): Promise<void>;
  /** A run's end was recorded: refresh its owner's views, report it. */
  ended(
    workspaceId: string,
    ownerId: string,
    run: { runId: string; outcome: RunOutcome; trigger?: string },
  ): void;
  /** A delivery's outcome was recorded: refresh its owner's views, which show it on the run. */
  deliveryRecorded(workspaceId: string, ownerId: string): void;
  /** What the ledger recorded for a run, for one interrupted with nothing reported. */
  metered(
    workspaceId: string,
    runId: string,
    range: { from: string; to: string },
  ): MeteredRun | undefined;
  /** One tool call as a principal, unattended: `Runtime.dispatchUnattended`. */
  dispatch(opts: UnattendedDispatchOptions): Promise<UnattendedDispatchResult>;
  /** Whether `tool` matches one of `globs`, by the glob grammar a run's tools are matched by. */
  matchesTool(tool: string, globs: readonly string[]): boolean;
  /** Where a person reads a run: a delivery's `{{link}}`. Empty when none can be built. */
  runLink(workspaceId: string, runId: string): string;
  /** Names this worker's claims. Default: one per process. */
  workerId?: string;
}

export interface RunWorker {
  /** Register the worker's jobs and serve every workspace that exists. */
  start(): Promise<void>;
  /** Stop: its jobs cancelled, no more claims; runs in flight are stopped and report their end, within a grace period. */
  stop(): Promise<void>;
  /** Serve a workspace now (one restored, or reached first without the store's create). */
  serve(workspaceId: string): void;
  /** Stop serving a workspace (being deleted): no more `due`, its runs stopped. */
  drop(workspaceId: string): Promise<void>;
}

type StopCause = "cancelled" | "timeout" | "lost" | "shutdown";

interface DueAnswer {
  occurrences: Array<{ key: string; ref: string; notBefore?: string }>;
  cancel: string[];
  nextCursor: string | null;
  /** The earliest occurrence after `until`: `tasks.due` asks again one horizon before it. */
  nextAt: string | null;
}

/**
 * The outcome the host sends `end_run`, as the contract document states it: the
 * host's own input, checked before it is sent. Answers are checked where they
 * arrive (`BoundServer.call`).
 */
function loadOutcomeValidator(): ValidateFunction<RunOutcome> {
  const doc = JSON.parse(
    readFileSync(join(CONTRACTS_DIR, "tasks", "v1", "contract.json"), "utf-8"),
  ) as Record<string, unknown>;
  return contractSchemas(doc).def<RunOutcome>("run_outcome");
}

/**
 * One row of the outcome's `toolUsage`, as the document states it. The rows are summed from
 * reports the host validated, yet a sum can outgrow the decimal bound and a ledger line read
 * back can be anything, so each row is held to it before it joins the outcome.
 */
function loadToolUsageRowValidator(): ValidateFunction<RunToolUsage> {
  const doc = JSON.parse(
    readFileSync(join(CONTRACTS_DIR, "tasks", "v1", "contract.json"), "utf-8"),
  ) as Record<string, unknown>;
  return contractSchemas(doc).def<RunToolUsage>("run_outcome/properties/toolUsage/items");
}

/** The most rows the outcome's `toolUsage` carries (`run_outcome`'s `maxItems`). */
export const MAX_OUTCOME_TOOL_USAGE = 64;

/**
 * The most a work spec's `input` and its `outputSchema` may each be, in serialized size
 * (`contracts/tasks/CONTRACT.md` §4 defines the measure, §7 the bounds). No schema keyword
 * states a size, so the worker checks them where the answer arrives.
 */
export const WORK_INPUT_MAX_BYTES = 64 * 1024;
export const WORK_OUTPUT_SCHEMA_MAX_BYTES = 64 * 1024;

/**
 * A JSON value's serialized size: the UTF-8 byte length of its JSON text with no
 * insignificant whitespace and no escapes beyond those JSON requires, which is what
 * `JSON.stringify` with no indent writes.
 */
export function serializedSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
}

/** Why `work` is over a size bound of the work spec, or null. */
function workOverBound(work: WorkSpec): string | null {
  if (work.input !== undefined && serializedSize(work.input) > WORK_INPUT_MAX_BYTES) {
    return `The run's input is over ${WORK_INPUT_MAX_BYTES} bytes serialized.`;
  }
  if (
    work.outputSchema !== undefined &&
    serializedSize(work.outputSchema) > WORK_OUTPUT_SCHEMA_MAX_BYTES
  ) {
    return `The run's outputSchema is over ${WORK_OUTPUT_SCHEMA_MAX_BYTES} bytes serialized.`;
  }
  return null;
}

/** Why work outside `begin_run`'s output schema is refused. */
const WORK_UNKNOWN = "The run's work names what this host does not know.";

/** A private answer as its output schema states it: `TasksServer.call` checked it. */
function answerAs<T>(structured: Record<string, unknown>): T {
  // biome-ignore lint/plugin/double-cast: `TasksServer.call` answers only what holds to the tool's output schema, which `T` states
  return structured as unknown as T;
}

function codeOf(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

function messageOf(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, OUTCOME_MESSAGE_MAX);
}

/** The door's name for what woke a run. */
function doorTrigger(trigger: WorkSpec["trigger"]): TaskRequest["trigger"] {
  if (trigger === "manual") return "manual";
  if (trigger === "event") return "event";
  return "schedule";
}

/**
 * How a recorded run counts in `nb_task_runs_total`: the implementation's own reading of it
 * (`execution`, `degraded`), with a run that used its whole time allowance named apart.
 */
export function runStatus(recorded: RecordedRun): TaskRunStatus {
  switch (recorded.execution) {
    case "completed":
      return recorded.degraded ? "degraded" : "success";
    case "skipped":
    case "cancelled":
      return recorded.execution;
    case "incomplete":
      return recorded.stopReason === "timeout" ? "timeout" : "incomplete";
    default:
      return recorded.stopReason === "timeout" ? "timeout" : "failure";
  }
}

/** A run refused before its first model call. */
function notStarted(
  code: string,
  transient: boolean,
  message: string,
  at = new Date(),
): RunOutcome {
  const now = at.toISOString();
  return {
    startedAt: now,
    endedAt: now,
    output: "",
    stopReason: "not_started",
    error: { code, transient, message: message.slice(0, OUTCOME_MESSAGE_MAX) },
    usage: { inputTokens: 0, outputTokens: 0 },
    costUsd: 0,
    toolCalls: [],
    filesWritten: [],
  };
}

/** Failure reasons that mean the call ran nothing: the model named a tool that does not exist. */
const MISNAMED = new Set(["invalid_tool_name", "unknown_identity_source"]);
/** Failure reasons that mean the tool could not be reached. */
const UNAVAILABLE = new Set([
  "unknown_tool_source",
  "workspace_access_denied",
  "reauth_required",
  "unknown_workspace",
  "connector_grant_denied",
]);
/** Failure reasons that mean a policy refused the call. */
const DENIED = new Set([
  "tool_permission_denied",
  "unattended_refused",
  "host_only_tool",
  "workspace_admin_required",
  "tool_not_allowed",
  "denied",
]);

/** A door tool call's reason as the contract's closed `errorReason`. */
function contractErrorReason(reason: string | undefined): string {
  if (reason === "bad_input") return "bad_input";
  if (reason === "timeout") return "timeout";
  if (reason && UNAVAILABLE.has(reason)) return "unavailable";
  if (reason && DENIED.has(reason)) return "denied";
  return "tool_error";
}

/** The run's tool calls by name, success, reason and duration, in call order; calls that ran nothing left out. */
function contractToolCalls(calls: TaskResult["toolCalls"]): RunOutcome["toolCalls"] {
  return calls
    .filter((c) => !c.held && !(c.errorReason && MISNAMED.has(c.errorReason)))
    .slice(0, MAX_TOOL_CALLS)
    .map((c) => ({
      name: c.name || "(unknown tool)",
      ok: c.ok === true,
      ...(c.ok === true ? {} : { errorReason: contractErrorReason(c.errorReason) }),
      ms: Math.max(0, Number.isFinite(c.ms) ? c.ms : 0),
    }));
}

/** Why a run the door returned stopped, as the contract's `stopReason` and `error`. */
function contractStop(
  result: Pick<TaskResult, "stopReason" | "finishReasonRaw">,
  cause: StopCause | undefined,
): Pick<RunOutcome, "stopReason" | "error"> {
  if (result.stopReason === "aborted" || result.stopReason === "cancelled" || cause) {
    switch (cause) {
      case "timeout":
        return { stopReason: "timeout" };
      case "cancelled":
        return { stopReason: "cancelled" };
      case "lost":
        return {
          stopReason: "error",
          error: {
            code: "interrupted",
            transient: true,
            message: "The host lost its claim on the run and stopped it.",
          },
        };
      default:
        return {
          stopReason: "error",
          error: {
            code: "internal",
            transient: true,
            message: "The host shut down while the run was in flight.",
          },
        };
    }
  }
  switch (result.stopReason) {
    case "complete":
    case "max_iterations":
    case "max_input_tokens":
    case "spend_limit":
    case "length":
    case "content_filter":
      return { stopReason: result.stopReason };
    case "error":
      return {
        stopReason: "error",
        error: { code: "model_error", transient: true, message: "A model call failed." },
      };
    default:
      return {
        stopReason: "other",
        error: {
          code: "internal",
          transient: false,
          message: `The model's turn ended without a recognized stop (provider stop reason: ${result.finishReasonRaw ?? "not reported"}).`,
        },
      };
  }
}

/** A run that threw at the door, as the outcome its refusal means. */
function thrownOutcome(err: unknown, cause: StopCause | undefined, startedAt: Date): RunOutcome {
  if (cause) {
    const empty = { stopReason: "aborted", toolCalls: [] } as Pick<
      TaskResult,
      "stopReason" | "finishReasonRaw"
    >;
    return { ...notStarted("internal", true, "", startedAt), ...contractStop(empty, cause) };
  }
  if (err instanceof WorkspaceMembershipRevokedError) {
    return notStarted("membership_revoked", false, err.message, startedAt);
  }
  // Every agent worker stayed at its session cap: nothing ran, and the next run may find room.
  if (err instanceof AgentRuntimeError && err.code === "agent_busy") {
    return notStarted("internal", true, err.message, startedAt);
  }
  // The agent's worker went away mid-turn: the next run reaches a worker that
  // is up.
  if (err instanceof AgentConnectionLostError) {
    return {
      ...notStarted("interrupted", true, err.message, startedAt),
      stopReason: "error",
    };
  }
  // A model call the provider failed: a rate limit or the provider's own
  // failure may clear by the next run, a refused or oversized request does not.
  if (err instanceof ModelCallError) {
    return {
      ...notStarted("model_error", err.transient, err.message, startedAt),
      stopReason: "error",
    };
  }
  // A budget the installation has no gateway to hold: nothing ran, and the next
  // run is refused the same way until the operator configures one.
  if (err instanceof BudgetNeedsGatewayError) {
    return notStarted("internal", false, err.message, startedAt);
  }
  // A gateway that holds no grant for the default: refused the same way until
  // the operator changes it, unless the gateway may yet say it enforces grants.
  if (err instanceof BudgetNeedsGrantsError) {
    return notStarted("internal", err.transient, err.message, startedAt);
  }
  if (err instanceof DeclaredToolsUnavailableError) {
    return notStarted("tools_unavailable", false, err.message, startedAt);
  }
  if (err instanceof DeclaredSkillsUnavailableError) {
    return notStarted("skills_unavailable", false, err.message, startedAt);
  }
  if (err instanceof ModelNotAllowedError) {
    return notStarted("model_error", false, err.message, startedAt);
  }
  // The work named labels the door refuses: the same work is refused again.
  if (err instanceof RunLabelsInvalidError) {
    return notStarted("work_invalid", false, err.message, startedAt);
  }
  if (err instanceof RunDeadlineExceededError) {
    return {
      ...notStarted("internal", false, err.message, startedAt),
      stopReason: "timeout",
      error: undefined,
    };
  }
  return notStarted("internal", false, messageOf(err), startedAt);
}

/** The caps a run executed under, as the outcome states them. */
function limitsOf(limits: EffectiveRunLimits): NonNullable<RunOutcome["limits"]> {
  return {
    maxIterations: limits.maxIterations,
    ...(limits.maxInputTokens !== undefined ? { maxInputTokens: limits.maxInputTokens } : {}),
    maxRunDurationMs: limits.maxRunDurationMs,
  };
}

/** The door request for a run's work, as its owner, in its workspace, under its caps and slot. */
function doorRequest(
  work: WorkSpec,
  run: {
    ownerId: string;
    /** The tool globs the run's owner consented to. */
    consented: string[];
    workspaceId: string;
    runId: string;
    lease: AdmissionLease;
    limits: EffectiveRunLimits;
  },
): TaskRequest {
  const { limits } = run;
  return {
    prompt: work.prompt,
    ...(work.input !== undefined ? { input: work.input } : {}),
    ...(work.notes?.length ? { notes: work.notes } : {}),
    ...(work.outputSchema ? { outputSchema: work.outputSchema } : {}),
    // `["*"]` is every tool the run may reach: the door's own walls, no narrowing.
    ...(work.allowedTools.includes("*") ? {} : { allowedTools: work.allowedTools }),
    // The door narrows to what both lists allow: the work can narrow its owner's consent,
    // never widen it.
    ...(run.consented.includes("*") ? {} : { consentedTools: run.consented }),
    ...(work.skills?.length ? { skills: work.skills } : {}),
    ...(work.model ? { model: work.model } : {}),
    ...(work.thinkingEffort ? { thinkingEffort: work.thinkingEffort } : {}),
    ...(work.spendAccounts?.length ? { spendAccounts: work.spendAccounts } : {}),
    // Passed through unread: the door checks them, and a refusal ends the run work_invalid.
    ...(work.labels !== undefined ? { labels: work.labels } : {}),
    trigger: doorTrigger(work.trigger),
    // The consent's owner and no more: no org role, so the run passes the
    // permission checks inside its tools exactly as its owner's standing
    // authority allows, never as whoever asked for it.
    identity: { id: run.ownerId } as UserIdentity,
    workspaceId: run.workspaceId,
    maxIterations: limits.maxIterations,
    ...(limits.maxInputTokens !== undefined ? { maxRunInputTokens: limits.maxInputTokens } : {}),
    maxRunDurationMs: limits.maxRunDurationMs,
    runId: run.runId,
    admission: run.lease,
  };
}

/** Create the worker. Nothing runs until {@link RunWorker.start}. */
export function createRunWorker(deps: RunWorkerDeps): RunWorker {
  const outcomeValid = loadOutcomeValidator();
  const toolUsageRowValid = loadToolUsageRowValidator();

  /**
   * A run's tool usage as the outcome carries it: the rows that fit the document, at most
   * {@link MAX_OUTCOME_TOOL_USAGE}, the first ones kept. Anything left out is logged once;
   * it never fails the outcome. Absent when no row is left.
   */
  function outcomeToolUsage(
    runId: string,
    rows: readonly RunToolUsage[] | undefined,
  ): { toolUsage?: RunToolUsage[] } {
    if (!rows?.length) return {};
    const fit = rows.filter((row) => toolUsageRowValid(row));
    const kept = fit.slice(0, MAX_OUTCOME_TOOL_USAGE);
    if (kept.length < rows.length) {
      log.warn("[run-worker] a run's tool usage was cut to what its outcome carries", {
        runId,
        rows: rows.length,
        outOfBounds: rows.length - fit.length,
        overCap: fit.length - kept.length,
      });
    }
    return kept.length > 0 ? { toolUsage: kept } : {};
  }
  const workerId = deps.workerId ?? `worker_${crypto.randomUUID().slice(0, 12)}`;

  const now = deps.now ?? Date.now;

  /** The change-hint watch of a workspace served, on the server's connection it was opened on. */
  interface Served {
    watchedConnection: object | null;
    closeWatch: (() => Promise<void>) | null;
  }
  const served = new Map<string, Served>();
  let dueJob: JobHandle | null = null;
  let claimJob: JobHandle | null = null;
  /**
   * The future times an item becomes claimable that this process knows of (a
   * `notBefore`, a retry), ascending. The claim job's one timer is armed at the
   * earliest; each run returns the next as its `nextAt`.
   */
  const claimTimes: number[] = [];
  /** Runs this process has in flight, by run id. */
  const running = new Map<string, { workspaceId: string; stop: (cause: StopCause) => void }>();
  /** The runs counted in `nb_task_runs_total`, by workspace and run id: a later end of one answers the same record. */
  const counted = createRecentKeys(COUNTED_RUNS_MAX);
  /** Exclusive keys held, as `<workspace>\0<key>`. */
  const exclusive = new Set<string>();
  /**
   * What each run holds until its end is acknowledged (its exclusive key and
   * spend anchor), by run id. It outlives the claim that ran it: a later claim
   * that closes the run as interrupted releases it when that end lands.
   */
  const holds = new Map<string, { workspaceId: string; release: () => void }>();
  const inflight = new Set<Promise<void>>();
  /** Deliveries this process is calling now: at most {@link MAX_DELIVERIES_IN_FLIGHT}. */
  let deliveriesInFlight = 0;
  let unsubscribe: (() => void) | null = null;
  let stopped = false;
  /** Aborts as the worker stops, so a run waiting on a consent save does not hold shutdown. */
  const stopping = new AbortController();

  const scope = (workspaceId: string) => ({ workspaceId });

  function track(work: Promise<void>): void {
    inflight.add(work);
    void work.finally(() => inflight.delete(work));
  }

  // ── Due ────────────────────────────────────────────────────────────────────

  async function ensureWatch(workspaceId: string, st: Served): Promise<void> {
    const connection = deps.server.connection();
    if (!connection || connection === st.watchedConnection) return;
    await st.closeWatch?.().catch(() => {});
    st.closeWatch = await deps.server.watch(dueHintUri(workspaceId), scope(workspaceId));
    st.watchedConnection = st.closeWatch ? connection : null;
  }

  /**
   * One page of `due`; every page repeats the first's `until`, and its cursor carries the
   * first page's `now`, so one listing is judged at one instant.
   */
  async function duePage(
    workspaceId: string,
    args: { until: string },
    cursor: string | null,
    signal: AbortSignal,
  ): Promise<DueAnswer> {
    // The job's signal ends the call at the job's deadline and at the scheduler's stop.
    const page = await deps.server.call(
      "due",
      cursor ? { ...args, cursor } : args,
      scope(workspaceId),
      { signal, deadlineMs: DUE_DEADLINE_MS },
    );
    return answerAs<DueAnswer>(page);
  }

  /**
   * List what is due for a workspace up to one horizon ahead, enqueue it and stop
   * what it cancels. Returns `until` and the answer's `nextAt`, both epoch ms.
   */
  async function listDue(
    workspaceId: string,
    signal: AbortSignal,
  ): Promise<{ until: number; nextAt: number | null }> {
    const until = now() + DUE_HORIZON_MS;
    const args = { until: new Date(until).toISOString() };
    const cancel = new Set<string>();
    let cursor: string | null = null;
    let nextAt: string | null = null;
    do {
      const answer = await duePage(workspaceId, args, cursor, signal);
      for (const occurrence of answer.occurrences) await enqueue(workspaceId, occurrence);
      for (const id of answer.cancel) cancel.add(id);
      cursor = answer.nextCursor;
      nextAt = answer.nextAt;
    } while (cursor && served.has(workspaceId) && !signal.aborted);
    stopCancelled(workspaceId, cancel);
    return { until, nextAt: nextAt === null ? null : Date.parse(nextAt) };
  }

  /** Stop each run `due` cancelled that this process runs in the workspace. */
  function stopCancelled(workspaceId: string, runIds: Iterable<string>): void {
    for (const runId of runIds) {
      const run = running.get(runId);
      if (run?.workspaceId === workspaceId) run.stop("cancelled");
    }
  }

  /**
   * One run of `tasks.due` for a workspace: watch its hint, list what is due,
   * and ask to run again one horizon before the answer's `nextAt`, so that
   * occurrence is listed before it is due. With no `nextAt` (or one that is not
   * after `until`, which the contract never answers) the backstop decides. A
   * failed call is asked again after {@link DUE_RETRY_MS}; `until` of the last
   * listing still stands.
   */
  async function dueRun(workspaceId: string, signal: AbortSignal): Promise<JobResult> {
    const st = served.get(workspaceId);
    // Dropped: its slot lasts until the job lists its keys again, and does nothing.
    if (!st || stopped) return;
    try {
      await ensureWatch(workspaceId, st);
      const { until, nextAt } = await listDue(workspaceId, signal);
      if (nextAt === null || !Number.isFinite(nextAt) || nextAt <= until) return;
      return { nextAt: nextAt - DUE_HORIZON_MS };
    } catch (err) {
      log.warn("[run-worker] due failed", { workspaceId, error: messageOf(err) });
      return { nextAt: now() + DUE_RETRY_MS };
    }
  }

  async function enqueue(
    workspaceId: string,
    occurrence: { key: string; ref: string; notBefore?: string },
  ): Promise<void> {
    const { created } = await deps.queue.enqueue({
      scope: workspaceId,
      kind: RUN_ITEM_KIND,
      payload: { workspaceId, ref: occurrence.ref },
      idempotencyKey: occurrence.key,
      ...(occurrence.notBefore ? { notBefore: occurrence.notBefore } : {}),
    });
    if (!created) return;
    if (occurrence.notBefore) claimAt(Date.parse(occurrence.notBefore));
    else claimJob?.wake();
  }

  // ── Claim ──────────────────────────────────────────────────────────────────

  /** Wake `work.claim` at `at`, when an item becomes claimable then; at once when it is past. */
  function claimAt(at: number): void {
    if (!Number.isFinite(at) || at <= now()) {
      claimJob?.wake();
      return;
    }
    let i = claimTimes.length;
    while (i > 0 && (claimTimes[i - 1] ?? 0) > at) i--;
    if (claimTimes[i - 1] !== at) claimTimes.splice(i, 0, at);
    claimJob?.wake({ at });
  }

  /**
   * One run of `work.claim`: claim items while a run slot is free, each claim
   * taking its slot in the turn it returns. Asks to run again at the next time
   * an item it knows of becomes claimable.
   */
  async function claimRun(): Promise<JobResult> {
    const at = now();
    while (claimTimes.length > 0 && (claimTimes[0] ?? 0) <= at) claimTimes.shift();
    while (!stopped && deps.admission.hasFreeSlot() && (await claimOne())) {
      // Each claim started its run; look for the next while a slot is free.
    }
    while (!stopped && deliveriesInFlight < MAX_DELIVERIES_IN_FLIGHT && (await claimDelivery())) {
      // Each claim started its delivery; a delivery takes no run slot.
    }
    const next = claimTimes[0];
    return next === undefined ? undefined : { nextAt: next };
  }

  /** When an item that could not be begun is claimed again. */
  function retryLater(): string {
    return new Date(now() + BEGIN_RETRY_MS).toISOString();
  }

  /** When an item whose run's end is not acknowledged yet is claimed again, to close it. */
  function endPendingRetryAt(): string {
    return new Date(now() + END_PENDING_RETRY_MS).toISOString();
  }

  /** Claim one item and start its run, taking its slot in this turn. False when there is nothing to take. */
  async function claimOne(): Promise<boolean> {
    const claim = await deps.queue.claim({ workerId, leaseMs: LEASE_MS, kinds: [RUN_ITEM_KIND] });
    if (!claim) return false;
    const payload = claim.payload as { workspaceId?: unknown; ref?: unknown } | null;
    const workspaceId = typeof payload?.workspaceId === "string" ? payload.workspaceId : "";
    const ref = typeof payload?.ref === "string" ? payload.ref : "";
    if (!workspaceId || !ref) {
      await settle(claim, undefined, "malformed run item");
      return true;
    }
    const ticket = deps.admission.request({ workspaceId });
    if (ticket.state !== "admitted") {
      // Claimable again at once; a slot freed wakes the claim job.
      await settle(claim, new Date(now()).toISOString(), "no free run slot", false);
      return false;
    }
    track(runClaim(claim, workspaceId, ref, ticket.lease));
    return true;
  }

  /**
   * Complete a claim's item, or let it go to be claimed again at `retryAt`;
   * `wake` arms the claim job for that time.
   */
  async function settle(
    claim: Claim,
    retryAt?: string,
    error = "run worker",
    wake = true,
  ): Promise<void> {
    try {
      if (retryAt === undefined) await deps.queue.complete(claim);
      else {
        await deps.queue.fail(claim, { error, retryAt });
        if (wake) claimAt(Date.parse(retryAt));
      }
    } catch (err) {
      if (!(err instanceof LeaseLostError)) {
        log.warn("[run-worker] could not settle a run item", { error: messageOf(err) });
      }
    }
  }

  /**
   * Keep a claim's lease while its run is in flight. `onLost` fires once when
   * the claim is lost; `stop` ends the keeping.
   */
  function keepClaim(claim: Claim, onLost: () => void): { stop: () => void } {
    let held = claim;
    const timer = setInterval(() => {
      deps.queue.extend(held, LEASE_MS).then(
        (next) => {
          held = next;
        },
        (err) => {
          if (err instanceof LeaseLostError) onLost();
        },
      );
    }, EXTEND_MS);
    timer.unref?.();
    return { stop: () => clearInterval(timer) };
  }

  /** `begin_run` for a claim, or null when its item was settled here instead. */
  async function beginRun(
    claim: Claim,
    workspaceId: string,
    ref: string,
  ): Promise<BeginAnswer | null> {
    let answer: BeginAnswer;
    try {
      answer = answerAs<BeginAnswer>(
        // The worker's stop ends a claim's `begin_run`: the item is let go and claimed again.
        await deps.server.call("begin_run", { ref, token: claim.token }, scope(workspaceId), {
          signal: stopping.signal,
          deadlineMs: CLAIM_DEADLINE_MS,
        }),
      );
    } catch (err) {
      if (err instanceof AnswerInvalidError) {
        return refuseWork(claim, workspaceId, err.answer, WORK_UNKNOWN);
      }
      // A stale token means a newer claim holds the item; nothing more to do here.
      if (codeOf(err) === "token_stale") await settle(claim);
      else await settle(claim, retryLater(), messageOf(err));
      if (codeOf(err) !== "token_stale") {
        log.warn("[run-worker] begin_run failed", { workspaceId, error: messageOf(err) });
      }
      return null;
    }
    const over = answer.decision === "run" ? workOverBound(answer.work) : null;
    if (!over) return answer;
    log.warn("[run-worker] begin_run answered work over its size bounds", {
      workspaceId,
      why: over,
    });
    return refuseWork(claim, workspaceId, answer, over);
  }

  /**
   * A `begin_run` answer outside its schema, or whose work is over a size bound: work the
   * host does not fully understand is refused, never ignored. With a `runId` the run ends
   * `not_started`, `work_invalid`, with `why` as its message.
   */
  async function refuseWork(
    claim: Claim,
    workspaceId: string,
    raw: unknown,
    why: string,
  ): Promise<null> {
    const named = (raw as { runId?: unknown } | null)?.runId;
    const runId = typeof named === "string" ? named : undefined;
    if (runId) {
      const outcome = notStarted("work_invalid", false, why);
      if ((await endRun(workspaceId, runId, claim.token, outcome)) === null) {
        // The next claim's `begin_run` answers it interrupted, and the host closes it then.
        await settle(claim, endPendingRetryAt(), "end_run was not acknowledged");
        return null;
      }
    }
    await settle(claim);
    return null;
  }

  async function runClaim(
    claim: Claim,
    workspaceId: string,
    ref: string,
    lease: AdmissionLease,
  ): Promise<void> {
    let stopRun: ((cause: StopCause) => void) | null = null;
    let lost = false;
    const keeping = keepClaim(claim, () => {
      lost = true;
      stopRun?.("lost");
    });
    try {
      // A workspace no longer served (deleted) settles its items unrun.
      if (!served.has(workspaceId)) {
        await settle(claim);
        return;
      }
      const answer = await beginRun(claim, workspaceId, ref);
      if (!answer) return;
      if (answer.decision === "skip") {
        if (await skipped(workspaceId, answer)) await settle(claim);
        else await settle(claim, endPendingRetryAt(), "an interrupted run is not closed yet");
        return;
      }
      const run = await runWork(workspaceId, answer, lease, (stop) => {
        stopRun = stop;
        if (lost) stop("lost");
      });
      await reportEnd(claim, workspaceId, answer, run);
    } catch (err) {
      log.error("[run-worker] run item failed", { workspaceId, error: messageOf(err) });
      await settle(claim, retryLater(), messageOf(err));
    } finally {
      keeping.stop();
      lease.release();
      // A run slot is free.
      claimJob?.wake();
    }
  }

  /**
   * A skip: its notices delivered, an earlier claim's interrupted run closed, and the
   * deliveries an earlier claim's completed run still owes enqueued (its acknowledgement was
   * lost, or the host stopped first). False while that run's end is not acknowledged: the
   * item is claimed again.
   */
  async function skipped(
    workspaceId: string,
    answer: Extract<BeginAnswer, { decision: "skip" }>,
  ): Promise<boolean> {
    if (answer.notices?.length) await deps.deliver(workspaceId, answer.notices);
    if (answer.completed) {
      const { output, ...run } = answer.completed;
      // Its end is recorded: what it held is free.
      releaseHold(run.runId);
      await enqueueDeliveries(workspaceId, run, output);
    }
    return answer.interrupted ? closeInterrupted(workspaceId, answer.interrupted) : true;
  }

  /**
   * Report a run's end and settle its item. An unacknowledged end lets the item
   * go for the next claim to close, and the run keeps what it holds until then.
   */
  async function reportEnd(
    claim: Claim,
    workspaceId: string,
    answer: Extract<BeginAnswer, { decision: "run" }>,
    run: { outcome: RunOutcome; ownerId?: string },
  ): Promise<void> {
    const notices = await endRun(workspaceId, answer.runId, claim.token, run.outcome);
    if (notices === null) {
      // The next claim's `begin_run` answers it interrupted, and the host closes it then.
      await settle(claim, endPendingRetryAt(), "end_run was not acknowledged");
      return;
    }
    releaseHold(answer.runId);
    if (notices.length > 0) await deps.deliver(workspaceId, notices);
    if (run.ownerId) {
      deps.ended(workspaceId, run.ownerId, {
        runId: answer.runId,
        outcome: run.outcome,
        ...(answer.work.trigger ? { trigger: answer.work.trigger } : {}),
      });
      if (run.outcome.stopReason === "complete" && answer.work.deliver?.length) {
        await enqueueDeliveries(workspaceId, answer, run.outcome.output);
      }
    }
    await settle(claim);
  }

  // ── Deliver ────────────────────────────────────────────────────────────────

  /**
   * Enqueue one item per delivery target of a run that ended `complete`, each input rendered
   * with the run's output and link. The queue's key (`deliver:<run>:<index>`) makes a repeat
   * one item. A target that cannot be enqueued is recorded failed at once.
   */
  async function enqueueDeliveries(
    workspaceId: string,
    answer: RunAnswer,
    output: string,
  ): Promise<void> {
    const link = deps.runLink(workspaceId, answer.runId);
    for (const [index, target] of (answer.work.deliver ?? []).entries()) {
      const { input, misses } = renderDelivery(target, { output, link });
      if (misses > 0) {
        log.warn("[run-worker] a delivery used placeholders the host does not resolve", {
          workspaceId,
          runId: answer.runId,
          misses,
        });
      }
      const item: DeliveryItem = {
        workspaceId,
        runId: answer.runId,
        taskId: answer.taskId,
        ownerId: answer.ownerId,
        index,
        tool: target.tool,
        input,
        allowedTools: answer.work.allowedTools,
      };
      if (serializedSize(item) > MAX_WORK_PAYLOAD_BYTES) {
        await recordDelivery(item, { status: "failed", error: "input_too_large" }, 1);
        continue;
      }
      try {
        await deps.queue.enqueue({
          scope: workspaceId,
          kind: DELIVERY_ITEM_KIND,
          payload: item,
          idempotencyKey: `deliver:${answer.runId}:${index}`,
        });
        claimJob?.wake();
      } catch (err) {
        log.warn("[run-worker] a delivery could not be enqueued", {
          workspaceId,
          runId: answer.runId,
          error: messageOf(err),
        });
        await recordDelivery(item, { status: "failed", error: "internal" }, 1);
      }
    }
  }

  /** Claim one delivery and start it. False when there is none to take. */
  async function claimDelivery(): Promise<boolean> {
    const claim = await deps.queue.claim({
      workerId,
      leaseMs: DELIVERY_LEASE_MS,
      kinds: [DELIVERY_ITEM_KIND],
    });
    if (!claim) return false;
    deliveriesInFlight++;
    track(
      deliverClaim(claim).finally(() => {
        deliveriesInFlight--;
        claimJob?.wake();
      }),
    );
    return true;
  }

  /**
   * One attempt at a claimed delivery: the queue's `attempt` is its number, counting a claim
   * lost mid-call, so a delivery is made at least once and called at most
   * {@link MAX_DELIVERY_ATTEMPTS} times by claims that reached the call. A call that did not
   * complete is let go to the next rung; any other answer is recorded.
   */
  async function deliverClaim(claim: Claim): Promise<void> {
    const item = deliveryItemOf(claim.payload);
    if (!item) {
      await settle(claim, undefined, "malformed delivery item");
      return;
    }
    // A deleted workspace's deliveries are dropped with it.
    if (!served.has(item.workspaceId)) {
      await settle(claim);
      return;
    }
    const keeping = keepClaim(claim, () => {});
    try {
      const settled: AttemptSettlement =
        claim.attempt > MAX_DELIVERY_ATTEMPTS
          ? { status: "failed", error: "interrupted" }
          : await attemptDelivery(item, claim.attempt);
      if (settled.status === "retry") {
        const retryAt = new Date(now() + deliveryRetryDelayMs(claim.attempt)).toISOString();
        await settle(claim, retryAt, settled.error);
        return;
      }
      await recordDelivery(item, settled, Math.min(claim.attempt, MAX_DELIVERY_ATTEMPTS));
      await settle(claim);
    } finally {
      keeping.stop();
    }
  }

  /**
   * Call a delivery's tool as the run's owner. It reaches only a tool its owner's run consent
   * and the work's `allowedTools` both match, as the run's own calls did: a delivery never
   * reaches what the run could not. The door does the rest (membership, policy, the wall).
   */
  async function attemptDelivery(item: DeliveryItem, attempt: number): Promise<AttemptSettlement> {
    const consent = await deps.consent(
      item.workspaceId,
      item.ownerId,
      item.taskId,
      stopping.signal,
    );
    if (!consent) return { status: "denied", error: "consent_missing" };
    if (
      !deps.matchesTool(item.tool, consent.tools) ||
      !deps.matchesTool(item.tool, item.allowedTools)
    ) {
      return { status: "denied", error: "tool_not_consented" };
    }
    const result = await deps.dispatch({
      principalId: item.ownerId,
      workspaceId: item.workspaceId,
      tool: item.tool,
      input: item.input,
      reason: `task-run:${item.runId}`,
    });
    return settleAttempt(result, attempt);
  }

  /**
   * Report how a delivery ended (`record_delivery`), retried as `end_run` is, and put the
   * notices it answers in the inbox. One never acknowledged is logged: the delivery itself
   * stands, and only its line on the run's result is missing.
   */
  async function recordDelivery(
    item: DeliveryItem,
    settled: Exclude<AttemptSettlement, { status: "retry" }>,
    attempts: number,
  ): Promise<void> {
    const args = {
      runId: item.runId,
      index: item.index,
      tool: item.tool,
      status: settled.status,
      attempts,
      ...(settled.error ? { error: settled.error.slice(0, 64) } : {}),
    };
    for (const wait of [...END_RUN_RETRY_MS, undefined]) {
      const sent = await sendDeliveryRecord(item, args);
      if (sent !== "retry") return;
      if (wait === undefined || stopped) {
        log.warn("[run-worker] record_delivery was not acknowledged", {
          workspaceId: item.workspaceId,
          runId: item.runId,
        });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }

  /** One `record_delivery`: `done` once answered or refused, `retry` when another may land. */
  async function sendDeliveryRecord(
    item: DeliveryItem,
    args: Record<string, unknown>,
  ): Promise<"done" | "retry"> {
    try {
      const answer = await deps.server.call("record_delivery", args, scope(item.workspaceId), {
        deadlineMs: CLAIM_DEADLINE_MS,
      });
      const { notices } = answerAs<{ notices: RunNotice[] }>(answer);
      if (notices.length > 0) await deps.deliver(item.workspaceId, notices);
      deps.deliveryRecorded(item.workspaceId, item.ownerId);
      return "done";
    } catch (err) {
      const code = codeOf(err);
      // Refused, not lost: another attempt would be refused the same way.
      if (
        err instanceof AnswerInvalidError ||
        code === "run_not_found" ||
        code === "invalid_input"
      ) {
        log.warn("[run-worker] record_delivery was refused", {
          workspaceId: item.workspaceId,
          runId: item.runId,
          error: messageOf(err),
        });
        return "done";
      }
      return "retry";
    }
  }

  // ── Run ────────────────────────────────────────────────────────────────────

  /** Why a run answered may not start here, with its owner and tools when its consent admits it. */
  async function refusal(
    workspaceId: string,
    answer: Extract<BeginAnswer, { decision: "run" }>,
  ): Promise<{ outcome?: RunOutcome; ownerId?: string; consented?: string[] }> {
    const { ownerId } = answer;
    const consent = await deps.consent(workspaceId, ownerId, answer.taskId, stopping.signal);
    if (!consent && stopped) {
      // Not the task's fault: a run that never started for shutdown is not a missing consent.
      const why = "The host shut down while the run waited for its consent.";
      return { outcome: notStarted("internal", true, why) };
    }
    if (!consent) {
      const why = "No run consent is on record for the run's owner and task.";
      return { outcome: notStarted("consent_missing", false, why) };
    }
    if (!(await deps.isMember(workspaceId, ownerId))) {
      const why = "The run's owner is no longer a member of the workspace.";
      return { outcome: notStarted("membership_revoked", false, why), ownerId };
    }
    return { ownerId, consented: consent.tools };
  }

  /**
   * Take what a run holds until its end is acknowledged: its exclusive key, and
   * an anchor on its spend accounts (a hold that never spends), so the live
   * balance still carries its spend for any run that starts before its end
   * lands. False, taking nothing, when its exclusive key is held. Checks and
   * takes in one synchronous step, so two runs cannot both pass the check.
   */
  function hold(workspaceId: string, runId: string, work: WorkSpec): boolean {
    const key = work.exclusiveKey ? `${workspaceId}\u0000${work.exclusiveKey}` : undefined;
    if (key && exclusive.has(key)) return false;
    if (key) exclusive.add(key);
    const accounts = work.spendAccounts ?? [];
    const anchor: SpendHold | null =
      accounts.length > 0 ? deps.spend.open(accounts, { model: "", rates: null }) : null;
    const release = () => {
      if (key) exclusive.delete(key);
      anchor?.release();
    };
    holds.set(runId, { workspaceId, release });
    return true;
  }

  /** Release what a run holds: its end was acknowledged, or its workspace is gone. */
  function releaseHold(runId: string): void {
    const held = holds.get(runId);
    holds.delete(runId);
    held?.release();
  }

  /**
   * Run one answered run through the door. Resolves with its outcome and its
   * owner; what it holds stays held until its end is acknowledged.
   */
  async function runWork(
    workspaceId: string,
    answer: Extract<BeginAnswer, { decision: "run" }>,
    lease: AdmissionLease,
    onStop: (stop: (cause: StopCause) => void) => void,
  ): Promise<{ outcome: RunOutcome; ownerId?: string }> {
    const { runId, work } = answer;
    const startedAt = new Date();
    const refused = await refusal(workspaceId, answer);
    const { ownerId, consented } = refused;
    if (refused.outcome || !ownerId || !consented) {
      return {
        outcome: refused.outcome ?? notStarted("consent_missing", false, "No owner."),
        ...(ownerId ? { ownerId } : {}),
      };
    }
    // No await between the check and the take: see `hold`.
    if (!hold(workspaceId, runId, work)) {
      const why = "Another run with the same exclusive key is in flight.";
      return { outcome: notStarted("exclusive_busy", true, why), ownerId };
    }
    const limits = deps.limitsOf(work.limits);
    const controller = new AbortController();
    let cause: StopCause | undefined;
    const stop = (why: StopCause) => {
      if (cause) return;
      cause = why;
      controller.abort(why);
    };
    running.set(runId, { workspaceId, stop });
    onStop(stop);
    if (stopped) stop("shutdown");
    const timer = setTimeout(() => stop("timeout"), limits.maxRunDurationMs);
    try {
      const request = doorRequest(work, { ownerId, consented, workspaceId, runId, lease, limits });
      const result = await deps.execute({ ...request, signal: controller.signal });
      return { outcome: outcomeOf(result, cause, startedAt, limits), ownerId };
    } catch (err) {
      return { outcome: thrownOutcome(err, cause, startedAt), ownerId };
    } finally {
      clearTimeout(timer);
      running.delete(runId);
    }
  }

  /** What the door returned, as the closed outcome. */
  function outcomeOf(
    result: TaskResult,
    cause: StopCause | undefined,
    startedAt: Date,
    limits: EffectiveRunLimits,
  ): RunOutcome {
    const stop = contractStop(result, cause);
    const outcome: RunOutcome = {
      startedAt: startedAt.toISOString(),
      endedAt: new Date().toISOString(),
      output: result.output,
      ...stop,
      usage: {
        inputTokens: Math.max(0, Math.round(result.usage.inputTokens)),
        outputTokens: Math.max(0, Math.round(result.usage.outputTokens)),
        iterations: Math.max(0, result.usage.iterations),
      },
      costUsd: Math.max(0, result.costUsd),
      toolCalls: contractToolCalls(result.toolCalls),
      filesWritten: result.filesWritten.slice(0, MAX_FILES),
      limits: limitsOf(limits),
      ...outcomeToolUsage(result.runId, result.toolUsage),
    };
    return { ...outcome, ...outcomeDetail(result, stop.stopReason) };
  }

  /** The outcome's fields that hold only with some stops or some results. */
  function outcomeDetail(result: TaskResult, stopReason: string): Partial<RunOutcome> {
    const detail: Partial<RunOutcome> = {};
    if (result.unpricedCalls && result.unpricedCalls > 0)
      detail.unpricedCalls = result.unpricedCalls;
    if (stopReason === "complete" && result.wrapUpLimit) detail.wrapUpLimit = result.wrapUpLimit;
    if (stopReason === "spend_limit") {
      if (result.spendAccountId) detail.spendAccountId = result.spendAccountId;
      // The door decides it when the account refuses; an account it holds no balance for
      // (the model gateway's own) could not pay.
      detail.spendStop = result.spendStop ?? "exhausted";
    }
    if (result.skillsDelivered?.length) {
      detail.skillsDelivered = result.skillsDelivered.map((s) => ({
        name: s.name,
        loadedBy: s.loadedBy,
        ...(s.status ? { status: s.status } : {}),
      }));
    }
    return detail;
  }

  // ── End ────────────────────────────────────────────────────────────────────

  /** Report a run's end; its notices, or null when no attempt was acknowledged. */
  async function endRun(
    workspaceId: string,
    runId: string,
    token: number,
    outcome: RunOutcome,
  ): Promise<RunNotice[] | null> {
    let sent = outcome;
    if (!outcomeValid(sent)) {
      log.error("[run-worker] a run's outcome falls outside its schema", {
        runId,
        errors: JSON.stringify(outcomeValid.errors),
      });
      sent = notStarted("internal", false, "The host could not describe how the run ended.");
    }
    for (const wait of [...END_RUN_RETRY_MS, undefined]) {
      const answer = await sendEnd(workspaceId, runId, token, sent);
      if (answer !== "retry") {
        if (answer.recorded) countEnd(workspaceId, runId, answer.recorded);
        return answer.notices;
      }
      if (wait === undefined || stopped) return null;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    return null;
  }

  /**
   * Count a run in `nb_task_runs_total` as the implementation recorded it, and log one that
   * failed or timed out. Every acknowledged `end_run` answers the same record (a retry after a
   * lost reply, a second claim's end), so the count is taken once per run, and everything
   * counted and logged is the record's, never the outcome this call sent. The line carries ids
   * and codes only: an outcome's message can hold what the run was given.
   */
  function countEnd(workspaceId: string, runId: string, recorded: RecordedRun): void {
    // Run ids are the implementation's, unique within a workspace only.
    if (!counted.add(JSON.stringify([workspaceId, runId]))) return;
    const status = runStatus(recorded);
    recordTaskRun(status, recorded.trigger);
    if (status !== "failure" && status !== "timeout") return;
    log.warn("[run-worker] a run did not complete", {
      workspaceId,
      runId,
      taskId: recorded.taskId,
      trigger: recorded.trigger,
      status,
      stopReason: recorded.stopReason,
      ...(recorded.error
        ? { errorCode: recorded.error.code, transient: recorded.error.transient }
        : {}),
    });
  }

  /**
   * One `end_run`: its notices and the run as it is recorded, or `retry` when it may land on
   * another attempt.
   */
  async function sendEnd(
    workspaceId: string,
    runId: string,
    token: number,
    outcome: RunOutcome,
  ): Promise<{ notices: RunNotice[]; recorded?: RecordedRun } | "retry"> {
    try {
      // No stop signal: a run stopped at shutdown still reports its end, within the grace.
      const answer = await deps.server.call(
        "end_run",
        { runId, token, outcome },
        scope(workspaceId),
        { deadlineMs: CLAIM_DEADLINE_MS },
      );
      return answerAs<{ notices: RunNotice[]; recorded?: RecordedRun }>(answer);
    } catch (err) {
      // The end landed; its answer is refused whole, notices and what it recorded alike.
      if (err instanceof AnswerInvalidError) return { notices: [] };
      const code = codeOf(err);
      // The run is ended under another token, or was never begun: nothing to repeat.
      if (code === "token_stale" || code === "run_not_found") return { notices: [] };
      log.warn("[run-worker] end_run failed", { workspaceId, runId, error: messageOf(err) });
      return "retry";
    }
  }

  /**
   * End an earlier claim's run that began and never reported: stop it if this
   * process still runs it (it then reports its own end), else report it
   * interrupted with what the ledger recorded for it. True once its end is
   * acknowledged; false while it is not, so the item is claimed again.
   */
  async function closeInterrupted(
    workspaceId: string,
    interrupted: { runId: string; token: number },
  ): Promise<boolean> {
    const here = running.get(interrupted.runId);
    if (here) {
      here.stop("lost");
      return false;
    }
    const now = new Date();
    const metered = deps.metered(workspaceId, interrupted.runId, {
      from: new Date(now.getTime() - METER_WINDOW_MS).toISOString().slice(0, 10),
      to: now.toISOString().slice(0, 10),
    });
    const outcome: RunOutcome = {
      startedAt: metered?.firstAt ?? now.toISOString(),
      endedAt: now.toISOString(),
      output: "",
      stopReason: "error",
      error: {
        code: "interrupted",
        transient: true,
        message: "The run began under an earlier claim that was lost before it reported its end.",
      },
      usage: { inputTokens: metered?.inputTokens ?? 0, outputTokens: metered?.outputTokens ?? 0 },
      costUsd: Math.max(0, metered?.costUsd ?? 0),
      ...outcomeToolUsage(interrupted.runId, metered?.toolUsage),
      toolCalls: [],
      filesWritten: [],
    };
    const notices = await endRun(workspaceId, interrupted.runId, interrupted.token, outcome);
    if (notices === null) return false;
    releaseHold(interrupted.runId);
    if (notices.length > 0) await deps.deliver(workspaceId, notices);
    return true;
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  function serve(workspaceId: string): void {
    if (stopped || served.has(workspaceId)) return;
    served.set(workspaceId, { watchedConnection: null, closeWatch: null });
    dueJob?.wake({ key: workspaceId });
  }

  /** Register `tasks.due`, keyed by the workspaces served. */
  function scheduleDue(): JobHandle {
    return deps.scheduler.register({
      name: "tasks.due",
      atBoot: true,
      every: DUE_BACKSTOP_MS,
      jitter: DUE_JITTER,
      deadlineMs: DUE_DEADLINE_MS,
      // Enqueueing is idempotent per key, so two processes listing one
      // workspace enqueue one item: not exclusive.
      keys: async () => [...served.keys()],
      // No cap: under one, a workspace's call would wait for the others', a
      // wait that grows with the workspaces served and can pass `until`.
      // Calls are rare (one per horizon or hint per workspace).
      concurrency: Number.POSITIVE_INFINITY,
      run: ({ key, signal }) => (key ? dueRun(key, signal) : Promise.resolve()),
    });
  }

  /** Register `work.claim`, whose first run is at once. */
  function scheduleClaim(): JobHandle {
    return deps.scheduler.register({
      name: "work.claim",
      atBoot: true,
      every: CLAIM_INTERVAL_MS,
      jitter: 0,
      deadlineMs: CLAIM_DEADLINE_MS,
      run: () => claimRun(),
    });
  }

  /** Serve every workspace that exists and is not served yet. */
  async function refresh(): Promise<void> {
    try {
      for (const workspaceId of await deps.workspaceIds()) serve(workspaceId);
    } catch (err) {
      log.warn("[run-worker] could not list workspaces", { error: messageOf(err) });
    }
  }

  return {
    async start() {
      if (stopped || dueJob) return;
      // A workspace is served from the moment it exists: one created from now
      // on at its creation, every other by the listing below. Nothing re-lists
      // the store on the backstop: a restore and a first reach call `serve`,
      // and a delete calls `drop`, so `tasks.due`'s keys are what is served.
      const unsubscribes = [
        deps.onWorkspaceCreated((workspaceId) => serve(workspaceId)),
        deps.server.onResourceUpdated((uri) => {
          const prefix = "tasks://due/";
          if (!uri.startsWith(prefix)) return;
          const workspaceId = uri.slice(prefix.length);
          if (served.has(workspaceId)) dueJob?.wake({ key: workspaceId });
          else void refresh();
        }),
        // A restarted server holds no watch and may owe work the hint would have
        // announced while it was down: each run watches again, then asks `due`.
        deps.server.onReconnected(() => dueJob?.wake()),
      ];
      unsubscribe = () => {
        for (const off of unsubscribes) off();
      };
      dueJob = scheduleDue();
      await refresh();
      // Claiming starts once every workspace that exists is served: an item of
      // one not served is settled unrun.
      if (!stopped) claimJob = scheduleClaim();
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      stopping.abort();
      unsubscribe?.();
      // No run of either job starts from here; one in flight settles within the grace.
      const cancelled = [dueJob?.cancel(), claimJob?.cancel()];
      for (const run of running.values()) run.stop("shutdown");
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...inflight, ...cancelled]),
        new Promise((resolve) => {
          timer = setTimeout(resolve, SHUTDOWN_GRACE_MS);
        }),
      ]);
      clearTimeout(timer);
      for (const runId of [...holds.keys()]) releaseHold(runId);
      for (const st of served.values()) await st.closeWatch?.().catch(() => {});
      served.clear();
    },
    serve,
    async drop(workspaceId) {
      const st = served.get(workspaceId);
      served.delete(workspaceId);
      await st?.closeWatch?.().catch(() => {});
      for (const run of running.values()) {
        if (run.workspaceId === workspaceId) run.stop("cancelled");
      }
      for (const [runId, held] of holds) {
        if (held.workspaceId === workspaceId) releaseHold(runId);
      }
    },
  };
}
