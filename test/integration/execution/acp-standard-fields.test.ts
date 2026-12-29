import { describe, expect, test } from "bun:test";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { StaticToolRouter } from "../../../src/adapters/static-router.ts";
import { createAcpRuntime } from "../../../src/execution/acp/acp-runtime.ts";
import type { AcpDriver, AcpSessionPlan } from "../../../src/execution/acp/driver.ts";
import {
  AGENT_MODEL_ERROR_KEY,
  AGENT_STOP_REASON_META_KEY,
  AGENT_USAGE_META_KEY,
  createNimbleBrainAgentDriver,
} from "../../../src/execution/acp/drivers/nimblebrain-agent.ts";
import { AGENT_CONTRACT_META_KEY } from "../../../src/execution/acp/drivers/nimblebrain-agent-contract.ts";
import { AgentRuntimeError } from "../../../src/execution/agent-runtime-error.ts";
import type { ResolvedRun } from "../../../src/execution/types.ts";
import { MODEL_GATEWAY_BUDGET_ACCOUNT } from "../../../src/model/gateway-refusal.ts";
import { ModelAuthError, ModelProviderNotConfiguredError } from "../../../src/model/model-auth.ts";
import { ModelCallError } from "../../../src/model/model-call-error.ts";
import { type ProviderEndpoint, providerEndpoints } from "../../../src/model/registry.ts";
import type { RunEvent } from "../../../src/run/types.ts";
import { rejectionOf } from "../../helpers/acp/rejection.ts";
import {
  emptyLog,
  type ScriptedAgentOptions,
  scriptedConnection,
  scriptedDriver,
} from "../../helpers/acp/scripted-agent.ts";

// ACP's standard fields, which the generic runtime uses for any agent that
// advertises them: `systemPrompt` on `session/new`, and `providers/*` for the
// run's model access through the installation's gateway.

const GATEWAY = "http://model-gateway.test";

function resolvedRun(over: Partial<ResolvedRun> = {}): ResolvedRun {
  return {
    runId: "run_std",
    conversationId: null,
    system: "Be brief.",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    tools: [],
    config: {
      model: "anthropic:claude-sonnet-4-6",
      maxIterations: 3,
      maxInputTokens: 10_000,
      maxOutputTokens: 100,
    },
    modelCredential: "turn-jwt",
    ...over,
  };
}

const provider = (providerId: string, supported: string[], required = false): acp.ProviderInfo => ({
  providerId,
  supported,
  required,
  current: null,
});

async function execute(
  agent: Partial<ScriptedAgentOptions>,
  opts: {
    modelGateway?: string;
    providerEndpoints?: Record<string, ProviderEndpoint>;
    driver?: AcpDriver;
    run?: Partial<ResolvedRun>;
  } = {},
) {
  const log = emptyLog();
  const plans: AcpSessionPlan[] = [];
  const base = opts.driver ?? scriptedDriver();
  const driver: AcpDriver = {
    ...base,
    sessionMeta(run, plan) {
      plans.push(plan);
      return base.sessionMeta?.(run, plan) ?? {};
    },
  };
  const runtime = createAcpRuntime(
    "std",
    driver,
    scriptedConnection({ script: () => [{ text: "ok" }], log, ...agent }),
    {
      ...(opts.modelGateway ? { modelGateway: opts.modelGateway } : {}),
      ...(opts.providerEndpoints ? { providerEndpoints: opts.providerEndpoints } : {}),
    },
  );
  const result = runtime.execute(resolvedRun(opts.run), {
    tools: new StaticToolRouter([], () => ({ content: [], isError: false })),
    events: { emit: () => {} },
    billSummary: () => {},
  });
  return { result, log, plans };
}

