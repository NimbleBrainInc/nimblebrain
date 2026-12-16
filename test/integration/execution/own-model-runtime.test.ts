/**
 * A default runtime that brings its own model (`RuntimeCapabilities.ownModel`,
 * a coding agent's CLI on a person's subscription) executes the door's own
 * model work too: the conversation's title and the between-turn history fold
 * run on it as internal runs, and nothing reaches the native model. Its runs
 * are recorded under its own model, while conversations still pin catalog
 * model ids (`anthropic:claude-opus-5-5`) like every other conversation.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as acp from "@agentclientprotocol/sdk/unstable";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { CLAUDE_CATALOG_MODELS } from "../../../packages/cli/src/subscription/backends/claude.ts";
import type { ConversationEvent } from "../../../src/conversation/types.ts";
import { createAcpRuntime } from "../../../src/execution/acp/acp-runtime.ts";
import {
  createSubscriptionCliDriver,
  SUBSCRIPTION_FAILURE_META_KEY,
  SUBSCRIPTION_MODEL_META_KEY,
  SUBSCRIPTION_MODELS_META_KEY,
  SUBSCRIPTION_PLAN_META_KEY,
  subscriptionDescription,
} from "../../../src/execution/acp/drivers/subscription-cli.ts";
import { createHttpConnection } from "../../../src/execution/acp/http-connection.ts";
import { AgentRuntimeError } from "../../../src/execution/agent-runtime-error.ts";
import type { UserIdentity } from "../../../src/identity/provider.ts";
import { getModelByString } from "../../../src/model/catalog.ts";
import { PROVIDER_DEFAULT_MODEL } from "../../../src/model/default-model.ts";
import { ModelNotAllowedError } from "../../../src/runtime/errors.ts";
import { Runtime } from "../../../src/runtime/runtime.ts";
import type { RuntimeConfig } from "../../../src/runtime/types.ts";
import { emptyLog, scriptedConnection, scriptedDriver } from "../../helpers/acp/scripted-agent.ts";
import { devProvider } from "../../helpers/dev-provider.ts";
import { createEchoModel } from "../../helpers/echo-model.ts";
import { startFakeAnthropic } from "../../helpers/fake-anthropic.ts";
import { makeIdentity } from "../../helpers/identity.ts";
import { runKeyJwk, runKeyRingValue } from "../../helpers/run-key.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../../helpers/test-workspace.ts";

const USER: UserIdentity = makeIdentity({
  id: "usr_own",
  email: "own@example.com",
  displayName: "Own",
  orgRole: "member",
});

const OWN_MODEL = "scripted-subscription";
/** The catalog models the scripted agent offers its sessions, its own first. */
const OFFERED = ["anthropic:claude-sonnet-4-6", "anthropic:claude-opus-4-7"];
const SUMMARY_NEEDLE = "OWN_RUNTIME_SUMMARY_7f3a";
const TITLE = "Own Runtime Title";

/** Every call that reached the native model. The test expects none. */
const nativeCalls: string[] = [];

function refusingModel(): LanguageModelV4 {
  const echo = createEchoModel();
  return {
    ...echo,
    doGenerate(options) {
      nativeCalls.push("doGenerate");
      return echo.doGenerate(options);
    },
    doStream(options) {
      nativeCalls.push("doStream");
      return echo.doStream(options);
    },
  };
}

const agentLog = emptyLog();
const workDir = join(tmpdir(), `nimblebrain-own-model-${Date.now()}`);
const config: RuntimeConfig = {
  identityProvider: devProvider,
  languageModel: refusingModel(),
  models: { default: "anthropic:claude-sonnet-4-6", fast: "anthropic:claude-haiku-4-5" },
  logging: { disabled: true },
  workDir,
  features: { compaction: true },
  // A small budget and large replies, so a few turns cross the fold's trigger.
  maxInputTokens: 8000,
  maxOutputTokens: 512,
  execution: { default: "own" },
  agentRuntimes: [
    createAcpRuntime(
      "own",
      { ...scriptedDriver(), capabilities: { spendGate: false, ownModel: OWN_MODEL } },
      scriptedConnection({
        script: (prompt) => {
          if (prompt.includes("compacting the older portion")) {
            return [{ text: `${SUMMARY_NEEDLE} dense summary` }];
          }
          if (prompt.includes("Generate a 3-6 word title")) return [{ text: TITLE }];
          return [{ text: `reply ${"x".repeat(3000)}` }];
        },
        log: agentLog,
        modelOption: OFFERED,
      }),
    ),
  ],
};
let runtime: Runtime;

