/**
 * The addresses of what this server's screen shows: a run, a task, a batch. A notice carries
 * one (CONTRACT.md §11), the server advertises each shape as a resource template so a host
 * finds the screen that opens it, and a read answers it to its owner alone.
 */

const RUN = "tasks://runs/";
const TASK = "tasks://tasks/";
const BATCH = "tasks://batches/";

export const runUri = (id: string) => `${RUN}${id}`;
export const taskUri = (id: string) => `${TASK}${id}`;
export const batchUri = (id: string) => `${BATCH}${id}`;

export const RESOURCE_TEMPLATES = [
  { uriTemplate: `${RUN}{runId}`, name: "A scheduled task's run", mimeType: "application/json" },
  { uriTemplate: `${TASK}{taskId}`, name: "A scheduled task", mimeType: "application/json" },
  {
    uriTemplate: `${BATCH}{batchId}`,
    name: "A batch of scheduled task runs",
    mimeType: "application/json",
  },
];

/** The public read that answers `uri`, or null when it is none of these. */
export function readOf(
  uri: string,
): { tool: "run_result" | "status" | "batch"; args: Record<string, string> } | null {
  const id = (prefix: string) => (uri.startsWith(prefix) ? uri.slice(prefix.length) : "");
  const runId = id(RUN);
  if (runId) return { tool: "run_result", args: { runId } };
  const taskId = id(TASK);
  if (taskId) return { tool: "status", args: { taskId } };
  const batchId = id(BATCH);
  if (batchId) return { tool: "batch", args: { batchId } };
  return null;
}