describe("systemPrompt", () => {
  test("goes in ACP's field, as override when the agent takes it, and out of the transcript", async () => {
    const { result, log, plans } = await execute({ systemPrompt: { override: true } });
    await result;
    expect(log.systemPrompts).toEqual([
      { mode: "override", content: [{ type: "text", text: "Be brief." }] },
    ]);
    expect(log.prompts[0]).not.toContain("Be brief.");
    expect(plans[0]?.delivered.systemPrompt).toBe(true);
  });

  test("is appended when the agent takes only append", async () => {
    const { result, log } = await execute({ systemPrompt: {} });
    await result;
    expect(log.systemPrompts[0]?.mode).toBe("append");
  });

  test("stays in the transcript for an agent that does not take it", async () => {
    const { result, log, plans } = await execute({});
    await result;
    expect(log.systemPrompts).toEqual([undefined]);
    expect(log.prompts[0]).toContain("Be brief.");
    expect(plans[0]?.delivered.systemPrompt).toBe(false);
  });
});

describe("providers", () => {
  const listed = [
    provider("anthropic", ["anthropic"]),
    provider("google", ["gemini"]),
    provider("mistral", ["openai"]),
  ];

  test("routes each provider the gateway serves to its path with the run's credential, and turns off the rest", async () => {
    const { result, log, plans } = await execute({ providers: listed }, { modelGateway: GATEWAY });
    await result;
    expect(log.providerCalls).toEqual([
      {
        method: "set",
        params: {
          providerId: "anthropic",
          apiType: "anthropic",
          baseUrl: `${GATEWAY}/anthropic/v1`,
          headers: { Authorization: "Bearer turn-jwt" },
        },
      },
      {
        method: "set",
        params: {
          providerId: "google",
          apiType: "gemini",
          baseUrl: `${GATEWAY}/google/v1beta`,
          headers: { Authorization: "Bearer turn-jwt" },
        },
      },
      { method: "disable", params: { providerId: "mistral" } },
    ]);
    expect(plans[0]?.delivered.modelAccess).toBe(true);
  });

  test("refuses the run when the agent requires a provider the gateway cannot serve", async () => {
    const { result } = await execute(
      { providers: [provider("mistral", ["openai"], true)] },
      { modelGateway: GATEWAY },
    );
    expect(await rejectionOf(result)).toMatchObject({
      message: expect.stringMatching(/requires provider "mistral"/),
    });
  });

  test("sets the protocol the gateway speaks at the provider's path, whatever the agent lists first", async () => {
    const { result, log } = await execute(
      { providers: [provider("google", ["openai", "gemini"])] },
      { modelGateway: GATEWAY },
    );
    await result;
    expect(log.providerCalls).toEqual([
      {
        method: "set",
        params: {
          providerId: "google",
          apiType: "gemini",
          baseUrl: `${GATEWAY}/google/v1beta`,
          headers: { Authorization: "Bearer turn-jwt" },
        },
      },
    ]);
  });

  test("turns off a served provider the agent cannot speak the gateway's protocol for, and refuses a required one", async () => {
    const optional = await execute(
      { providers: [provider("google", ["openai"])] },
      { modelGateway: GATEWAY },
    );
    await optional.result;
    expect(optional.log.providerCalls).toEqual([
      { method: "disable", params: { providerId: "google" } },
    ]);
    const required = await execute(
      { providers: [provider("google", ["vertex"], true)] },
      { modelGateway: GATEWAY },
    );
    expect(await rejectionOf(required.result)).toMatchObject({
      message: expect.stringMatching(/requires provider "google"/),
    });
  });

  test("is left alone with no source of model access, or a gateway and no credential", async () => {
    const noGateway = await execute({ providers: listed });
    await noGateway.result;
    const noCredential = await execute(
      { providers: listed },
      { modelGateway: GATEWAY, run: { modelCredential: undefined } },
    );
    await noCredential.result;
    expect([...noGateway.log.providerCalls, ...noCredential.log.providerCalls]).toEqual([]);
    expect(noGateway.plans[0]?.delivered.modelAccess).toBe(false);
  });
});

