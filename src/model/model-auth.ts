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
  readonly code = "model_auth_failed";

  /** `provider` is the provider whose key failed. */
  constructor(provider: string, options?: ErrorOptions) {
    super(
      `The model provider has no valid API key. Set one for ${provider} and restart NimbleBrain.`,
      options,
    );
  }
}

/**
 * The run's model names a provider the installation has no key or endpoint for,
 * with the same code as `ModelAuthError`, so the chat states the fix and offers
 * no retry. `noneConfigured` when the installation configured no provider at all.
 */
export class ModelProviderNotConfiguredError extends ModelAuthError {
  constructor(provider: string, noneConfigured: boolean) {
    super(provider);
    this.message = noneConfigured
      ? "No model provider is configured. Set a provider's API key, or providers.local for a model server you run, and restart NimbleBrain."
      : `The model provider ${provider} is not configured. Set its API key, or choose a model of a configured provider, and restart NimbleBrain.`;
  }
}
