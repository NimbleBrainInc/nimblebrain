/**
 * The worker process: one job on stdin, one answer on stdout, then it exits. `pool.ts` starts
 * one per load and per query, watches its memory and time, and kills it past either, so neither
 * a file nor a query can hold the server. It inherits no environment but PATH.
 */

import { Console } from "node:console";
import { convert, JobError, jobError, query } from "./engine.ts";
import type { Failure, Job, Results } from "./jobs.ts";
import { describe } from "./profile.ts";

function run(job: Job): Promise<Results[Job["op"]]> {
  if (job.op === "convert") return convert(job.path, job.kind, job.out, job.limits);
  if (job.op === "describe") return describe(job.table, job.limits);
  return query(job.tables, job.sql, job.limits);
}

async function answer(job: Job): Promise<{ ok: true; result: Results[Job["op"]] } | Failure> {
  try {
    return { ok: true, result: await run(job) };
  } catch (err) {
    const { code, message } = jobError(err);
    // The engine's word on the caller's own SQL comes wrapped; unwrapped, the fault is here.
    if (code === "query_failed" && !(err instanceof JobError)) throw err;
    return { ok: false, code, error: message };
  }
}

if (import.meta.main) {
  // stdout is the answer alone: whatever a parser prints goes to stderr.
  const toStderr = new Console({ stdout: process.stderr, stderr: process.stderr });
  for (const method of ["log", "info", "warn", "error", "debug", "trace"] as const) {
    console[method] = toStderr[method].bind(toStderr);
  }
  let text = "";
  process.stdin.setEncoding("utf-8");
  process.stdin.on("data", async (chunk: string) => {
    text += chunk;
    if (!text.endsWith("\n")) return;
    const done = JSON.stringify(await answer(JSON.parse(text) as Job));
    process.stdout.write(done, () => process.exit(0));
  });
  // The server holds stdin open while it waits, so its end means the server is gone.
  process.stdin.on("end", () => process.exit(1));
}
