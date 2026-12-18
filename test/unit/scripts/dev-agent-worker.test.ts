/**
 * Tests for `scripts/lib/dev-agent-worker.ts`: whether the dev launcher starts
 * the nimblebrain-agent worker, and the argv and env of the worker and the API.
 */

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_PORT_OFFSET,
  agentRuntimeEnv,
  agentWorkerPort,
  buildAgentWorkerArgs,
  buildAgentWorkerEnv,
  loadLauncherConfig,
  planAgentWorker,
} from "../../../scripts/lib/dev-agent-worker.ts";
import { loadConfig } from "../../../src/cli/config.ts";
import { agentRuntimeFromEnv } from "../../../src/config/agent-runtime.ts";

describe("planAgentWorker", () => {
  test("starts the worker when nothing chose a runtime", () => {
    expect(planAgentWorker({}, undefined, false)).toEqual({ start: true });
  });

  test("an exported NB_AGENT_RUNTIME keeps its runtime and starts no worker", () => {
    for (const runtime of ["native", "claude-code", "nimblebrain-agent"]) {
      expect(planAgentWorker({ NB_AGENT_RUNTIME: runtime }, undefined, false)).toEqual({
        start: false,
        reason: expect.stringContaining(`NB_AGENT_RUNTIME=${runtime}`),
        apiEnv: {},
      });
    }
  });

  test("a blank NB_AGENT_RUNTIME is not a choice", () => {
    expect(planAgentWorker({ NB_AGENT_RUNTIME: "  " }, undefined, false)).toEqual({ start: true });
  });

  test("an execution block in nimblebrain.json keeps its runtime and starts no worker", () => {
    expect(planAgentWorker({}, { default: "native" }, false)).toEqual({
      start: false,
      reason: expect.stringContaining("execution"),
      apiEnv: {},
    });
  });

  test("an execution block in nimblebrain.json wins over --native, and the launcher says so", () => {
    expect(planAgentWorker({}, { default: "remote" }, true)).toEqual({
      start: false,
      reason: expect.stringContaining("wins over --native"),
      apiEnv: {},
    });
  });

  test("--native starts no worker and runs the API on the native engine", () => {
    expect(planAgentWorker({ NB_AGENT_RUNTIME: "claude-code" }, undefined, true)).toEqual({
      start: false,
      reason: expect.stringContaining("--native"),
      apiEnv: { NB_AGENT_RUNTIME: "native" },
    });
  });
});

describe("the launcher's plan through the workdir config", () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-dev-agent-worker-"));
  const saved = { runtime: process.env.NB_AGENT_RUNTIME, url: process.env.NB_AGENT_RUNTIME_URL };

  function writeConfig(name: string, content: unknown): string {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(content));
    return path;
  }

  function setRuntimeEnv(runtime: string | undefined, url: string | undefined): void {
    for (const [name, value] of [
      ["NB_AGENT_RUNTIME", runtime],
      ["NB_AGENT_RUNTIME_URL", url],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }

  function plan(configPath: string, native: boolean) {
    return planAgentWorker(
      process.env,
      loadLauncherConfig({ config: configPath }).execution,
      native,
    );
  }

  afterEach(() => setRuntimeEnv(saved.runtime, saved.url));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("execution in the file wins, and --native is reported as not applying", () => {
    setRuntimeEnv(undefined, undefined);
    const config = writeConfig("with-execution.json", { execution: { default: "native" } });
    expect(plan(config, true)).toEqual({
      start: false,
      reason: expect.stringContaining("wins over --native"),
      apiEnv: {},
    });
  });

  test("--native overrides a runtime the environment names, and no worker starts", () => {
    setRuntimeEnv("nimblebrain-agent", "http://127.0.0.1:27347/acp");
    const config = writeConfig("no-execution.json", {});
    // The merged config folds the environment in; the launcher must not read it as the file's.
    expect(loadConfig({ config }).execution?.default).toBe("nimblebrain-agent");
    expect(plan(config, true)).toEqual({
      start: false,
      reason: expect.stringContaining("--native"),
      apiEnv: { NB_AGENT_RUNTIME: "native" },
    });
    expect(process.env.NB_AGENT_RUNTIME).toBe("nimblebrain-agent");
  });

  test("with neither a file execution nor a runtime in the environment, the worker starts", () => {
    setRuntimeEnv(undefined, undefined);
    expect(plan(writeConfig("empty.json", {}), false)).toEqual({ start: true });
  });
});

