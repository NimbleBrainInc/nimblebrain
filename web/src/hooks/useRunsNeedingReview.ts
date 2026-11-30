import { useEffect, useState } from "react";
import { callTool } from "../api/client";
import { parseToolResponse } from "../lib/tool-response";

/** How many runs the overview reads to count; past this it shows the cap. */
export const REVIEW_LIMIT = 50;

interface Loaded {
  workspaceId: string;
  count: number;
}

/** A run as `tasks__runs` answers it, in the fields this count reads. */
interface RunRow {
  execution?: string;
  assessment?: { verdict?: string };
  unrecoveredToolFailures?: string[];
}

/**
 * Whether an ended run waits for a person: it stopped at a limit with a partial result, or
 * completed with a tool failure it never recovered from. A deliverable that failed its
 * schema is its own case (`verdict: "fail"`), not this one. Read from the contract's
 * `execution` and `verdict`, never from a label, whose words are a screen's.
 */
export function needsReview(run: RunRow): boolean {
  if (run.assessment?.verdict === "fail") return false;
  if (run.execution === "incomplete") return true;
  return run.execution === "completed" && (run.unrecoveredToolFailures?.length ?? 0) > 0;
}

/**
 * How many of the member's automation runs in this workspace wait for a person
 * (`needsReview`, over `tasks__runs` filtered on `execution`), or `null` until it loads for
 * this workspace. A failed read is 0: the count is a shortcut, and the Scheduled page is the
 * place that reports errors.
 *
 * The call names the workspace rather than riding the active one, and a result
 * is kept with the workspace it was fetched for, so a count from one workspace
 * never paints under another mid-switch.
 */
export function useRunsNeedingReview(workspaceId: string | undefined): number | null {
  const [loaded, setLoaded] = useState<Loaded | null>(null);

  useEffect(() => {
    if (!workspaceId) return;
    let cancelled = false;
    const page = (execution: "incomplete" | "completed") =>
      callTool("tasks", "runs", { execution, limit: REVIEW_LIMIT }, { workspaceId }).then((res) =>
        parseToolResponse<{ runs: RunRow[] }>(res).runs.filter(needsReview),
      );
    Promise.all([page("incomplete"), page("completed")])
      .then(([partial, failing]) => Math.min(partial.length + failing.length, REVIEW_LIMIT))
      .catch(() => 0)
      .then((count) => {
        if (!cancelled) setLoaded({ workspaceId, count });
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceId]);

  return workspaceId != null && loaded?.workspaceId === workspaceId ? loaded.count : null;
}
