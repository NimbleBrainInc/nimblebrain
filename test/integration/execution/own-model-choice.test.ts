/**
 * On a default runtime whose agent runs one provider's models itself (Claude
 * Code through the worker, `modelProvider: "anthropic"`), the runtime decides a
 * run's model as on any runtime, from that provider's catalog models: the one
 * picked, else the default slot. The agent runs it or refuses.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAcpRuntime } from "../../../src/execution/acp/acp-runtime.ts";
import { createSubscriptionCliDriver } from "../../../src/execution/acp/drivers/subscription-cli.ts";
import { AgentRuntimeError } from "../../../src/execution/agent-runtime-error.ts";
import type { UserIdentity } from "../../../src/identity/provider.ts";
import { getAvailableModels } from "../../../src/model/catalog.ts";
import { ModelNotAllowedError } from "../../../src/runtime/errors.ts";
import { Runtime } from "../../../src/runtime/runtime.ts";
import { rejectionOf } from "../../helpers/acp/rejection.ts";
import { emptyLog, scriptedConnection } from "../../helpers/acp/scripted-agent.ts";
import { devProvider } from "../../helpers/dev-provider.ts";
import { createEchoModel } from "../../helpers/echo-model.ts";
import { makeIdentity } from "../../helpers/identity.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../../helpers/test-workspace.ts";

const USER: UserIdentity = makeIdentity({
  id: "usr_choice",
  email: "choice@example.com",
  displayName: "Choice",
  orgRole: "member",
});

const OPUS = "anthropic:claude-opus-5-5";
const HAIKU = "anthropic:claude-haiku-5-5";
/** Allowed by the policy, but not a model the scripted agent takes. */
const REFUSED = "anthropic:claude-sonnet-4-6";

const agentLog = emptyLog();
const workDir = join(tmpdir(), `nimblebrain-own-model-choice-${Date.now()}`);
let runtime: Runtime;

beforeAll(async () => {
  mkdirSync(workDir, { recursive: true });
  runtime = await Runtime.start({
    identityProvider: devProvider,
    languageModel: createEchoModel(),
    // A key kept from an API setup: the agent, not this provider, runs the models.
    providers: { openai: { apiKey: "sk-test" } },
    // No default named, and Sonnet 5.5 not allowed, so the default is Opus.
    modelPolicy: { allowed: [OPUS, HAIKU, REFUSED, "openai:gpt-5"] },
    logging: { disabled: true },
    workDir,
    execution: { default: "claude-code" },
    agentRuntimes: [
      createAcpRuntime(
        "claude-code",
        createSubscriptionCliDriver("claude-code"),
        scriptedConnection({
          script: () => [{ text: "ok" }],
          log: agentLog,
          modelOption: ["default", OPUS, HAIKU],
        }),
      ),
    ],
  });
  await provisionTestWorkspace(runtime);
  await runtime.getWorkspaceStore().addMember(TEST_WORKSPACE_ID, USER.id, "member");
});

afterAll(async () => {
  await runtime?.shutdown();
  rmSync(workDir, { recursive: true, force: true });
});

async function boundModel(conversationId: string): Promise<string | undefined> {
  const store = await runtime.resolveConversationStore(TEST_WORKSPACE_ID, conversationId, USER.id);
  return (await store?.load(conversationId))?.model;
}

