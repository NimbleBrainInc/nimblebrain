/**
 * How a run reads, derived from what the contract records of it: its
 * `execution`, its assessment's `verdict`, and the tool failures it never
 * recovered from. The run carries no word of its own, so every list, badge,
 * strip and board reads it through `runLabel` and `outcomeOf`, and a run reads
 * the same everywhere.
 *
 * Two levels: the label (Succeeded, Poor result, Needs review, ...) is
 * precise and stays on the run's own page and a batch's results; the outcome
 * is the three words a person acts on (it worked, it needs you, it didn't
 * work).
 */
import type { RunLabel } from "../types.ts";

/** What a run's reading is derived from, in any of the shapes the contract returns it. */
export interface RunReading {
  /** queued, running, skipped, completed, incomplete, failed or cancelled; another value is unknown. */
  execution: string;
  /** A run's assessment (`runs`, `run_result`). */
  assessment?: { verdict?: string };
  /** The verdict as a record, a `stats` row or a batch item carries it. */
  verdict?: string;
  unrecoveredToolFailures?: string[];
  /** Completed but may have left work undone (a tool failure never recovered from, or told to wrap up at a limit). */
  degraded?: boolean;
}

const FIXED: Record<string, RunLabel> = {
  queued: "Queued",
  running: "Running",
  skipped: "Skipped",
  cancelled: "Cancelled",
  failed: "Failed",
};

/**
 * The one label a run reads as. A run that left a deliverable reads Poor
 * result when its assessment failed, Needs review when it stopped short
 * (incomplete), left a tool failure unrecovered or is marked degraded, else
 * Succeeded. An
 * execution this build does not know reads as itself: shown verbatim, ended,
 * and neither a success nor a failure.
 */
export function runLabel(run: RunReading): string {
  const { execution } = run;
  const fixed = FIXED[execution];
  if (fixed) return fixed;
  if (execution !== "completed" && execution !== "incomplete") return execution;
  if ((run.assessment?.verdict ?? run.verdict) === "fail") return "Poor result";
  if (execution === "incomplete") return "Needs review";
  if (run.unrecoveredToolFailures?.length || run.degraded) return "Needs review";
  return "Succeeded";
}

/** A reading's label, or nothing for a record with no execution yet (a batch item not run). */
export function labelOf(
  run: (Omit<RunReading, "execution"> & { execution?: string }) | undefined,
): string | undefined {
  return run?.execution ? runLabel({ ...run, execution: run.execution }) : undefined;
}

/** Whether a run didn't work: it failed, or its result failed its assessment. */
export function isFailure(run: RunReading): boolean {
  const label = runLabel(run);
  return label === "Failed" || label === "Poor result";
}

export type OutcomeTone = "success" | "warning" | "danger" | "muted" | "active";

export interface Outcome {
  word: string;
  tone: OutcomeTone;
  /** Why, when the label alone says it. */
  reason?: string;
}

const OUTCOME: Record<RunLabel, Outcome> = {
  Succeeded: { word: "Done", tone: "success" },
  "Needs review": { word: "Needs you", tone: "warning" },
  "Poor result": {
    word: "Didn't work",
    tone: "danger",
    reason: "The output didn't match the expected shape.",
  },
  Failed: { word: "Didn't work", tone: "danger" },
  Skipped: { word: "Didn't run", tone: "muted" },
  Cancelled: { word: "Stopped", tone: "muted" },
  Queued: { word: "Waiting", tone: "muted" },
  Running: { word: "Running", tone: "active" },
};

/** The plain outcome of a run label; a label this build does not know reads as itself, muted. */
export function outcomeOf(label: string): Outcome {
  return (OUTCOME as Record<string, Outcome>)[label] ?? { word: label, tone: "muted" };
}
