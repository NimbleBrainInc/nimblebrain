/**
 * A default runtime that brings its own model (`RuntimeCapabilities.ownModel`,
 * a coding agent's CLI on a person's subscription) executes the door's own
 * model work too: the conversation's title and the between-turn history fold
 * run on it as internal runs, and nothing reaches the native model. Its runs
 * are recorded under its own model, not the run's slot.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as acp from "@agentclientprotocol/sdk/unstable";
import type { LanguageModelV4 } from "@ai-sdk/provider";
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
import type { RuntimeCapabilities } from "../../../src/execution/types.ts";
import type { UserIdentity } from "../../../src/identity/provider.ts";
import { ModelNotAllowedError } from "../../../src/runtime/errors.ts";
import { namesOwnModel, Runtime, sizingModel } from "../../../src/runtime/runtime.ts";
import type { RuntimeConfig } from "../../../src/runtime/types.ts";
import { emptyLog, scriptedConnection, scriptedDriver } from "../../helpers/acp/scripted-agent.ts";
import { devProvider } from "../../helpers/dev-provider.ts";
import { createEchoModel } from "../../helpers/echo-model.ts";
import { makeIdentity } from "../../helpers/identity.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../../helpers/test-workspace.ts";

const USER: UserIdentity = makeIdentity({
  id: "usr_own",
  email: "own@example.com",
  displayName: "Own",
  orgRole: "member",
});

const OWN_MODEL = "scripted-subscription";
/** The models the agent offers its sessions, its own first. */
const OFFERED = [`${OWN_MODEL}:small`, `${OWN_MODEL}:big`];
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

  test("a conversation pinned to a model the agent offers runs on it; an unpicked one keeps the agent's own, and an unlisted one fails with agent_model_unavailable", async () => {
    const before = agentLog.configCalls.length;
    await runtime.chat({
      message: "on the big one",
      workspaceId: TEST_WORKSPACE_ID,
      identity: USER,
      model: OFFERED[1],
    });
    expect(agentLog.configCalls.slice(before)).toEqual([{ configId: "model", value: OFFERED[1] }]);
    // The agent's own model is already current, and the slot model is not on offer.
    for (const model of [OFFERED[0], undefined]) {
      await runtime.chat({
        message: "on its own",
        workspaceId: TEST_WORKSPACE_ID,
        identity: USER,
        ...(model ? { model } : {}),
      });
    }
    expect(agentLog.configCalls.length).toBe(before + 1);
    // Without a driver displayModelId hook, generic ACP shows the raw model id rather than stripping -subscription.
    const unlisted = await runtime
      .chat({
        message: "missing",
        workspaceId: TEST_WORKSPACE_ID,
        identity: USER,
        model: `${OWN_MODEL}:missing`,
      })
      .catch((e: unknown) => e);
    expect(unlisted).toBeInstanceOf(AgentRuntimeError);
    expect((unlisted as AgentRuntimeError).code).toBe("agent_model_unavailable");
    expect((unlisted as AgentRuntimeError).message).toContain(`"${OWN_MODEL}:missing"`);
    expect(nativeCalls).toEqual([]);
  });

  test("a model the runtime's own model names is sized from the slot model", () => {
    const base: RuntimeCapabilities = { spendGate: false, usage: "reported", promotesTools: false };
    const own = { capabilities: { ...base, ownModel: OWN_MODEL } };
    const slot = () => "anthropic:claude-sonnet-4-6";
    expect(namesOwnModel(`${OWN_MODEL}:big`, own)).toBe(true);
    expect(namesOwnModel(`${OWN_MODEL}:`, own)).toBe(false);
    expect(namesOwnModel("anthropic:claude-opus-4-7", own)).toBe(false);
    expect(namesOwnModel(`${OWN_MODEL}:big`, { capabilities: base })).toBe(false);
    expect(sizingModel(`${OWN_MODEL}:big`, own, slot)).toBe("anthropic:claude-sonnet-4-6");
    expect(sizingModel("anthropic:claude-opus-4-7", own, slot)).toBe("anthropic:claude-opus-4-7");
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
        allowed: ["anthropic:claude-sonnet-4-6", "anthropic:claude-haiku-4-5", OFFERED[0] ?? ""],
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

  test("a saved preference may not name one, even in policy and with no provider configured", () => {
    // A preference becomes the slot default, which sizes runs and serves the
    // native engine; a conversation pins one through the request instead.
    expect(governed.isModelPermitted(OFFERED[0] ?? "")).toBe(false);
    expect(governed.isModelPermitted("anthropic:claude-sonnet-4-6")).toBe(true);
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
    expect(await described.probe?.()).toEqual({ plan: "Claude Max" });
  });

  test("the probe reads the models the agent offers, dropping any it cannot name", async () => {
    const described = createAcpRuntime(
      "own",
      createSubscriptionCliDriver("claude-code"),
      scriptedConnection({
        script: () => [{ text: "ok" }],
        initMeta: {
          [SUBSCRIPTION_MODEL_META_KEY]: "Sonnet",
          [SUBSCRIPTION_MODELS_META_KEY]: [
            { id: "claude-code-subscription:sonnet", name: "Sonnet" },
            { id: "claude-code-subscription:opus", name: "Opus" },
            { id: "no provider", name: "Bad" },
            { id: "claude-code-subscription:haiku" },
          ],
        },
      }),
    );
    expect(await described.probe?.()).toEqual({
      model: "Sonnet",
      models: [
        { id: "claude-code-subscription:sonnet", name: "Sonnet" },
        { id: "claude-code-subscription:opus", name: "Opus" },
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
        modelOption: ["claude-code-subscription:sonnet", "claude-code-subscription:opus"],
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
          model: "claude-code-subscription:opus",
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AgentRuntimeError);
      expect((err as AgentRuntimeError).code).toBe("agent_model_unavailable");
      expect((err as AgentRuntimeError).message).toContain('Claude Code refused model "opus"');
      expect((err as AgentRuntimeError).message).toContain(
        "npx nimblebrain use claude --model opus",
      );
      expect((err as AgentRuntimeError).cause).toBeInstanceOf(acp.RequestError);
      expect(prompts).toEqual([]);
    } finally {
      await rt.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fails with agent_model_unavailable when a pinned worker model is unlisted or the agent offers no option", async () => {
    const unlistedPrompts: string[] = [];
    const noOptionPrompts: string[] = [];
    const claudeUnlisted = createAcpRuntime(
      "claude",
      createSubscriptionCliDriver("claude-code"),
      scriptedConnection({
        script: (p) => {
          if (!p.includes("Generate a 3-6 word title")) unlistedPrompts.push(p);
          return [{ text: "ok" }];
        },
        modelOption: [
          "claude-code-subscription:sonnet",
          "claude-code-subscription:opus",
          "claude-code-subscription:haiku",
        ],
      }),
    );
    const claudeNoOption = createAcpRuntime(
      "claude-no-opt",
      createSubscriptionCliDriver("claude-code"),
      scriptedConnection({
        script: (p) => {
          if (!p.includes("Generate a 3-6 word title")) noOptionPrompts.push(p);
          return [{ text: "ok" }];
        },
      }),
    );
    const dir1 = join(tmpdir(), `nimblebrain-own-unlisted-${Date.now()}`);
    const dir2 = join(tmpdir(), `nimblebrain-own-noopt-${Date.now()}`);
    mkdirSync(dir1, { recursive: true });
    mkdirSync(dir2, { recursive: true });
    const rt1 = await Runtime.start({
      ...config,
      workDir: dir1,
      execution: { default: "claude" },
      agentRuntimes: [claudeUnlisted],
    });
    const rt2 = await Runtime.start({
      ...config,
      workDir: dir2,
      execution: { default: "claude-no-opt" },
      agentRuntimes: [claudeNoOption],
    });
    try {
      await provisionTestWorkspace(rt1);
      await rt1.getWorkspaceStore().addMember(TEST_WORKSPACE_ID, USER.id, "member");
      const err1 = await rt1
        .chat({
          message: "hi",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
          model: "claude-code-subscription:claude-sonnet-4-5[1m]",
        })
        .catch((e: unknown) => e);
      expect(err1).toBeInstanceOf(AgentRuntimeError);
      expect((err1 as AgentRuntimeError).code).toBe("agent_model_unavailable");
      expect((err1 as AgentRuntimeError).message).toContain(
        "npx nimblebrain use claude --model 'claude-sonnet-4-5[1m]'",
      );
      expect(unlistedPrompts).toEqual([]);

      await provisionTestWorkspace(rt2);
      await rt2.getWorkspaceStore().addMember(TEST_WORKSPACE_ID, USER.id, "member");
      const err2 = await rt2
        .chat({
          message: "hi",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
          model: "claude-code-subscription:opus",
        })
        .catch((e: unknown) => e);
      expect(err2).toBeInstanceOf(AgentRuntimeError);
      expect((err2 as AgentRuntimeError).code).toBe("agent_model_unavailable");
      expect((err2 as AgentRuntimeError).message).toContain(
        "npx nimblebrain use claude --model opus",
      );
      expect(noOptionPrompts).toEqual([]);
      // An unpicked conversation pinned to the slot default still runs on the agent's own model.
      const unpicked = await rt2.chat({
        message: "unpicked ok",
        workspaceId: TEST_WORKSPACE_ID,
        identity: USER,
      });
      expect(unpicked.response).toBe("ok");
    } finally {
      await rt1.shutdown();
      await rt2.shutdown();
      rmSync(dir1, { recursive: true, force: true });
      rmSync(dir2, { recursive: true, force: true });
    }
  }, 15_000);

  test("refuses a conversation pinned to Claude Code when resumed on Codex or native, naming use claude --model with shell quoting", async () => {
    const dir = join(tmpdir(), `nimblebrain-own-switch-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    // 1. Create conversations pinned to an alias (opus) and a bracketed full model id on Claude Code.
    const claudeRt = await Runtime.start({
      ...config,
      workDir: dir,
      execution: { default: "claude-code" },
      agentRuntimes: [
        createAcpRuntime(
          "claude-code",
          createSubscriptionCliDriver("claude-code"),
          scriptedConnection({
            script: () => [{ text: "on claude" }],
            modelOption: [
              "claude-code-subscription:sonnet",
              "claude-code-subscription:opus",
              "claude-code-subscription:claude-sonnet-4-5[1m]",
            ],
          }),
        ),
      ],
    });
    let convId: string;
    let quotedConvId: string;
    try {
      await provisionTestWorkspace(claudeRt);
      await claudeRt.getWorkspaceStore().addMember(TEST_WORKSPACE_ID, USER.id, "member");
      const created = await claudeRt.chat({
        message: "start on opus",
        workspaceId: TEST_WORKSPACE_ID,
        identity: USER,
        model: "claude-code-subscription:opus",
      });
      convId = created.conversationId;
      const createdQuoted = await claudeRt.chat({
        message: "start on full id",
        workspaceId: TEST_WORKSPACE_ID,
        identity: USER,
        model: "claude-code-subscription:claude-sonnet-4-5[1m]",
      });
      quotedConvId = createdQuoted.conversationId;
    } finally {
      await claudeRt.shutdown();
    }

    // 2. Resume after `use codex`: Codex is never called; door fails naming `use claude --model <id>`.
    const codexPrompts: string[] = [];
    const codexRt = await Runtime.start({
      ...config,
      workDir: dir,
      execution: { default: "codex" },
      agentRuntimes: [
        createAcpRuntime(
          "codex",
          createSubscriptionCliDriver("codex"),
          scriptedConnection({
            script: (p) => {
              codexPrompts.push(p);
              return [{ text: "on codex" }];
            },
          }),
        ),
      ],
    });
    try {
      const err = await codexRt
        .chat({
          conversationId: convId,
          message: "continue",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AgentRuntimeError);
      expect((err as AgentRuntimeError).code).toBe("agent_model_unavailable");
      expect((err as AgentRuntimeError).message).toBe(
        'This conversation is pinned to Claude Code model "opus", which Codex cannot run. Run `npx nimblebrain use claude --model opus` to use it again, or start a new conversation.',
      );
      const quotedErr = await codexRt
        .chat({
          conversationId: quotedConvId,
          message: "continue full id",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
        })
        .catch((e: unknown) => e);
      expect(quotedErr).toBeInstanceOf(AgentRuntimeError);
      expect((quotedErr as AgentRuntimeError).code).toBe("agent_model_unavailable");
      expect((quotedErr as AgentRuntimeError).message).toBe(
        "This conversation is pinned to Claude Code model \"claude-sonnet-4-5[1m]\", which Codex cannot run. Run `npx nimblebrain use claude --model 'claude-sonnet-4-5[1m]'` to use it again, or start a new conversation.",
      );
      expect(codexPrompts).toEqual([]);
      // Pin-time refusal on Codex even with no API providers configured.
      expect(codexRt.isModelPermitted("claude-code-subscription:opus")).toBe(false);
      const pinErr = await codexRt
        .chat({
          message: "new on claude",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
          model: "claude-code-subscription:opus",
        })
        .catch((e: unknown) => e);
      expect(pinErr).toBeInstanceOf(ModelNotAllowedError);
    } finally {
      await codexRt.shutdown();
    }

    // 3. Resume after `use api` (native runtime): door fails naming `use claude --model <id>`, not a missing provider.
    const nativeRt = await Runtime.start({
      identityProvider: devProvider,
      languageModel: refusingModel(),
      models: { default: "anthropic:claude-sonnet-4-6", fast: "anthropic:claude-haiku-4-5" },
      logging: { disabled: true },
      workDir: dir,
    });
    try {
      const err = await nativeRt
        .chat({
          conversationId: convId,
          message: "continue on api",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AgentRuntimeError);
      expect((err as AgentRuntimeError).code).toBe("agent_model_unavailable");
      expect((err as AgentRuntimeError).message).toBe(
        'This conversation is pinned to Claude Code model "opus", which the current runtime cannot run. Run `npx nimblebrain use claude --model opus` to use it again, or start a new conversation.',
      );
      const quotedErr = await nativeRt
        .chat({
          conversationId: quotedConvId,
          message: "continue full id on api",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
        })
        .catch((e: unknown) => e);
      expect(quotedErr).toBeInstanceOf(AgentRuntimeError);
      expect((quotedErr as AgentRuntimeError).code).toBe("agent_model_unavailable");
      expect((quotedErr as AgentRuntimeError).message).toBe(
        "This conversation is pinned to Claude Code model \"claude-sonnet-4-5[1m]\", which the current runtime cannot run. Run `npx nimblebrain use claude --model 'claude-sonnet-4-5[1m]'` to use it again, or start a new conversation.",
      );
      expect(nativeRt.isModelPermitted("claude-code-subscription:opus")).toBe(false);
    } finally {
      await nativeRt.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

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
        modelOption: ["claude-code-subscription:sonnet", "claude-code-subscription:opus"],
        setConfigOptionCurrentValue: "claude-code-subscription:sonnet",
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
          model: "claude-code-subscription:opus",
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AgentRuntimeError);
      expect((err as AgentRuntimeError).code).toBe("agent_model_unavailable");
      expect((err as AgentRuntimeError).message).toContain('kept model "sonnet"');
      expect(prompts).toEqual([]);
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

  async function seedUnpickedSubscriptionConversations(dir: string): Promise<{
    chatConvId: string;
    turnConvId: string;
  }> {
    const claudeRt = await Runtime.start({
      identityProvider: devProvider,
      languageModel: refusingModel(),
      models: { default: "anthropic:claude-sonnet-4-6", fast: "anthropic:claude-haiku-4-5" },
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
            modelOption: ["claude-code-subscription:sonnet", "claude-code-subscription:opus"],
          }),
        ),
      ],
    });
    try {
      await provisionTestWorkspace(claudeRt);
      await claudeRt.getWorkspaceStore().addMember(TEST_WORKSPACE_ID, USER.id, "member");
      const first = await claudeRt.chat({
        message: "unpicked chat",
        workspaceId: TEST_WORKSPACE_ID,
        identity: USER,
      });
      expect(first.response).toBe("from claude");
      const started = await claudeRt.startTurn({
        message: "unpicked detached",
        workspaceId: TEST_WORKSPACE_ID,
        identity: USER,
      });
      const detachedDone = await awaitDetachedDone(claudeRt, started.conversationId);
      expect(detachedDone.response).toBe("from claude");
      const store = await claudeRt.resolveConversationStore(
        TEST_WORKSPACE_ID,
        started.conversationId,
        USER.id,
      );
      for (const convId of [first.conversationId, started.conversationId]) {
        const events = await store!.readEvents(convId);
        const ev0 = events[0] as { model?: unknown };
        expect(ev0.model).toBe("anthropic:claude-sonnet-4-6");
        const runStart = events.find((e) => e.type === "run.start") as
          | { model?: string }
          | undefined;
        expect(runStart?.model).toBe("claude-code-subscription");
      }
      return { chatConvId: first.conversationId, turnConvId: started.conversationId };
    } finally {
      await claudeRt.shutdown();
    }
  }

  test("unpicked conversations created on a subscription keep the slot default and resume on native api via both chat and startTurn", async () => {
    const dir = join(tmpdir(), `nimblebrain-own-unpicked-api-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    try {
      const convs = await seedUnpickedSubscriptionConversations(dir);
      const nextRt = await Runtime.start({
        identityProvider: devProvider,
        languageModel: createEchoModel(),
        models: { default: "anthropic:claude-sonnet-4-6", fast: "anthropic:claude-haiku-4-5" },
        logging: { disabled: true },
        workDir: dir,
      });
      try {
        const resumedChat = await nextRt.chat({
          conversationId: convs.chatConvId,
          message: "continue chat on api",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
        });
        expect(resumedChat.usage.model).toBe("anthropic:claude-sonnet-4-6");

        await nextRt.startTurn({
          conversationId: convs.turnConvId,
          message: "continue detached on api",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
        });
        const resumedTurn = await awaitDetachedDone(nextRt, convs.turnConvId);
        expect(resumedTurn.usage.model).toBe("anthropic:claude-sonnet-4-6");
      } finally {
        await nextRt.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("a budgeted run pinned to the default subscription model names the budget cause and working fixes instead of use claude", async () => {
    const dir = join(tmpdir(), `nimblebrain-own-budget-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const claudePrompts: string[] = [];
    const nativeCount: string[] = [];
    const echo = createEchoModel();
    const countedNative: LanguageModelV4 = {
      ...echo,
      doGenerate(options) {
        nativeCount.push("doGenerate");
        return echo.doGenerate(options);
      },
      doStream(options) {
        nativeCount.push("doStream");
        return echo.doStream(options);
      },
    };
    const rt = await Runtime.start({
      identityProvider: devProvider,
      languageModel: countedNative,
      models: { default: "anthropic:claude-sonnet-4-6", fast: "anthropic:claude-haiku-4-5" },
      logging: { disabled: true },
      workDir: dir,
      execution: { default: "claude-code" },
      agentRuntimes: [
        createAcpRuntime(
          "claude-code",
          createSubscriptionCliDriver("claude-code"),
          scriptedConnection({
            script: (p) => {
              claudePrompts.push(p);
              return [{ text: "from claude" }];
            },
            modelOption: ["claude-code-subscription:sonnet", "claude-code-subscription:opus"],
          }),
        ),
      ],
    });
    try {
      await provisionTestWorkspace(rt);
      await rt.getWorkspaceStore().addMember(TEST_WORKSPACE_ID, USER.id, "member");

      const spendErr = await rt
        .executeTask({
          prompt: "budgeted spend accounts",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
          model: "claude-code-subscription:opus",
          spendAccounts: [{ id: "task:1", unit: "input_tokens", remaining: 100_000 }],
        })
        .catch((e: unknown) => e);
      expect(spendErr).toBeInstanceOf(AgentRuntimeError);
      expect((spendErr as AgentRuntimeError).code).toBe("agent_model_unavailable");
      expect((spendErr as AgentRuntimeError).message).toBe(
        'This run is pinned to Claude Code model "opus", but Claude Code cannot enforce its spend accounts, so it was routed to the native runtime, which cannot run Claude Code models. Use a configured provider model, or remove the run\'s spend budget if the default Claude Code worker offers the pinned model.',
      );
      expect((spendErr as AgentRuntimeError).message).not.toContain("npx nimblebrain use claude");

      const capErr = await rt
        .executeTask({
          prompt: "budgeted input cap",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
          model: "claude-code-subscription:opus",
          maxRunInputTokens: 100_000,
        })
        .catch((e: unknown) => e);
      expect(capErr).toBeInstanceOf(AgentRuntimeError);
      expect((capErr as AgentRuntimeError).code).toBe("agent_model_unavailable");
      expect((capErr as AgentRuntimeError).message).toBe(
        'This run is pinned to Claude Code model "opus", but Claude Code cannot enforce its input-token cap, so it was routed to the native runtime, which cannot run Claude Code models. Use a configured provider model, or remove the run\'s input-token cap if the default Claude Code worker offers the pinned model.',
      );
      expect((capErr as AgentRuntimeError).message).not.toContain("npx nimblebrain use claude");

      const bothErr = await rt
        .executeTask({
          prompt: "budgeted spend accounts and input cap",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
          model: "claude-code-subscription:opus",
          spendAccounts: [{ id: "task:1", unit: "input_tokens", remaining: 100_000 }],
          maxRunInputTokens: 100_000,
        })
        .catch((e: unknown) => e);
      expect(bothErr).toBeInstanceOf(AgentRuntimeError);
      expect((bothErr as AgentRuntimeError).code).toBe("agent_model_unavailable");
      expect((bothErr as AgentRuntimeError).message).toBe(
        'This run is pinned to Claude Code model "opus", but Claude Code cannot enforce its spend accounts and input-token cap, so it was routed to the native runtime, which cannot run Claude Code models. Use a configured provider model, or remove the run\'s spend budget and input-token cap if the default Claude Code worker offers the pinned model.',
      );
      expect((bothErr as AgentRuntimeError).message).not.toContain("npx nimblebrain use claude");
      expect(claudePrompts).toEqual([]);
      expect(nativeCount).toEqual([]);

      // Both named fixes work on the same runtime:
      // 1. Remove the spend budget -> stays on Claude Code with the pinned model.
      const unbudgeted = await rt.executeTask({
        prompt: "unbudgeted opus",
        workspaceId: TEST_WORKSPACE_ID,
        identity: USER,
        model: "claude-code-subscription:opus",
      });
      expect(unbudgeted.output).toBe("from claude");
      expect(claudePrompts).toHaveLength(1);
      expect(nativeCount).toEqual([]);

      // 2. Use a configured provider model with the spend budget -> runs on native.
      const onProvider = await rt.executeTask({
        prompt: "budgeted provider",
        workspaceId: TEST_WORKSPACE_ID,
        identity: USER,
        model: "anthropic:claude-sonnet-4-6",
        spendAccounts: [{ id: "task:2", unit: "input_tokens", remaining: 100_000 }],
      });
      expect(onProvider.output).toContain("budgeted provider");
      expect(nativeCount.length).toBeGreaterThan(0);
    } finally {
      await rt.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test("a budgeted run pinned to Claude Code while Codex is default omits the budget-removal fix", async () => {
    const dir = join(tmpdir(), `nimblebrain-own-budget-mismatch-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const codexPrompts: string[] = [];
    const rt = await Runtime.start({
      identityProvider: devProvider,
      languageModel: createEchoModel(),
      models: { default: "claude-code-subscription:opus", fast: "anthropic:claude-haiku-4-5" },
      logging: { disabled: true },
      workDir: dir,
      execution: { default: "codex" },
      agentRuntimes: [
        createAcpRuntime(
          "codex",
          createSubscriptionCliDriver("codex"),
          scriptedConnection({
            script: (p) => {
              codexPrompts.push(p);
              return [{ text: "from codex" }];
            },
          }),
        ),
      ],
    });
    try {
      await provisionTestWorkspace(rt);
      await rt.getWorkspaceStore().addMember(TEST_WORKSPACE_ID, USER.id, "member");

      const bothErr = await rt
        .executeTask({
          prompt: "mismatched budgeted run",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
          spendAccounts: [{ id: "task:1", unit: "input_tokens", remaining: 100_000 }],
          maxRunInputTokens: 100_000,
        })
        .catch((e: unknown) => e);
      expect(bothErr).toBeInstanceOf(AgentRuntimeError);
      expect((bothErr as AgentRuntimeError).code).toBe("agent_model_unavailable");
      expect((bothErr as AgentRuntimeError).message).toBe(
        'This run is pinned to Claude Code model "opus", but Codex cannot enforce its spend accounts and input-token cap, so it was routed to the native runtime, which cannot run Claude Code models. Use a configured provider model.',
      );
      expect((bothErr as AgentRuntimeError).message).not.toContain("remove the run's");
      expect((bothErr as AgentRuntimeError).message).not.toContain("npx nimblebrain use");

      // Removing the budget terms selects Codex again, which still cannot run a Claude Code pin.
      const unbudgetedErr = await rt
        .executeTask({
          prompt: "mismatched unbudgeted run",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
        })
        .catch((e: unknown) => e);
      expect(unbudgetedErr).toBeInstanceOf(AgentRuntimeError);
      expect((unbudgetedErr as AgentRuntimeError).code).toBe("agent_model_unavailable");
      expect(codexPrompts).toEqual([]);
    } finally {
      await rt.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test("a budgeted run pinned to Codex while Codex is default omits the budget-removal fix", async () => {
    const dir = join(tmpdir(), `nimblebrain-own-budget-codex-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const codexPrompts: string[] = [];
    const rt = await Runtime.start({
      identityProvider: devProvider,
      languageModel: createEchoModel(),
      models: { default: "anthropic:claude-sonnet-4-6", fast: "anthropic:claude-haiku-4-5" },
      logging: { disabled: true },
      workDir: dir,
      execution: { default: "codex" },
      agentRuntimes: [
        createAcpRuntime(
          "codex",
          createSubscriptionCliDriver("codex"),
          scriptedConnection({
            script: (p) => {
              codexPrompts.push(p);
              return [{ text: "from codex" }];
            },
          }),
        ),
      ],
    });
    try {
      await provisionTestWorkspace(rt);
      await rt.getWorkspaceStore().addMember(TEST_WORKSPACE_ID, USER.id, "member");

      const spendErr = await rt
        .executeTask({
          prompt: "budgeted codex spend accounts",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
          model: "codex-subscription:o3",
          spendAccounts: [{ id: "task:1", unit: "input_tokens", remaining: 100_000 }],
        })
        .catch((e: unknown) => e);
      expect(spendErr).toBeInstanceOf(AgentRuntimeError);
      expect((spendErr as AgentRuntimeError).code).toBe("agent_model_unavailable");
      expect((spendErr as AgentRuntimeError).message).toBe(
        'This run is pinned to Codex model "o3", but Codex cannot enforce its spend accounts, so it was routed to the native runtime, which cannot run Codex models. Use a configured provider model.',
      );
      expect((spendErr as AgentRuntimeError).message).not.toContain("remove the run's");

      const bothErr = await rt
        .executeTask({
          prompt: "budgeted codex spend accounts and input cap",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
          model: "codex-subscription:o3",
          spendAccounts: [{ id: "task:1", unit: "input_tokens", remaining: 100_000 }],
          maxRunInputTokens: 100_000,
        })
        .catch((e: unknown) => e);
      expect(bothErr).toBeInstanceOf(AgentRuntimeError);
      expect((bothErr as AgentRuntimeError).code).toBe("agent_model_unavailable");
      expect((bothErr as AgentRuntimeError).message).toBe(
        'This run is pinned to Codex model "o3", but Codex cannot enforce its spend accounts and input-token cap, so it was routed to the native runtime, which cannot run Codex models. Use a configured provider model.',
      );
      expect((bothErr as AgentRuntimeError).message).not.toContain("remove the run's");
      expect(codexPrompts).toEqual([]);
    } finally {
      await rt.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test("an optionless Codex backend refuses an explicit Codex pin without naming use codex --model", async () => {
    const dir = join(tmpdir(), `nimblebrain-own-codex-pin-${Date.now()}`);
    const nativeDir = join(tmpdir(), `nimblebrain-own-codex-native-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    mkdirSync(nativeDir, { recursive: true });
    const codexPrompts: string[] = [];
    const codexRt = await Runtime.start({
      ...config,
      workDir: dir,
      execution: { default: "codex" },
      agentRuntimes: [
        createAcpRuntime(
          "codex",
          createSubscriptionCliDriver("codex"),
          scriptedConnection({
            script: (p) => {
              if (!p.includes("Generate a 3-6 word title")) codexPrompts.push(p);
              return [{ text: "on codex" }];
            },
          }),
        ),
      ],
    });
    const nativeRt = await Runtime.start({
      identityProvider: devProvider,
      languageModel: refusingModel(),
      models: { default: "codex-subscription:o3", fast: "anthropic:claude-haiku-4-5" },
      logging: { disabled: true },
      workDir: nativeDir,
    });
    try {
      await provisionTestWorkspace(codexRt);
      await codexRt.getWorkspaceStore().addMember(TEST_WORKSPACE_ID, USER.id, "member");
      await provisionTestWorkspace(nativeRt);
      await nativeRt.getWorkspaceStore().addMember(TEST_WORKSPACE_ID, USER.id, "member");

      const chatErr = await codexRt
        .chat({
          message: "pin o3",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
          model: "codex-subscription:o3",
        })
        .catch((e: unknown) => e);
      expect(chatErr).toBeInstanceOf(AgentRuntimeError);
      expect((chatErr as AgentRuntimeError).code).toBe("agent_model_unavailable");
      expect((chatErr as AgentRuntimeError).message).toBe(
        'Codex does not offer model "o3". Start a new conversation.',
      );
      expect((chatErr as AgentRuntimeError).message).not.toContain("use codex");

      const taskErr = await codexRt
        .executeTask({
          prompt: "pin o3 task",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
          model: "codex-subscription:o3",
        })
        .catch((e: unknown) => e);
      expect(taskErr).toBeInstanceOf(AgentRuntimeError);
      expect((taskErr as AgentRuntimeError).code).toBe("agent_model_unavailable");
      expect((taskErr as AgentRuntimeError).message).toBe(
        'Codex does not offer model "o3". Update the run\'s model.',
      );
      expect((taskErr as AgentRuntimeError).message).not.toContain("use codex");
      expect(codexPrompts).toEqual([]);

      // Unpicked chat still runs on Codex's own model.
      const unpicked = await codexRt.chat({
        message: "unpicked on codex",
        workspaceId: TEST_WORKSPACE_ID,
        identity: USER,
      });
      expect(unpicked.response).toBe("on codex");

      // On another runtime, a Codex pin also uses the fallback fixes rather than `use codex --model`.
      const nativeChatErr = await nativeRt
        .chat({
          message: "codex pin on native",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
        })
        .catch((e: unknown) => e);
      expect(nativeChatErr).toBeInstanceOf(AgentRuntimeError);
      expect((nativeChatErr as AgentRuntimeError).code).toBe("agent_model_unavailable");
      expect((nativeChatErr as AgentRuntimeError).message).toBe(
        'This conversation is pinned to Codex model "o3", which the current runtime cannot run. Start a new conversation.',
      );

      const nativeTaskErr = await nativeRt
        .executeTask({
          prompt: "codex pin task on native",
          workspaceId: TEST_WORKSPACE_ID,
          identity: USER,
        })
        .catch((e: unknown) => e);
      expect(nativeTaskErr).toBeInstanceOf(AgentRuntimeError);
      expect((nativeTaskErr as AgentRuntimeError).code).toBe("agent_model_unavailable");
      expect((nativeTaskErr as AgentRuntimeError).message).toBe(
        'This run is pinned to Codex model "o3", which the current runtime cannot run. Update the run\'s model.',
      );
    } finally {
      await codexRt.shutdown();
      await nativeRt.shutdown();
      rmSync(dir, { recursive: true, force: true });
      rmSync(nativeDir, { recursive: true, force: true });
    }
  }, 15_000);
});
