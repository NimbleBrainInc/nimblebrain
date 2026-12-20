import { describe, expect, it } from "bun:test";
import { assertProvidersConfig, providerEndpoints } from "../../src/model/registry.ts";

describe("assertProvidersConfig", () => {
  it("refuses a key, a base URL or a model allowlist beside the gateway, naming where each belongs", () => {
    expect(() =>
      assertProvidersConfig({ providers: { xai: { apiKey: "xai-key" } } }, true),
    ).toThrow(
      /providers.xai.apiKey is set, but execution.modelGateway reaches every provider: the gateway holds the provider's key/,
    );
    expect(() =>
      assertProvidersConfig(
        { providers: { nebius: { baseURL: "https://example.invalid/v1" } } },
        true,
      ),
    ).toThrow(/providers.nebius.baseURL is set/);
    expect(() =>
      assertProvidersConfig({ providers: { cloudflare: { accountId: "acct" } } }, true),
    ).toThrow(/providers.cloudflare.accountId is set/);
    expect(() =>
      assertProvidersConfig({ providers: { openai: { models: ["gpt-5"] } } }, true),
    ).toThrow(/providers.openai.models is set.*modelPolicy.allowed/);
  });

  it("takes the same fields without a gateway", () => {
    expect(() =>
      assertProvidersConfig({ providers: { xai: { apiKey: "k", models: ["grok-4"] } } }, false),
    ).not.toThrow();
  });

  it("refuses a local provider with no baseURL", () => {
    expect(() => assertProvidersConfig({ providers: { local: {} } }, false)).toThrow(
      /providers.local.baseURL/,
    );
  });

  it("refuses a local provider behind the model gateway", () => {
    expect(() =>
      assertProvidersConfig(
        { providers: { local: { baseURL: "http://localhost:11434/v1" } } },
        true,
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

describe("google key", () => {
  const keyOf = (env: Record<string, string>, apiKey?: string) =>
    providerEndpoints({ providers: { google: apiKey ? { apiKey } : {} } }, env).google?.headers[
      "x-goog-api-key"
    ];

  it("reads GEMINI_API_KEY", () => {
    expect(keyOf({ GEMINI_API_KEY: "new" })).toBe("new");
  });

  it("reads the deprecated GOOGLE_GENERATIVE_AI_API_KEY while GEMINI_API_KEY is unset", () => {
    expect(keyOf({ GOOGLE_GENERATIVE_AI_API_KEY: "old" })).toBe("old");
  });

  it("prefers GEMINI_API_KEY when both are set, and the configured key over either", () => {
    expect(keyOf({ GEMINI_API_KEY: "new", GOOGLE_GENERATIVE_AI_API_KEY: "old" })).toBe("new");
    expect(keyOf({ GEMINI_API_KEY: "new" }, "configured")).toBe("configured");
  });
});
