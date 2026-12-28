/**
 * The tasks contract's public outputs as this screen reads them
 * (`schemas/contracts/tasks/v1/contract.json`, `<tool>_output`). Outputs are
 * open: a field may be absent, and a value of a named set (execution, a
 * batch's state, a verdict, …) may be one this screen does not know, which it
 * shows verbatim and treats as unknown (CONTRACT.md §4). So those are typed as
 * strings, with the known values as constants beside them. No run carries a
 * word of its own: the screen derives it (`runLabel`, `lib/outcome.ts`).
 */

/** A run's last outcome as a task record and a `list` row carry it. */
export interface LastRun {
  /** A {@link RunExecution}; another value is unknown. */
  execution: string;
  /** pass, fail, uncertain or not_assessed; another value is unknown. */
  verdict?: string;
  unrecoveredToolFailures?: string[];
  /** Completed but may have left work undone (a tool failure never recovered from, or told to wrap up at a limit): it needs review. */
  degraded?: boolean;
}

/** A schedule in the form it was written: exactly one of these key sets. */
export interface ScheduleForm {
  cron?: string;
  timezone?: string;
  at?: string;
  intervalMs?: number;
  match?: { source?: string; name?: string; level?: string };
  debounceMs?: number;
  maxFiresPerHour?: number;
}

export interface TokenBudget {
  maxInputTokens?: number;
  maxOutputTokens?: number;
  period?: string;
}

/** One row of `list`. */
export interface TaskSummary {
  id: string;
  name: string;
  enabled: boolean;
  description?: string;
  scheduleHuman?: string;
  /** cron, interval, event, once or none; another value is unknown. */
  scheduleType?: string;
  kind?: string;
  /** Set when a once schedule has fired or missed its time (inert until re-armed). */
  onceDone?: { at: string; outcome: string };
  runCount?: number;
  lastRunAt?: string;
  lastRun?: LastRun;
  nextRunAt?: string;
  disabledAt?: string;
  disabledReason?: string;
  /** Present when the task's runs take input. */
  inputSchema?: Record<string, unknown>;
  /** A one-off's: the start of its prompt. */
  promptPreview?: string;
}

/** A stored task, as `create`, `update` and `status` return it. */
export interface TaskDetail {
  id: string;
  name: string;
  enabled: boolean;
  /** The prompt every run starts from. */
  body: string;
  description?: string;
  /** Absent: no schedule (manual only). */
  schedule?: ScheduleForm;
  scheduleHuman?: string;
  kind?: string;
  onceDone?: { at: string; outcome: string };
  skills?: string[];
  /** The tool globs its runs may call; `["*"]` is every tool. */
  allowedTools: string[];
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  /** The tool calls made as its owner after each run that completes, in order. */
  deliver?: DeliverTarget[];
  maxIterations?: number;
  maxInputTokens?: number;
  maxRunDurationMs?: number;
  model?: string;
  thinkingEffort?: string;
  tokenBudget?: TokenBudget;
  budgetResetAt?: string;
  cumulativeInputTokens?: number;
  cumulativeOutputTokens?: number;
  ownerId?: string;
  workspaceId?: string;
  createdAt?: string;
  updatedAt?: string;
  runCount?: number;
  consecutiveErrors?: number;
  lastRunAt?: string;
  lastRun?: LastRun;
  nextRunAt?: string;
  disabledAt?: string;
  disabledReason?: string;
}

/**
 * One `deliver` target: a tool called as the task's owner after each completed
 * run, its input's strings using `{{task}}`, `{{headline}}`, `{{output}}` and `{{link}}`.
 */
export interface DeliverTarget {
  tool: string;
  input?: Record<string, unknown>;
}

/**
 * How one delivery target of a run ended (`run_result`'s `result.deliveries`),
 * in the definition's order; one still being tried is absent.
 */
export interface RunDelivery {
  tool: string;
  /** delivered, failed, denied or skipped; another value is unknown and shown verbatim. */
  status: string;
  attempts: number;
  /** Unless delivered: the host's class for why, never the tool's text. */
  error?: string;
}