describe("providers without a gateway", () => {
  // The installation's own providers, as the runtime builds them from its config.
  const endpoints = providerEndpoints(
    {
      providers: {
        anthropic: { apiKey: "sk-ant-install" },
        openai: { apiKey: "sk-openai-install" },
        local: { baseURL: "http://localhost:11434/v1", models: ["llama3"] },
      },
    },
    {},
  );

  test("routes each configured provider to its own endpoint with the installation's key, and turns off the rest", async () => {
    const { result, log, plans } = await execute(
      {
        providers: [
          provider("anthropic", ["anthropic"]),
          provider("openai", ["openai"]),
          provider("google", ["gemini"]),
          provider("local", ["openai"]),
        ],
      },
      { providerEndpoints: endpoints },
    );
    await result;
    expect(log.providerCalls).toEqual([
      {
        method: "set",
        params: {
          providerId: "anthropic",
          apiType: "anthropic",
          baseUrl: "https://api.anthropic.com/v1",
          headers: { "x-api-key": "sk-ant-install" },
        },
      },
      {
        method: "set",
        params: {
          providerId: "openai",
          apiType: "openai",
          baseUrl: "https://api.openai.com/v1",
          headers: { Authorization: "Bearer sk-openai-install" },
        },
      },
      { method: "disable", params: { providerId: "google" } },
      {
        method: "set",
        params: {
          providerId: "local",
          apiType: "openai",
          baseUrl: "http://localhost:11434/v1",
          headers: {},
        },
      },
    ]);
    expect(plans[0]?.delivered.modelAccess).toBe(true);
  });

  test("needs no model credential", async () => {
    const { result, log } = await execute(
      { providers: [provider("anthropic", ["anthropic"])] },
      { providerEndpoints: endpoints, run: { modelCredential: undefined } },
    );
    await result;
    expect(log.providerCalls.map((c) => c.method)).toEqual(["set"]);
  });

  test("turns off every provider when the installation configured none, and fails the run naming the fix", async () => {
    const { result, log } = await execute(
      { providers: [provider("anthropic", ["anthropic"])] },
      { providerEndpoints: {} },
    );
    const refusal = await rejectionOf(result);
    expect(log.providerCalls).toEqual([{ method: "disable", params: { providerId: "anthropic" } }]);
    expect(refusal).toBeInstanceOf(ModelProviderNotConfiguredError);
    expect(refusal).toMatchObject({
      code: "model_auth_failed",
      message: expect.stringContaining("No model provider is configured"),
    });
    // The agent was never asked to run the turn.
    expect(log.prompts).toEqual([]);
  });

  test("names the model and a new conversation when only its provider is not configured", async () => {
    const { result, log } = await execute(
      { providers: [provider("anthropic", ["anthropic"])] },
      {
        providerEndpoints: endpoints,
        run: { config: { ...resolvedRun().config, model: "google:gemini-3-pro" } },
      },
    );
    const refusal = await rejectionOf(result);
    expect(refusal).toBeInstanceOf(ModelProviderNotConfiguredError);
    expect(refusal).toMatchObject({
      code: "model_unavailable",
      message:
        'The model "google:gemini-3-pro" cannot run: its provider, google, is not configured. Configure it and restart NimbleBrain, or change the run\'s model.',
    });
    expect(log.prompts).toEqual([]);
  });

  test("refuses the run when the agent requires a provider the installation has not configured", async () => {
    const { result } = await execute(
      { providers: [provider("google", ["gemini"], true)] },
      { providerEndpoints: endpoints },
    );
    expect(await rejectionOf(result)).toMatchObject({
      message: expect.stringMatching(
        /requires provider "google", which the installation has not configured/,
      ),
    });
  });

  test("a gateway wins over the installation's providers", async () => {
    const { result, log } = await execute(
      { providers: [provider("anthropic", ["anthropic"])] },
      { modelGateway: GATEWAY, providerEndpoints: endpoints },
    );
    await result;
    expect(log.providerCalls).toEqual([
      {
        method: "set",
        params: {
          providerId: "anthropic",
          apiType: "anthropic",
          baseUrl: `${GATEWAY}/anthropic/v1`,
          headers: { Authorization: "Bearer turn-jwt" },
        },
      },
    ]);
  });
});

