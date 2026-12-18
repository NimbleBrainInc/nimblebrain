import { describe, expect, test } from "bun:test";
import type { AgentRuntimeConfig, ExecutionConfig } from "../../../src/config/execution.ts";
import {
  type AgentRuntimeDeps,
  assertPoolable,
  createAgentRuntimes,
  needsConnectionCredential,
} from "../../../src/execution/registry.ts";
import type { AgentRuntime } from "../../../src/execution/types.ts";
import { createEchoModel } from "../../helpers/echo-model.ts";

const signed = () => "connection-jwt";
const deps = (over: Partial<AgentRuntimeDeps> = {}): AgentRuntimeDeps => ({
  resolveModel: () => createEchoModel(),
  connectionCredential: signed,
  dev: false,
  ...over,
});

function stubRuntime(id: string): AgentRuntime {
  return {
    id,
    capabilities: { spendGate: false, usage: "reported", promotesTools: false },
    execute: () => Promise.reject(new Error("not run")),
  };
}

const GATEWAY = "http://model-gateway.tenant-a.svc/v1";

const worker = (over: Partial<AgentRuntimeConfig> = {}): AgentRuntimeConfig => ({
  driver: "nimblebrain-agent",
  url: "http://agent-pool.tenant-a.svc:8080/acp",
  ...over,
});

/** An `execution` block with one worker, `pool`, behind the gateway. */
const pooled = (over: Partial<ExecutionConfig> = {}): ExecutionConfig => ({
  modelGateway: GATEWAY,
  runtimes: { pool: worker() },
  ...over,
});

describe("createAgentRuntimes", () => {
  test("selects a supplied runtime by id, and native by default", () => {
    const runtimes = createAgentRuntimes(undefined, [stubRuntime("scripted")], deps());
    expect(runtimes.select("scripted").id).toBe("scripted");
    expect(runtimes.select(undefined).id).toBe("native");
  });

  test("rejects two runtimes with the same id, or one named native", () => {
    expect(() =>
      createAgentRuntimes(undefined, [stubRuntime("scripted"), stubRuntime("scripted")], deps()),
    ).toThrow('execution.runtimes: "scripted" is named twice');
    expect(() => createAgentRuntimes(undefined, [stubRuntime("native")], deps())).toThrow(
      '"native" is named twice',
    );
    expect(() => createAgentRuntimes(pooled(), [stubRuntime("pool")], deps())).toThrow(
      '"pool" is named twice',
    );
  });

  test("builds a configured worker as an ACP runtime that takes a session credential and holds no spend gate", () => {
    const runtimes = createAgentRuntimes(pooled({ default: "pool" }), [], deps());
    expect(runtimes.select("pool")).toMatchObject({
      id: "pool",
      capabilities: { spendGate: false, modelCredential: "session", usage: "reported" },
    });
  });

  test("a default naming nothing fails the boot", () => {
    expect(() => createAgentRuntimes({ default: "missing" }, [], deps())).toThrow(
      'execution.default names "missing"',
    );
  });
});

describe("a configured worker, at boot", () => {
  test("needs no model gateway: with the run key it boots outside the dev identity provider", () => {
    const runtimes = createAgentRuntimes(
      pooled({ modelGateway: undefined, default: "pool" }),
      [],
      deps({ providerEndpoints: {} }),
    );
    expect(runtimes.select("pool").id).toBe("pool");
  });

  test("needs no model gateway under the dev identity provider", () => {
    const runtimes = createAgentRuntimes(
      pooled({ modelGateway: undefined }),
      [],
      deps({ connectionCredential: null, dev: true }),
    );
    expect(runtimes.select("pool").id).toBe("pool");
  });

  test("needs the run key outside the dev identity provider", () => {
    expect(() =>
      createAgentRuntimes(
        pooled({ modelGateway: undefined }),
        [],
        deps({ connectionCredential: null }),
      ),
    ).toThrow(/needs the installation's run key to sign the connection credential/);
  });

  test("a model gateway needs the run key, which mints the turn's credential, even in dev", () => {
    expect(() =>
      createAgentRuntimes(pooled(), [], deps({ connectionCredential: null, dev: true })),
    ).toThrow(/modelGateway needs the installation's run key/);
  });

  test("in dev, a worker on the developer's machine needs neither", () => {
    const runtimes = createAgentRuntimes(
      { runtimes: { local: worker({ url: "http://127.0.0.1:8080/acp" }) } },
      [],
      deps({ connectionCredential: null, dev: true }),
    );
    expect(runtimes.select("local").id).toBe("local");
  });

  test("a gateway with no runtimes configured is not checked", () => {
    expect(() =>
      createAgentRuntimes({ modelGateway: GATEWAY }, [], deps({ connectionCredential: null })),
    ).not.toThrow();
  });

  test("its addresses are http(s) URLs", () => {
    expect(() =>
      createAgentRuntimes(
        pooled({ runtimes: { pool: worker({ url: "agent-pool:8080" }) } }),
        [],
        deps(),
      ),
    ).toThrow(/execution.runtimes.pool.url must be an http\(s\) URL/);
    expect(() =>
      createAgentRuntimes(pooled({ modelGateway: "ftp://gateway" }), [], deps()),
    ).toThrow(/execution.modelGateway must be an http\(s\) URL/);
  });
});

describe("a worker pool", () => {
  test("serves only an agent whose tools are the run's projection", () => {
    expect(() => assertPoolable("pool", { toolSurface: "projection" })).not.toThrow();
    expect(() => assertPoolable("pool", { toolSurface: "mixed" })).toThrow(
      /execution.runtimes.pool: its agent has tools of its own/,
    );
  });
});

describe("a subscription CLI worker", () => {
  const cli = (driver: "claude-code" | "codex"): ExecutionConfig => ({
    default: driver,
    runtimes: { [driver]: { driver, url: "http://127.0.0.1:27290/acp" } },
  });

  test("runs only under the dev identity provider, even behind a gateway", () => {
    expect(() =>
      createAgentRuntimes({ ...cli("claude-code"), modelGateway: GATEWAY }, [], deps()),
    ).toThrow(/bills one person's subscription, so it runs only under the dev identity provider/);
  });

  test("under dev, records its runs under its own model and holds no spend gate", () => {
    const runtimes = createAgentRuntimes(
      cli("claude-code"),
      [],
      deps({ dev: true, connectionCredential: null }),
    );
    expect(runtimes.select("claude-code").capabilities).toMatchObject({
      spendGate: false,
      ownModel: "claude-code-subscription",
      usage: "reported",
    });
  });

  test("under dev, Codex boots although it keeps a shell of its own", () => {
    const runtimes = createAgentRuntimes(
      cli("codex"),
      [],
      deps({ dev: true, connectionCredential: null }),
    );
    expect(runtimes.select("codex").capabilities.ownModel).toBe("codex-subscription");
  });
});

describe("needsConnectionCredential", () => {
  const only = (entry: AgentRuntimeConfig): ExecutionConfig => ({ runtimes: { w: entry } });

  test("a worker outside dev needs one", () => {
    expect(needsConnectionCredential(only(worker()), false)).toBe(true);
  });

  test("no worker, dev, or only a subscription CLI needs none", () => {
    expect(needsConnectionCredential(undefined, false)).toBe(false);
    expect(needsConnectionCredential({}, false)).toBe(false);
    expect(needsConnectionCredential(only(worker()), true)).toBe(false);
    expect(needsConnectionCredential(only(worker({ driver: "claude-code" })), false)).toBe(false);
    expect(needsConnectionCredential(only(worker({ driver: "codex" })), false)).toBe(false);
  });
});
