import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModelV4, ProviderV4 } from "@ai-sdk/provider";
import { createXai } from "@ai-sdk/xai";
import {
  createProviderRegistry,
  defaultSettingsMiddleware,
  type Provider,
  wrapLanguageModel,
} from "ai";
import { log } from "../observability/log.ts";
import { cloudflareRequestBody } from "./cloudflare-request-body.ts";
import { wrapFetchWithLiveness } from "./fetch-liveness.ts";
import { googleStreamErrorMiddleware } from "./google-stream-error.ts";
import {
  ModelAuthError,
  ModelProviderNotConfiguredError,
  modelAuthMiddleware,
} from "./model-auth.ts";
import { requireQualifiedModelId } from "./model-id.ts";

export interface ProvidersConfig {
  providers?: {
    anthropic?: { apiKey?: string; models?: string[] };
    openai?: {
      apiKey?: string;
      baseURL?: string;
      organization?: string;
      models?: string[];
    };
    google?: { apiKey?: string; models?: string[] };
    greenpt?: { apiKey?: string; baseURL?: string; models?: string[] };
    nebius?: { apiKey?: string; baseURL?: string; models?: string[] };
    xai?: { apiKey?: string; baseURL?: string; models?: string[] };
    cloudflare?: { apiKey?: string; accountId?: string; baseURL?: string; models?: string[] };
    local?: LocalProviderConfig;
  };
}

/**
 * A model server on this machine or network (Ollama, llama.cpp, LM Studio, vLLM)
 * that speaks OpenAI's Chat Completions. `models` names what it serves, and the
 * catalog takes their limits from `contextWindow` and `maxOutputTokens`
 * (`localCatalogModels` in catalog.ts), since no public catalog knows them.
 */
export interface LocalProviderConfig {
  baseURL?: string;
  apiKey?: string;
  models?: string[];
  contextWindow?: number;
  maxOutputTokens?: number;
}

/**
 * The installation's model gateway (`execution.modelGateway`), which holds the
 * providers' keys and serves each provider at `/<provider>/` in its own API
 * (ADR-0057). With one, every provider is reached through it: the runtime holds
 * no key, and `fetch` presents a model credential it mints for each call.
 */
export interface ModelGatewayAccess {
  /** The gateway's root URL. */
  url: string;
  /** Every call to the gateway goes through it: it carries the call's credential. */
  fetch: typeof fetch;
}

/**
 * The key a gateway-reached provider's client is built with. The client needs
 * one; the gateway's fetch removes it from every request, which carries the
 * call's model credential instead.
 */
const GATEWAY_KEY_PLACEHOLDER = "via-model-gateway";

/** Every provider the runtime builds, by the provider half of a model id. */
export const MODEL_PROVIDERS = [
  "anthropic",
  "openai",
  "google",
  "xai",
  "nebius",
  "greenpt",
  "cloudflare",
] as const;

/**
 * The environment variable each provider's key is read from when its config
 * gives none. With no `providers` block, a provider whose variable is set is
 * the provider the environment configures (`providersFromEnv`,
 * src/config/model-providers.ts).
 */
export const MODEL_PROVIDER_KEY_ENV: Record<(typeof MODEL_PROVIDERS)[number], string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  google: "GEMINI_API_KEY",
  xai: "XAI_API_KEY",
  nebius: "NEBIUS_API_KEY",
  greenpt: "GREENPT_API_KEY",
  cloudflare: "CLOUDFLARE_API_KEY",
};

/**
 * A key variable a provider was read from before its current name, still read when the
 * current one is unset, so an install that set it keeps working. Each read logs once that
 * the name is deprecated.
 */
export const MODEL_PROVIDER_KEY_ENV_DEPRECATED: Partial<
  Record<(typeof MODEL_PROVIDERS)[number], string>
> = {
  google: "GOOGLE_GENERATIVE_AI_API_KEY",
};

const deprecationLogged = new Set<string>();