describe("a model call the gateway refused for a spent run budget", () => {
  /** nimblebrain-agent's error for a turn whose second model call was refused. */
  const refused =
    (status = 429, reason = "rate limit exceeded") =>
    () =>
      new RequestError(
        -32603,
        `Internal error: model call failed with status ${status}: ${reason}`,
        {
          [AGENT_MODEL_ERROR_KEY]: { status, reason },
          [AGENT_USAGE_META_KEY]: {
            calls: [
              {
                model: "anthropic:claude-sonnet-4-6",
                purpose: "turn",
                usage: { inputTokens: 900, outputTokens: 40 },
                llmMs: 1200,
              },
            ],
            total: { inputTokens: 900, outputTokens: 40 },
          },
        },
      );

  async function refusedTurn(
    failTurn: () => unknown,
    modelGateway: string | undefined,
    providerEndpoints?: Record<string, ProviderEndpoint>,
  ) {
    const events: RunEvent[] = [];
    const runtime = createAcpRuntime(
      "std",
      createNimbleBrainAgentDriver(),
      scriptedConnection({
        script: () => [{ text: "Looking it up." }],
        providers: [provider("anthropic", ["anthropic"])],
        failTurn,
        initMeta: { [AGENT_CONTRACT_META_KEY]: "1.0" },
      }),
      modelGateway ? { modelGateway } : providerEndpoints ? { providerEndpoints } : {},
    );
    const result = runtime.execute(resolvedRun(), {
      tools: new StaticToolRouter([], () => ({ content: [], isError: false })),
      events: { emit: (e) => events.push(e) },
      billSummary: () => {},
    });
    return { result, events };
  }

  test("ends the run with spend_limit, recording the calls made before it", async () => {
    const { result, events } = await refusedTurn(refused(), GATEWAY);
    const r = await result;
    expect(r.stopReason).toBe("spend_limit");
    expect(r.spendAccountId).toBe(MODEL_GATEWAY_BUDGET_ACCOUNT);
    expect(r.usage).toMatchObject({ inputTokens: 900, outputTokens: 40 });
    expect(r.output).toBe("Looking it up.");
    expect(events.map((e) => e.type)).not.toContain("run.error");
    expect(events.find((e) => e.type === "run.done")?.data.stopReason).toBe("spend_limit");
    const priced = events.flatMap((e) =>
      e.type === "llm.done" && !e.data.transcriptOnly ? [e.data.usage] : [],
    );
    expect(priced).toEqual([{ inputTokens: 900, outputTokens: 40 }]);
  });

  test("is a run error when the agent's model access did not go to the gateway", async () => {
    const { result, events } = await refusedTurn(refused(), undefined);
    expect(await rejectionOf(result)).toMatchObject({
      code: "model_rate_limited",
      message: "The model provider is rate-limiting requests. Try again in a moment.",
    });
    expect(events.map((e) => e.type)).toContain("run.error");
  });

  test("is a run error when the agent's model access went to the installation's own provider", async () => {
    const { result, events } = await refusedTurn(refused(), undefined, {
      anthropic: { baseURL: "https://api.anthropic.com/v1", headers: { "x-api-key": "k" } },
    });
    expect(await rejectionOf(result)).toMatchObject({
      code: "model_rate_limited",
      message: "The model provider is rate-limiting requests. Try again in a moment.",
    });
    expect(events.map((e) => e.type)).toContain("run.error");
  });

  test("leaves a provider's own 429 through the gateway a run error", async () => {
    const { result } = await refusedTurn(refused(429, '{"type":"rate_limit_error"}'), GATEWAY);
    expect(await rejectionOf(result)).toMatchObject({
      code: "model_rate_limited",
      message: "The model provider is rate-limiting requests. Try again in a moment.",
    });
  });
});