beforeAll(async () => {
  mkdirSync(workDir, { recursive: true });
  runtime = await Runtime.start(config);
  await provisionTestWorkspace(runtime);
  await runtime.getWorkspaceStore().addMember(TEST_WORKSPACE_ID, USER.id, "member");
});

afterAll(async () => {
  await runtime?.shutdown();
  rmSync(workDir, { recursive: true, force: true });
});

async function eventsOf(conversationId: string): Promise<ConversationEvent[]> {
  const store = await runtime.resolveConversationStore(TEST_WORKSPACE_ID, conversationId, USER.id);
  return store!.readEvents(conversationId);
}

async function until<T>(read: () => Promise<T | undefined>, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("timed out");
}

describe("a default runtime that brings its own model", () => {
  test("every Claude worker catalog model exists in the catalog with tool calling", () => {
    for (const model of CLAUDE_CATALOG_MODELS) {
      const info = getModelByString(model.id);
      expect(info).toBeDefined();
      expect(info?.capabilities.toolCall).toBe(true);
    }
  });

  test("runs the turn, the title and the history fold, and the native model is never called", async () => {
    const first = await runtime.chat({
      message: "turn 1",
      workspaceId: TEST_WORKSPACE_ID,
      identity: USER,
    });
    const id = first.conversationId;

    // The title is written after the first turn, by a run on the runtime.
    const titleUsage = await until(async () =>
      (await eventsOf(id)).find(
        (e): e is Extract<ConversationEvent, { type: "aux.usage" }> =>
          e.type === "aux.usage" && e.source === "title",
      ),
    );
    expect(titleUsage.model).toBe(OWN_MODEL);
    const conversation = await runtime.findConversation(TEST_WORKSPACE_ID, id, { userId: USER.id });
    expect(conversation?.title).toBe(TITLE);

    // The run is recorded under the runtime's own model.
    const start = (await eventsOf(id)).find((e) => e.type === "run.start") as
      | { model?: string }
      | undefined;
    expect(start?.model).toBe(OWN_MODEL);

    for (let turn = 2; turn <= 8; turn++) {
      await runtime.chat({
        message: `turn ${turn}`,
        conversationId: id,
        workspaceId: TEST_WORKSPACE_ID,
        identity: USER,
      });
      if ((await eventsOf(id)).some((e) => e.type === "ai.nimblebrain.history.compacted")) break;
    }
    const events = await eventsOf(id);
    const fold = events.find(
      (e): e is Extract<ConversationEvent, { type: "ai.nimblebrain.history.compacted" }> =>
        e.type === "ai.nimblebrain.history.compacted",
    );
    expect(fold?.summary).toContain(SUMMARY_NEEDLE);
    const foldUsage = events.filter((e) => e.type === "aux.usage" && e.source !== "title");
    expect(foldUsage.length).toBeGreaterThan(0);
    for (const usage of foldUsage) expect((usage as { model: string }).model).toBe(OWN_MODEL);

    expect(nativeCalls).toEqual([]);
  });

  test("selects an offered catalog model via session/set_config_option, keeps current without calling it, and rejects unlisted models", async () => {
    const before = agentLog.configCalls.length;
    await runtime.chat({
      message: "on opus",
      workspaceId: TEST_WORKSPACE_ID,
      identity: USER,
      model: OFFERED[1],
    });
    expect(agentLog.configCalls.slice(before)).toEqual([{ configId: "model", value: OFFERED[1] }]);

    // Already current: no set_config_option call needed.
    await runtime.chat({
      message: "on current",
      workspaceId: TEST_WORKSPACE_ID,
      identity: USER,
      model: OFFERED[0],
    });
    expect(agentLog.configCalls.length).toBe(before + 1);

    // Unlisted model fails with agent_model_unavailable.
    const unlisted = await runtime
      .chat({
        message: "missing",
        workspaceId: TEST_WORKSPACE_ID,
        identity: USER,
        model: "anthropic:claude-opus-4-5",
      })
      .catch((e: unknown) => e);
    expect(unlisted).toBeInstanceOf(AgentRuntimeError);
    expect((unlisted as AgentRuntimeError).code).toBe("agent_model_unavailable");
    expect((unlisted as AgentRuntimeError).message).toContain('"anthropic:claude-opus-4-5"');
    expect(nativeCalls).toEqual([]);
  });

  test("rejects empty and whitespace model ids even when an own-model runtime has no model policy", async () => {
    for (const bad of ["", "   "]) {
      const err = await runtime
        .chat({
          message: "bad model",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
          model: bad,
        })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(ModelNotAllowedError);
    }
  });

  test("unpinned one-shot executeTask runs on the agent's own model without calling set_config_option", async () => {
    const before = agentLog.configCalls.length;
    const res = await runtime.executeTask({
      prompt: "one-shot task",
      workspaceId: TEST_WORKSPACE_ID,
      identity: USER,
    });
    expect(res.output).toContain("reply");
    expect(agentLog.configCalls.length).toBe(before);
    expect(nativeCalls).toEqual([]);
  });

  test("a task that names a model is pinned to it: set on the agent, or refused when unlisted", async () => {
    const before = agentLog.configCalls.length;
    const res = await runtime.executeTask({
      prompt: "task on opus",
      workspaceId: TEST_WORKSPACE_ID,
      identity: USER,
      model: OFFERED[1],
    });
    expect(res.output).toContain("reply");
    expect(agentLog.configCalls.slice(before)).toEqual([{ configId: "model", value: OFFERED[1] }]);

    const unlisted = await runtime
      .executeTask({
        prompt: "task on a missing model",
        workspaceId: TEST_WORKSPACE_ID,
        identity: USER,
        model: "anthropic:claude-opus-4-5",
      })
      .catch((e: unknown) => e);
    expect(unlisted).toBeInstanceOf(AgentRuntimeError);
    expect((unlisted as AgentRuntimeError).code).toBe("agent_model_unavailable");
    expect(nativeCalls).toEqual([]);
  });

  test("resumes a flagless model binding on the agent's own model", async () => {
    const conversation = await runtime
      .workspaceConversationStore(TEST_WORKSPACE_ID, USER.id)
      .create({
        model: OFFERED[1],
        ownerId: USER.id,
        workspaceId: TEST_WORKSPACE_ID,
      });
    const before = agentLog.configCalls.length;
    const resumed = await runtime.chat({
      conversationId: conversation.id,
      message: "resume",
      workspaceId: TEST_WORKSPACE_ID,
      identity: USER,
    });
    expect(resumed.response).toContain("reply");
    expect(agentLog.configCalls).toHaveLength(before);
  });

  test("bootstrap names the runtime instead of offering models, and finds it answering", async () => {
    expect(await runtime.describeRuntimeWithOwnModel()).toEqual({
      id: "own",
      title: "own",
      reachable: true,
    });
  });
});

