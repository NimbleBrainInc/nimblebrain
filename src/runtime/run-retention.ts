/**
 * Run retention as a scheduler job: how long ended runs are kept. The operator
 * sets the period (`runs.retentionDays`), the kernel turns it into a cutoff,
 * and the bound tasks implementation deletes what ended before it
 * (`delete_runs`, `contracts/tasks/CONTRACT.md` §5.8). The implementation
 * removes nothing by age on its own, so this job is the only thing that ages
 * a run out.
 *
 * A deletion is permanent, so the first pass waits: the boot delay is the
 * window in which an operator who shortened the period by mistake can stop the
 * process and put it back.
 */

import { log } from "../observability/log.ts";
import type { BoundServer } from "../plugins/bound-servers.ts";
import type { JobHandle, Scheduler } from "../scheduling/types.ts";

const DAY_MS = 24 * 60 * 60_000;
const MINUTE_MS = 60_000;

/** How often each workspace's ended runs are aged out. */
export const RUN_RETENTION_INTERVAL_MS = DAY_MS;
/** How long after boot a workspace's first pass waits, plus up to the spread. */
export const RUN_RETENTION_BOOT_DELAY_MS = 10 * MINUTE_MS;
export const RUN_RETENTION_BOOT_SPREAD_MS = 10 * MINUTE_MS;
/** How long one run of the job may take before it counts as an overrun. */
export const RUN_RETENTION_DEADLINE_MS = 10 * MINUTE_MS;
/** The deadline of one `delete_runs` call. */
export const DELETE_RUNS_DEADLINE_MS = MINUTE_MS;
/** How long one run keeps calling before it lets the next workspace go. */
export const RUN_RETENTION_YIELD_AFTER_MS = 5 * MINUTE_MS;
/** How soon a workspace that yielded with more to delete is taken up again. */
export const RUN_RETENTION_RESUME_MS = MINUTE_MS;

/** What the job reaches. */
export interface RunRetentionDeps {
  /** The bound tasks server's contract client. */
  call: BoundServer["call"];
  /** The operator's period, `runs.retentionDays`. */
  retentionDays: number;
  /** Every live workspace now; never a deleted one. */
  workspaceIds(): Promise<string[]>;
  /** Whether the workspace is deleted: a tombstone, restorable whole until its purge. */
  isDeleted(workspaceId: string): boolean;
  /** Epoch milliseconds. */
  now?: () => number;
}

/** `delete_runs`' answer, which `BoundServer.call` holds to the contract's output schema. */
interface DeleteRunsAnswer {
  removed: { runs: number; tasks: number };
  more: boolean;
}

/**
 * Register the job `runs.retention`, keyed by live workspace, one at a time:
 * each pass computes one cutoff and calls `delete_runs` with it until the
 * answer says no more. Exclusive, since two processes would do the same work
 * twice; overlapping calls are harmless (§5.8). A failed call throws: the
 * batches before it stand, the metrics show it, and the next pass continues.
 */
export function scheduleRunRetention(scheduler: Scheduler, deps: RunRetentionDeps): JobHandle {
  return scheduler.register({
    name: "runs.retention",
    atBoot: {
      delayMs: RUN_RETENTION_BOOT_DELAY_MS,
      spreadMs: RUN_RETENTION_BOOT_SPREAD_MS,
    },
    every: RUN_RETENTION_INTERVAL_MS,
    deadlineMs: RUN_RETENTION_DEADLINE_MS,
    exclusive: true,
    keys: () => deps.workspaceIds(),
    concurrency: 1,
    run: async ({ key, signal }) => (key ? retainWorkspace(deps, key, signal) : undefined),
  });
}

async function deleteRuns(
  deps: RunRetentionDeps,
  workspaceId: string,
  endedBefore: string,
  signal: AbortSignal,
): Promise<DeleteRunsAnswer> {
  const answer = await deps.call(
    "delete_runs",
    { endedBefore },
    { workspaceId },
    { signal, deadlineMs: DELETE_RUNS_DEADLINE_MS },
  );
  // biome-ignore lint/plugin/double-cast: `BoundServer.call` answers only what holds to `delete_runs`' output schema, which the type states
  return answer as unknown as DeleteRunsAnswer;
}

/** One pass over a workspace. */
async function retainWorkspace(
  deps: RunRetentionDeps,
  workspaceId: string,
  signal: AbortSignal,
): Promise<{ nextAt?: number }> {
  const now = deps.now ?? Date.now;
  // The keys are listed once a day: a workspace deleted since is skipped here.
  if (deps.isDeleted(workspaceId)) return {};
  const start = now();
  const endedBefore = new Date(start - deps.retentionDays * DAY_MS).toISOString();
  log.info("[run-retention] deleting runs that ended before the cutoff", {
    workspaceId,
    endedBefore,
    retentionDays: deps.retentionDays,
  });
  const removed = { runs: 0, tasks: 0 };
  let more = true;
  try {
    while (more && !deps.isDeleted(workspaceId)) {
      if (now() - start >= RUN_RETENTION_YIELD_AFTER_MS) {
        return { nextAt: now() + RUN_RETENTION_RESUME_MS };
      }
      const answer = await deleteRuns(deps, workspaceId, endedBefore, signal);
      removed.runs += answer.removed.runs;
      removed.tasks += answer.removed.tasks;
      more = answer.more;
      if (more && answer.removed.runs + answer.removed.tasks === 0) {
        throw new Error("delete_runs answered more with nothing removed");
      }
    }
    return {};
  } finally {
    log.info("[run-retention] deleted ended runs", { workspaceId, ...removed, more });
  }
}
