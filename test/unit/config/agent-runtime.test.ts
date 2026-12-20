import { describe, expect, it } from "bun:test";
import { agentRuntimeFromEnv } from "../../../src/config/agent-runtime.ts";
import { NO_AGENT_RUNTIME_MESSAGE } from "../../../src/config/execution.ts";
import { createAgentRuntimes } from "../../../src/execution/registry.ts";

const env = {
  NB_AGENT_RUNTIME: "claude-code",
  NB_AGENT_RUNTIME_URL: "http://host.docker.internal:27290/acp",
};

describe("agentRuntimeFromEnv", () => {
  it("changes nothing when the environment names no runtime", () => {
    expect(agentRuntimeFromEnv(undefined, {})).toEqual({});
    expect(
      agentRuntimeFromEnv(undefined, { NB_AGENT_RUNTIME: "", NB_AGENT_RUNTIME_URL: "" }),
    ).toEqual({});
  });

  it("adds the named runtime and makes it the default", () => {
    expect(agentRuntimeFromEnv(undefined, env)).toEqual({
      execution: {
        default: "claude-code",
        runtimes: {
          "claude-code": { driver: "claude-code", url: "http://host.docker.internal:27290/acp" },
        },
      },
    });
    expect(
      agentRuntimeFromEnv(undefined, {
        NB_AGENT_RUNTIME: "codex",
        NB_AGENT_RUNTIME_URL: "http://host.docker.internal:27291/acp",
      }).execution?.default,
    ).toBe("codex");
  });

  it("leaves an execution block the file sets alone, and says why", () => {
    const file = { default: "remote" };
    const result = agentRuntimeFromEnv(file, env);
    expect(result.execution).toBeUndefined();
    expect(result.ignored).toContain("nimblebrain.json sets execution");
  });

  it("fails the boot on a half-set or unknown runtime", () => {
    expect(() => agentRuntimeFromEnv(undefined, { NB_AGENT_RUNTIME: "claude-code" })).toThrow(
      /NB_AGENT_RUNTIME_URL is not/,
    );
    expect(() =>
      agentRuntimeFromEnv(undefined, { NB_AGENT_RUNTIME_URL: env.NB_AGENT_RUNTIME_URL }),
    ).toThrow(/NB_AGENT_RUNTIME is not/);
    expect(() => agentRuntimeFromEnv(undefined, { ...env, NB_AGENT_RUNTIME: "gemini" })).toThrow(
      /must be one of nimblebrain-agent, claude-code, codex, got "gemini"/,
    );
  });

  it("refuses NB_AGENT_RUNTIME=native, the removed in-process engine, as a boot with no worker", () => {
    expect(() => agentRuntimeFromEnv(undefined, { NB_AGENT_RUNTIME: "native" })).toThrow(
      NO_AGENT_RUNTIME_MESSAGE,
    );
    // A file that sets execution still wins over it.
    expect(
      agentRuntimeFromEnv({ default: "remote" }, { NB_AGENT_RUNTIME: "native" }).ignored,
    ).toContain("nimblebrain.json sets execution");
  });
});

describe("agentRuntimeFromEnv with nimblebrain-agent", () => {
  const agentEnv = {
    NB_AGENT_RUNTIME: "nimblebrain-agent",
    NB_AGENT_RUNTIME_URL: "http://agent:8080/acp",
  };

  it("adds the worker as the default runtime", () => {
    expect(agentRuntimeFromEnv(undefined, agentEnv)).toEqual({
      execution: {
        default: "nimblebrain-agent",
        runtimes: {
          "nimblebrain-agent": { driver: "nimblebrain-agent", url: "http://agent:8080/acp" },
        },
      },
    });
  });

  it("fails the boot without the worker's URL, naming the variable", () => {
    expect(() => agentRuntimeFromEnv(undefined, { NB_AGENT_RUNTIME: "nimblebrain-agent" })).toThrow(
      /NB_AGENT_RUNTIME is set but NB_AGENT_RUNTIME_URL is not; name the worker's ACP URL/,
    );
  });

  it("leaves an execution block the file sets alone", () => {
    const file = {
      default: "pool",
      runtimes: { pool: { driver: "nimblebrain-agent" as const, url: "http://pool/acp" } },
    };
    const result = agentRuntimeFromEnv(file, agentEnv);
    expect(result.execution).toBeUndefined();
    expect(result.ignored).toContain("nimblebrain.json sets execution");
  });

  it("boots without a model gateway, under any identity provider", () => {
    const execution = agentRuntimeFromEnv(undefined, agentEnv).execution;
    for (const dev of [true, false]) {
      const deps = { connectionCredential: () => "connection-jwt", dev };
      expect(createAgentRuntimes(execution, [], deps).select(execution?.default).id).toBe(
        "nimblebrain-agent",
      );
    }
  });
});

describe("a runtime the environment names, at boot", () => {
  const execution = agentRuntimeFromEnv(undefined, env).execution;
  const deps = (dev: boolean) => ({ connectionCredential: () => "connection-jwt", dev });

  it("is refused outside the dev identity provider", () => {
    expect(() => createAgentRuntimes(execution, [], deps(false))).toThrow();
  });

  it("boots under the dev identity provider as the default runtime", () => {
    const runtimes = createAgentRuntimes(execution, [], deps(true));
    expect(runtimes.select(execution?.default).capabilities.ownModel).toBe(
      "claude-code-subscription",
    );
  });
});