describe("a turn the agent ended itself with spend_limit, naming no account", () => {
  async function spentTurn(access: {
    modelGateway?: string;
    providerEndpoints?: Record<string, ProviderEndpoint>;
  }) {
    const runtime = createAcpRuntime(
      "std",
      createNimbleBrainAgentDriver(),
      scriptedConnection({
        script: () => [{ text: "Partial answer." }],
        providers: [provider("anthropic", ["anthropic"])],
        turnAnswer: () => ({
          stopReason: "end_turn",
          _meta: { [AGENT_STOP_REASON_META_KEY]: "spend_limit" },
        }),
        initMeta: { [AGENT_CONTRACT_META_KEY]: "1.0" },
      }),
      access,
    );
    return runtime.execute(resolvedRun(), {
      tools: new StaticToolRouter([], () => ({ content: [], isError: false })),
      events: { emit: () => {} },
      billSummary: () => {},
    });
  }

  test("is told as the gateway's refusal when the run's model access went to the gateway", async () => {
    const r = await spentTurn({ modelGateway: GATEWAY });
    expect(r.stopReason).toBe("spend_limit");
    expect(r.spendAccountId).toBe(MODEL_GATEWAY_BUDGET_ACCOUNT);
  });

  test("names no account when the run's model access went to the installation's own provider", async () => {
    const r = await spentTurn({
      providerEndpoints: {
        anthropic: { baseURL: "https://api.anthropic.com/v1", headers: { "x-api-key": "k" } },
      },
    });
    expect(r.stopReason).toBe("spend_limit");
    expect(r.spendAccountId).toBeUndefined();
  });
});

