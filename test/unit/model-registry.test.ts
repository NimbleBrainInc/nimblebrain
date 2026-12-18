import { describe, expect, it } from "bun:test";
import type { LanguageModelV4, SharedV4ProviderOptions } from "@ai-sdk/provider";
import { ModelAuthError, ModelProviderNotConfiguredError } from "../../src/model/model-auth.ts";
import { ModelNotQualifiedError } from "../../src/model/model-id.ts";
import {
  buildModelResolver,
  buildRegistry,
  type ProvidersConfig,
  providerEndpoints,
} from "../../src/model/registry.ts";
import { fakeFetch } from "../helpers/fake-fetch.ts";

describe("buildRegistry", () => {
  it("creates a provider that resolves anthropic models with correct spec version", () => {
    const registry = buildRegistry({ providers: { anthropic: {} } });
    const model = registry.languageModel("anthropic:claude-sonnet-4-6") as LanguageModelV4;
    expect(model).toBeDefined();
    expect(model.specificationVersion).toBe("v4");
    expect(model.provider).toContain("anthropic");
    expect(model.modelId).toContain("claude-sonnet");
  });

  it("builds no provider when none is configured, whatever keys the environment holds", () => {
    const prev = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-ant-stray";
    try {
      const registry = buildRegistry({});
      expect(() => registry.languageModel("anthropic:claude-sonnet-4-6")).toThrow();
    } finally {
      if (prev === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prev;
    }
  });

  it("builds only the local provider a local-only config names, beside a stray cloud key", () => {
    const prev = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-ant-stray";
    try {
      const registry = buildRegistry({
        providers: { local: { baseURL: "http://127.0.0.1:11434/v1", models: ["qwen3:8b"] } },
      });
      expect((registry.languageModel("local:qwen3:8b") as LanguageModelV4).provider).toContain(
        "local",
      );
      expect(() => registry.languageModel("anthropic:claude-sonnet-4-6")).toThrow();
    } finally {
      if (prev === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prev;
    }
  });

  it("throws for unregistered provider prefix", () => {
    const registry = buildRegistry({ providers: { anthropic: {} } });
    expect(() => registry.languageModel("fakeprovider:some-model")).toThrow();
  });

  it("resolves greenpt models through the OpenAI-compatible Chat Completions API", () => {
    const registry = buildRegistry({ providers: { greenpt: { apiKey: "greenpt-test-key" } } });
    const model = registry.languageModel("greenpt:glm-5.2") as LanguageModelV4;
    expect(model).toBeDefined();
    expect(model.specificationVersion).toBe("v4");
    expect(model.provider).toBe("greenpt.chat");
    expect(model.modelId).toBe("glm-5.2");
  });

  it("fails closed when greenpt is configured without a key", () => {
    const prev = process.env.GREENPT_API_KEY;
    process.env.GREENPT_API_KEY = "";
    try {
      expect(() => buildRegistry({ providers: { greenpt: {} } })).toThrow(/greenpt.*no API key/i);
    } finally {
      if (prev === undefined) delete process.env.GREENPT_API_KEY;
      else process.env.GREENPT_API_KEY = prev;
    }
  });

  it("resolves nebius models through the OpenAI-compatible Chat Completions API", () => {
    const registry = buildRegistry({ providers: { nebius: { apiKey: "nb-test-key" } } });
    const model = registry.languageModel("nebius:deepseek-ai/DeepSeek-V4-Pro") as LanguageModelV4;
    expect(model).toBeDefined();
    expect(model.specificationVersion).toBe("v4");
    // Chat Completions, which this adapter binds natively — Nebius serves no
    // Responses API. Pinned so a swap back to a Responses-defaulting adapter
    // fails here rather than at the first chat turn.
    expect(model.provider).toBe("nebius.chat");
    expect(model.modelId).toBe("deepseek-ai/DeepSeek-V4-Pro");
  });

  it("fails closed when nebius is configured without a key", () => {
    // Not a leak guard any more — this adapter has no OPENAI_API_KEY fallback
    // to leak through. Kept because a boot-time throw beats an unauthenticated
    // 401 on the first chat turn.
    const prev = process.env.NEBIUS_API_KEY;
    process.env.NEBIUS_API_KEY = "";
    try {
      expect(() => buildRegistry({ providers: { nebius: {} } })).toThrow(/nebius.*no API key/i);
    } finally {
      if (prev === undefined) delete process.env.NEBIUS_API_KEY;
      else process.env.NEBIUS_API_KEY = prev;
    }
  });

  it("resolves xai models through Chat Completions", () => {
    const registry = buildRegistry({ providers: { xai: { apiKey: "xai-test-key" } } });
    const model = registry.languageModel("xai:grok-4.5") as LanguageModelV4;
    expect(model).toBeDefined();
    expect(model.specificationVersion).toBe("v4");
    // `.languageModel()` binds Chat Completions on this adapter version; the
    // Responses API is opt-in via `.responses()`. Pinned so a dependency bump
    // that moves that default fails here rather than silently changing which
    // API the runtime talks to.
    expect(model.provider).toBe("xai.chat");
    expect(model.modelId).toBe("grok-4.5");
  });

  it("does not fail closed when xai has no key, unlike nebius", () => {
    // createXai falls back to XAI_API_KEY — its own variable — so an absent
    // config key is the normal, working case and there is nothing to fail on.
    // Nebius throws because its adapter has no env fallback of its own, so a
    // missing key there is a misconfiguration with no path forward. Asserted so
    // nobody "unifies" the two branches on symmetry grounds.
    const prev = process.env.XAI_API_KEY;
    process.env.XAI_API_KEY = "";
    try {
      expect(() => buildRegistry({ providers: { xai: {} } })).not.toThrow();
    } finally {
      if (prev === undefined) delete process.env.XAI_API_KEY;
      else process.env.XAI_API_KEY = prev;
    }
  });
});

describe("buildModelResolver: a model of an unconfigured provider", () => {
  it("fails naming the provider, before any client is called", () => {
    const resolver = buildModelResolver({ providers: { openai: {} } });
    expect(() => resolver("anthropic:claude-sonnet-5-5")).toThrow(ModelProviderNotConfiguredError);
    expect(() => resolver("anthropic:claude-sonnet-5-5")).toThrow(/anthropic is not configured/);
  });

  it("names providers.local.models when local is the only provider and lists none", () => {
    const resolver = buildModelResolver({
      providers: { local: { baseURL: "http://localhost:11434/v1" } },
    });
    expect(() => resolver("anthropic:claude-sonnet-5-5")).toThrow(
      /providers\.local lists no models/,
    );
  });

  it("is a ModelAuthError, so the chat offers no retry", () => {
    const resolver = buildModelResolver({ providers: { openai: {} } });
    try {
      resolver("xai:grok-4.7");
      throw new Error("expected a throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ModelAuthError);
      expect((err as ModelAuthError).code).toBe("model_auth_failed");
    }
  });
});

describe("buildModelResolver", () => {
  it("fails every model as ModelAuthError naming the settings when no provider is configured", () => {
    for (const config of [{}, { providers: {} }] as ProvidersConfig[]) {
      const resolver = buildModelResolver(config);
      expect(() => resolver("anthropic:claude-sonnet-4-6")).toThrow(ModelAuthError);
      expect(() => resolver("anthropic:claude-sonnet-4-6")).toThrow(
        "No model provider is configured",
      );
      expect(() => resolver("anthropic:claude-sonnet-4-6")).toThrow("providers.local");
    }
  });

  it("returns a function", () => {
    const resolver = buildModelResolver({ providers: { anthropic: {} } });
    expect(typeof resolver).toBe("function");
  });

  it("refuses a bare id, naming the qualified form", () => {
    const resolver = buildModelResolver({ providers: { anthropic: {} } });
    expect(() => resolver("claude-sonnet-4-6")).toThrow(ModelNotQualifiedError);
    expect(() => resolver("claude-sonnet-4-6")).toThrow('"anthropic:claude-sonnet-4-6"');
  });

  it("resolves qualified strings directly", () => {
    const resolver = buildModelResolver({ providers: { anthropic: {} } });
    const model = resolver("anthropic:claude-sonnet-4-6");
    expect(model).toBeDefined();
    expect(model.provider).toContain("anthropic");
    expect(model.modelId).toContain("claude-sonnet-4-6");
  });
});

describe("greenpt request shape", () => {
  async function captureGreenptRequest(reasoningEffort?: string): Promise<{
    body: Record<string, unknown>;
    url: string;
    authorization: string | null;
  }> {
    const realFetch = globalThis.fetch;
    let body: Record<string, unknown> = {};
    let url = "";
    let authorization: string | null = null;
    globalThis.fetch = fakeFetch(async (input, init) => {
      url = String(input);
      authorization = new Headers(init?.headers).get("authorization");
      body = JSON.parse(String(init?.body));
      return new Response(
        'data: {"id":"1","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    });
    try {
      await buildModelResolver({
        providers: { greenpt: { apiKey: "greenpt-test-key" } },
      })("greenpt:kimi-k3").doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "x" }] }],
        ...(reasoningEffort ? { providerOptions: { greenpt: { reasoningEffort } } } : {}),
      });
    } finally {
      globalThis.fetch = realFetch;
    }
    return { body, url, authorization };
  }

  it("uses GreenPT's endpoint, bearer key, exact model id, and streaming usage", async () => {
    const request = await captureGreenptRequest();
    expect(request.url).toBe("https://api.greenpt.ai/v1/chat/completions");
    expect(request.authorization).toBe("Bearer greenpt-test-key");
    expect(request.body.model).toBe("kimi-k3");
    expect(request.body.stream_options).toEqual({ include_usage: true });
  });

  it("routes GreenPT reasoning effort onto the wire", async () => {
    const request = await captureGreenptRequest("high");
    expect(request.body.reasoning_effort).toBe("high");
  });
});

