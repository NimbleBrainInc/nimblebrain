import { publicOrigin } from "./public-origin.ts";

/**
 * The single source of truth for the MCP OAuth callback URL — the
 * `redirect_uri` registered with each vendor's authorization server via DCR.
 *
 * It is this instance's own `${publicOrigin()}/v1/mcp-auth/callback`, so the
 * vendor returns the browser to the host that set the flow cookie.
 *
 * **Every code path that constructs a `WorkspaceOAuthProvider` MUST resolve
 * the callback through here** — the interactive `initiate` flow, boot-time
 * auto-start, AND token revocation. The provider's DCR drift check discards
 * `client.json` whenever the registered `redirect_uri` ≠ the provider's
 * `callbackUrl`, so a path that computes the callback differently
 * (raw `NB_API_URL`, a `http://_/` placeholder, …) makes the drift check
 * fire on our *own* inconsistency: the client gets re-registered, mints a
 * new `client_id`, and orphans the stored refresh token — after which
 * silent refresh fails and the connector falls into an interactive flow that
 * times out headlessly at boot. Resolving every path here keeps the
 * registered redirect_uri identical across paths, so the drift check only
 * fires on a genuine operator change (its intended purpose).
 */
export function mcpAuthCallbackUrl(): string {
  return `${publicOrigin()}/v1/mcp-auth/callback`;
}