/**
 * A delivery a connector in the workspace offers, as the host sends it (the
 * `deliveries` host-context key). `tool` is the name `deliver` and
 * `allowedTools` take.
 */
export interface DeliveryOffer {
  id: string;
  /** The connector's name, as a person knows it. */
  connector: string;
  /** What it does: "Email me the result". */
  label: string;
  description?: string;
  tool: string;
  input?: Record<string, unknown>;
}

/** A task's reasoning depth. */
export type ThinkingEffort = "low" | "medium" | "high" | "xhigh" | "max";

/** How a run ended, or that it has not. */
export type RunExecution =
  | "queued"
  | "running"
  | "skipped"
  | "completed"
  | "incomplete"
  | "failed"
  | "cancelled";

/** The one label a run reads as, derived from its execution and verdict (`runLabel`). */
export type RunLabel =
  | "Succeeded"
  | "Poor result"
  | "Needs review"
  | "Failed"
  | "Skipped"
  | "Cancelled"
  | "Queued"
  | "Running";

/**
 * What tool calls reported using: one row per server, meter, unit and cost currency. Decimal
 * strings, summed by the plugin exactly; the cost is never in `costUsd`.
 */
export interface ToolUsageRow {
  server: string;
  meter: string;
  /** request, result, page, token, check, second or byte; another value is shown as written. */
  unit: string;
  quantity: string;
  /** What the provider said it cost, in one ISO 4217 currency. */
  cost?: { amount: string; unit: string };
  entries?: number;
  unpricedEntries?: number;
}

/** A run, as every run surface returns it. */
export interface TaskRun {
  id: string;
  taskId: string;
  /** A {@link RunExecution}; another value is unknown and reads as ended. */
  execution: string;
  /** Its deliverable's assessment, once it has one. */
  assessment?: {
    /** pass, fail, uncertain or not_assessed; another value is unknown. */
    verdict: string;
    reason?: { code: string; message: string };
  };
  /** Absent only while queued. */
  startedAt?: string;
  completedAt?: string;
  trigger?: string;
  error?: string;
  transient?: boolean;
  resultPreview?: string;
  unrecoveredToolFailures?: string[];
  /** Completed but may have left work undone (a tool failure never recovered from, or told to wrap up at a limit): it needs review. */
  degraded?: boolean;
  /** Each tool in `unrecoveredToolFailures`, with the reason its last failed call failed. */
  toolFailures?: { name: string; errorReason?: string }[];
  inputTokens?: number;
  outputTokens?: number;
  iterations?: number;
  /** How many tool calls it made. */
  toolCalls?: number;
  costUsd?: number;
  unpricedCalls?: number;
  /** What its tool calls reported using; absent when none reported. */
  toolUsage?: ToolUsageRow[];
  spendAccountId?: string;
  /** The JSON input the run was given. */
  input?: unknown;
  idempotencyKey?: string;
  retryOf?: string;
  /** Set on a run that is an item of a batch. */
  batchId?: string;
  batchIndex?: number;
}

/** One tool call a run made, in call order; never its input or output. */
export interface RunToolCall {
  name: string;
  ok: boolean;
  errorReason?: string;
  ms?: number;
}

/** A file the run wrote, as the host recorded it. */
export interface RunFileRef {
  uri: string;
  name?: string;
}

/** A run's whole deliverable and what the host reported of it (`run_result`'s `result`). */
export interface TaskRunResultBody {
  completedAt: string;
  output: string;
  /** The deliverable parsed against the output schema. */
  structured?: unknown;
  error?: string;
  activityLog?: RunToolCall[];
  outputFiles?: RunFileRef[];
  usage?: { inputTokens?: number; outputTokens?: number; iterations?: number };
  stopReason?: string;
  skillsDelivered?: { name: string; loadedBy?: string; status?: string }[];
  /** How each delivery target ended. */
  deliveries?: RunDelivery[];
}

/** `run_result`. */
export interface RunResultData {
  run: TaskRun;
  result?: TaskRunResultBody;
  message?: string;
}

/** An ended run's result as the screens show it: the body, with the run's ids and derived reading. */
export interface TaskRunResult extends TaskRunResultBody {
  runId: string;
  taskId: string;
  execution: string;
  /** Derived from the run (`runLabel`). */
  label: string;
}

