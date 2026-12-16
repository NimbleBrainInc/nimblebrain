/**
 * On a default runtime whose agent brings its own model and offers a choice
 * (Claude Code through the worker), a conversation's binding is the model it
 * runs on: one picked is set on the agent's session, and with none picked the
 * door binds the first model the agent offers that the model policy allows.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_MODELS } from "../../../packages/cli/src/subscription/backends/claude.ts";
import { createAcpRuntime } from "../../../src/execution/acp/acp-runtime.ts";
import {
  createSubscriptionCliDriver,
  SUBSCRIPTION_MODELS_META_KEY,
} from "../../../src/execution/acp/drivers/subscription-cli.ts";
import { AgentRuntimeError } from "../../../src/execution/agent-runtime-error.ts";
import type { UserIdentity } from "../../../src/identity/provider.ts";
import { getModelByString } from "../../../src/model/catalog.ts";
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

const SONNET = "anthropic:claude-sonnet-5-5";
const OPUS = "anthropic:claude-opus-5-5";
const HAIKU = "anthropic:claude-haiku-5-5";
const OFFERED = [SONNET, OPUS, HAIKU];

const agentLog = emptyLog();
const workDir = join(tmpdir(), `nimblebrain-own-model-choice-${Date.now()}`);
let runtime: Runtime;

beforeAll(async () => {
  mkdirSync(workDir, { recursive: true });
  runtime = await Runtime.start({
    identityProvider: devProvider,
    languageModel: createEchoModel(),
    // A key kept from an API setup: the agent, not this provider, calls the Claude models.
    providers: { openai: { apiKey: "sk-test" } },
    models: { default: "openai:gpt-5", fast: "openai:gpt-5" },
    // The agent's own model, Sonnet, is not allowed, so Opus comes first.
    modelPolicy: { allowed: [OPUS, HAIKU, "openai:gpt-5"] },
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
          modelOption: OFFERED,
          initMeta: {
            [SUBSCRIPTION_MODELS_META_KEY]: OFFERED.map((id) => ({ id, name: id })),
          },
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

describe("choosing a model on a runtime whose agent brings its own", () => {
  test("bootstrap offers the agent's models that the policy allows, its own first", async () => {
    const runsOn = await runtime.describeRuntimeWithOwnModel();
    expect(runsOn?.models?.map((m) => m.id)).toEqual([OPUS, HAIKU]);
  });

  test("with none picked, a conversation binds the first allowed model and runs on it", async () => {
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

  test("a pick the policy does not allow is refused", async () => {
    const refused = runtime.chat({
      message: "hi",
      workspaceId: TEST_WORKSPACE_ID,
      identity: USER,
      model: SONNET,
    });
    expect(await rejectionOf(refused)).toBeInstanceOf(ModelNotAllowedError);
  });

  test("a task with none named runs on the first allowed model", async () => {
    agentLog.configCalls.length = 0;
    await runtime.executeTask({ prompt: "task", workspaceId: TEST_WORKSPACE_ID, identity: USER });
    expect(agentLog.configCalls).toEqual([{ configId: "model", value: OPUS }]);
  });

  test("a task the runtime cannot hold to its budget takes the slot's model, on the native engine", async () => {
    agentLog.configCalls.length = 0;
    agentLog.prompts.length = 0;
    await runtime.executeTask({
      prompt: "task",
      workspaceId: TEST_WORKSPACE_ID,
      identity: USER,
      maxRunInputTokens: 100_000,
    });
    expect(agentLog.prompts).toEqual([]);
    expect(agentLog.configCalls).toEqual([]);
  });

  test("a task that names an offered model runs on it", async () => {
    agentLog.configCalls.length = 0;
    await runtime.executeTask({
      prompt: "task",
      workspaceId: TEST_WORKSPACE_ID,
      identity: USER,
      model: HAIKU,
    });
    expect(agentLog.configCalls).toEqual([{ configId: "model", value: HAIKU }]);
  });

  test("a task that names a model the agent does not offer is refused", async () => {
    const refused = runtime.executeTask({
      prompt: "task",
      workspaceId: TEST_WORKSPACE_ID,
      identity: USER,
      model: "openai:gpt-5",
    });
    const err = await rejectionOf(refused);
    expect(err).toBeInstanceOf(AgentRuntimeError);
    expect((err as AgentRuntimeError).code).toBe("agent_model_unavailable");
  });
});

test("every model the Claude worker offers is in the catalog, with tool calling", () => {
  for (const model of CLAUDE_MODELS) {
    expect(getModelByString(model.id)?.capabilities.toolCall).toBe(true);
  }
});
