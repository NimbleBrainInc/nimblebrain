import { describe, expect, it } from "bun:test";
import type { AgentRuntimes } from "../../../src/execution/registry.ts";
import type { AgentRuntime, RuntimeCapabilities } from "../../../src/execution/types.ts";
import { Runtime } from "../../../src/runtime/runtime.ts";
import type { RuntimeConfig } from "../../../src/runtime/types.ts";
import { stub } from "../../helpers/stub.ts";

/** A runtime whose default agent has `capabilities`, under `config`. */
function runtimeWith(config: Partial<RuntimeConfig>, capabilities: Partial<RuntimeCapabilities>) {
  const rt = Object.create(Runtime.prototype) as Runtime;
  // biome-ignore-start lint/complexity/useLiteralKeys: config and agentRuntimes are private; bracket access is TypeScript's typed path to them
  rt["config"] = stub<RuntimeConfig>(config);
  rt["agentRuntimes"] = stub<AgentRuntimes>({
    select: () => stub<AgentRuntime>({ capabilities: stub<RuntimeCapabilities>(capabilities) }),
  });
  // biome-ignore-end lint/complexity/useLiteralKeys: config and agentRuntimes are private; bracket access is TypeScript's typed path to them
  return rt;
}

describe("the providers a run can use", () => {
  it("are the agent's provider alone when it runs one provider's models, with the operator's allowlist for it", () => {
    const rt = runtimeWith(
      {
        providers: {
          openai: { apiKey: "sk-test" },
          anthropic: { apiKey: "sk-ant", models: ["claude-haiku-5-5"] },
        },
      },
      { modelProvider: "anthropic" },
    );
    expect(rt.getProviderConfigs()).toEqual({ anthropic: { models: ["claude-haiku-5-5"] } });
    expect(rt.isModelPermitted("anthropic:claude-haiku-5-5")).toBe(true);
    expect(rt.isModelPermitted("anthropic:claude-opus-5-5")).toBe(false);
    expect(rt.isModelPermitted("openai:gpt-5")).toBe(false);
  });

  it("are the configured ones on any other runtime", () => {
    const rt = runtimeWith({ providers: { openai: { apiKey: "sk-test" } } }, {});
    expect(Object.keys(rt.getProviderConfigs())).toEqual(["openai"]);
  });
});