describe("a runtime whose agent runs Anthropic's models", () => {
  test("offers that provider's catalog models under the policy, and says each conversation chooses", async () => {
    const offered = getAvailableModels(runtime.getProviderConfigs(), runtime.getModelPolicy());
    expect(Object.keys(offered)).toEqual(["anthropic"]);
    expect(offered.anthropic?.map((m) => `anthropic:${m.id}`)).toContain(OPUS);
    expect(runtime.getDefaultModel()).toBe(OPUS);
    expect((await runtime.describeRuntimeWithOwnModel())?.choosesModel).toBe(true);
  });

  test("a conversation with none picked binds the default and runs on it", async () => {
    agentLog.configCalls.length = 0;
    const { conversationId } = await runtime.chat({
      message: "hi",
      workspaceId: TEST_WORKSPACE_ID,
      identity: USER,
    });
    expect(await boundModel(conversationId)).toBe(OPUS);
    expect(agentLog.configCalls).toEqual([{ configId: "model", value: OPUS }]);
  });

  test("a picked model binds and runs, on every turn of the conversation", async () => {
    agentLog.configCalls.length = 0;
    const first = await runtime.chat({
      message: "hi",
      workspaceId: TEST_WORKSPACE_ID,
      identity: USER,
      model: HAIKU,
    });
    await runtime.chat({
      message: "again",
      workspaceId: TEST_WORKSPACE_ID,
      identity: USER,
      conversationId: first.conversationId,
    });
    expect(await boundModel(first.conversationId)).toBe(HAIKU);
    expect(agentLog.configCalls.map((c) => c.value)).toEqual([HAIKU, HAIKU]);
  });

  test("a model of another provider is refused, even with its key configured", async () => {
    const refused = runtime.chat({
      message: "hi",
      workspaceId: TEST_WORKSPACE_ID,
      identity: USER,
      model: "openai:gpt-5",
    });
    expect(await rejectionOf(refused)).toBeInstanceOf(ModelNotAllowedError);
  });

  test("a task runs on the model it names, else the default", async () => {
    agentLog.configCalls.length = 0;
    await runtime.executeTask({ prompt: "task", workspaceId: TEST_WORKSPACE_ID, identity: USER });
    await runtime.executeTask({
      prompt: "task",
      workspaceId: TEST_WORKSPACE_ID,
      identity: USER,
      model: HAIKU,
    });
    expect(agentLog.configCalls.map((c) => c.value)).toEqual([OPUS, HAIKU]);
  });

  test("a model the agent refuses fails the run as agent_model_unavailable", async () => {
    const refused = runtime.executeTask({
      prompt: "task",
      workspaceId: TEST_WORKSPACE_ID,
      identity: USER,
      model: REFUSED,
    });
    const err = await rejectionOf(refused);
    expect(err).toBeInstanceOf(AgentRuntimeError);
    expect((err as AgentRuntimeError).code).toBe("agent_model_unavailable");
  });
});

describe("a default model the agent's provider does not cover", () => {
  test("refuses a run that would use it, naming Settings, and binds nothing", async () => {
    const dir = join(tmpdir(), `nimblebrain-own-model-default-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const rt = await Runtime.start({
      identityProvider: devProvider,
      languageModel: createEchoModel(),
      providers: { openai: { apiKey: "sk-test" } },
      // Set while the install ran on an API key, before `use claude`.
      models: { default: "openai:gpt-5", fast: "openai:gpt-5" },
      logging: { disabled: true },
      workDir: dir,
      execution: { default: "claude-code" },
      agentRuntimes: [
        createAcpRuntime(
          "claude-code",
          createSubscriptionCliDriver("claude-code"),
          scriptedConnection({ script: () => [{ text: "ok" }], modelOption: ["default", OPUS] }),
        ),
      ],
    });
    try {
      await provisionTestWorkspace(rt);
      await rt.getWorkspaceStore().addMember(TEST_WORKSPACE_ID, USER.id, "member");
      const refused = rt.chat({
        message: "hi",
        workspaceId: TEST_WORKSPACE_ID,
        identity: USER,
        newConversationId: "conv_default_refused",
      });
      const err = await rejectionOf(refused);
      expect(err).toBeInstanceOf(ModelNotAllowedError);
      expect((err as Error).message).toContain("Change the default model in Settings");
      const store = await rt.resolveConversationStore(
        TEST_WORKSPACE_ID,
        "conv_default_refused",
        USER.id,
      );
      expect(await store?.load("conv_default_refused")).toBeFalsy();
      // A picked model still runs.
      const picked = await rt.chat({
        message: "hi",
        workspaceId: TEST_WORKSPACE_ID,
        identity: USER,
        model: OPUS,
      });
      expect(picked.conversationId).toBeTruthy();
    } finally {
      await rt.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