describe("agentWorkerPort", () => {
  test("is the API port plus the offset by default", () => {
    expect(agentWorkerPort(27247, {})).toEqual({
      port: 27247 + AGENT_PORT_OFFSET,
      explicit: false,
    });
  });

  test("keeps each launcher's worker off every launcher's API and web ports", () => {
    // dev, dev:empty, dev:minimal, dev:docs-demo, dev:plugins-demo, dev:worktree
    const pairs = [
      [27247, 27246],
      [27249, 27248],
      [27251, 27250],
      [27253, 27252],
      [27255, 27254],
      [27271, 27270],
    ];
    const taken = new Set(pairs.flat());
    const workers = pairs.map(([api]) => agentWorkerPort(api as number, {}).port);
    expect(new Set(workers).size).toBe(workers.length);
    for (const port of workers) expect(taken.has(port)).toBe(false);
  });

  test("NB_AGENT_PORT overrides it", () => {
    expect(agentWorkerPort(27271, { NB_AGENT_PORT: "30000" })).toEqual({
      port: 30000,
      explicit: true,
    });
  });

  test("refuses an NB_AGENT_PORT that is not a port", () => {
    expect(() => agentWorkerPort(27247, { NB_AGENT_PORT: "abc" })).toThrow(/NB_AGENT_PORT/);
    expect(() => agentWorkerPort(27247, { NB_AGENT_PORT: "70000" })).toThrow(/NB_AGENT_PORT/);
  });
});

describe("buildAgentWorkerArgs", () => {
  const resolveTo = (target: string) => () => target;

  test("runs the pinned bin's cli.ts with this Bun and no .env", () => {
    const args = buildAgentWorkerArgs(
      {},
      "/repo/node_modules/.bin/nimblebrain-agent",
      "/bin/bun",
      resolveTo("/repo/node_modules/nimblebrain-agent/src/cli.ts"),
    );
    expect(args).toEqual([
      "/bin/bun",
      "--no-env-file",
      "/repo/node_modules/nimblebrain-agent/src/cli.ts",
      "serve",
    ]);
  });

  test("NB_AGENT_BIN names another build's cli.ts", () => {
    const args = buildAgentWorkerArgs(
      { NB_AGENT_BIN: "/src/nimblebrain-agent/src/cli.ts" },
      "/pinned",
      "/bin/bun",
      () => {
        throw new Error("the pinned bin is not resolved when NB_AGENT_BIN is set");
      },
    );
    expect(args).toEqual([
      "/bin/bun",
      "--no-env-file",
      "/src/nimblebrain-agent/src/cli.ts",
      "serve",
    ]);
  });

  test("NB_AGENT_BIN names a binary, run directly", () => {
    expect(
      buildAgentWorkerArgs(
        { NB_AGENT_BIN: "/usr/local/bin/nimblebrain-agent" },
        "/pinned",
        "/bin/bun",
      ),
    ).toEqual(["/usr/local/bin/nimblebrain-agent", "serve"]);
  });
});

describe("buildAgentWorkerEnv", () => {
  test("serves on loopback with no connection check and carries no provider key", () => {
    const env = buildAgentWorkerEnv(
      {
        PATH: "/usr/bin",
        HOME: "/home/dev",
        ANTHROPIC_API_KEY: "sk-ant-test",
        OPENAI_API_KEY: "sk-test",
        NB_AGENT_API_KEY: "sk-test",
        NB_AGENT_RUNTIME_URL: "http://elsewhere/acp",
      },
      27371,
    );
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/dev",
      NB_AGENT_HOST: "127.0.0.1",
      NB_AGENT_PORT: "27371",
      NB_AGENT_AUTH: "none",
    });
  });
});

describe("agentRuntimeEnv", () => {
  test("points the API at the worker, and the runtime reads it as its default", () => {
    const env = agentRuntimeEnv(27371);
    expect(env).toEqual({
      NB_AGENT_RUNTIME: "nimblebrain-agent",
      NB_AGENT_RUNTIME_URL: "http://127.0.0.1:27371/acp",
    });
    expect(agentRuntimeFromEnv(undefined, env).execution).toEqual({
      default: "nimblebrain-agent",
      runtimes: {
        "nimblebrain-agent": { driver: "nimblebrain-agent", url: "http://127.0.0.1:27371/acp" },
      },
    });
  });
});
