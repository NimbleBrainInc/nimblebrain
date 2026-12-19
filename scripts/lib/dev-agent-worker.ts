/**
 * The nimblebrain-agent worker the dev launchers run beside the API (ADR-0086).
 *
 * `scripts/dev.ts` starts the pinned worker (the `nimblebrain-agent` dev
 * dependency, `serve`) on loopback and points the API at it with
 * `NB_AGENT_RUNTIME=nimblebrain-agent` and `NB_AGENT_RUNTIME_URL`, unless the
 * developer chose a runtime: an `execution` block in the workdir's
 * `nimblebrain.json`, `--native`, or an `NB_AGENT_RUNTIME` in the environment
 * (shell or `.env`). Then no worker starts and the runtime runs as configured.
 * The file's `execution` wins whole, as the runtime reads it
 * (`src/config/agent-runtime.ts`), so `--native` does not override it.
 * `--native` (or `NB_AGENT_RUNTIME=native`) is temporary: it goes when the
 * in-process engine does.
 *
 * The worker runs with `NB_AGENT_AUTH=none`, which it accepts only on loopback;
 * under the dev identity provider the launcher writes, the runtime sends no
 * connection credential. Its environment holds no provider key: the runtime
 * routes each provider to it per connection (`providers/set`).
 */

import { realpathSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { type CliFlags, loadConfig } from "../../src/cli/config.ts";
import { AGENT_RUNTIME_ENV } from "../../src/config/agent-runtime.ts";
import type { RuntimeConfig } from "../../src/runtime/types.ts";

export const AGENT_WORKER_HOST = "127.0.0.1";

/** The worker's port is the API port plus this, so each launcher's pair stays apart. */
export const AGENT_PORT_OFFSET = 100;

/** The pinned dev dependency's bin link, from the repo root. */
export function pinnedAgentBin(repoRoot: string): string {
  return join(repoRoot, "node_modules", ".bin", "nimblebrain-agent");
}

export type AgentWorkerPlan =
  | { start: true }
  | {
      start: false;
      /** Why no worker starts, for the launcher's output. */
      reason: string;
      /** Env the API gets in place of the worker's: `NB_AGENT_RUNTIME=native` for `--native`. */
      apiEnv: Record<string, string>;
    };

/**
 * The workdir config as the launcher reads it: `loadConfig` with the
 * agent-runtime variables hidden, so `execution` is what `nimblebrain.json`
 * (or its override file) sets and never one the environment implies. The API
 * still reads the environment when it boots.
 */
export function loadLauncherConfig(flags: CliFlags): RuntimeConfig {
  const names = Object.values(AGENT_RUNTIME_ENV);
  const saved = names.map((name) => [name, process.env[name]] as const);
  for (const name of names) delete process.env[name];
  try {
    return loadConfig(flags);
  } finally {
    for (const [name, value] of saved) if (value !== undefined) process.env[name] = value;
  }
}

/**
 * Whether the launcher starts a worker. `native` is the `--native` flag;
 * `execution` is the file's own `execution` block (`loadLauncherConfig`).
 */
export function planAgentWorker(
  env: Record<string, string | undefined>,
  execution: unknown,
  native: boolean,
): AgentWorkerPlan {
  // Checked first: the runtime lets a file's `execution` win over any
  // `NB_AGENT_RUNTIME`, `native` included, so the launcher reports that.
  if (execution !== undefined) {
    return {
      start: false,
      reason: native
        ? "nimblebrain.json sets execution, which wins over --native; no worker starts"
        : "nimblebrain.json sets execution, so no worker starts",
      apiEnv: {},
    };
  }
  if (native) {
    return {
      start: false,
      reason: "--native: the in-process engine, no worker",
      apiEnv: { NB_AGENT_RUNTIME: "native" },
    };
  }
  const runtime = env.NB_AGENT_RUNTIME?.trim();
  if (runtime) {
    return {
      start: false,
      reason: `NB_AGENT_RUNTIME=${runtime} is set, so no worker starts`,
      apiEnv: {},
    };
  }
  return { start: true };
}

/**
 * The port to serve the worker on: `NB_AGENT_PORT` when set (`explicit`), else
 * the API port plus `AGENT_PORT_OFFSET`.
 */
export function agentWorkerPort(
  apiPort: number,
  env: Record<string, string | undefined>,
): { port: number; explicit: boolean } {
  const set = env.NB_AGENT_PORT?.trim();
  if (set) {
    const port = Number(set);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error(`NB_AGENT_PORT must be a port number, got "${set}"`);
    }
    return { port, explicit: true };
  }
  return { port: apiPort + AGENT_PORT_OFFSET, explicit: false };
}

/**
 * The worker's argv. `NB_AGENT_BIN` names another build (its `src/cli.ts` or a
 * binary); otherwise the pinned bin, which links to the agent's `src/cli.ts`. A
 * `.ts` entry runs with this Bun, so neither its shebang nor a `.env` beside it
 * decides anything.
 */
export function buildAgentWorkerArgs(
  env: Record<string, string | undefined>,
  pinnedBin: string,
  bunPath: string,
  resolve: (path: string) => string = realpathSync,
): string[] {
  const entry = env.NB_AGENT_BIN?.trim() || resolve(pinnedBin);
  return entry.endsWith(".ts") ? [bunPath, "--no-env-file", entry, "serve"] : [entry, "serve"];
}

/**
 * The worker's environment: where to serve, no connection check, and the
 * process basics. Nothing else from the launcher's environment, so no provider
 * key from the shell or `.env` reaches it.
 */
export function buildAgentWorkerEnv(
  env: Record<string, string | undefined>,
  port: number,
): Record<string, string> {
  const basics: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "TMPDIR"]) {
    const value = env[key];
    if (value) basics[key] = value;
  }
  return {
    ...basics,
    NB_AGENT_HOST: AGENT_WORKER_HOST,
    NB_AGENT_PORT: String(port),
    NB_AGENT_AUTH: "none",
  };
}

/** The env that points the API at the worker. */
export function agentRuntimeEnv(port: number): Record<string, string> {
  return {
    NB_AGENT_RUNTIME: "nimblebrain-agent",
    NB_AGENT_RUNTIME_URL: `http://${AGENT_WORKER_HOST}:${port}/acp`,
  };
}

/** Whether a port on the worker's host is free to bind. */
export function portIsFree(port: number): Promise<boolean> {
  return new Promise((done) => {
    const server = createServer();
    server.once("error", () => done(false));
    server.listen(port, AGENT_WORKER_HOST, () => server.close(() => done(true)));
  });
}

/** A port the OS reports free on the worker's host. */
export function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, AGENT_WORKER_HOST, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => done(port));
    });
  });
}

/** Poll the worker's `/healthz` until it answers OK, or throw at the deadline. */
export async function waitForAgentWorker(
  port: number,
  opts: { timeoutMs: number; exited?: () => boolean },
): Promise<void> {
  const deadline = Date.now() + opts.timeoutMs;
  const url = `http://${AGENT_WORKER_HOST}:${port}/healthz`;
  while (Date.now() < deadline) {
    if (opts.exited?.()) throw new Error("the worker exited before it was healthy");
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // Not listening yet.
    }
    await Bun.sleep(100);
  }
  throw new Error(`the worker did not answer ${url} within ${opts.timeoutMs}ms`);
}