describe("cloudflare", () => {
  /** Run `fn` with the Cloudflare variables unset, so only the config speaks. */
  function withoutCloudflareEnv(fn: () => void | Promise<void>) {
    return async () => {
      const prev = {
        key: process.env.CLOUDFLARE_API_KEY,
        account: process.env.CLOUDFLARE_ACCOUNT_ID,
      };
      delete process.env.CLOUDFLARE_API_KEY;
      delete process.env.CLOUDFLARE_ACCOUNT_ID;
      try {
        await fn();
      } finally {
        if (prev.key !== undefined) process.env.CLOUDFLARE_API_KEY = prev.key;
        if (prev.account !== undefined) process.env.CLOUDFLARE_ACCOUNT_ID = prev.account;
      }
    };
  }

  it(
    "fails closed without a key, and without an account id or a base URL",
    withoutCloudflareEnv(() => {
      expect(() => buildRegistry({ providers: { cloudflare: { accountId: "acct" } } })).toThrow(
        /cloudflare.*no API key/i,
      );
      expect(() => buildRegistry({ providers: { cloudflare: { apiKey: "cf-key" } } })).toThrow(
        /cloudflare.*no account id/i,
      );
      expect(() =>
        buildRegistry({
          providers: { cloudflare: { apiKey: "cf-key", baseURL: "https://example.invalid/v1" } },
        }),
      ).not.toThrow();
    }),
  );

  it(
    "calls Workers AI's endpoint under the account, with the bearer key and the @cf model id",
    withoutCloudflareEnv(async () => {
      const realFetch = globalThis.fetch;
      let url = "";
      let authorization: string | null = null;
      let body: Record<string, unknown> = {};
      globalThis.fetch = fakeFetch(async (input, init) => {
        url = String(input);
        authorization = new Headers(init?.headers).get("authorization");
        body = JSON.parse(String(init?.body));
        return new Response(
          'data: {"id":"1","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      });
      try {
        await buildModelResolver({
          providers: { cloudflare: { apiKey: "cf-key", accountId: "acct123" } },
        })("cloudflare:@cf/zai-org/glm-5.3").doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "x" }] }],
        });
      } finally {
        globalThis.fetch = realFetch;
      }
      expect(url).toBe(
        "https://api.cloudflare.com/client/v4/accounts/acct123/ai/v1/chat/completions",
      );
      expect(authorization).toBe("Bearer cf-key");
      expect(body.model).toBe("@cf/zai-org/glm-5.3");
      expect(body.stream_options).toEqual({ include_usage: true });
      // The body goes through cloudflareRequestBody: a one-part user message is a string.
      expect((body.messages as Array<{ content: unknown }>)[0]?.content).toBe("x");
    }),
  );
});

