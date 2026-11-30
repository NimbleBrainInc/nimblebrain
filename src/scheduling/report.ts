/**
 * The scheduler's job list as operators read it, from `Scheduler.status()`,
 * with each time as an ISO 8601 string, at two grains:
 *
 * - `reportJobs`, one entry per slot with its key: for `nb__status` scope
 *   `jobs`, which only an org admin may read, since a key names a workspace.
 * - `summarizeJobs`, one entry per job with no key: for `GET /jobs`, which
 *   answers without sign-in and so shows nothing `/metrics` does not.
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

/** One job, its slots folded together: nothing that names a key. */
export interface JobSummary {
  name: string;
  exclusive: boolean;
  /** Whether the job runs one slot per key. */
  keyed: boolean;
  /** How many slots the job holds now (1 for a job that is not keyed). */
  slots: number;
  /** How many slots have a run in flight. */
  running: number;
  /** The worst last outcome among the slots (`deadline`, then `error`, `not_owner`, `ok`); null before any ran. */
  worstOutcome: JobOutcome | null;
  /** How many slots' last runs threw or overran (their `failures` above 0). */
  failing: number;
  /** The earliest `lastEnd` among the slots that have run: the slot longest without a run. */
  oldestLastEnd: string | null;
  /** The earliest planned next run among the slots. */
  earliestNextAt: string | null;
}

const OUTCOME_RANK: Record<JobOutcome, number> = { ok: 0, not_owner: 1, error: 2, deadline: 3 };

function worse(a: JobOutcome | null, b: JobOutcome | null): JobOutcome | null {
  if (a === null) return b;
  if (b === null) return a;
  return OUTCOME_RANK[b] > OUTCOME_RANK[a] ? b : a;
}

function earlier(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

/**
 * One entry per job, in `status()` order, folding its slots together. A keyed
 * job with no keys holds no slot, so it has no entry.
 */
export function summarizeJobs(statuses: readonly JobStatus[]): JobSummary[] {
  const byName = new Map<
    string,
    Omit<JobSummary, "oldestLastEnd" | "earliestNextAt"> & {
      lastEnd: number | null;
      nextAt: number | null;
    }
  >();
  for (const s of statuses) {
    const job = byName.get(s.name) ?? {
      name: s.name,
      exclusive: s.exclusive,
      keyed: s.key !== undefined,
      slots: 0,
      running: 0,
      worstOutcome: null,
      failing: 0,
      lastEnd: null,
      nextAt: null,
    };
    job.slots++;
    if (s.running) job.running++;
    job.worstOutcome = worse(job.worstOutcome, s.outcome);
    if (s.failures > 0) job.failing++;
    job.lastEnd = earlier(job.lastEnd, s.lastEnd);
    job.nextAt = earlier(job.nextAt, s.nextAt);
    byName.set(s.name, job);
  }
  return [...byName.values()].map(({ lastEnd, nextAt, ...job }) => ({
    ...job,
    oldestLastEnd: iso(lastEnd),
    earliestNextAt: iso(nextAt),
  }));
}