/** A provider's key from the environment: its variable, else its deprecated one. */
export function providerKeyFromEnv(
  id: (typeof MODEL_PROVIDERS)[number],
  env: Record<string, string | undefined>,
): string | undefined {
  const current = env[MODEL_PROVIDER_KEY_ENV[id]]?.trim();
  if (current) return current;
  const old = MODEL_PROVIDER_KEY_ENV_DEPRECATED[id];
  const value = old ? env[old]?.trim() : undefined;
  if (!value || !old) return undefined;
  if (!deprecationLogged.has(old)) {
    deprecationLogged.add(old);
    log.warn(
      `[model] ${old} is deprecated: set ${MODEL_PROVIDER_KEY_ENV[id]} instead. The ${id} provider reads ${old} only while ${MODEL_PROVIDER_KEY_ENV[id]} is unset.`,
    );
  }
  return value;
}

/**
 * What else a provider needs from the environment before its key alone
 * configures it: Cloudflare's endpoint carries the account in its path. A key
 * without these configures nothing, rather than a provider that refuses the boot.
 */
export const MODEL_PROVIDER_ENV_ALSO: Partial<
  Record<(typeof MODEL_PROVIDERS)[number], readonly string[]>
> = {
  cloudflare: ["CLOUDFLARE_ACCOUNT_ID"],
};

/**
 * A provider's base URL on the model gateway: its own path, then the version
 * prefix its client expects (Gemini's API is `v1beta`, every other one `v1`).
 */
export function modelGatewayBaseURL(gatewayUrl: string, provider: string): string {
  const root = gatewayUrl.replace(/\/+$/, "");
  return `${root}/${provider}/${provider === "google" ? "v1beta" : "v1"}`;
}

/**
 * Where and how one provider's client calls: through the gateway (its base URL
 * there, the placeholder key, the gateway's fetch) when the installation has
 * one, and `undefined` otherwise.
 */
function gatewayClient(
  id: string,
  gateway: ModelGatewayAccess | undefined,
): { baseURL: string; apiKey: string; fetch: typeof fetch } | undefined {
  if (!gateway) return undefined;
  return {
    baseURL: modelGatewayBaseURL(gateway.url, id),
    apiKey: GATEWAY_KEY_PLACEHOLDER,
    fetch: gateway.fetch,
  };
}

/** GreenPT's OpenAI-compatible inference endpoint. */
const GREENPT_DEFAULT_BASE_URL = "https://api.greenpt.ai/v1";

/**
 * Cloudflare Workers AI's OpenAI-compatible endpoint, which carries the account
 * in its path, so it is built from the account id rather than fixed.
 */