describe("a model call the provider refused for the installation's key", () => {
  const INSTALLED = {
    anthropic: { baseURL: "https://api.anthropic.com/v1", headers: { "x-api-key": "k" } },
  };
  // The agent's model error as nimblebrain-agent reports it: `kind: "auth"` when
  // the endpoint refused the key, whatever status it answered with.
  const failing = (status: number, reason: string, kind?: string) => () =>
    new RequestError(-32603, `Internal error: model call failed with status ${status}`, {
      [AGENT_MODEL_ERROR_KEY]: { status, reason, ...(kind ? { kind } : {}) },
    });

  async function failedTurn(
    failTurn: () => unknown,
    access: { modelGateway?: string; providerEndpoints?: Record<string, ProviderEndpoint> },
    model = "anthropic:claude-sonnet-4-6",
  ) {
    const providers = [
      provider("anthropic", ["anthropic"]),
      provider("google", ["gemini"]),
      provider("xai", ["openai"]),
    ];
    const runtime = createAcpRuntime(
      "std",
      createNimbleBrainAgentDriver(),
      scriptedConnection({
        script: () => [{ text: "x" }],
        providers,
        failTurn,
        initMeta: { [AGENT_CONTRACT_META_KEY]: "1.1" },
      }),
      access,
    );
    const events: RunEvent[] = [];
    const result = runtime.execute(resolvedRun({ config: { ...resolvedRun().config, model } }), {
      tools: new StaticToolRouter([], () => ({ content: [], isError: false })),
      events: { emit: (e) => events.push(e) },
      billSummary: () => {},
    });
    return { error: await rejectionOf(result), events };
  }

  test("fails as model_auth_failed naming the provider, so the chat says to set a key", async () => {
    const { error, events } = await failedTurn(failing(401, "invalid x-api-key", "auth"), {
      providerEndpoints: INSTALLED,
    });
    expect(error).toBeInstanceOf(ModelAuthError);
    expect(error).toMatchObject({
      code: "model_auth_failed",
      message: expect.stringContaining("Set one for anthropic"),
    });
    expect(events.map((e) => e.type)).toContain("run.error");
    // The refusal still counts as the model call's failure, read before the wrap.
    expect(events.filter((e) => e.type === "llm.error")).toHaveLength(1);
  });

  test("reads a 400 the agent classified as auth the same way, for any provider", async () => {
    const gemini = await failedTurn(
      failing(400, "API_KEY_INVALID", "auth"),
      { providerEndpoints: { google: { baseURL: "https://g.example/v1beta", headers: {} } } },
      "google:gemini-3-pro",
    );
    expect(gemini.error).toBeInstanceOf(ModelAuthError);
    const xai = await failedTurn(
      failing(400, "Incorrect API key provided: xai-****", "auth"),
      {
        providerEndpoints: {
          xai: { baseURL: "https://x.example/v1", headers: { authorization: "Bearer k" } },
        },
      },
      "xai:grok-4.20-0309-non-reasoning",
    );
    expect(xai.error).toBeInstanceOf(ModelAuthError);
    expect(xai.error).toMatchObject({ message: expect.stringContaining("Set one for xai") });
  });

  test("reads the agent's kind, never the status: a 401 it did not classify, or an unknown kind, stands", async () => {
    const unclassified = await failedTurn(failing(401, "invalid x-api-key"), {
      providerEndpoints: INSTALLED,
    });
    expect(unclassified.error).not.toBeInstanceOf(ModelAuthError);
    const unknown = await failedTurn(failing(403, "forbidden", "quota"), {
      providerEndpoints: INSTALLED,
    });
    expect(unknown.error).not.toBeInstanceOf(ModelAuthError);
  });

  test("leaves a refusal through the gateway, and any other failure, as the agent reported it", async () => {
    const viaGateway = await failedTurn(failing(401, "bad credential", "auth"), {
      modelGateway: GATEWAY,
    });
    expect(viaGateway.error).not.toBeInstanceOf(ModelAuthError);
    const other = await failedTurn(failing(500, "overloaded"), { providerEndpoints: INSTALLED });
    expect(other.error).not.toBeInstanceOf(ModelAuthError);
  });
});