describe("nebius request shape", () => {
  /**
   * An adapter swap's blast radius is the request body, so assert the body —
   * not just which class got constructed. `createOpenAICompatible` is generic:
   * everything `createOpenAI` did unconditionally has to be asked for by name
   * here, and each omission fails silently on a different axis (metering,
   * structured output, options routing).
   *
   * Goes through `buildRegistry` rather than the adapter directly, because the
   * flags under test live at that call site and nothing else would catch their
   * removal.
   */
  async function captureNebiusRequest(
    call: (model: ReturnType<typeof buildModelResolver>) => PromiseLike<unknown>,
  ): Promise<Record<string, unknown>> {
    const realFetch = globalThis.fetch;
    let body: Record<string, unknown> = {};
    globalThis.fetch = fakeFetch(async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return new Response(
        'data: {"id":"1","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    });
    try {
      await call(buildModelResolver({ providers: { nebius: { apiKey: "nb-test-key" } } }));
    } finally {
      globalThis.fetch = realFetch;
    }
    return body;
  }

  it("asks for streaming usage, or every turn meters at zero", async () => {
    // Measured against live Nebius: without `stream_options.include_usage` it
    // returns `"usage": null` on every chunk, and the engine only ever streams.
    // The resulting all-zero TokenUsage is indistinguishable from a free turn.
    const body = await captureNebiusRequest((resolve) =>
      resolve("nebius:Qwen/Qwen3-32B").doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "x" }] }],
      }),
    );
    expect(body.stream_options).toEqual({ include_usage: true });
  });

  it("sends a schema-bearing response_format as json_schema, not json_object", async () => {
    // Without `supportsStructuredOutputs` the adapter drops a schema to
    // `{type:"json_object"}` — no schema, no strict decoding.
    const body = await captureNebiusRequest((resolve) =>
      resolve("nebius:Qwen/Qwen3-32B").doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "x" }] }],
        responseFormat: {
          type: "json",
          name: "summary",
          schema: { type: "object", properties: { lede: { type: "string" } } },
        },
      }),
    );
    expect((body.response_format as { type: string }).type).toBe("json_schema");
  });

  it("routes reasoning effort from the nebius options key onto the wire", async () => {
    // The engine-side test proves which key is emitted; this proves it survives
    // to the request. An `openai` key would vanish here with no error.
    const body = await captureNebiusRequest((resolve) =>
      resolve("nebius:Qwen/Qwen3-32B").doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "x" }] }],
        providerOptions: { nebius: { reasoningEffort: "low" } },
      }),
    );
    expect(body.reasoning_effort).toBe("low");
  });
});

