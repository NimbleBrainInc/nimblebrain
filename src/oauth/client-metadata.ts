import type { OAuthClientMetadataDocumentResponse } from "../api/schemas/responses.ts";
import type { OAuthClientIdentity } from "../brand/index.ts";
import { mcpAuthCallbackUrl } from "./mcp-callback-url.ts";
import { publicOrigin } from "./public-origin.ts";

/**
 * This instance's OAuth Client ID Metadata Document: the JSON an
 * authorization server fetches when the `client_id` it is given is a URL.
 *
 * A server that advertises `client_id_metadata_document_supported` takes the
 * document's URL as the `client_id`, reads the client's name and redirect URIs
 * from it, and needs no registration call. A server that does not advertise it
 * is registered with dynamically, as before; the SDK picks per server.
 *
 * The document belongs to the instance, served from its public origin, because
 * its `redirect_uris` is this instance's callback and the URL's host is what a
 * consent screen shows the person signing in.
 */

/** Path the document is served at. A `client_id` URL must have a path. */
export const MCP_CLIENT_METADATA_PATH = "/v1/mcp-auth/client-metadata.json";

/** Set to `false` to register dynamically with every server. */
export const CLIENT_METADATA_DOCUMENT_ENV = "NB_OAUTH_CLIENT_METADATA_DOCUMENT";

/**
 * The document's URL, or `undefined` when this instance offers none: its
 * public origin is not `https` (a `client_id` URL must be), or the operator
 * turned the document off because the origin is not reachable from the
 * authorization servers its connectors use.
 *
 * **Every code path that constructs a `WorkspaceOAuthProvider` passes this**,
 * for the reason `mcpAuthCallbackUrl` gives: a path that resolves it
 * differently would judge a stored client by a different rule.
 */
export function mcpClientMetadataUrl(): string | undefined {
  if (process.env[CLIENT_METADATA_DOCUMENT_ENV]?.trim().toLowerCase() === "false") {
    return undefined;
  }
  const origin = publicOrigin();
  if (!origin.startsWith("https://")) return undefined;
  return `${origin}${MCP_CLIENT_METADATA_PATH}`;
}

/**
 * The document itself, or `undefined` when this instance offers none. A
 * public client: it holds no secret, and every flow uses PKCE.
 */
export function mcpClientMetadataDocument(
  identity: OAuthClientIdentity,
): OAuthClientMetadataDocumentResponse | undefined {
  const url = mcpClientMetadataUrl();
  if (!url) return undefined;
  return {
    client_id: url,
    client_name: identity.name,
    ...(identity.clientUri ? { client_uri: identity.clientUri } : {}),
    ...(identity.logoUri ? { logo_uri: identity.logoUri } : {}),
    redirect_uris: [mcpAuthCallbackUrl()],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}
