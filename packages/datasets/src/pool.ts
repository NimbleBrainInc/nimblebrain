/**
 * Runs each job in a process of its own (`worker.ts`), a few at a time, and kills one that
 * passes its time or memory (CONTRACT.md §4). The kill is the limit: the engine can run long
 * past a request to stop, so nothing here asks.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ToolCallError } from "../../server-sdk/src/index.ts";
import type { Answer, EngineLimits, Job, Results } from "./jobs.ts";

export interface Limits {
  /** How many jobs run at once. */
  concurrency: number;
  /** How long a job waits for its turn before it is `busy`, in ms. */
  waitMs: number;
  /** How long a job may run, in ms. */
  timeMs: number;
  /** The resident memory past which a job's process is killed, in bytes. */
  memoryBytes: number;
  engine: EngineLimits;
}

const MIB = 1024 * 1024;

/** Below either process's own bound, so a query too large for it fails with a reason instead. */
const ENGINE: EngineLimits = { engineMemoryBytes: 256 * MIB, threads: 2 };

/**
 * Reading files into grids: one at a time, with the memory a workbook needs, which is many times
 * its size on disk.
 */
export const LOAD_LIMITS: Limits = {
  concurrency: 1,
  waitMs: 30_000,
  timeMs: 30_000,
  memoryBytes: 1024 * MIB,
  engine: ENGINE,
};

/** Queries and descriptions, which read only grids. */
export const QUERY_LIMITS: Limits = {
  concurrency: 2,
  waitMs: 10_000,
  timeMs: 10_000,
  memoryBytes: 512 * MIB,
  engine: ENGINE,
};

/** How often a process's memory is read. */
const WATCH_MS = 25;
/** The most a process may write; an answer is far smaller. */
const MAX_OUTPUT = 4 * MIB;
const WORKER = fileURLToPath(new URL("./worker.ts", import.meta.url));

type JobOf<Op extends Job["op"]> = Omit<Extract<Job, { op: Op }>, "limits">;

export class Pool {
  readonly #limits: Limits;
  #running = 0;
  readonly #waiting: Array<() => void> = [];

  constructor(limits: Limits) {
    this.#limits = limits;
  }

  /** Run one job when its turn comes and answer its result, or throw its public error. */
  async run<Op extends Job["op"]>(job: JobOf<Op>, signal?: AbortSignal): Promise<Results[Op]> {
    await this.#turn();
    try {
      const text = await runWorker({ ...job, limits: this.#limits.engine }, this.#limits, signal);
      const answer = JSON.parse(text) as Answer<Op>;
      if (!answer.ok) throw new ToolCallError(answer.code, answer.error);
      return answer.result;
    } finally {
      // The turn goes straight to the next in line, so no later call can take it first.
      const next = this.#waiting.shift();
      if (next) next();
      else this.#running--;
    }
  }

  async #turn(): Promise<void> {
    if (this.#running < this.#limits.concurrency) {
      this.#running++;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const go = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.#waiting.splice(this.#waiting.indexOf(go), 1);
        reject(new ToolCallError("busy", "too many queries are running: try again shortly"));
      }, this.#limits.waitMs);
      this.#waiting.push(go);
    });
  }
}

/** What a caller can do about a job stopped at its limit. */
const ADVICE: Record<Job["op"], string> = {
  convert: "the file is too large to read here; a smaller part of it, or a CSV export, may load",
  describe: "the table is too large to describe",
  query: "filter first, join on a key, or select less",
};

/** Run the worker on one job and answer what it wrote. */
async function runWorker(
  job: { op: Job["op"] },
  { timeMs, memoryBytes }: Limits,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const child = Bun.spawn([process.execPath, "--no-env-file", "--smol", WORKER], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
    // JSC sizes its heap to the RAM it is told it has, so it collects before the watch kills.
    env: {
      PATH: process.env.PATH ?? "",
      TZ: "UTC",
      BUN_JSC_forceRAMSize: String(memoryBytes),
    },
  });
  let stopped: Error | null = null;
  const stop = (why: Error) => {
    stopped ??= why;
    child.kill("SIGKILL");
  };
  const limit = (what: string) =>
    new ToolCallError("limit_exceeded", `stopped at the ${what} limit: ${ADVICE[job.op]}`);
  const aborted = () => stop(new ToolCallError("limit_exceeded", "the call was cancelled"));
  signal?.addEventListener("abort", aborted, { once: true });
  const timer = setTimeout(() => stop(limit(`${timeMs / 1000}-second`)), timeMs);
  let done = false;
  const watch = (async () => {
    while (!done) {
      const rss = await residentBytes(child.pid);
      if (rss !== null && rss > memoryBytes) stop(limit("memory"));
      await Bun.sleep(WATCH_MS);
    }
  })();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    // Left open: the worker reads its end as this server being gone.
    child.stdin.write(`${JSON.stringify(job)}\n`);
    child.stdin.flush();
    for await (const chunk of child.stdout) {
      length += chunk.length;
      if (length > MAX_OUTPUT) stop(new Error("the worker wrote past its output bound"));
      else chunks.push(chunk);
    }
    await child.exited;
  } finally {
    done = true;
    clearTimeout(timer);
    signal?.removeEventListener("abort", aborted);
    child.kill("SIGKILL");
    await watch;
  }
  if (stopped) throw stopped;
  if (child.exitCode !== 0) throw new Error(`the worker exited with ${child.exitCode}`);
  return Buffer.concat(chunks).toString("utf-8");
}

/**
 * The resident memory of process `pid`, in bytes, or null once it is gone. Linux reads
 * `/proc`; elsewhere `ps` answers it.
 */
async function residentBytes(pid: number): Promise<number | null> {
  if (process.platform === "linux") {
    try {
      const status = readFileSync(`/proc/${pid}/status`, "utf-8");
      const kb = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status)?.[1];
      return kb === undefined ? null : Number(kb) * 1024;
    } catch {
      return null;
    }
  }
  const ps = Bun.spawn(["ps", "-o", "rss=", "-p", String(pid)], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const text = (await new Response(ps.stdout).text()).trim();
  await ps.exited;
  return text === "" ? null : Number(text) * 1024;
}