describe("anthropic request shape", () => {
  async function captureAnthropicRequest(
    providerOptions?: SharedV4ProviderOptions,
  ): Promise<Record<string, unknown>> {
    const realFetch = globalThis.fetch;
    let body: Record<string, unknown> = {};
    globalThis.fetch = fakeFetch(async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return new Response('event: message_stop\ndata: {"type":"message_stop"}\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });
    try {
      await buildModelResolver({ providers: { anthropic: { apiKey: "sk-test" } } })(
        "anthropic:claude-sonnet-4-6",
      ).doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "x" }] }],
        tools: [
          {
            type: "function",
            name: "update_contact",
            inputSchema: { type: "object", properties: { email: { type: "string" } } },
          },
        ],
        ...(providerOptions ? { providerOptions } : {}),
      });
    } finally {
      globalThis.fetch = realFetch;
    }
    return body;
  }

  it("sends tools without eager input streaming, so the API validates their arguments", async () => {
    // Eager streaming skips the API's JSON validation of tool arguments; a
    // malformed string then fails the call as "arguments were not valid JSON".
    const body = await captureAnthropicRequest();
    const tools = body.tools as Array<Record<string, unknown>>;
    expect(tools).toHaveLength(1);
    expect(tools[0]?.eager_input_streaming).toBeUndefined();
  });

  it("keeps the call's own anthropic options alongside the default", async () => {
    // The engine sends thinking under the same `anthropic` key; the default
    // must merge with it, not replace it.
    const body = await captureAnthropicRequest({
      anthropic: { thinking: { type: "enabled", budgetTokens: 2048 } },
    });
    expect(body.thinking).toEqual({ type: "enabled", budget_tokens: 2048 });
    expect(
      (body.tools as Array<Record<string, unknown>>)[0]?.eager_input_streaming,
    ).toBeUndefined();
  });
});

