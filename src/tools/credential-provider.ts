import type { FetchLike } from "@modelcontextprotocol/server";

/**
 * The credential a provider attaches to a remote MCP transport: either static
 * headers, or a `fetch` wrapper that injects (and re-mints) a token per request.
 */
export interface TransportCredential {
  headers?: Record<string, string>;
  fetch?: FetchLike;
}

/**
 * A credential's `fetch` refused to send a request: it could not produce a
 * valid credential for it (for one that names the person a call acts for, a
 * person it cannot validly name). Nothing reached the server and the connection
 * is intact, so the request fails with this error and the connection is not
 * restarted; a restart could not change the answer.
 */
export class RefusedBeforeSendError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RefusedBeforeSendError";
  }
}

/**
 * Produces the credential for a remote MCP connection. This is the kernel's ONE
 * generic seam for non-interactive, preconfigured machine-plane auth — the thing
 * `bearer`/`header`/minted-token all are, viewed as "attach a credential."
 *
 * `config` is OPAQUE to the kernel: it comes from the source's vetted transport
 * auth config, which (for catalog connectors) originates from the operator-
 * published catalog entry — NEVER from tenant input. So the kernel never learns
 * what a provider means (issuer, audience, fleet, …); it just asks for a
 * credential for `(workspaceId, config)` and presents it.
 */
export interface TransportCredentialProvider {
  credentialFor(
    workspaceId: string | undefined,
    config: Record<string, unknown>,
  ): TransportCredential;
}

const REGISTRY = new Map<string, TransportCredentialProvider>();

/** Register a named credential provider. Called at the composition root (and by
 *  tests). Re-registration overwrites — last writer wins. */
export function registerCredentialProvider(
  name: string,
  provider: TransportCredentialProvider,
): void {
  REGISTRY.set(name, provider);
}

/**
 * Test-only. Clear the registry so a suite can assert what a *composition root*
 * registered, rather than what a sibling test file happened to leave behind —
 * the registry is process-global and `bun test` shares one process, so without
 * this a "was it registered at boot?" assertion is satisfied by any earlier
 * registration and pins nothing.
 */
export function _resetCredentialProvidersForTest(): void {
  REGISTRY.clear();
}

/** Look up a registered provider by name, or undefined if none is registered. */
export function getCredentialProvider(name: string): TransportCredentialProvider | undefined {
  return REGISTRY.get(name);
}