function cloudflareBaseURL(accountId: string): string {
  return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/v1`;
}

/** Nebius Token Factory's OpenAI-compatible inference endpoint. */
const NEBIUS_DEFAULT_BASE_URL = "https://api.tokenfactory.nebius.com/v1";

/**
 * The fields a provider may not set behind a gateway, and why: the gateway
 * holds the key and decides where each provider is, and which models an
 * organization may use is `modelPolicy`'s. Each refuses the boot rather than
 * being ignored, so no setting stops working without a word.
 */
const GATEWAY_REFUSED_FIELDS = {
  apiKey: "the gateway holds the provider's key",
  baseURL: "the gateway decides where the provider is",
  accountId: "the gateway decides where the provider is",
  models: "narrow models with modelPolicy.allowed",
} as const;

function assertNothingBesideGateway(config: ProvidersConfig): void {
  for (const [id, cfg] of Object.entries(config.providers ?? {})) {
    for (const [field, why] of Object.entries(GATEWAY_REFUSED_FIELDS)) {
      if (cfg && (cfg as Record<string, unknown>)[field] !== undefined) {
        throw new Error(
          `providers.${id}.${field} is set, but execution.modelGateway reaches every provider: ${why}; remove providers.${id}.${field}`,
        );
      }
    }
  }
}

/**
 * Build a provider registry from config. With the installation's gateway, every
 * provider the runtime knows (`MODEL_PROVIDERS`) is built through it, whatever
 * `providers` names; which of them the gateway serves is its own answer
 * (`watchGatewayProviders`). Without one, each configured provider is built
 * with its own key, and its models fail a missing or rejected key as
 * `ModelAuthError` (`model-auth.ts`).
 */
export function buildRegistry(config: ProvidersConfig, gateway?: ModelGatewayAccess): Provider {
  if (gateway && config.providers?.local) {
    throw new Error(
      "providers.local is set, but execution.modelGateway reaches hosted providers only; " +
        "remove providers.local, or run without the gateway to use a local model server",
    );
  }
  if (gateway) assertNothingBesideGateway(config);
  const providersCfg = gateway
    ? Object.fromEntries(MODEL_PROVIDERS.map((id) => [id, config.providers?.[id] ?? {}]))
    : (config.providers ?? {});

  const providers: Record<string, ProviderV4> = {};

  if (providersCfg.anthropic)
    providers.anthropic = anthropicProvider(providersCfg.anthropic, gateway);
  if (providersCfg.openai) providers.openai = openaiProvider(providersCfg.openai, gateway);
  if (providersCfg.google) providers.google = googleProvider(providersCfg.google, gateway);
  if (providersCfg.greenpt) providers.greenpt = greenptProvider(providersCfg.greenpt, gateway);
  if (providersCfg.nebius) providers.nebius = nebiusProvider(providersCfg.nebius, gateway);
  if (providersCfg.xai) providers.xai = xaiProvider(providersCfg.xai, gateway);
  if (providersCfg.cloudflare)
    providers.cloudflare = cloudflareProvider(providersCfg.cloudflare, gateway);
  if (!gateway && config.providers?.local) providers.local = localProvider(config.providers.local);

  if (!gateway) failKeyErrorsAsModelAuth(providers);

  return createProviderRegistry(providers);
}

/** Wraps each directly built provider so a missing or rejected key fails as `ModelAuthError`. */
function failKeyErrorsAsModelAuth(providers: Record<string, ProviderV4>): void {
  for (const [id, built] of Object.entries(providers)) {
    providers[id] = {
      ...built,
      languageModel: (modelId: string) =>
        wrapLanguageModel({
          model: built.languageModel(modelId),
          middleware: modelAuthMiddleware(id),
        }),
    };
  }
}

type ProviderConfig<K extends keyof NonNullable<ProvidersConfig["providers"]>> = NonNullable<
  NonNullable<ProvidersConfig["providers"]>[K]
>;

function anthropicProvider(
  cfg: ProviderConfig<"anthropic">,
  gateway: ModelGatewayAccess | undefined,
): ProviderV4 {
  const via = gatewayClient("anthropic", gateway);
  const { apiKey } = cfg;
  // Wrap fetch with the transport-liveness tap so the stream watchdog re-arms
  // on Anthropic's swallowed `ping` keep-alives — otherwise a healthy-but-slow
  // stream at large context trips the idle deadline. See fetch-liveness.ts.
  // The cast bridges an unused member: the SDK types `fetch` as the full
  // `typeof fetch` (incl. Bun's static `preconnect`) but only ever invokes the
  // call signature, which the wrapper implements.
  const anthropic = createAnthropic({
    apiKey: via?.apiKey ?? apiKey,
    ...(via ? { baseURL: via.baseURL } : {}),
    fetch: wrapFetchWithLiveness(via?.fetch ?? globalThis.fetch) as typeof fetch,
  });
  // `toolStreaming: false` keeps Anthropic's fine-grained (eager) tool-input
  // streaming off. The adapter turns it on for every tool by default, and
  // with it on the API streams tool arguments without validating them as
  // JSON, so a malformed argument string reaches the engine as a failed
  // call. The engine never forwards `tool-input-delta` (src/model/stream.ts),
  // so eager streaming buys nothing here. Off, the API validates the
  // arguments before it streams them. A caller can still opt back in per
  // call; call-level provider options merge over this default.
  const toolStreamingOff = defaultSettingsMiddleware({
    settings: { providerOptions: { anthropic: { toolStreaming: false } } },
  });
  return {
    ...anthropic,
    languageModel: (modelId: string) =>
      wrapLanguageModel({
        model: anthropic.languageModel(modelId),
        middleware: toolStreamingOff,
      }),
  };
}

function openaiProvider(
  cfg: ProviderConfig<"openai">,
  gateway: ModelGatewayAccess | undefined,
): ProviderV4 {
  const { apiKey, baseURL, organization } = cfg;
  // No fail-closed key guard: createOpenAI reads `OPENAI_API_KEY` on its own,
  // and when `baseURL` points at an OpenAI-compatible proxy
  // (LiteLLM/Helicone/Azure) that proxy legitimately expects that key — so
  // the fallback is the desired behavior here, not a hazard. See the nebius
  // branch below for the rule.
  const via = gatewayClient("openai", gateway);
  return createOpenAI(via ? { ...via, organization } : { apiKey, baseURL, organization });
}

function googleProvider(
  cfg: ProviderConfig<"google">,
  gateway: ModelGatewayAccess | undefined,
): ProviderV4 {
  const via = gatewayClient("google", gateway);
  // Passed explicitly: the AI SDK on its own reads only the deprecated name.
  const apiKey = cfg.apiKey ?? providerKeyFromEnv("google", process.env);
  const google = createGoogleGenerativeAI(via ?? { apiKey });
  // An error Gemini sends inside the stream fails the call, direct or through
  // the gateway, which passes the stream through as sent (google-stream-error.ts).
  return {
    ...google,
    languageModel: (modelId: string) =>
      wrapLanguageModel({
        model: google.languageModel(modelId),
        middleware: googleStreamErrorMiddleware,
      }),
  };
}

function greenptProvider(
  cfg: ProviderConfig<"greenpt">,
  gateway: ModelGatewayAccess | undefined,
): ProviderV4 {
  const { apiKey, baseURL } = cfg;
  const via = gatewayClient("greenpt", gateway);
  const greenptApiKey = via?.apiKey ?? apiKey ?? process.env.GREENPT_API_KEY;
  if (!greenptApiKey) {
    throw new Error(
      "Provider 'greenpt' is configured but no API key is set. " +
        "Set providers.greenpt.apiKey or the GREENPT_API_KEY environment variable.",
    );
  }
  // See the `nebius` branch below for why an OpenAI-compatible gateway is
  // built through `createOpenAICompatible` and why the key guard fails
  // closed — the reasoning is identical and stated once, there.
  //
  // `includeUsage` and `supportsStructuredOutputs` are measured against the
  // live API on glm-5.2, kimi-k2.7-code, and kimi-k3: streamed responses
  // carry non-zero usage, and `json_schema` response formats are honoured.
  // Without `includeUsage` every turn would meter at zero;
  // `supportsStructuredOutputs` matters only to a call that sends a
  // schema-bearing `responseFormat`.
  return createOpenAICompatible({
    name: "greenpt",
    apiKey: greenptApiKey,
    baseURL: via?.baseURL ?? baseURL ?? GREENPT_DEFAULT_BASE_URL,
    ...(via ? { fetch: via.fetch } : {}),
    includeUsage: true,
    supportsStructuredOutputs: true,
  });
}

function nebiusProvider(
  cfg: ProviderConfig<"nebius">,
  gateway: ModelGatewayAccess | undefined,
): ProviderV4 {
  const { apiKey, baseURL } = cfg;
  const via = gatewayClient("nebius", gateway);
  // Nebius Token Factory is an OpenAI-compatible gateway for open-weight
  // models, so it is built through the adapter written for exactly that —
  // `createOpenAICompatible` — rather than through `createOpenAI` pointed at
  // a foreign `baseURL`. It binds Chat Completions natively (Nebius serves no
  // Responses API), so no `.chat()` re-wrap is needed.
  //
  // The key is resolved explicitly and FAILS CLOSED when absent. This is the
  // one place the guard rule is stated, because it is the only branch that
  // needs a guard: an adapter that reads an env variable of its own can be
  // handed an undefined key and still work, so it gets none, while
  // `createOpenAICompatible` reads no environment at all — a keyless nebius
  // has no path forward. Throwing at boot beats an unauthenticated 401 on the
  // first chat turn. Don't "unify" the branches on symmetry grounds.
  const nebiusApiKey = via?.apiKey ?? apiKey ?? process.env.NEBIUS_API_KEY;
  if (!nebiusApiKey) {
    throw new Error(
      "Provider 'nebius' is configured but no API key is set. " +
        "Set providers.nebius.apiKey or the NEBIUS_API_KEY environment variable.",
    );
  }
  // Three of these are load-bearing, and each replaces something
  // `createOpenAI` did unconditionally. This adapter is generic, so what the
  // OpenAI adapter assumed must be asked for by name.
  //
  // `name` — provider options are read under it, so the engine sends
  //   `providerOptions.nebius`, not `openai`. See `buildNebiusThinkingOptions`.
  // `includeUsage` — sets `stream_options.include_usage`. Nebius returns
  //   `"usage": null` on every chunk without it (measured), so the engine's
  //   only path (`doStream`) would meter every turn at zero: no cost, no
  //   ledger tokens, no reasoning tokens.
  // `supportsStructuredOutputs` — without it a schema-bearing
  //   `responseFormat` degrades to `{"type":"json_object"}`, dropping the
  //   schema and strict decoding.
  return createOpenAICompatible({
    name: "nebius",
    apiKey: nebiusApiKey,
    baseURL: via?.baseURL ?? baseURL ?? NEBIUS_DEFAULT_BASE_URL,
    ...(via ? { fetch: via.fetch } : {}),
    includeUsage: true,
    supportsStructuredOutputs: true,
  });
}

function cloudflareProvider(
  cfg: ProviderConfig<"cloudflare">,
  gateway: ModelGatewayAccess | undefined,
): ProviderV4 {
  const { apiKey, accountId, baseURL } = cfg;
  const via = gatewayClient("cloudflare", gateway);
  // Built like nebius (the reasoning is stated there): an OpenAI-compatible
  // API through `createOpenAICompatible`, Chat Completions only (Workers AI
  // serves Responses for gpt-oss alone, and only unstreamed), and a key guard
  // that fails closed. The account id fails closed too: without it there is
  // no URL to call. Behind the gateway neither is needed, since the gateway
  // holds the key and puts the account in the path.
  const cloudflareApiKey = via?.apiKey ?? apiKey ?? process.env.CLOUDFLARE_API_KEY;
  if (!cloudflareApiKey) {
    throw new Error(
      "Provider 'cloudflare' is configured but no API key is set. " +
        "Set providers.cloudflare.apiKey or the CLOUDFLARE_API_KEY environment variable.",
    );
  }
  const account = accountId ?? process.env.CLOUDFLARE_ACCOUNT_ID;
  const url = via?.baseURL ?? baseURL ?? (account ? cloudflareBaseURL(account) : undefined);
  if (!url) {
    throw new Error(
      "Provider 'cloudflare' is configured but no account id is set. " +
        "Set providers.cloudflare.accountId or the CLOUDFLARE_ACCOUNT_ID environment variable.",
    );
  }
  // `includeUsage` for the same reason as nebius: without it a streamed turn
  // may meter at zero. `supportsStructuredOutputs` is left off until a schema
  // response format is measured against the live API; off, a schema-bearing
  // `responseFormat` is sent as `json_object`.
  // `transformRequestBody` reshapes two message forms gpt-oss refuses
  // (cloudflare-request-body.ts).
  return createOpenAICompatible({
    name: "cloudflare",
    apiKey: cloudflareApiKey,
    baseURL: url,
    ...(via ? { fetch: via.fetch } : {}),
    includeUsage: true,
    transformRequestBody: cloudflareRequestBody,
  });
}

function xaiProvider(
  cfg: ProviderConfig<"xai">,
  gateway: ModelGatewayAccess | undefined,
): ProviderV4 {
  const { apiKey, baseURL } = cfg;
  const via = gatewayClient("xai", gateway);
  // No fail-closed key guard: createXai reads XAI_API_KEY on its own, so an
  // absent config key is the normal working case. See the nebius branch above
  // for the rule.
  //
  // Chat Completions is the API this runtime talks to on xai, so `.chat()` is
  // named rather than taken from `.languageModel()`'s default — that default
  // is the adapter's own choice and has moved between adapter majors. The
  // registry test pins `provider === "xai.chat"`; adopting `.responses()` is a
  // deliberate change to make there, not one to inherit from a version bump.
  const xai = createXai(via ?? { apiKey, baseURL });
  return { ...xai, languageModel: (modelId: string) => xai.chat(modelId) };
}

function localProvider(cfg: LocalProviderConfig): ProviderV4 {
  const { baseURL, apiKey } = cfg;
  if (!baseURL) {
    throw new Error(
      "Provider 'local' is configured but has no baseURL. Set providers.local.baseURL to the " +
        "model server's OpenAI-compatible endpoint, e.g. http://localhost:11434/v1 for Ollama.",
    );
  }
  // Chat Completions, through the adapter written for OpenAI-compatible servers
  // (see the nebius branch). Not `createOpenAI`: its default is the Responses
  // API, which local servers implement partly or not at all (Ollama rejects the
  // stored-item references the SDK sends on a tool loop's second call; the
  // llama.cpp server's stream events fail the SDK's schema). No key guard: a
  // local server usually takes none, and the adapter then sends no
  // Authorization header. `includeUsage` asks for the usage chunk, without which
  // every turn would meter at zero tokens.
  return createOpenAICompatible({
    name: "local",
    baseURL,
    ...(apiKey ? { apiKey } : {}),
    includeUsage: true,
  });
}

/**
 * Where one of the installation's providers is reached directly, and the
 * headers that authorize a call there: what an agent worker is handed for it
 * when the installation has no gateway. The headers hold the installation's
 * key, so the value lives in memory only; never log or persist it.
 */
export interface ProviderEndpoint {
  baseURL: string;
  headers: Record<string, string>;
}

/** Each hosted provider's own API root, as its client's base URL. */
const PROVIDER_DEFAULT_BASE_URLS = {
  anthropic: "https://api.anthropic.com/v1",
  openai: "https://api.openai.com/v1",
  google: "https://generativelanguage.googleapis.com/v1beta",
  xai: "https://api.x.ai/v1",
  nebius: NEBIUS_DEFAULT_BASE_URL,
  greenpt: GREENPT_DEFAULT_BASE_URL,
} as const;

const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });

/**
 * The installation's own providers as endpoints an agent calls directly: each
 * provider `config` names, at its configured base URL (else its own API's),
 * with the installation's key in the header its API reads (`x-api-key` for
 * Anthropic, `x-goog-api-key` for Gemini, a bearer token for every
 * OpenAI-style API). The key is the one `buildRegistry` builds the provider
 * with: the config's, else the provider's environment variable. A hosted
 * provider with no key (or Cloudflare with no account) has no endpoint, so a
 * worker's calls to it are refused rather than sent unauthorized. `local` is
 * its configured server, with its key when it has one and no header otherwise.
 */
export function providerEndpoints(
  config: ProvidersConfig,
  env: Record<string, string | undefined>,
): Record<string, ProviderEndpoint> {
  const providers = config.providers ?? {};
  const endpointOf = <K extends keyof Providers>(id: K): ProviderEndpoint | undefined => {
    const cfg = providers[id];
    return cfg ? ENDPOINTS[id](cfg, env) : undefined;
  };
  const result: Record<string, ProviderEndpoint> = {};
  for (const id of Object.keys(ENDPOINTS) as (keyof Providers)[]) {
    const endpoint = endpointOf(id);
    if (endpoint) result[id] = endpoint;
  }
  return result;
}

type Env = Record<string, string | undefined>;
type Providers = NonNullable<ProvidersConfig["providers"]>;

/** A hosted provider's key: its config's, else its environment variable. */
const keyOf = (id: (typeof MODEL_PROVIDERS)[number], apiKey: string | undefined, env: Env) =>
  apiKey?.trim() || providerKeyFromEnv(id, env);

/** An OpenAI-style provider at its configured base URL, else its own, with a bearer key. */
const openAIStyle =
  (id: "xai" | "nebius" | "greenpt") =>
  (cfg: { apiKey?: string; baseURL?: string }, env: Env): ProviderEndpoint | undefined => {
    const key = keyOf(id, cfg.apiKey, env);
    return key
      ? { baseURL: cfg.baseURL ?? PROVIDER_DEFAULT_BASE_URLS[id], headers: bearer(key) }
      : undefined;
  };

/** How each provider's endpoint is built from its config, or none when it cannot be called. */
const ENDPOINTS: {
  [K in keyof Providers]-?: (
    cfg: NonNullable<Providers[K]>,
    env: Env,
  ) => ProviderEndpoint | undefined;
} = {
  anthropic: (cfg, env) => {
    const key = keyOf("anthropic", cfg.apiKey, env);
    return key
      ? { baseURL: PROVIDER_DEFAULT_BASE_URLS.anthropic, headers: { "x-api-key": key } }
      : undefined;
  },
  openai: (cfg, env) => {
    const key = keyOf("openai", cfg.apiKey, env);
    if (!key) return undefined;
    const headers: Record<string, string> = bearer(key);
    if (cfg.organization) headers["OpenAI-Organization"] = cfg.organization;
    return { baseURL: cfg.baseURL ?? PROVIDER_DEFAULT_BASE_URLS.openai, headers };
  },
  google: (cfg, env) => {
    const key = keyOf("google", cfg.apiKey, env);
    return key
      ? { baseURL: PROVIDER_DEFAULT_BASE_URLS.google, headers: { "x-goog-api-key": key } }
      : undefined;
  },
  xai: openAIStyle("xai"),
  nebius: openAIStyle("nebius"),
  greenpt: openAIStyle("greenpt"),
  cloudflare: (cfg, env) => {
    const key = keyOf("cloudflare", cfg.apiKey, env);
    const account = cfg.accountId ?? env.CLOUDFLARE_ACCOUNT_ID?.trim();
    const baseURL = cfg.baseURL ?? (account ? cloudflareBaseURL(account) : undefined);
    return key && baseURL ? { baseURL, headers: bearer(key) } : undefined;
  },
  local: (cfg) =>
    cfg.baseURL
      ? { baseURL: cfg.baseURL, headers: cfg.apiKey ? bearer(cfg.apiKey) : {} }
      : undefined,
};

/**
 * Each configured provider's model allowlist (`providers.<id>.models`), the one
 * provider field `buildRegistry` does not read. With no `providers` block it
 * reports none, as the registry builds none.
 *
 * `buildRegistry`, this function and `localCatalogModels` (catalog.ts, for a
 * local server's limits) are the only readers of a provider's config, which
 * `test/unit/model-provider-config.test.ts` holds against the config schema: a
 * declared field none of them reads fails the build.
 */
export function providerModelAllowlists(
  config: ProvidersConfig,
): Record<string, { models?: string[] }> {
  const result: Record<string, { models?: string[] }> = {};
  for (const [id, cfg] of Object.entries(config.providers ?? {})) {
    result[id] = { models: cfg?.models };
  }
  return result;
}

/**
 * Build a function that resolves `provider:model` ids to LanguageModelV4 instances.
 * The registry builds only the providers `config` names: no provider is ever
 * assumed, so a model is never called through a provider nobody configured.
 * With none configured, every model fails as `ModelAuthError` naming the
 * settings that configure one.
 */
export function buildModelResolver(
  config: ProvidersConfig,
  gateway?: ModelGatewayAccess,
): (modelString: string) => LanguageModelV4 {
  if (!gateway && Object.keys(config.providers ?? {}).length === 0) {
    return (modelString: string): LanguageModelV4 => {
      requireQualifiedModelId(modelString);
      throw new ModelAuthError(undefined);
    };
  }
  const provider = buildRegistry(config, gateway);
  const configured = new Set(Object.keys(config.providers ?? {}));
  const local = config.providers?.local;
  const localWithoutModels = local !== undefined && !(local.models ?? []).some((m) => m.trim());

  return (modelString: string): LanguageModelV4 => {
    const id = requireQualifiedModelId(modelString);
    const providerId = id.slice(0, id.indexOf(":"));
    if (!gateway && !configured.has(providerId)) {
      throw new ModelProviderNotConfiguredError(
        providerId,
        localWithoutModels && configured.size === 1,
      );
    }
    return provider.languageModel(id) as LanguageModelV4;
  };
}