describe("google key", () => {
  /** Call a google model with `env` as its key variables, and return the key the request carried. */
  async function sentKey(
    env: { GEMINI_API_KEY?: string; GOOGLE_GENERATIVE_AI_API_KEY?: string },
    apiKey?: string,
  ): Promise<string | null> {
    const names = ["GEMINI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"] as const;
    const prev = Object.fromEntries(names.map((n) => [n, process.env[n]]));
    for (const n of names) {
      if (env[n] === undefined) delete process.env[n];
      else process.env[n] = env[n];
    }
    const realFetch = globalThis.fetch;
    let key: string | null = null;
    globalThis.fetch = fakeFetch(async (_url, init) => {
      key = new Headers(init?.headers).get("x-goog-api-key");
      return new Response("{}", { status: 500 });
    });
    try {
      await buildModelResolver({ providers: { google: apiKey ? { apiKey } : {} } })(
        "google:gemini-3-pro",
      ).doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "x" }] }] });
    } catch {
      // The stand-in answers 500; only the request it was sent matters here.
    } finally {
      globalThis.fetch = realFetch;
      for (const n of names) {
        if (prev[n] === undefined) delete process.env[n];
        else process.env[n] = prev[n];
      }
    }
    return key;
  }

  it("sends GEMINI_API_KEY", async () => {
    expect(await sentKey({ GEMINI_API_KEY: "new" })).toBe("new");
  });

  it("sends the deprecated GOOGLE_GENERATIVE_AI_API_KEY while GEMINI_API_KEY is unset", async () => {
    expect(await sentKey({ GOOGLE_GENERATIVE_AI_API_KEY: "old" })).toBe("old");
  });

  it("prefers GEMINI_API_KEY when both are set", async () => {
    expect(await sentKey({ GEMINI_API_KEY: "new", GOOGLE_GENERATIVE_AI_API_KEY: "old" })).toBe(
      "new",
    );
  });

  it("prefers the configured key over either variable", async () => {
    expect(
      await sentKey({ GEMINI_API_KEY: "new", GOOGLE_GENERATIVE_AI_API_KEY: "old" }, "configured"),
    ).toBe("configured");
  });
});

describe("providers through the model gateway", () => {
  const GATEWAY = "http://model-gateway.test";

  /** Resolve `model` with the installation's gateway and no provider config, and return where its call went. */
  async function gatewayCall(
    id: "anthropic" | "openai" | "google" | "xai" | "nebius" | "greenpt" | "cloudflare",
    model: string,
  ): Promise<{ url: string; usedGatewayFetch: boolean }> {
    let url = "";
    let usedGatewayFetch = false;
    const gatewayFetch = fakeFetch(async (input) => {
      usedGatewayFetch = true;
      url = String(input instanceof Request ? input.url : input);
      return new Response("{}", { status: 500 });
    });
    const resolve = buildModelResolver({}, { url: `${GATEWAY}/`, fetch: gatewayFetch });
    try {
      await resolve(`${id}:${model}`).doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "x" }] }],
      });
    } catch {
      // The stand-in answers 500; only the request it was sent matters here.
    }
    return { url, usedGatewayFetch };
  }

  it("calls each provider at its own path on the gateway, through the gateway's fetch", async () => {
    const cases = [
      ["anthropic", "claude-sonnet-4-6", `${GATEWAY}/anthropic/v1/messages`],
      ["openai", "gpt-5", `${GATEWAY}/openai/v1/responses`],
      [
        "google",
        "gemini-3-pro",
        `${GATEWAY}/google/v1beta/models/gemini-3-pro:streamGenerateContent?alt=sse`,
      ],
      ["xai", "grok-4", `${GATEWAY}/xai/v1/chat/completions`],
      ["nebius", "Qwen/Qwen3-235B-A22B-Instruct-2507", `${GATEWAY}/nebius/v1/chat/completions`],
      ["greenpt", "gpt-oss-120b", `${GATEWAY}/greenpt/v1/chat/completions`],
      ["cloudflare", "@cf/zai-org/glm-5.3", `${GATEWAY}/cloudflare/v1/chat/completions`],
    ] as const;
    for (const [id, model, expected] of cases) {
      const call = await gatewayCall(id, model);
      expect(call.usedGatewayFetch).toBe(true);
      expect(call.url).toBe(expected);
    }
  });

  it("refuses a key, a base URL or a model allowlist beside the gateway, naming where each belongs", () => {
    const via = { url: GATEWAY, fetch: fakeFetch(async () => new Response()) };
    expect(() => buildRegistry({ providers: { xai: { apiKey: "xai-key" } } }, via)).toThrow(
      /providers.xai.apiKey is set, but execution.modelGateway reaches every provider: the gateway holds the provider's key/,
    );
    expect(() =>
      buildRegistry({ providers: { nebius: { baseURL: "https://example.invalid/v1" } } }, via),
    ).toThrow(/providers.nebius.baseURL is set/);
    expect(() => buildRegistry({ providers: { cloudflare: { accountId: "acct" } } }, via)).toThrow(
      /providers.cloudflare.accountId is set/,
    );
    expect(() => buildRegistry({ providers: { openai: { models: ["gpt-5"] } } }, via)).toThrow(
      /providers.openai.models is set.*modelPolicy.allowed/,
    );
  });

  it("builds providers the config does not name", async () => {
    let url = "";
    const via = {
      url: GATEWAY,
      fetch: fakeFetch(async (input) => {
        url = String(input instanceof Request ? input.url : input);
        return new Response("{}", { status: 500 });
      }),
    };
    const resolve = buildModelResolver({ providers: { anthropic: {} } }, via);
    try {
      await resolve("xai:grok-4").doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "x" }] }],
      });
    } catch {
      // The stand-in answers 500; only where the call went matters.
    }
    expect(url).toBe(`${GATEWAY}/xai/v1/chat/completions`);
  });
});