describe("a model call the provider failed, as the chat shows it", () => {
  // A provider's body as the agent passes it on: JSON, which the chat never shows.
  const BODY = '{"type":"error","error":{"type":"provider_detail","message":"raw provider words"}}';
  const failing = (status: number) => () =>
    new RequestError(-32603, `model call failed with status ${status}: ${BODY}`, {
      [AGENT_MODEL_ERROR_KEY]: { status, reason: BODY },
    });

  async function failedTurn(status: number, access: { modelGateway?: string } = {}) {
    const runtime = createAcpRuntime(
      "std",
      createNimbleBrainAgentDriver(),
      scriptedConnection({
        script: () => [{ text: "x" }],
        providers: [provider("anthropic", ["anthropic"])],
        failTurn: failing(status),
        initMeta: { [AGENT_CONTRACT_META_KEY]: "1.1" },
      }),
      access.modelGateway
        ? access
        : {
            providerEndpoints: {
              anthropic: { baseURL: "https://api.anthropic.com/v1", headers: { "x-api-key": "k" } },
            },
          },
    );
    const events: RunEvent[] = [];
    const result = runtime.execute(resolvedRun(), {
      tools: new StaticToolRouter([], () => ({ content: [], isError: false })),
      events: { emit: (e) => events.push(e) },
      billSummary: () => {},
    });
    const error = await rejectionOf(result);
    const runError = events.find((e) => e.type === "run.error");
    return { error, runError: runError?.type === "run.error" ? runError.data : undefined, events };
  }

  test.each([
    [
      429,
      "model_rate_limited",
      "The model provider is rate-limiting requests. Try again in a moment.",
      true,
    ],
    [
      503,
      "model_overloaded",
      "The model provider is overloaded right now. Try again in a moment.",
      true,
    ],
    [
      529,
      "model_overloaded",
      "The model provider is overloaded right now. Try again in a moment.",
      true,
    ],
    [
      413,
      "model_request_too_large",
      "This request is too large for the model provider, often because of large attachments or a long conversation. Remove attachments or start a new conversation.",
      false,
    ],
    [
      500,
      "model_provider_error",
      "The model provider had a problem answering. Try again in a moment.",
      true,
    ],
    [
      502,
      "model_provider_error",
      "The model provider had a problem answering. Try again in a moment.",
      true,
    ],
    [400, "model_request_refused", "The model provider refused the request (status 400).", false],
    [
      404,
      "model_unavailable",
      'The model provider answered "not found" (status 404) for the model "anthropic:claude-sonnet-4-6". It may have been retired, or the provider\'s address may be wrong. To go on, change the run\'s model.',
      false,
    ],
  ] as const)("a %i fails as %s with a plain message", async (status, code, message, transient) => {
    const { error, runError } = await failedTurn(status);
    expect(error).toBeInstanceOf(ModelCallError);
    expect(error).toMatchObject({ code, message, status, transient });
    // The run's recorded error is the same sentence, never the provider's body.
    expect(runError?.error).toBe(message);
    expect(runError?.type).toBe("ModelCallError");
  });

  test("never shows the provider's body, and keeps it as the error's cause", async () => {
    const { error, runError } = await failedTurn(429);
    expect((error as Error).message).not.toContain("raw provider words");
    expect(runError?.error).not.toContain("raw provider words");
    expect(String((error as Error).cause)).toContain("raw provider words");
  });

  test("still records the failed call as the model's error", async () => {
    const { events } = await failedTurn(529);
    expect(events.filter((e) => e.type === "llm.error")).toHaveLength(1);
  });

  test("reads the same way when the call went through the gateway", async () => {
    const { error } = await failedTurn(429, { modelGateway: GATEWAY });
    expect(error).toMatchObject({ code: "model_rate_limited" });
  });

  test("leaves a key refusal on the installation's provider as model_auth_failed", async () => {
    const runtime = createAcpRuntime(
      "std",
      createNimbleBrainAgentDriver(),
      scriptedConnection({
        script: () => [{ text: "x" }],
        providers: [provider("anthropic", ["anthropic"])],
        failTurn: () =>
          new RequestError(-32603, "model call failed with status 401", {
            [AGENT_MODEL_ERROR_KEY]: { status: 401, reason: BODY, kind: "auth" },
          }),
        initMeta: { [AGENT_CONTRACT_META_KEY]: "1.1" },
      }),
      {
        providerEndpoints: {
          anthropic: { baseURL: "https://api.anthropic.com/v1", headers: { "x-api-key": "k" } },
        },
      },
    );
    const error = await rejectionOf(
      runtime.execute(resolvedRun(), {
        tools: new StaticToolRouter([], () => ({ content: [], isError: false })),
        events: { emit: () => {} },
        billSummary: () => {},
      }),
    );
    expect(error).toBeInstanceOf(ModelAuthError);
  });
});

