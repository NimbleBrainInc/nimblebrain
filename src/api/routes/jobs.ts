import { Hono } from "hono";
import type { Runtime } from "../../runtime/runtime.ts";
import { reportJobs } from "../../scheduling/report.ts";
import type { JobsResponse } from "../schemas/responses.ts";
import { json } from "../types.ts";

/**
 * GET /jobs — the scheduler's job list: each job's slots (a keyed job's key is
 * a workspace id), whether it must run in one process, its last run and its next.
 *
 * Bare path (not under /v1), like /metrics, so the web Caddy proxy does not
 * forward it publicly; read in-cluster by an operator. Unauthenticated, like
 * /metrics: it is meant to be reachable only inside the cluster. A person
 * reads the same list through `nb__status` scope `jobs`, which is org admins only.
 */
export function jobsRoutes(runtime: Runtime) {
  return new Hono().get("/jobs", () =>
    json<JobsResponse>({ jobs: reportJobs(runtime.getScheduler().status()) }),
  );
}