describe("a missing or rejected key", () => {
  const PROMPT = {
    prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "x" }] }],
  };

  /**
   * Build the registry from `config` and run one call of `model` against a
   * stand-in provider that answers `status` with `body`. The stand-in replaces
   * `fetch` before the build, since a client keeps the `fetch` it was built with.
   */
  async function failure(
    config: ProvidersConfig,
    model: string,
    status: number,
    body: unknown,
  ): Promise<{ err: unknown; sent: boolean }> {
    const realFetch = globalThis.fetch;
    let sent = false;
    const answer = fakeFetch(async () => {
      sent = true;
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    });
    globalThis.fetch = answer;
    try {
      const err = await Promise.resolve(buildModelResolver(config)(model).doStream(PROMPT)).catch(
        (e: unknown) => e,
      );
      return { err, sent };
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  const ANTHROPIC_401 = {
    type: "error",
    error: { type: "authentication_error", message: "invalid x-api-key" },
  };

  it("fails a direct provider's rejected key as ModelAuthError naming the provider", async () => {
    const { err } = await failure(
      { providers: { anthropic: { apiKey: "sk-wrong" } } },
      "anthropic:claude-sonnet-4-6",
      401,
      ANTHROPIC_401,
    );
    expect(err).toBeInstanceOf(ModelAuthError);
    expect((err as Error).message).toContain("Set one for anthropic");
  });

  it("fails a direct provider with no key as ModelAuthError before any request", async () => {
    const prev = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      const { err, sent } = await failure(
        { providers: { anthropic: {} } },
        "anthropic:claude-sonnet-4-6",
        401,
        ANTHROPIC_401,
      );
      expect(err).toBeInstanceOf(ModelAuthError);
      expect(sent).toBe(false);
    } finally {
      if (prev !== undefined) process.env.ANTHROPIC_API_KEY = prev;
    }
  });

  it("fails a key Gemini rejects with 400 API_KEY_INVALID as ModelAuthError", async () => {
    const { err } = await failure(
      { providers: { google: { apiKey: "wrong" } } },
      "google:gemini-3-pro",
      400,
      {
        error: {
          code: 400,
          message: "API key not valid. Please pass a valid API key.",
          status: "INVALID_ARGUMENT",
          details: [
            { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" },
          ],
        },
      },
    );
    expect(err).toBeInstanceOf(ModelAuthError);
    expect((err as Error).message).toContain("Set one for google");
  });

  // The gateway holds the keys, so there is no key here for anyone to set.
  it("leaves a 401 through the model gateway as the provider client raised it", async () => {
    const gatewayFetch = fakeFetch(
      async () =>
        new Response(JSON.stringify(ANTHROPIC_401), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
    );
    const resolve = buildModelResolver(
      {},
      { url: "http://model-gateway.test", fetch: gatewayFetch },
    );
    const err = await Promise.resolve(
      resolve("anthropic:claude-sonnet-4-6").doStream(PROMPT),
    ).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(ModelAuthError);
    expect((err as { statusCode?: number }).statusCode).toBe(401);
  });
});

describe("local provider", () => {
  const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "x" }] }];

  async function captureLocalRequest(
    local: { baseURL: string; apiKey?: string },
    modelString: string,
  ): Promise<{ url: string; headers: Headers; body: Record<string, unknown> }> {
    const realFetch = globalThis.fetch;
    let seen = { url: "", headers: new Headers(), body: {} as Record<string, unknown> };
    globalThis.fetch = fakeFetch(async (url, init) => {
      seen = {
        url: String(url),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)),
      };
      return new Response(
        'data: {"id":"1","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    });
    try {
      await buildModelResolver({ providers: { local } })(modelString).doStream({ prompt });
    } finally {
      globalThis.fetch = realFetch;
    }
    return seen;
  }

  it("resolves local models through Chat Completions, keeping a colon in the model id", () => {
    const registry = buildRegistry({
      providers: { local: { baseURL: "http://localhost:11434/v1" } },
    });
    const model = registry.languageModel("local:gemma4:e4b") as LanguageModelV4;
    // Chat Completions, never the Responses API, which local servers do not
    // fully implement. Pinned so an adapter swap fails here.
    expect(model.provider).toBe("local.chat");
    expect(model.modelId).toBe("gemma4:e4b");
  });

  it("posts to the server's chat completions endpoint, asks for usage, and sends no key", async () => {
    const seen = await captureLocalRequest(
      { baseURL: "http://localhost:11434/v1" },
      "local:gemma4:e4b",
    );
    expect(seen.url).toBe("http://localhost:11434/v1/chat/completions");
    expect(seen.body.model).toBe("gemma4:e4b");
    expect(seen.body.stream_options).toEqual({ include_usage: true });
    expect(seen.headers.get("authorization")).toBeNull();
  });

  it("sends a key as a bearer token when one is set", async () => {
    const seen = await captureLocalRequest(
      { baseURL: "http://gpu-box:8000/v1", apiKey: "local-secret" },
      "local:qwen3:8b",
    );
    expect(seen.headers.get("authorization")).toBe("Bearer local-secret");
  });

  it("refuses a local provider with no baseURL", () => {
    expect(() => buildRegistry({ providers: { local: {} } })).toThrow(/providers.local.baseURL/);
  });

  it("refuses a local provider behind the model gateway", () => {
    expect(() =>
      buildRegistry(
        { providers: { local: { baseURL: "http://localhost:11434/v1" } } },
        { url: "https://gateway.example.com", fetch: globalThis.fetch },
      ),
    ).toThrow(/reaches hosted providers only/);
  });
});