/** Whether a run has not ended yet. Any execution this screen does not know reads as ended. */
export function isOpenExecution(execution: string | undefined): boolean {
  return execution === "queued" || execution === "running";
}

/** How many of a batch's items are in each state. */
export interface BatchCounts {
  pending: number;
  queued: number;
  running: number;
  pass: number;
  fail: number;
  not_assessed: number;
  failed: number;
  skipped: number;
  cancelled: number;
}

/** A batch as the batch tools return it. */
export interface TaskBatch {
  id: string;
  taskId: string;
  /** running, paused, completed or cancelled; another value is unknown and not acted on. */
  state: string;
  counts: BatchCounts;
  name?: string;
  items?: number;
  /** Items with an outcome. */
  done?: number;
  /** pass / (pass + fail); absent before either. */
  passRate?: number;
  concurrency?: number;
  sharing?: number;
  budgetUsd?: number;
  costUsd?: number;
  /** What its items' runs' tool calls reported using, summed. */
  toolUsage?: ToolUsageRow[];
  stopWhen?: { minPassRate: number; afterItems: number };
  stopRuleDisarmed?: boolean;
  pause?: { reason: string; message?: string; at?: string };
  idempotencyKey?: string;
  createdAt?: string;
  updatedAt?: string;
  completedAt?: string;
}

/** One item's result row. */
export interface BatchItemResult {
  index: number;
  /** pending, queued, running or done; another value is unknown. */
  state: string;
  runId?: string;
  previousRunIds?: string[];
  execution?: string;
  verdict?: string;
  /** Completed but may have left work undone (a tool failure never recovered from, or told to wrap up at a limit): it needs review. */
  degraded?: boolean;
  inputSummary?: string;
  costUsd?: number;
  /** What its runs' tool calls reported using, summed across reruns. */
  toolUsage?: ToolUsageRow[];
  error?: string;
  errorCode?: string;
  output?: Record<string, string | number | boolean | null>;
  structured?: unknown;
  structuredOmitted?: boolean;
}

/** A run running or waiting (`upcoming`'s `running` and `queued` rows). */
export interface UpcomingRun {
  taskId: string;
  runId?: string;
  taskName?: string;
  startedAt?: string;
  queuedAt?: string;
  trigger?: string;
  batchId?: string;
  batchIndex?: number;
}

/** A run from `upcoming`, marked with the list it came from. */
export type LiveRun = UpcomingRun & { state: "running" | "queued" };

/** One scheduled fire. */
export interface UpcomingFire {
  taskId: string;
  at: string;
  taskName?: string;
  scheduleHuman?: string;
  scheduleType?: string;
  /** Past the window: the task's next fire, shown so a rare schedule is not missing. */
  beyondWindow?: boolean;
}

/** A schedule that fires too often to list each fire. */
export interface UpcomingFrequent {
  taskId: string;
  count: number;
  first: string;
  taskName?: string;
  scheduleHuman?: string;
  scheduleType?: string;
  /** `count` is a floor: a cron is counted only until it is known to be frequent. */
  countCapped?: boolean;
  /** Absent when `countCapped`. */
  last?: string;
}

/** A task that fires on events. */
export interface UpcomingEventTask {
  taskId: string;
  taskName?: string;
  enabled?: boolean;
  maxFiresPerHour?: number;
  firesLastHour?: number;
}

/** `upcoming`. */
export interface UpcomingData {
  running: UpcomingRun[];
  queued: UpcomingRun[];
  scheduled: UpcomingFire[];
  days?: number;
  windowEnd?: string;
  frequent?: UpcomingFrequent[];
  events?: UpcomingEventTask[];
}

/** One task's figures over a window (`stats`). */
export interface TaskStats {
  taskId: string;
  runs: number;
  pass: number;
  fail: number;
  passRate?: number;
  costUsd?: number;
  lastRun?: LastRun & { id: string; startedAt?: string };
  /** The newest runs, newest first (batch runs left out). */
  recent?: (LastRun & {
    id: string;
    startedAt?: string;
    error?: string;
    toolFailures?: { name: string; errorReason?: string }[];
  })[];
}
