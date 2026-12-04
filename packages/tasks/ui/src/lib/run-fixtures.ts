/**
 * For tests: the recorded fields a run needs to read as a given label
 * (`runLabel`), so a fixture names the reading it is about. Needs review is
 * an incomplete run here; a test about tool failures sets them itself. A label
 * this map does not know becomes an execution of that name, which reads as
 * itself.
 */
const EXECUTION: Record<string, string> = {
  Succeeded: "completed",
  "Poor result": "completed",
  "Needs review": "incomplete",
  Failed: "failed",
  Skipped: "skipped",
  Cancelled: "cancelled",
  Queued: "queued",
  Running: "running",
};

/** A run record's fields (`runs`, `run_result`) that read as `label`. */
export function runAs(label: string): { execution: string; assessment?: { verdict: string } } {
  return {
    execution: EXECUTION[label] ?? label,
    ...(label === "Poor result" ? { assessment: { verdict: "fail" } } : {}),
  };
}

/** A last run's or a `stats` row's fields that read as `label`. */
export function lastAs(label: string): { execution: string; verdict?: string } {
  return {
    execution: EXECUTION[label] ?? label,
    ...(label === "Poor result" ? { verdict: "fail" } : {}),
  };
}