describe("the models an own-model runtime offers, under a model policy", () => {
  const policyDir = join(tmpdir(), `nimblebrain-own-model-policy-${Date.now()}`);
  let governed: Runtime;

  beforeAll(async () => {
    mkdirSync(policyDir, { recursive: true });
    governed = await Runtime.start({
      identityProvider: devProvider,
      languageModel: refusingModel(),
      models: { default: "anthropic:claude-sonnet-4-6", fast: "anthropic:claude-haiku-4-5" },
      modelPolicy: {
        allowed: ["anthropic:claude-sonnet-4-6", "anthropic:claude-haiku-4-5"],
      },
      logging: { disabled: true },
      workDir: policyDir,
      execution: { default: "own" },
      agentRuntimes: [
        createAcpRuntime(
          "own",
          {
            ...scriptedDriver(),
            describe: subscriptionDescription,
            capabilities: { spendGate: false, ownModel: OWN_MODEL },
          },
          scriptedConnection({
            script: () => [{ text: "ok" }],
            modelOption: OFFERED,
            initMeta: {
              [SUBSCRIPTION_MODELS_META_KEY]: OFFERED.map((id) => ({ id, name: id })),
            },
          }),
        ),
      ],
    });
    await provisionTestWorkspace(governed);
    await governed.getWorkspaceStore().addMember(TEST_WORKSPACE_ID, USER.id, "member");
  });

  afterAll(async () => {
    await governed?.shutdown();
    rmSync(policyDir, { recursive: true, force: true });
  });

  test("offers only the ones the policy allows, and refuses a pin to any other", async () => {
    expect((await governed.describeRuntimeWithOwnModel())?.models).toEqual([
      { id: OFFERED[0], name: OFFERED[0] },
    ]);
    const refused = await governed
      .chat({ message: "big", workspaceId: TEST_WORKSPACE_ID, identity: USER, model: OFFERED[1] })
      .then(
        () => undefined,
        (err: unknown) => err,
      );
    expect(refused).toBeInstanceOf(ModelNotAllowedError);
    const allowed = await governed.chat({
      message: "small",
      workspaceId: TEST_WORKSPACE_ID,
      identity: USER,
      model: OFFERED[0],
    });
    expect(allowed.conversationId).toBeTruthy();
  });
});

