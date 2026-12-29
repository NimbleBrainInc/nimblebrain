/**
 * A missing or rejected key on a provider the installation configured.
 *
 * Without the installation's model gateway, a worker's agent calls each
 * provider with the key the runtime hands it (`providerEndpoints`, over ACP's
 * `providers/set`), so a key the provider rejects is the installation's to fix.
 * The ACP runtime fails such a turn as `ModelAuthError`, naming the provider,
 * and a turn on a provider the installation configured no key for as
 * `ModelProviderNotConfiguredError` before the agent is asked
 * (`src/execution/acp/acp-runtime.ts`). Behind the gateway the gateway holds the
 * keys, and a refusal is the agent's model error as it reported it.
 */

/**
 * The model provider has no valid API key. Retrying cannot fix it: the key has
 * to change, and the runtime reads its keys at startup. `code` is the stream
 * error code the runtime sends to the browser, so the chat states the fix and
 * offers no retry.
 */
export class ModelAuthError extends Error {
  override readonly name = "ModelAuthError";
  readonly code: "model_auth_failed" | "model_unavailable" = "model_auth_failed";

  /** `provider` is the provider whose key failed. */
  constructor(provider: string, options?: ErrorOptions) {
    super(
      `The model provider has no valid API key. Set one for ${provider} and restart NimbleBrain.`,
      options,
    );
  }
}

/** The model a run asked for, and the conversation that holds the run to it, if one does. */
export interface ModelUse {
  model: string;
  conversationId: string | null;
}

/** How to go on without a model that cannot run: a conversation keeps its model for life. */
export function anotherModelAdvice(use: ModelUse): string {
  return use.conversationId
    ? "start a new conversation with another model"
    : "change the run's model";
}

/**
 * The run's model names a provider the installation has no key or endpoint for.
 * With another provider configured it is `model_unavailable`: a run on another
 * model can go on, and the chat offers the new conversation that takes one.
 * `noneConfigured` when the installation configured no provider at all, which
 * no conversation gets past, so it keeps `ModelAuthError`'s code.
 */
export class ModelProviderNotConfiguredError extends ModelAuthError {
  override readonly code: "model_auth_failed" | "model_unavailable";

  constructor(use: ModelUse, provider: string, noneConfigured: boolean) {
    super(provider);
    this.code = noneConfigured ? "model_auth_failed" : "model_unavailable";
    this.message = noneConfigured
      ? "No model provider is configured. Set a provider's API key, or providers.local for a model server you run, and restart NimbleBrain."
      : `The model "${use.model}" cannot run: its provider, ${provider}, is not configured. Configure it and restart NimbleBrain, or ${anotherModelAdvice(use)}.`;
  }
}
