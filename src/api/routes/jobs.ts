import { Hono } from "hono";
import type { Runtime } from "../../runtime/runtime.ts";
import { summarizeJobs } from "../../scheduling/report.ts";
import type { JobsResponse } from "../schemas/responses.ts";
import { json } from "../types.ts";

/**
 * GET /jobs — the scheduler's jobs, one entry each with its slots folded
 * together (`summarizeJobs`): how many slots it holds and runs, the worst last
 * outcome, how many are failing, the oldest last run and the earliest next.
 *
 * Bare path (not under /v1), like /metrics, so the web Caddy proxy does not
 * forward it publicly; read in-cluster by an operator. Unauthenticated, like
 * /metrics, so it shows nothing /metrics does not: never a key, since a keyed
 * job's key is a workspace id. The per-slot list, keys included, is
 * `nb__status` scope `jobs`, for org admins only.
 */
export function jobsRoutes(runtime: Runtime) {
  return new Hono().get("/jobs", () =>
    json<JobsResponse>({ jobs: summarizeJobs(runtime.getScheduler().status()) }),
  );
}