describe("providerEndpoints", () => {
  it("gives each configured provider its own endpoint with the installation's key in its API's header", () => {
    const endpoints = providerEndpoints(
      {
        providers: {
          anthropic: {},
          google: { apiKey: "g-key" },
          xai: { apiKey: "x-key", baseURL: "https://xai-proxy.example/v1" },
          openai: { apiKey: "o-key", organization: "org-a" },
          cloudflare: { apiKey: "cf-key", accountId: "acct" },
        },
      },
      { ANTHROPIC_API_KEY: "a-key" },
    );
    expect(endpoints).toEqual({
      anthropic: { baseURL: "https://api.anthropic.com/v1", headers: { "x-api-key": "a-key" } },
      google: {
        baseURL: "https://generativelanguage.googleapis.com/v1beta",
        headers: { "x-goog-api-key": "g-key" },
      },
      xai: { baseURL: "https://xai-proxy.example/v1", headers: { Authorization: "Bearer x-key" } },
      openai: {
        baseURL: "https://api.openai.com/v1",
        headers: { Authorization: "Bearer o-key", "OpenAI-Organization": "org-a" },
      },
      cloudflare: {
        baseURL: "https://api.cloudflare.com/client/v4/accounts/acct/ai/v1",
        headers: { Authorization: "Bearer cf-key" },
      },
    });
  });

  it("gives no endpoint to a provider it is not configured for or has no key for", () => {
    expect(providerEndpoints({ providers: { nebius: {} } }, { OPENAI_API_KEY: "o" })).toEqual({});
    expect(providerEndpoints({}, { ANTHROPIC_API_KEY: "a" })).toEqual({});
  });

  it("gives a local server its base URL, with a bearer header only when it has a key", () => {
    expect(
      providerEndpoints({ providers: { local: { baseURL: "http://m:11434/v1" } } }, {}),
    ).toEqual({ local: { baseURL: "http://m:11434/v1", headers: {} } });
    expect(
      providerEndpoints({ providers: { local: { baseURL: "http://m/v1", apiKey: "l" } } }, {}).local
        ?.headers,
    ).toEqual({ Authorization: "Bearer l" });
  });
});