describe("an agent that speaks another major of nimblebrain-agent's contract", () => {
  test("is refused before any session opens, as agent_contract_mismatch", async () => {
    const events: RunEvent[] = [];
    let opened = false;
    const runtime = createAcpRuntime(
      "std",
      createNimbleBrainAgentDriver(),
      scriptedConnection({
        script: () => {
          opened = true;
          return [{ text: "should not run" }];
        },
        providers: [provider("anthropic", ["anthropic"])],
        initMeta: { [AGENT_CONTRACT_META_KEY]: "2.0" },
      }),
      {},
    );
    const err = await rejectionOf(
      runtime.execute(resolvedRun(), {
        tools: new StaticToolRouter([], () => ({ content: [], isError: false })),
        events: { emit: (e) => events.push(e) },
        billSummary: () => {},
      }),
    );
    expect(err).toBeInstanceOf(AgentRuntimeError);
    expect((err as AgentRuntimeError).code).toBe("agent_contract_mismatch");
    expect((err as AgentRuntimeError).message).toMatch(
      /speaks contract 2\.0 and this runtime speaks 1\.x/,
    );
    expect(opened).toBe(false);
    expect(events.some((e) => e.type === "execution.bound")).toBe(false);
  });

  test("is reported refused by the probe, with its announced contract, and the probe's connection closes", async () => {
    const inner = scriptedConnection({
      script: () => [],
      providers: [provider("anthropic", ["anthropic"])],
      initMeta: { [AGENT_CONTRACT_META_KEY]: "2.0" },
    });
    let closed = false;
    const runtime = createAcpRuntime(
      "std",
      createNimbleBrainAgentDriver(),
      {
        async open(run) {
          const target = await inner.open(run);
          return {
            ...target,
            close: async () => {
              closed = true;
              await target.close();
            },
          };
        },
      },
      {},
    );
    const described = await runtime.probe?.();
    expect(described).toEqual({
      agent: { name: "scripted", version: "1" },
      contract: "2.0",
      refusal: {
        reason: "it speaks contract 2.0 and this runtime speaks 1.x",
        message:
          "std can't run this turn: it speaks contract 2.0 and this runtime speaks 1.x. Deploy the agent release this runtime was tested with.",
      },
    });
    expect(closed).toBe(true);
  });
});

describe("the run's model, through the session's model option", () => {
  const OPUS = "anthropic:claude-opus-5-5";
  const SONNET = "anthropic:claude-sonnet-5-5";
  // A driver that declares the provider its agent runs; only for such an agent is the model chosen.
  const choosing: AcpDriver = {
    ...scriptedDriver(),
    capabilities: { modelProvider: "anthropic" },
  };

  test("is set when the agent takes it, and left alone when it is already current", async () => {
    const set = await execute(
      { modelOption: [SONNET, OPUS] },
      { driver: choosing, run: runOn(OPUS) },
    );
    expect((await set.result).output).toBe("ok");
    expect(set.log.configCalls).toEqual([{ configId: "model", value: OPUS }]);
    const current = await execute(
      { modelOption: [OPUS, SONNET] },
      { driver: choosing, run: runOn(OPUS) },
    );
    await current.result;
    expect(current.log.configCalls).toEqual([]);
  });

  test("is left to the agent when its driver declares no provider, or for an internal run", async () => {
    const other = await execute({ modelOption: ["default", "opus"] }, { run: runOn(OPUS) });
    expect((await other.result).output).toBe("ok");
    expect(other.log.configCalls).toEqual([]);
    const internal = await execute(
      { modelOption: [SONNET, OPUS] },
      { driver: choosing, run: { ...runOn(OPUS), internal: true } },
    );
    await internal.result;
    expect(internal.log.configCalls).toEqual([]);
  });

  test("fails as agent_model_unavailable when the agent offers no option, refuses it, or keeps another", async () => {
    const cases: Partial<ScriptedAgentOptions>[] = [
      {},
      { modelOption: [SONNET] },
      { modelOption: [SONNET, OPUS], refuseConfigOption: () => RequestError.internalError() },
      { modelOption: [SONNET, OPUS], setConfigOptionCurrentValue: SONNET },
    ];
    for (const agent of cases) {
      const { result } = await execute(agent, {
        driver: choosing,
        run: { ...runOn(OPUS), conversationId: "conv_1" },
      });
      const err = await rejectionOf(result);
      expect(err).toBeInstanceOf(AgentRuntimeError);
      expect(err).toMatchObject({ code: "agent_model_unavailable" });
      expect((err as Error).message).toContain("Start a new conversation");
    }
  });
});

function runOn(model: string): Partial<ResolvedRun> {
  return { config: { ...resolvedRun().config, model } };
}