describe("a subscription runtime's agent, described and failing", () => {
  const fix = "Start it on this machine with `npx nimblebrain up`, then send your message again.";

  test("the probe reads the plan the agent names at initialize", async () => {
    const described = createAcpRuntime(
      "own",
      createSubscriptionCliDriver("claude-code"),
      scriptedConnection({
        script: () => [{ text: "ok" }],
        initMeta: { [SUBSCRIPTION_PLAN_META_KEY]: "Claude Max" },
      }),
    );
    expect(described.title).toBe("Claude Code");
    expect(await described.probe?.()).toEqual({
      agent: { name: "scripted", version: "1" },
      plan: "Claude Max",
    });
  });

  test("the probe reads the catalog models the agent offers, dropping any it cannot name", async () => {
    const described = createAcpRuntime(
      "own",
      createSubscriptionCliDriver("claude-code"),
      scriptedConnection({
        script: () => [{ text: "ok" }],
        initMeta: {
          [SUBSCRIPTION_MODEL_META_KEY]: "Sonnet",
          [SUBSCRIPTION_MODELS_META_KEY]: [
            { id: "anthropic:claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
            { id: "anthropic:claude-opus-5-5", name: "Claude Opus 5.5" },
            { id: "no provider", name: "Bad" },
            { id: "anthropic:claude-haiku-5-5" },
          ],
        },
      }),
    );
    expect(await described.probe?.()).toEqual({
      agent: { name: "scripted", version: "1" },
      model: "Sonnet",
      models: [
        { id: "anthropic:claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
        { id: "anthropic:claude-opus-5-5", name: "Claude Opus 5.5" },
      ],
    });
  });

  test("a worker that does not answer is agent_unreachable, naming the fix", async () => {
    const dead = createAcpRuntime(
      "claude-code",
      createSubscriptionCliDriver("claude-code"),
      createHttpConnection({ url: "http://127.0.0.1:1/acp", credential: null }),
    );
    const err = await dead.probe?.().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentRuntimeError);
    expect((err as AgentRuntimeError).code).toBe("agent_unreachable");
    expect((err as AgentRuntimeError).message).toBe(`Claude Code isn't answering. ${fix}`);
  });

  test("a chat on a worker that does not answer fails with that error", async () => {
    const dir = join(tmpdir(), `nimblebrain-own-dead-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const dead = await Runtime.start({
      ...config,
      workDir: dir,
      agentRuntimes: [
        createAcpRuntime(
          "own",
          createSubscriptionCliDriver("claude-code"),
          createHttpConnection({ url: "http://127.0.0.1:1/acp", credential: null }),
        ),
      ],
    });
    try {
      await provisionTestWorkspace(dead);
      await dead.getWorkspaceStore().addMember(TEST_WORKSPACE_ID, USER.id, "member");
      const err = await dead
        .chat({ message: "hi", workspaceId: TEST_WORKSPACE_ID, identity: USER })
        .catch((e: unknown) => e);
      expect((err as AgentRuntimeError).code).toBe("agent_unreachable");
      const runsOn = await dead.describeRuntimeWithOwnModel();
      expect(runsOn).toMatchObject({ id: "own", title: "Claude Code", reachable: false });
      expect(runsOn?.problem).toContain("npx nimblebrain up");
    } finally {
      await dead.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a failure the agent classifies reaches the chat as agent_<code> with its words", async () => {
    const signedOut = createAcpRuntime(
      "own",
      createSubscriptionCliDriver("claude-code"),
      scriptedConnection({
        script: () => [],
        failTurn: () =>
          acp.RequestError.internalError(
            {
              [SUBSCRIPTION_FAILURE_META_KEY]: {
                code: "signed_out",
                message:
                  "Claude Code is signed out. Run `claude /login`, then send your message again.",
              },
            },
            "claude exited",
          ),
      }),
    );
    const dir = join(tmpdir(), `nimblebrain-own-signedout-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const rt = await Runtime.start({ ...config, workDir: dir, agentRuntimes: [signedOut] });
    try {
      await provisionTestWorkspace(rt);
      await rt.getWorkspaceStore().addMember(TEST_WORKSPACE_ID, USER.id, "member");
      const err = await rt
        .chat({ message: "hi", workspaceId: TEST_WORKSPACE_ID, identity: USER })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AgentRuntimeError);
      expect((err as AgentRuntimeError).code).toBe("agent_signed_out");
      expect((err as AgentRuntimeError).message).toContain("claude /login");
    } finally {
      await rt.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fails with agent_model_unavailable when the agent refuses session/set_config_option", async () => {
    const prompts: string[] = [];
    const refusing = createAcpRuntime(
      "own",
      createSubscriptionCliDriver("claude-code"),
      scriptedConnection({
        script: (p) => {
          if (!p.includes("Generate a 3-6 word title")) prompts.push(p);
          return [{ text: "ok" }];
        },
        modelOption: ["anthropic:claude-sonnet-5-5", "anthropic:claude-opus-5-5"],
        refuseConfigOption: () => acp.RequestError.invalidParams(undefined, "model disabled"),
      }),
    );
    const dir = join(tmpdir(), `nimblebrain-own-refuse-model-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const rt = await Runtime.start({ ...config, workDir: dir, agentRuntimes: [refusing] });
    try {
      await provisionTestWorkspace(rt);
      await rt.getWorkspaceStore().addMember(TEST_WORKSPACE_ID, USER.id, "member");
      const err = await rt
        .chat({
          message: "hi",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
          model: "anthropic:claude-opus-5-5",
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AgentRuntimeError);
      expect((err as AgentRuntimeError).code).toBe("agent_model_unavailable");
      expect((err as AgentRuntimeError).message).toContain(
        'Claude Code refused model "anthropic:claude-opus-5-5"',
      );
      expect((err as AgentRuntimeError).message).toContain(
        "npx nimblebrain use claude --model claude-opus-5-5",
      );
      expect((err as AgentRuntimeError).cause).toBeInstanceOf(acp.RequestError);
      expect(prompts).toEqual([]);
    } finally {
      await rt.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("names use claude --model with shell quoting for unlisted Anthropic models, and omits it for other providers", async () => {
    const unlistedPrompts: string[] = [];
    const claudeUnlisted = createAcpRuntime(
      "claude",
      createSubscriptionCliDriver("claude-code"),
      scriptedConnection({
        script: (p) => {
          if (!p.includes("Generate a 3-6 word title")) unlistedPrompts.push(p);
          return [{ text: "ok" }];
        },
        modelOption: [
          "anthropic:claude-sonnet-5-5",
          "anthropic:claude-opus-5-5",
          "anthropic:claude-haiku-5-5",
        ],
      }),
    );
    const dir = join(tmpdir(), `nimblebrain-own-unlisted-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const rt = await Runtime.start({
      ...config,
      workDir: dir,
      execution: { default: "claude" },
      agentRuntimes: [claudeUnlisted],
    });
    try {
      await provisionTestWorkspace(rt);
      await rt.getWorkspaceStore().addMember(TEST_WORKSPACE_ID, USER.id, "member");

      const bracketed = await rt
        .chat({
          message: "hi",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
          model: "anthropic:claude-sonnet-4-5[1m]",
        })
        .catch((e: unknown) => e);
      expect(bracketed).toBeInstanceOf(AgentRuntimeError);
      expect((bracketed as AgentRuntimeError).code).toBe("agent_model_unavailable");
      expect((bracketed as AgentRuntimeError).message).toContain(
        "npx nimblebrain use claude --model 'claude-sonnet-4-5[1m]'",
      );

      const nonAnthropic = await rt
        .chat({
          message: "hi",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
          model: "openai:gpt-6.1-sol",
        })
        .catch((e: unknown) => e);
      expect(nonAnthropic).toBeInstanceOf(AgentRuntimeError);
      expect((nonAnthropic as AgentRuntimeError).code).toBe("agent_model_unavailable");
      expect((nonAnthropic as AgentRuntimeError).message).not.toContain("use claude --model");
      expect((nonAnthropic as AgentRuntimeError).message).toContain("Start a new conversation.");
      expect(unlistedPrompts).toEqual([]);
    } finally {
      await rt.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test("fails with agent_model_unavailable when session/set_config_option resolves with the old currentValue", async () => {
    const prompts: string[] = [];
    const stale = createAcpRuntime(
      "claude",
      createSubscriptionCliDriver("claude-code"),
      scriptedConnection({
        script: (p) => {
          if (!p.includes("Generate a 3-6 word title")) prompts.push(p);
          return [{ text: "ok" }];
        },
        modelOption: ["anthropic:claude-sonnet-5-5", "anthropic:claude-opus-5-5"],
        setConfigOptionCurrentValue: "anthropic:claude-sonnet-5-5",
      }),
    );
    const dir = join(tmpdir(), `nimblebrain-own-stale-option-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const rt = await Runtime.start({
      ...config,
      workDir: dir,
      execution: { default: "claude" },
      agentRuntimes: [stale],
    });
    try {
      await provisionTestWorkspace(rt);
      await rt.getWorkspaceStore().addMember(TEST_WORKSPACE_ID, USER.id, "member");
      const err = await rt
        .chat({
          message: "hi",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
          model: "anthropic:claude-opus-5-5",
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AgentRuntimeError);
      expect((err as AgentRuntimeError).code).toBe("agent_model_unavailable");
      expect((err as AgentRuntimeError).message).toContain(
        'kept model "anthropic:claude-sonnet-5-5"',
      );
      expect(prompts).toEqual([]);
    } finally {
      await rt.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an optionless Codex backend runs Turn 1 and resumed turns on its own model", async () => {
    const dir = join(tmpdir(), `nimblebrain-own-codex-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const rt = await Runtime.start({
      ...config,
      workDir: dir,
      execution: { default: "codex" },
      agentRuntimes: [
        createAcpRuntime(
          "codex",
          createSubscriptionCliDriver("codex"),
          scriptedConnection({ script: () => [{ text: "from codex" }] }),
        ),
      ],
    });
    try {
      await provisionTestWorkspace(rt);
      await rt.getWorkspaceStore().addMember(TEST_WORKSPACE_ID, USER.id, "member");
      const first = await rt.chat({
        message: "turn 1",
        workspaceId: TEST_WORKSPACE_ID,
        identity: USER,
      });
      expect(first.response).toBe("from codex");
      const second = await rt.chat({
        conversationId: first.conversationId,
        message: "turn 2",
        workspaceId: TEST_WORKSPACE_ID,
        identity: USER,
      });
      expect(second.response).toBe("from codex");
    } finally {
      await rt.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function awaitDetachedDone(
    rt: Runtime,
    conversationId: string,
  ): Promise<{ response: string; usage: { model: string } }> {
    const scope = { workspaceId: TEST_WORKSPACE_ID, ownerId: USER.id };
    const deadline = Date.now() + 10_000;
    while (rt.isTurnActive(scope, conversationId)) {
      if (Date.now() > deadline) throw new Error(`Turn ${conversationId} did not finish`);
      await new Promise((r) => setTimeout(r, 10));
    }
    const events = rt.getTurnReplay(scope, conversationId, 0);
    const last = events[events.length - 1];
    expect(last?.type).toBe("done");
    return last!.data as { response: string; usage: { model: string } };
  }

  test("conversations pinned to a catalog model on Claude Code resume on native api via both chat and startTurn", async () => {
    const dir = join(tmpdir(), `nimblebrain-own-resume-api-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const PINNED = "anthropic:claude-opus-5-5";
    try {
      const claudeRt = await Runtime.start({
        identityProvider: devProvider,
        languageModel: refusingModel(),
        models: { default: "anthropic:claude-sonnet-5-5", fast: "anthropic:claude-haiku-5-5" },
        logging: { disabled: true },
        workDir: dir,
        execution: { default: "claude-code" },
        agentRuntimes: [
          createAcpRuntime(
            "claude-code",
            createSubscriptionCliDriver("claude-code"),
            scriptedConnection({
              script: (p) =>
                p.includes("Generate a 3-6 word title")
                  ? [{ text: TITLE }]
                  : [{ text: "from claude" }],
              modelOption: ["anthropic:claude-sonnet-5-5", PINNED],
            }),
          ),
        ],
      });
      let chatConvId: string;
      let turnConvId: string;
      try {
        await provisionTestWorkspace(claudeRt);
        await claudeRt.getWorkspaceStore().addMember(TEST_WORKSPACE_ID, USER.id, "member");
        const first = await claudeRt.chat({
          message: "pinned chat",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
          model: PINNED,
        });
        expect(first.response).toBe("from claude");
        const started = await claudeRt.startTurn({
          message: "pinned detached",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
          model: PINNED,
        });
        const detachedDone = await awaitDetachedDone(claudeRt, started.conversationId);
        expect(detachedDone.response).toBe("from claude");
        chatConvId = first.conversationId;
        turnConvId = started.conversationId;
      } finally {
        await claudeRt.shutdown();
      }

      const nextRt = await Runtime.start({
        identityProvider: devProvider,
        languageModel: createEchoModel(),
        models: { default: "anthropic:claude-sonnet-5-5", fast: "anthropic:claude-haiku-5-5" },
        logging: { disabled: true },
        workDir: dir,
      });
      try {
        const resumedChat = await nextRt.chat({
          conversationId: chatConvId,
          message: "continue chat on api",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
        });
        expect(resumedChat.usage.model).toBe(PINNED);

        await nextRt.startTurn({
          conversationId: turnConvId,
          message: "continue detached on api",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
        });
        const resumedTurn = await awaitDetachedDone(nextRt, turnConvId);
        expect(resumedTurn.usage.model).toBe(PINNED);
      } finally {
        await nextRt.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("unpicked conversations behind a non-Anthropic gateway keep the slot default and resume on native api", async () => {
    const RUN_KEY_ENV = "NB_TEST_OWN_MODEL_GW_RUN_KEY";
    const gateway = startFakeAnthropic({ toolInput: "{}", providers: ["google"] });
    const dir = join(tmpdir(), `nimblebrain-own-google-gw-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    process.env[RUN_KEY_ENV] = runKeyRingValue(runKeyJwk("run-1"));
    const WORKER_DEFAULT = "anthropic:claude-opus-5-5";
    const EXPECTED_SLOT = `google:${PROVIDER_DEFAULT_MODEL.google}`;
    const rt = await Runtime.start({
      identityProvider: devProvider,
      logging: { disabled: true },
      workDir: dir,
      secrets: { runKeyEnv: RUN_KEY_ENV },
      execution: { default: "claude-code", modelGateway: gateway.rootUrl },
      agentRuntimes: [
        createAcpRuntime(
          "claude-code",
          createSubscriptionCliDriver("claude-code"),
          scriptedConnection({
            script: (p) =>
              p.includes("Generate a 3-6 word title")
                ? [{ text: TITLE }]
                : [{ text: "from claude behind google gateway" }],
            modelOption: [WORKER_DEFAULT, "anthropic:claude-sonnet-5-5"],
            initMeta: {
              [SUBSCRIPTION_MODEL_META_KEY]: "Opus",
              [SUBSCRIPTION_MODELS_META_KEY]: [
                { id: WORKER_DEFAULT, name: "Claude Opus 5.5" },
                { id: "anthropic:claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
              ],
            },
          }),
        ),
      ],
    });
    let chatConvId = "";
    try {
      const deadline = Date.now() + 5_000;
      while (rt.getGatewayProviders()?.served() === undefined && Date.now() < deadline) {
        await Bun.sleep(10);
      }
      expect(rt.getDefaultModel()).toBe(EXPECTED_SLOT);

      await provisionTestWorkspace(rt);
      await rt.getWorkspaceStore().addMember(TEST_WORKSPACE_ID, USER.id, "member");

      // Unpicked chat + resumed turn 2 run on Claude Code's own model while keeping the slot default.
      const first = await rt.chat({
        message: "unpicked chat",
        workspaceId: TEST_WORKSPACE_ID,
        identity: USER,
      });
      chatConvId = first.conversationId;
      expect(first.response).toBe("from claude behind google gateway");
      const conv = await rt.findConversation(TEST_WORKSPACE_ID, first.conversationId, {
        userId: USER.id,
      });
      expect(conv?.model).toBe(EXPECTED_SLOT);
      expect(conv?.pinned).toBeUndefined();

      const second = await rt.chat({
        conversationId: first.conversationId,
        message: "turn 2",
        workspaceId: TEST_WORKSPACE_ID,
        identity: USER,
      });
      expect(second.response).toBe("from claude behind google gateway");

      // Unpicked detached startTurn keeps the slot default too.
      const detached = await rt.startTurn({
        message: "unpicked detached",
        workspaceId: TEST_WORKSPACE_ID,
        identity: USER,
      });
      const done = await awaitDetachedDone(rt, detached.conversationId);
      expect(done.response).toBe("from claude behind google gateway");
      const detachedConv = await rt.findConversation(TEST_WORKSPACE_ID, detached.conversationId, {
        userId: USER.id,
      });
      expect(detachedConv?.model).toBe(EXPECTED_SLOT);
      expect(detachedConv?.pinned).toBeUndefined();

      // Unpicked one-shot executeTask also runs on the worker's own model.
      const task = await rt.executeTask({
        prompt: "unpicked task",
        workspaceId: TEST_WORKSPACE_ID,
        identity: USER,
      });
      expect(task.output).toBe("from claude behind google gateway");
    } finally {
      await rt.shutdown();
    }

    // Switching to native API with only a Google provider resumes on the bound slot default (not anthropic:*).
    const apiRt = await Runtime.start({
      identityProvider: devProvider,
      languageModel: createEchoModel(),
      providers: { google: { apiKey: "probe-not-a-key" } },
      logging: { disabled: true },
      workDir: dir,
    });
    try {
      const resumed = await apiRt.chat({
        conversationId: chatConvId,
        message: "resume on google-only api",
        workspaceId: TEST_WORKSPACE_ID,
        identity: USER,
      });
      expect(resumed.usage.model).toBe(EXPECTED_SLOT);
    } finally {
      await apiRt.shutdown();
      await gateway.close();
      delete process.env[RUN_KEY_ENV];
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("an explicit catalog pin on Claude Code fails with agent_model_unavailable when resumed on optionless Codex", async () => {
    const dir = join(tmpdir(), `nimblebrain-own-pin-to-codex-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const PINNED = "anthropic:claude-opus-5-5";
    let convId = "";
    try {
      const claudeRt = await Runtime.start({
        ...config,
        workDir: dir,
        execution: { default: "claude-code" },
        agentRuntimes: [
          createAcpRuntime(
            "claude-code",
            createSubscriptionCliDriver("claude-code"),
            scriptedConnection({
              script: (p) =>
                p.includes("Generate a 3-6 word title")
                  ? [{ text: TITLE }]
                  : [{ text: "from claude" }],
              modelOption: ["anthropic:claude-sonnet-5-5", PINNED],
            }),
          ),
        ],
      });
      try {
        await provisionTestWorkspace(claudeRt);
        await claudeRt.getWorkspaceStore().addMember(TEST_WORKSPACE_ID, USER.id, "member");
        const first = await claudeRt.chat({
          message: "pinned",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
          model: PINNED,
        });
        expect(first.response).toBe("from claude");
        convId = first.conversationId;
      } finally {
        await claudeRt.shutdown();
      }

      const codexRt = await Runtime.start({
        ...config,
        workDir: dir,
        execution: { default: "codex" },
        agentRuntimes: [
          createAcpRuntime(
            "codex",
            createSubscriptionCliDriver("codex"),
            scriptedConnection({ script: () => [{ text: "from codex" }] }),
          ),
        ],
      });
      try {
        let caught: unknown;
        try {
          await codexRt.chat({
            conversationId: convId,
            message: "resume on codex",
            workspaceId: TEST_WORKSPACE_ID,
            identity: USER,
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(AgentRuntimeError);
        expect((caught as AgentRuntimeError).code).toBe("agent_model_unavailable");
      } finally {
        await codexRt.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
