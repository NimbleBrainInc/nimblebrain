/**
 * The purge reconcile as a scheduler job: when deleted workspaces are purged.
 * What one pass does is `Runtime.purgeDeletedWorkspaces` (`src/workspace/AGENTS.md`,
 * "Deleted workspaces"); this module owns only its timing.
 */

import type { JobHandle, Scheduler } from "../scheduling/types.ts";

/** How often the purge reconcile runs after the one at boot. */
export const WORKSPACE_PURGE_INTERVAL_MS = 60 * 60_000;

/**
 * How long one purge pass may take before its run counts as an overrun. The
 * purge ignores the abort: every step is idempotent, so it finishes, and the
 * overrun only marks a pass that took this long.
 */
export const WORKSPACE_PURGE_DEADLINE_MS = 30 * 60_000;

/**
 * Register the job `workspace.purge`: one pass at boot, then every
 * {@link WORKSPACE_PURGE_INTERVAL_MS}. Exclusive, since two processes would
 * purge one store; every step of a pass is idempotent, so a pass the deadline
 * marks still finishes.
 */
export function schedulePurgeReconcile(
  scheduler: Scheduler,
  purge: () => Promise<unknown>,
): JobHandle {
  return scheduler.register({
    name: "workspace.purge",
    atBoot: true,
    every: WORKSPACE_PURGE_INTERVAL_MS,
    jitter: 0,
    deadlineMs: WORKSPACE_PURGE_DEADLINE_MS,
    exclusive: true,
    run: async () => {
      await purge();
    },
  });
}
