/**
 * The scheduler's job list as operators read it, from `Scheduler.status()`,
 * with each time as an ISO 8601 string: `reportJobs`, one entry per slot with
 * its key, for `nb__status` scope `jobs`, which only an org admin may read,
 * since a key names a workspace. Without sign-in, the jobs are read only as
 * metrics, labelled by job name (`types.ts`, Metrics).
 */

import type { JobOutcome, JobStatus } from "./types.ts";

/** One slot of a job, as an operator reads it. */
export interface JobReport {
  name: string;
  /** Present for a keyed job's slot. */
  key?: string;
  exclusive: boolean;
  running: boolean;
  lastStart: string | null;
  lastEnd: string | null;
  outcome: JobOutcome | null;
  failures: number;
  nextAt: string | null;
}

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

/** The job list, one entry per slot, in `status()` order. */
export function reportJobs(statuses: readonly JobStatus[]): JobReport[] {
  return statuses.map((s) => ({
    name: s.name,
    ...(s.key !== undefined ? { key: s.key } : {}),
    exclusive: s.exclusive,
    running: s.running,
    lastStart: iso(s.lastStart),
    lastEnd: iso(s.lastEnd),
    outcome: s.outcome,
    failures: s.failures,
    nextAt: iso(s.nextAt),
  }));
}

/** The job list as text: one line per slot. */
export function formatJobs(reports: readonly JobReport[]): string {
  if (reports.length === 0) return "No jobs are registered.";
  const lines = ["## Jobs"];
  for (const r of reports) {
    const name = r.key !== undefined ? `${r.name} [${r.key}]` : r.name;
    const parts = [
      r.exclusive ? "exclusive" : "any process",
      r.running ? "running" : `next ${r.nextAt ?? "not planned"}`,
      `last ${r.outcome ?? "never run"}${r.lastEnd ? ` at ${r.lastEnd}` : ""}`,
    ];
    if (r.failures > 0) parts.push(`${r.failures} consecutive failure(s)`);
    lines.push(`- ${name}: ${parts.join("; ")}`);
  }
  return lines.join("\n");
}
