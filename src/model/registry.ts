/**
 * The model providers an installation configures: the provider list, each
 * provider's key lookups, and where each is reached (`providerEndpoints`), which
 * the runtime routes to an agent worker over ACP's `providers/set` (ADR-0088).
 * The runtime builds no provider client of its own: every model call is an
 * agent's.
 */

import { log } from "../observability/log.ts";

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

/** Every provider the runtime knows, by the provider half of a model id. */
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
 * Refuse a providers block that contradicts the installation's gateway, or a
 * local model server with nowhere to reach it. With a gateway every provider is
 * reached through it, so a key, an endpoint, a model allowlist or a local
 * server beside it would silently stop working; each refuses the boot instead.
 */
export function assertProvidersConfig(config: ProvidersConfig, hasGateway: boolean): void {
  if (hasGateway && config.providers?.local) {
    throw new Error(
      "providers.local is set, but execution.modelGateway reaches hosted providers only; " +
        "remove providers.local, or run without the gateway to use a local model server",
    );
  }
  if (hasGateway) assertNothingBesideGateway(config);
  if (config.providers?.local && !config.providers.local.baseURL) {
    throw new Error(
      "Provider 'local' is configured but has no baseURL. Set providers.local.baseURL to the " +
        "model server's OpenAI-compatible endpoint, e.g. http://localhost:11434/v1 for Ollama.",
    );
  }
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
 * OpenAI-style API). The key is the config's, else the provider's environment
 * variable. A hosted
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
 * provider field `providerEndpoints` does not read. With no `providers` block it
 * reports none.
 *
 * `providerEndpoints`, this function and `localCatalogModels` (catalog.ts, for a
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
