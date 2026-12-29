import { createHash, randomBytes } from "node:crypto";
import type {
  OAuthClientInformationContext,
  OAuthClientInformationFull,
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthTokens,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { type FetchLike, isHttpsUrl, UnauthorizedError } from "@modelcontextprotocol/client";
import { DEFAULT_OAUTH_CLIENT_IDENTITY, type OAuthClientIdentity } from "../brand/index.ts";
import { loopbackDial } from "../connectors/runtime/host-loopback.ts";
import { validateConnectorUrl } from "../connectors/runtime/url-validator.ts";
import type { ConnectorOwner } from "../identity/connector-owner.ts";
import { log } from "../observability/log.ts";
import { validateAdditionalAuthorizationParams } from "../util/oauth-params.ts";
import type { WorkspaceContext } from "../workspace/context.ts";
import { CredentialSealError } from "./credential-seal.ts";
import { McpOAuthRecords } from "./mcp-oauth-records.ts";
import {
  type AuthorizationResponse,
  type AuthorizeFallback,
  abandonFlow as abandonInteractiveFlow,
  DEFAULT_FLOW_TTL_MS,
  type FlowOwner,
  register as registerInteractiveFlow,
} from "./oauth-flow-registry.ts";
import {
  discoverIdentityMetadata,
  fetchUserinfo,
  IDENTITY_FETCH_TIMEOUT_MS,
  type IdentityClaims,
  type IdentityMetadata,
  identityScopesToAdd,
  namesAccount,
  parseIdTokenClaims,
} from "./oauth-identity.ts";
import {
  refreshTokenHash,
  refreshTokenRefusal,
  refreshTokenTag,
  spentRefreshTokenHash,
} from "./oauth-refresh-fetch.ts";
import { createSsrfGuardedFetch } from "./ssrf-guarded-fetch.ts";

/**
 * Thrown by `redirectToAuthorization` when the authorization server demands an
 * INTERACTIVE (browser) round-trip but this start attempt is NOT user-initiated
 * — i.e. a boot source's auto-start or one of its `HealthMonitor` liveness
 * reconnects (both reuse the boot provider with the flag unarmed). No human is
 * waiting, so registering an `oauth-flow-registry` flow would only block
 * `start()` on `awaitPendingFlow()` for the full 15-minute flow TTL and then
 * fail — the headless-reconnect crash loop this fix removes. The provider
 * instead flips the connection to `reauth_required` (via `notifyAuthLost`) and
 * throws this so `start()` fails fast. The UI's Reconnect runs `startAuth`,
 * which builds a fresh provider and arms interactive auth for that one attempt.
 */
export class BackgroundReauthRequiredError extends Error {
  constructor(public readonly serverName: string) {
    super(
      `[workspace-oauth-provider] ${serverName} needs interactive reauthorization, but no ` +
        `user-initiated flow is active — surfacing reauth_required instead of blocking a ` +
        `background start on a browser flow no one will complete.`,
    );
    this.name = "BackgroundReauthRequiredError";
  }
}

/**
 * Discriminated union identifying who "owns" an OAuth connection — the
 * thing whose tokens these are. Two top-level shapes:
 *
 *   - `{ type: "workspace", wsId }` — credentials shared by every member
 *     of the workspace. One DCR'd client identity represents
 *     "NimbleBrain on behalf of `<wsId>`". Records persist at workspace
 *     credential scope.
 *
 *   - `{ type: "user", userId }` — credentials owned by a single user,
 *     visible across every workspace they're a member of. The user's
 *     personal Granola / Gmail / etc. Records persist at user credential
 *     scope — entirely outside the workspace tree, so leaving a workspace
 *     does not orphan the credentials.
 *
 * Either way the owner maps to a `CredentialScope` and the four records
 * (client, tokens, verifier, identity) are four keys in it. See
 * {@link McpOAuthRecords}.
 */
export type OAuthOwnerContext = ConnectorOwner;

export interface WorkspaceOAuthProviderOptions {
  /**
   * The principal whose tokens these are — either a workspace (shared)
   * or a single user (personal). Drives both the credential storage
   * path and the principal id used in connection state tracking.
   */
  owner: OAuthOwnerContext;
  /**
   * Human-readable label for the owner, used verbatim in the OAuth
   * `client_name` the vendor renders on its consent screen ("<brand name>
   * (<ownerDisplayName>) would like access…"). When omitted, the provider
   * falls back to the raw owner id (`owner.wsId` / `user:<userId>`), which
   * is an opaque token the end user can't read and a tenant identifier we'd
   * rather not hand a third party. Callers resolve this from the
   * workspace's `name` (see `resolveWorkspaceDisplayName`); it's purely
   * cosmetic — the vendor mints a distinct `client_id` per registration
   * regardless — so a missing name degrades gracefully to the id.
   */
  ownerDisplayName?: string;
  /**
   * The platform's name, homepage and logo, sent in dynamic client
   * registration as `client_name` / `client_uri` / `logo_uri` so a vendor
   * that honors RFC 7591 shows them on its consent screen. Callers pass the
   * deployment's brand (`oauthClientIdentity()`); omitted, it is NimbleBrain's.
   * A vendor keeps what it was sent at first registration, so a change reaches
   * an existing connection only when it registers again.
   */
  clientIdentity?: OAuthClientIdentity;
  serverName: string;
  /**
   * Workspace-bound context, optional. It does not decide where anything
   * lands — the credential store resolves the owner's scope itself — but when
   * present the provider asserts `workspaceContext.workspaceId ===
   * owner.wsId`, so a caller cannot pair a context bound to ws_A with
   * `owner: {type: "workspace", wsId: ws_B}`.
   *
   * When `workspaceContext` is provided AND `owner.type !== "workspace"`,
   * construction throws — a user-scope owner's records live outside any
   * workspace, so pairing them with a workspace context is a category error.
   */
  workspaceContext?: WorkspaceContext;
  /** Absolute callback URL — must match the /v1/mcp-auth/callback route. */
  callbackUrl: string;
  /**
   * Whether loopback / RFC1918 / cloud-metadata hosts are acceptable targets
   * for the authorize chain. Mirrors the platform-level `allowInsecureRemotes`
   * flag; when `false` (production default), every hop of the authorize
   * redirect chain is passed through `validateConnectorUrl` to block SSRF
   * against internal infrastructure (AWS IMDS, RFC1918 admin panels,
   * NimbleBrain's own loopback ports).
   */
  allowInsecureRemotes?: boolean;
  /**
   * Fired once the provider has determined the OAuth flow requires a real
   * browser (the headless redirect probe didn't land on our callback).
   *
   * The provider invokes this callback synchronously *before* throwing
   * `UnauthorizedError`, with the authorization URL the caller's browser
   * should be sent to. The receiver typically:
   *
   *   1. Transitions its Connection to `pending_auth`
   *   2. Stores the URL so `/v1/workspaces/:wsId/mcp-auth/initiate` can find it
   *   3. Emits a `connection.state_changed` SSE event for the UI banner
   *
   * The flow is also already registered with `oauth-flow-registry` by the
   * time this callback fires, so a `state` value is bound to the
   * `(wsId, serverName)` pair and ready to be resolved by the callback
   * route.
   *
   * Errors thrown from this callback are swallowed (the provider must
   * still throw `UnauthorizedError` to escape the SDK auth flow). Keep
   * the implementation cheap and defensive.
   */
  onInteractiveAuthRequired?: (authorizationUrl: string) => void;
  /**
   * Fired when an already-established connection loses its authorization
   * mid-session — i.e. a tool call fails with `UnauthorizedError` because the
   * persisted refresh token was rejected (expired / revoked / conditional-access
   * pulled). The owner (`(wsId, serverName)`) is implicit in this provider, so
   * the callback carries no args; the wiring records the documented
   * `running → reauth_required` transition (see `connection.ts`) so the UI shows
   * "Reconnect" instead of silently failing every call. Distinct from
   * `onInteractiveAuthRequired` (an active flow → `pending_auth`); this is the
   * passive "your live connection just went stale" signal. Invoked via
   * `notifyAuthLost()`, which de-dupes so repeated failing calls flip state once.
   */
  onAuthLost?: () => void;
  /**
   * Pre-registered OAuth client (Track A). When present, the provider
   * skips DCR — `clientInformation()` returns this static client and
   * `saveClientInformation()` is a no-op. The client_secret is supplied
   * separately via the `clientSecret` field below; the catalog entry
   * referenced this via `oauthClient.clientSecret = { ref: "credential",
   * key: ... }`, and the route handler resolves it before constructing
   * the provider.
   */
  staticClient?: {
    clientId: string;
    clientSecret?: string;
    tokenEndpointAuthMethod?: "none" | "client_secret_post" | "client_secret_basic";
  };
  /**
   * URL of this instance's Client ID Metadata Document, from
   * `mcpClientMetadataUrl()`. With it set, a server that advertises
   * `client_id_metadata_document_supported` gets this URL as the `client_id`
   * and no registration call; every other server is registered with
   * dynamically. Omit when the instance serves no document. Ignored with a
   * `staticClient`.
   */
  clientMetadataUrl?: string;
  /**
   * OAuth scopes this connection requests. Set as the authorize URL's
   * `scope` in `redirectToAuthorization`, replacing whatever the SDK
   * resolved, and mirrored into `clientMetadata.scope`. Omit to request
   * what the server's challenge or metadata names.
   */
  scopes?: string[];
  /**
   * Extra query params appended to the authorize URL inside
   * `redirectToAuthorization`. Reserved keys (`client_id`, `redirect_uri`,
   * `response_type`, `state`, `code_challenge`, `code_challenge_method`,
   * `scope`) are validated out at config-load time.
   */
  additionalAuthorizationParams?: Record<string, string>;
  /**
   * AbortSignal threaded into every outbound `fetch()` the provider
   * makes — the redirect-probe loop in `redirectToAuthorization` and
   * the revocation requests in `revokeAndDeleteTokens`. Lifecycle
   * aborts this when a `startAuth` attempt fails or Disconnect's 15s
   * revocation deadline expires, so an unresponsive auth server's TCP
   * read doesn't outlive the user's intent.
   *
   * Optional — flows started outside the lifecycle path (CLI utilities,
   * tests) may not have a signal. fetches without one keep their
   * default behavior (no cancellation).
   */
  abortSignal?: AbortSignal;
  /**
   * Opt in to the server-side authorize-redirect probe — a HEADLESS-only
   * optimization. When true, `redirectToAuthorization` fetches the
   * authorize URL server-side and follows the redirect chain to extract a
   * code without a browser (Reboot's `Anonymous` dev provider 302s
   * straight to our callback with `?code=…`).
   *
   * Default false, and it MUST stay false for normal interactive
   * providers. Probing a real OAuth server (Granola, Claude.ai, etc.)
   * issues a genuine server-side `/authorize` request that spins up a live
   * authorization session bound to our PKCE `code_challenge` BEFORE the
   * user acts — which the vendor then treats as a competing/abandoned
   * attempt and rejects the user's real code at exchange (`invalid_code`)
   * or strands the flow. A standard client never touches `/authorize`
   * server-side; it just hands the URL to the browser. So: probe only when
   * the connector is known-headless.
   */
  headlessAuthProbe?: boolean;
}

/**
 * Normalize a callback URL to a `{origin, pathname}` canonical form so the
 * self-match check tolerates trivial differences a strict `===` would miss:
 * trailing slash on pathname, explicit default port vs implicit, hostname
 * case. The pathname is stripped of trailing `/` and compared case-sensitively
 * (paths are case-sensitive); the origin is lowercased.
 */
function canonicalEndpoint(u: URL): string {
  const origin = u.origin.toLowerCase();
  const path = u.pathname.replace(/\/+$/, "") || "/";
  return `${origin}${path}`;
}

/**
 * Make configured scopes the grant an authorize URL asks for. The SDK resolves
 * `scope` from the 401 challenge first, then the server's advertised
 * `scopes_supported`, and reaches `clientMetadata.scope` only when both are
 * absent — so a server advertising every scope it has would otherwise be asked
 * for all of them, whatever the catalog pinned.
 *
 * The SDK also pairs `offline_access` with `prompt=consent` (OIDC Core §11),
 * keyed to its own resolved scope. The pairing is kept for the configured set,
 * joining any `prompt` already present rather than replacing it — except
 * `none`, which admits no other value (OIDC Core §3.1.2.1). With no scopes
 * configured the SDK's scope stands, and `redirectToAuthorization` adds only
 * the OIDC identity scopes (`addIdentityScopes`).
 */
export function applyConfiguredScopes(url: URL, scopes: string[] | undefined): void {
  if (!scopes || scopes.length === 0) return;
  url.searchParams.set("scope", scopes.join(" "));
  const prompt = url.searchParams.get("prompt")?.split(" ") ?? [];
  const joinable = !prompt.includes("consent") && !prompt.includes("none");
  if (scopes.includes("offline_access") && joinable) {
    url.searchParams.set("prompt", [...prompt, "consent"].join(" "));
  }
}

/** The values of an authorize URL's `prompt` (OIDC Core §3.1.2.1: space-delimited). */
function promptValues(url: URL): string[] {
  return url.searchParams.get("prompt")?.split(" ").filter(Boolean) ?? [];
}

/** Take `value` out of an authorize URL's `prompt`, and drop the parameter when nothing is left. */
function removePromptValue(url: URL, value: string): void {
  const rest = promptValues(url).filter((v) => v !== value);
  if (rest.length > 0) url.searchParams.set("prompt", rest.join(" "));
  else url.searchParams.delete("prompt");
}

/**
 * Discover the OAuth authorization-server origins for a resource (the MCP
 * connector URL). Tries RFC 9728 (Protected Resource Metadata) first to
 * support vendors where the AS lives at a different origin than the
 * resource (Google, Microsoft); falls back to the connector origin itself
 * for co-located deployments (Granola, Notion, HubSpot).
 *
 * Returns the list of AS origins to probe for token-revocation metadata.
 * Order: RFC 9728-listed origins first (most specific signal), connector
 * origin appended last as the universal fallback. Duplicates removed
 * preserving order.
 *
 * Best-effort — network errors at the protected-resource layer return
 * just the connector-origin fallback. `fetchImpl` is the caller's
 * SSRF-guarded fetch, which validates the URL and every redirect hop.
 */
async function discoverAuthorizationServerOrigins(
  fetchImpl: FetchLike,
  connectorOrigin: string,
): Promise<string[]> {
  const origins = new Set<string>();
  // 1. RFC 9728 — Protected Resource Metadata.
  try {
    const prMetadataUrl = `${connectorOrigin}/.well-known/oauth-protected-resource`;
    const res = await fetchImpl(prMetadataUrl);
    if (res.ok) {
      const body = (await res.json()) as { authorization_servers?: unknown };
      if (Array.isArray(body.authorization_servers)) {
        for (const entry of body.authorization_servers) {
          if (typeof entry !== "string") continue;
          try {
            origins.add(new URL(entry).origin);
          } catch {
            // ignore malformed entries
          }
        }
      }
    }
  } catch {
    // RFC 9728 not advertised — fall through to the connector-origin
    // probe below. This is the common case for vendors where the AS
    // lives at the same origin as the MCP server.
  }
  // 2. Connector origin always appended as the last fallback (covers
  //    Granola/Notion/HubSpot pattern). Set deduplicates.
  origins.add(connectorOrigin);
  return [...origins];
}

/**
 * POST to an RFC 7009 revocation endpoint. Returns `true` for any 2xx
 * response (or 4xx with `invalid_token` per RFC 7009 § 2.2 — the token
 * is "considered already invalid" which counts as success for our
 * purposes). Throws on network errors so the caller can decide whether
 * to log + continue or surface.
 *
 * Encoded as `application/x-www-form-urlencoded` per RFC 7009 § 2.1.
 * client_id is always sent; client_secret only when the client info
 * declares secret-based auth (DCR clients with `token_endpoint_auth_method:
 * "none"` skip the secret).
 */
async function postRevoke(
  fetchImpl: FetchLike,
  endpoint: string,
  token: string,
  tokenTypeHint: "access_token" | "refresh_token",
  clientInfo: OAuthClientInformationMixed,
): Promise<boolean> {
  const params = new URLSearchParams();
  params.set("token", token);
  params.set("token_type_hint", tokenTypeHint);
  params.set("client_id", clientInfo.client_id);
  // Attach client_secret if the registration carries one. Public PKCE-
  // only clients (DCR with `token_endpoint_auth_method: "none"`) won't
  // have a secret — `client_secret in clientInfo` is the discriminator.
  if ("client_secret" in clientInfo && typeof clientInfo.client_secret === "string") {
    params.set("client_secret", clientInfo.client_secret);
  }

  const res = await fetchImpl(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
    // Don't follow redirects on a request that carries the refresh token +
    // client_secret: `validateConnectorUrl` vetted `endpoint`, but a 307/308
    // would re-POST the credential body to an unvetted `Location` (a
    // cross-origin/internal target). `manual` keeps the credential on the
    // validated origin — the redirect is surfaced as a non-2xx (RFC 7009
    // servers respond directly, so a 3xx is non-conformant) and falls through
    // to the failed-revoke return below, never chased.
    redirect: "manual",
  });

  if (res.ok) return true;
  // RFC 7009 § 2.2: "If the server is unable to locate the token using
  // the given hint, it MUST extend its search across all of its supported
  // token types." Some servers respond 400 invalid_token if the token's
  // already invalid — treat as success for revocation purposes.
  if (res.status === 400) {
    try {
      const body = (await res.json()) as { error?: string };
      if (body.error === "invalid_token") return true;
    } catch {
      // body wasn't JSON — fall through
    }
  }
  return false;
}

/**
 * Validate a member id before it composes into a filesystem path. Same
 * shape as the credential-store key validator (alphanumerics + `._-`,
 * length-bounded, no `..` / `.`). Reuses the same allowed-character set
 * the platform's credential store uses so member ids and credential keys
 * have a single safe-name story.
 */
const OWNER_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
function assertSafeOwnerId(ownerId: string): void {
  if (
    typeof ownerId !== "string" ||
    ownerId.length === 0 ||
    ownerId.length > 128 ||
    !OWNER_ID_RE.test(ownerId) ||
    ownerId === "." ||
    ownerId === ".."
  ) {
    throw new Error(
      `[workspace-oauth-provider] invalid owner id: "${ownerId}". ` +
        "Must be 1-128 chars matching /^[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]$/.",
    );
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: Error) => void;
}

/** The redirect URIs a stored client was registered with, when it carries any. */
function registeredRedirectUris(info: OAuthClientInformationMixed): string[] | undefined {
  const uris = "redirect_uris" in info ? info.redirect_uris : undefined;
  return Array.isArray(uris) ? uris : undefined;
}

/**
 * Whether a stored client is a Client ID Metadata Document client: its
 * `client_id` is the document's `https` URL and it carries no redirect URIs of
 * its own, the shape the SDK saves when a server takes a URL as the
 * `client_id`. A registered client always carries the URIs it registered.
 */
function isMetadataDocumentClient(info: OAuthClientInformationMixed): boolean {
  const uris = registeredRedirectUris(info);
  return (uris === undefined || uris.length === 0) && isHttpsUrl(info.client_id);
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * `tokens` bound to `issuer` when they carry no `issuer` stamp of their own
 * (SEP-2352; tokens saved before the SDK stamped them). The SDK binds an
 * unstamped credential by saving its own copy back with the stamp, and that
 * copy is a read from before any rotation a sibling landed since: saved, it
 * would write a spent refresh token over the newer stored one. Stamping on
 * read binds the credential the same way with no write. The stored record
 * takes its stamp at the next refresh, whose result the SDK stamps.
 */
function withIssuerStamp(
  tokens: OAuthTokens | undefined,
  issuer: string | undefined,
): StoredOAuthTokens | undefined {
  if (!tokens || issuer === undefined) return tokens;
  const stamped: StoredOAuthTokens = tokens;
  return typeof stamped.issuer === "string" ? stamped : { ...stamped, issuer };
}

/** How many recently served refresh tokens a provider remembers (see `servedRefreshTokens`). */
const SERVED_REFRESH_TOKENS_KEPT = 8;

/**
 * OAuthClientProvider scoped to an `(owner, serverName)` pair. It owns the
 * OAuth state machine; {@link McpOAuthRecords} owns where the records it
 * persists live — the credential store, at the owner's scope, under the keys
 * `mcpOAuthKey` builds:
 *
 *   mcp-oauth.<serverName>.client     — DCR result (OAuthClientInformationFull),
 *                                       carrying a `client_secret` for a
 *                                       confidential client; or `{client_id,
 *                                       issuer}` naming this instance's
 *                                       client metadata document
 *   mcp-oauth.<serverName>.tokens     — OAuthTokens (access + refresh)
 *   mcp-oauth.<serverName>.verifier   — PKCE verifier. Overwritten by
 *                                       `saveCodeVerifier` on the next flow;
 *                                       explicitly removed only when
 *                                       `invalidateCredentials("verifier" |
 *                                       "all")` is called
 *   mcp-oauth.<serverName>.identity   — OIDC claims (id_token or userinfo)
 *   mcp-oauth.<serverName>.auth_lost  — flag: the credential was rejected and
 *                                       nobody has reconnected since. Set by
 *                                       `notifyAuthLost`, cleared by
 *                                       `saveTokens` and by disconnect
 *
 * A token is a secret of the same class as a client secret, so it lives behind
 * the same door: atomic writes, mode, and audit are the store's, not this
 * class's, and an encrypted backend reaches these records by changing nothing
 * here.
 *
 * For Reboot's `Anonymous` dev OAuth (rbt dev): the authorization URL
 * returned by the server is ALREADY our own callback URL with
 * `?code=anonymous&state=...` embedded (see
 * `reboot/aio/auth/oauth_providers.py:278-281`). We detect the self-target
 * in `redirectToAuthorization` and resolve the pending flow in-process —
 * no HTTP round-trip, no browser. For every other interactive flow, the
 * provider registers the flow, reports the authorization URL through
 * `onInteractiveAuthRequired`, and throws the SDK's `UnauthorizedError`, which
 * `McpSource.start()` catches and retries via `awaitPendingFlow`.
 */
export class WorkspaceOAuthProvider implements OAuthClientProvider {
  private readonly owner: OAuthOwnerContext;
  private readonly ownerDisplayName?: string;
  private readonly clientIdentity: OAuthClientIdentity;
  private readonly serverName: string;
  /**
   * This connection's four records, at the owner's credential scope. Each
   * owner manages its own DCR registration: for workspace scope that is one
   * shared client per workspace, for user scope one per user.
   */
  private readonly records: McpOAuthRecords;
  private readonly callbackUrl: string;
  /** Canonical form of `callbackUrl` for self-match comparison. */
  private readonly canonicalCallback: string;
  private readonly allowInsecureRemotes: boolean;
  private readonly onInteractiveAuthRequired?: (authorizationUrl: string) => void;
  private readonly onAuthLost?: () => void;
  /** De-dupe guard: a flurry of in-flight tool calls can each throw
   *  UnauthorizedError; the connection should flip to reauth_required once. */
  private authLostNotified = false;
  /**
   * Whether the persisted `auth_lost` flag may be set: `undefined` until this
   * provider has written or cleared it (a previous process may have left it),
   * then known. Lets `saveTokens` skip the store delete on every refresh.
   */
  private authLostFlagged: boolean | undefined;
  /** The in-flight write of the `auth_lost` flag, so a caller that must not
   *  return before it lands (the boot-start guard) can await it. */
  private authLostWrite: Promise<void> = Promise.resolve();
  /**
   * True while `exchangeAuthorizationCode` runs, so `saveTokens` can tell a
   * fresh sign-in from a refresh — the SDK calls it for both with no grant
   * signal.
   */
  private exchangingCode = false;
  /**
   * The server refused the identity scopes this flow first asked for, and the
   * flow went on without them, so its sign-in names no account.
   */
  private identityScopesRefused = false;
  /**
   * The authorization server the SDK is talking to, from the `issuer` it
   * passes to `clientInformation` on every `auth()`, ahead of both the
   * authorize redirect and the code exchange.
   */
  private issuer?: string;
  /**
   * The identity fields of that server's metadata, fetched once per issuer on
   * first need: adding the OIDC scopes to an authorize request, or finding the
   * userinfo endpoint at a code exchange. Never on a refresh. Resolves to
   * undefined on any failure.
   */
  private identityMetadataCache?: {
    issuer: string;
    metadata: Promise<IdentityMetadata | undefined>;
  };
  /**
   * Whether this provider may drive an INTERACTIVE (browser) OAuth flow on the
   * current start attempt — a per-attempt signal, not construction-time.
   *
   * Two provider lifecycles exist, and the flag's default (false) is the safe
   * one for both:
   *   - A BOOT source reuses one provider instance across its initial
   *     auto-start AND every later `HealthMonitor` liveness reconnect. All of
   *     those are background — the flag is never armed — so an interactive
   *     requirement flips to `reauth_required` and fails fast instead of
   *     blocking on a browser flow no one will complete.
   *   - A USER-INITIATED `startAuth` builds a FRESH provider+source (teardown +
   *     rebuild) and arms the flag (via {@link setInteractiveAuthAllowed}) for
   *     that one start only, disarming when it settles.
   *
   * So the only path that ever drives interactive auth is an explicit user
   * reconnect; see {@link BackgroundReauthRequiredError}.
   */
  private interactiveAuthAllowed = false;
  private readonly staticClient?: WorkspaceOAuthProviderOptions["staticClient"];
  private readonly metadataDocumentUrl?: string;
  private readonly scopes?: string[];
  private readonly additionalAuthorizationParams?: Record<string, string>;
  private readonly abortSignal?: AbortSignal;
  private readonly headlessAuthProbe: boolean;
  /** Cached DCR result + tokens to avoid redundant store reads within a flow. */
  private cachedClientInfo: OAuthClientInformationMixed | null = null;
  private cachedTokens: OAuthTokens | null = null;
  /**
   * Counts every change to `cachedTokens` (a save caching its tokens, an
   * invalidation or a dropped result clearing them). A store read fills the
   * cache only when no change landed while it ran, so a read that began before
   * a save never overwrites the newer tokens that save cached.
   */
  private cachedTokensGeneration = 0;
  /**
   * The tail of this provider's token saves. Saves run one at a time, so a
   * save's stale check never reads the store before a sibling's write lands:
   * a sibling sets `cachedTokens` before its write, and a caller that refreshed
   * from that cache would otherwise see the older stored token, drop the newer
   * result as stale, and let the sibling's older write win.
   */
  private savingTokens: Promise<void> = Promise.resolve();
  /**
   * The refresh tokens recent `tokens()` calls handed the SDK, most recent last.
   * An `invalid_grant` the SDK answers by invalidating was for one of these; the
   * refresh fetch records which (`refreshTokenRefusal`).
   */
  private readonly servedRefreshTokens = new Set<string>();
  /**
   * In-flight DCR coalesce. Set in `clientInformation()` just before it
   * returns `undefined` (which tells the SDK to do DCR). Resolved by the
   * first `saveClientInformation()` call. Concurrent `clientInformation()`
   * callers await this instead of independently returning undefined and
   * causing the SDK to do parallel DCRs whose results overwrite each
   * other's client record. Without coalescing here, the URL we capture in
   * `redirectToAuthorization` can carry one DCR's `client_id` while
   * the stored record holds another's — vendor issues the code for
   * the URL's client, we exchange with the stored client, vendor returns
   * `invalid_code`. DCR runs BEFORE `state()` in the SDK's auth() flow,
   * so the `pendingFlow`-keyed coalesce (state/verifier/url) can't cover
   * it — DCR needs its own coalesce slot. Cleared after first save.
   */
  private dcrInFlight: Deferred<OAuthClientInformationMixed | undefined> | null = null;
  /**
   * The in-flight OAuth flow. Set by `state()` to a provider-local deferred
   * (used by headless flows that resolve in `redirectToAuthorization`). On
   * the interactive branch, `.promise` is REPLACED with the
   * `oauth-flow-registry` promise — that one resolves when the HTTP
   * callback route receives the code from the user's browser.
   * `awaitPendingFlow()` reads `.promise` so it works for both branches
   * uniformly.
   *
   * **Why the extra `verifier` / `urlCaptured` fields**: the MCP SDK's
   * HTTP transport opens a connection with multiple parallel requests
   * (POST initialize, POST initialized notification, GET for SSE stream).
   * When OAuth is required, EACH request 401s and EACH 401 independently
   * triggers `auth()` on this provider, so `state()` / `saveCodeVerifier`
   * / `redirectToAuthorization` run 2–3× concurrently for one logical
   * connect. Without coalescing, each run generates fresh PKCE,
   * overwrites the verifier record, and captures a new auth URL — the user
   * opens the FIRST URL, vendor binds the code to challenge #1, exchange
   * uses verifier #N from the store, vendor returns `invalid_code`. These
   * fields let the first concurrent call claim the flow and subsequent
   * calls observe the claim and no-op, so all callers share one PKCE
   * pair and one auth URL. The check-then-claim is synchronous (no
   * `await` between read and assignment), so JS single-threading makes
   * it atomic — no lock primitives needed.
   */
  private pendingFlow: {
    promise: Promise<AuthorizationResponse>;
    deferred?: Deferred<AuthorizationResponse>;
    /** First saveCodeVerifier wins; subsequent concurrent calls no-op. */
    verifier?: string;
    /** First redirectToAuthorization wins; subsequent calls throw without re-capturing. */
    urlCaptured?: boolean;
    /** The state the interactive branch registered with `oauth-flow-registry`. */
    registeredState?: string;
  } | null = null;
  /**
   * The latest state value generated by `state()`. Captured so the
   * interactive branch of `redirectToAuthorization` can register the
   * correct flow with `oauth-flow-registry` even if the SDK adds extra
   * state munging between `state()` and the URL build.
   */
  private currentState: string | null = null;

  constructor(opts: WorkspaceOAuthProviderOptions) {
    this.owner = opts.owner;
    this.ownerDisplayName = opts.ownerDisplayName;
    this.clientIdentity = opts.clientIdentity ?? DEFAULT_OAUTH_CLIENT_IDENTITY;
    this.serverName = opts.serverName;
    this.callbackUrl = opts.callbackUrl;
    this.canonicalCallback = canonicalEndpoint(new URL(opts.callbackUrl));
    this.allowInsecureRemotes = opts.allowInsecureRemotes === true;
    this.onInteractiveAuthRequired = opts.onInteractiveAuthRequired;
    this.onAuthLost = opts.onAuthLost;
    this.staticClient = opts.staticClient;
    this.metadataDocumentUrl = opts.clientMetadataUrl;
    this.scopes = opts.scopes;
    // Validate at construction so a bad config fails fast — same boundary
    // discipline as `assertSafeOwnerId`.
    validateAdditionalAuthorizationParams(opts.additionalAuthorizationParams);
    this.additionalAuthorizationParams = opts.additionalAuthorizationParams;
    this.abortSignal = opts.abortSignal;
    this.headlessAuthProbe = opts.headlessAuthProbe === true;

    // Owner id and server name both compose into a credential-store key.
    // Callers pre-validate (`validateServerName` /
    // `slugifyServerName`), but these are the security-critical components —
    // verify in depth, at the boundary.
    assertSafeOwnerId(opts.serverName);
    assertSafeOwnerId(opts.owner.type === "workspace" ? opts.owner.wsId : opts.owner.userId);
    // A `workspaceContext` does not decide where anything lands — the store
    // resolves the owner's scope on its own — but pairing one with a
    // user-scoped owner is still a category error worth refusing, and a
    // context bound to ws_A alongside `owner: {wsId: ws_B}` is a caller bug
    // whichever of the two would have won.
    if (opts.workspaceContext) {
      if (opts.owner.type !== "workspace") {
        throw new Error(
          "[workspace-oauth-provider] workspaceContext is only valid with workspace-typed owners; " +
            "user-scoped tokens live outside any workspace.",
        );
      }
      if (opts.workspaceContext.workspaceId !== opts.owner.wsId) {
        throw new Error(
          `[workspace-oauth-provider] owner/context mismatch: ` +
            `owner.wsId="${opts.owner.wsId}" but workspaceContext.workspaceId="${opts.workspaceContext.workspaceId}".`,
        );
      }
    }
    this.records = new McpOAuthRecords({
      owner: opts.owner,
      serverName: opts.serverName,
    });
  }

  // ── OAuthClientProvider interface ─────────────────────────────────

  /**
   * Arm/disarm interactive (browser) OAuth for the NEXT start attempt. Called
   * by the lifecycle: armed for a user-initiated `startAuth`, disarmed once that
   * start settles. See {@link interactiveAuthAllowed}.
   */
  setInteractiveAuthAllowed(allowed: boolean): void {
    this.interactiveAuthAllowed = allowed;
  }

  get redirectUrl(): string {
    // A registered DCR client is bound to the redirect_uri it was registered
    // with — the AS rejects any other value at /authorize. Honor the stored
    // registration (durable identity) and fall back to the freshly-computed
    // callback only when there is no stored client yet (a fresh DCR registers
    // the current host). Refresh-token grants don't send a redirect_uri at all,
    // so this only matters on the interactive authorization_code path — where,
    // for the cases that actually reach it, the stored value equals callbackUrl
    // (a host-drifted client is re-registered for the current host before its
    // interactive flow runs; see `clientInformation`).
    const stored = this.cachedClientInfo
      ? registeredRedirectUris(this.cachedClientInfo)
      : undefined;
    return stored?.[0] ?? this.callbackUrl;
  }

  /**
   * How this client authenticates at the token endpoint: the static client's
   * configured method, else `client_secret_post` when it has a secret, else
   * `none` (public PKCE client, and every DCR registration). One source for
   * both `clientMetadata` and the static `clientInformation()`.
   */
  private get tokenEndpointAuthMethod(): "none" | "client_secret_post" | "client_secret_basic" {
    return (
      this.staticClient?.tokenEndpointAuthMethod ??
      (this.staticClient?.clientSecret ? "client_secret_post" : "none")
    );
  }

  /**
   * The SDK reads this when it holds no client for the server: it uses the URL
   * as the `client_id` when the server's metadata advertises
   * `client_id_metadata_document_supported`, and registers dynamically
   * otherwise. A pre-registered client is never replaced by either.
   */
  get clientMetadataUrl(): string | undefined {
    return this.staticClient ? undefined : this.metadataDocumentUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    const ownerLabel =
      this.ownerDisplayName ??
      (this.owner.type === "workspace" ? this.owner.wsId : `user:${this.owner.userId}`);
    const meta: OAuthClientMetadata = {
      client_name: `${this.clientIdentity.name} (${ownerLabel})`,
      ...(this.clientIdentity.clientUri ? { client_uri: this.clientIdentity.clientUri } : {}),
      ...(this.clientIdentity.logoUri ? { logo_uri: this.clientIdentity.logoUri } : {}),
      redirect_uris: [this.callbackUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: this.tokenEndpointAuthMethod,
    };
    // Track A: requested OAuth scopes flow into the SDK's authorize URL
    // build via the standard `scope` field on clientMetadata. Joined with
    // a single space per RFC 6749 § 3.3.
    if (this.scopes && this.scopes.length > 0) {
      meta.scope = this.scopes.join(" ");
    }
    return meta;
  }

  state(): string {
    // Coalesce concurrent SDK `auth()` invocations. If a flow is already
    // in progress on this provider (typical: the SDK transport's parallel
    // initialize / initialized / SSE-GET each 401 and each calls auth()),
    // return the SAME state so all callers join one flow instead of
    // generating their own and racing each other's verifier / URL. See
    // `pendingFlow` field comment for the full rationale. Sync — no
    // await between the check and the early return.
    if (this.pendingFlow && this.currentState) {
      return this.currentState;
    }
    const s = randomBytes(32).toString("base64url");
    // Create the deferred early so `awaitPendingFlow()` is safe to call any
    // time after `state()` runs. The headless branch resolves this in
    // `redirectToAuthorization`. The interactive branch replaces the
    // promise with the flow-registry's promise so the HTTP callback route
    // is the resolver.
    const d = deferred<AuthorizationResponse>();
    this.pendingFlow = { promise: d.promise, deferred: d };
    this.currentState = s;
    this.identityScopesRefused = false;
    return s;
  }

  /**
   * The owner this provider represents. Workspace-scoped: returns the
   * workspace id. User-scoped: returns the user id. Read by the
   * disconnect route + connections snapshot to key per-principal records.
   */
  getOwner(): OAuthOwnerContext {
    return this.owner;
  }

  async clientInformation(
    ctx?: OAuthClientInformationContext,
  ): Promise<OAuthClientInformationMixed | undefined> {
    if (ctx?.issuer) this.issuer = ctx.issuer;
    // Track A: pre-registered (static) client takes precedence over
    // any persisted DCR registration. Returning the static info each
    // call (rather than caching it) is fine — the values come from
    // construction-time options, not the store.
    if (this.staticClient) {
      const info: OAuthClientInformationFull = {
        client_id: this.staticClient.clientId,
        redirect_uris: [this.callbackUrl],
        ...(this.staticClient.clientSecret
          ? { client_secret: this.staticClient.clientSecret }
          : {}),
        // The SDK picks token-request client auth from the client information
        // alone (`selectClientAuthMethod`), never from `clientMetadata`. Without
        // the method here, a client with a secret gets `client_secret_basic`
        // whenever the server advertises it, which some servers accept on the
        // code exchange and reject on the refresh grant.
        token_endpoint_auth_method: this.tokenEndpointAuthMethod,
      };
      return info;
    }
    // Candidate registration: prefer the in-memory cache, else read the store. The
    // SAME decision applies to both — a cached client can itself be a
    // previously-honored DRIFTED client (set on the silent/background path
    // below), so the cached path must run the drift/interactive decision too,
    // not blindly return it. (DCR client info is workspace-shared regardless of
    // scope: every member authenticates as the same NimbleBrain OAuth client.)
    const data =
      this.cachedClientInfo ??
      (await this.records.read<OAuthClientInformationMixed>("client", {
        caller: "oauth:client",
        purpose: `client authentication for ${this.serverName}`,
      }));
    if (data) {
      const resolved = await this.resolveStoredClient(data);
      if (resolved) return resolved;
    }
    // No usable client info stored → SDK will DCR. Coalesce concurrent
    // callers so only ONE DCR happens; second caller awaits the first's
    // result instead of triggering its own parallel DCR (which would
    // overwrite the first's client record and decouple URL-captured
    // client_id from the stored client_id — root cause of `invalid_code`
    // on the exchange).
    if (this.dcrInFlight) return this.dcrInFlight.promise;
    // Abort guard: if the lifecycle has already aborted (e.g. 15s startAuth
    // timeout fired before we got here), don't claim the slot — return
    // undefined so the SDK's auth() chain fails cleanly rather than seeding
    // a deferred no one will resolve.
    if (this.abortSignal?.aborted) return undefined;
    const d = deferred<OAuthClientInformationMixed | undefined>();
    this.dcrInFlight = d;
    // Liveness: tie the deferred to the lifecycle's abortSignal so an
    // abort (timeout, explicit cancel, lifecycle teardown after a failed
    // source.start) unblocks any concurrent `clientInformation()` callers
    // awaiting this DCR. Without this, a first-caller DCR that throws
    // (vendor 4xx, network drop, abort) never calls `saveClientInformation`,
    // and the second concurrent SDK auth() chain on the same provider
    // awaits `dcrInFlight.promise` forever — orphaned promise + reference
    // leak even though the lifecycle's user-facing state has transitioned
    // to dead. Awaiters get `undefined`, which routes them through the
    // SDK's natural failure path (they'll error too, because the broader
    // auth() they're inside is already aborting).
    //
    // CAS on `this.dcrInFlight === d` so a concurrent
    // saveClientInformation that already nulled the slot (success path)
    // can't be undone by a late-firing abort. `{ once: true }` is
    // belt-and-suspenders for the success-then-abort ordering.
    this.abortSignal?.addEventListener(
      "abort",
      () => {
        if (this.dcrInFlight === d) {
          d.resolve(undefined);
          this.dcrInFlight = null;
        }
      },
      { once: true },
    );
    // Detach a no-op .catch so a dangling unresolved promise (caller
    // never calls saveClientInformation AND no abortSignal) doesn't
    // surface as an unhandled rejection. Cleared on first save.
    d.promise.catch(() => {});
    return undefined;
  }

  /**
   * Decide the fate of a stored DCR client record: return it to honor the
   * registration, or `null` to discard it so the SDK re-registers (DCR).
   * Performs the discard side effects (cache clear + delete) inline.
   */
  private async resolveStoredClient(
    data: OAuthClientInformationMixed,
  ): Promise<OAuthClientInformationMixed | null> {
    if (isMetadataDocumentClient(data)) return this.resolveMetadataDocumentClient(data);
    if (!this.hasUsableRedirectUris(data)) {
      // Structurally corrupt (missing / empty / non-array redirect_uris):
      // unusable at /authorize. Drop it so the SDK re-registers.
      log.warn(
        `[oauth] ${this.serverName} stored client has no usable redirect_uris — discarding so the next flow re-registers`,
      );
      this.cachedClientInfo = null;
      await this.records.delete("client");
      return null;
    }
    if (this.redirectUriMatchesCurrent(data) || !this.interactiveAuthAllowed) {
      // The registration matches the current host, OR this is a background /
      // silent context (refresh, boot, liveness reconnect). Honor the stored
      // registration — it's immutable identity, and refresh reuses the
      // `client_id` without a redirect_uri, so a host that has since drifted
      // is irrelevant to keeping the connection alive.
      if (!this.redirectUriMatchesCurrent(data)) {
        log.debug(
          "mcp",
          `[oauth] ${this.serverName} honoring registered redirect_uri ${
            registeredRedirectUris(data)?.[0]
          } (current callback ${this.callbackUrl}) — registration is immutable; refresh reuses client_id`,
        );
      }
      this.cachedClientInfo = data;
      return data;
    }
    // Drift on a USER-INITIATED interactive flow: a human is reconnecting
    // and the canonical host changed since this client was registered.
    // Re-register against the current host so the next /authorize's
    // redirect_uri matches the NEW registration AND the session cookie (set
    // on the current host) travels back on the callback leg. The deliberate,
    // consented re-registration the architecture calls for — not the silent
    // discard-on-every-read that caused the crash loop.
    log.warn(
      `[oauth] ${this.serverName} redirect_uri drift on user-initiated reauth (registered=${
        registeredRedirectUris(data)?.[0] ?? "<none>"
      }, current=${this.callbackUrl}) — re-registering for the current host`,
    );
    this.cachedClientInfo = null;
    await this.records.delete("client");
    return null;
  }

  /**
   * The fate of a stored client whose `client_id` is a metadata document's
   * URL. It carries no `redirect_uris`: they are the document's, which lists
   * this instance's callback. The rule is the registered client's, keyed on
   * the document URL instead of the redirect URI: honor it while it names the
   * document this instance serves, and on every background path, since a
   * refresh sends only the `client_id`; on a user-initiated flow that finds
   * another URL (the public origin moved, or the document was turned off),
   * discard it so the SDK picks a client for the current origin.
   */
  private async resolveMetadataDocumentClient(
    data: OAuthClientInformationMixed,
  ): Promise<OAuthClientInformationMixed | null> {
    if (data.client_id === this.clientMetadataUrl || !this.interactiveAuthAllowed) {
      this.cachedClientInfo = data;
      return data;
    }
    log.warn(
      `[oauth] ${this.serverName} stored client names metadata document ${data.client_id}, not the one this instance serves (${
        this.clientMetadataUrl ?? "none"
      }) — discarding on user-initiated reauth so the next flow uses the current one`,
    );
    this.cachedClientInfo = null;
    await this.records.delete("client");
    return null;
  }

  /**
   * Structural validity of a stored DCR client record: it must carry at least
   * one `redirect_uri` to be usable at /authorize. A missing / empty / non-array
   * value is corrupt persisted state — unusable, so the caller re-registers.
   *
   * This intentionally does NOT compare against the current `callbackUrl`: a
   * host that drifted from the registered value is NOT a reason to discard a
   * valid registration. Silent refresh reuses the `client_id` without sending a
   * redirect_uri, so a drifted client stays fully usable for keeping the
   * connection alive. Host-drift handling lives in `clientInformation` (honor on
   * the silent/background path; re-register only on a user-initiated interactive
   * reauth). See {@link redirectUriMatchesCurrent}.
   */
  private hasUsableRedirectUris(info: OAuthClientInformationMixed): boolean {
    const uris = registeredRedirectUris(info);
    return Array.isArray(uris) && uris.length > 0;
  }

  /**
   * Whether the stored client's registered `redirect_uri` matches this
   * provider's current `callbackUrl`, compared canonically (trailing slash,
   * default port, host case tolerated). Detects host drift — used for logging
   * and to decide whether a USER-INITIATED interactive reauth must re-register
   * against the current host.
   */
  private redirectUriMatchesCurrent(info: OAuthClientInformationMixed): boolean {
    const uris = registeredRedirectUris(info);
    if (!Array.isArray(uris) || uris.length === 0) return false;
    return uris.some((u) => {
      try {
        return canonicalEndpoint(new URL(u)) === this.canonicalCallback;
      } catch {
        return false;
      }
    });
  }

  async saveClientInformation(info: OAuthClientInformationMixed): Promise<void> {
    // Track A: pre-registered clients are immutable from the SDK's
    // perspective — DCR is the only path that calls saveClientInformation,
    // and we don't run DCR when staticClient is set. No-op here so a
    // stray SDK call doesn't persist the static client.
    if (this.staticClient) {
      log.debug(
        "mcp",
        `[oauth] ${this.serverName} saveClientInformation skipped — using pre-registered static client`,
      );
      return;
    }
    // Coalesce concurrent DCR results. The MCP SDK's parallel transport
    // requests each independently 401, trigger their own auth() flow, and
    // do their own DCR — N concurrent saveClientInformation calls follow,
    // each with a DIFFERENT freshly-registered client_id. Without
    // first-writer-wins, the last save overwrites the record + cache, but the
    // URL captured in `redirectToAuthorization` (which the user opens) was
    // built using a DIFFERENT call's client_id. Vendor issues the code
    // for URL-client, we exchange with the stored client, vendor returns
    // `invalid_code`. First-wins ensures both the record and the captured
    // URL use the SAME client_id (the first DCR's), because subsequent
    // SDK calls' `clientInformation()` returns the first-coalesced value
    // (via `dcrInFlight`) instead of triggering a parallel DCR. Sync
    // check-then-claim — JS single-threading makes it atomic.
    const isFirstSave = !this.cachedClientInfo;
    if (isFirstSave) {
      this.cachedClientInfo = info;
      await this.records.write("client", info);
    }
    // Release any callers blocked in `clientInformation()` awaiting this
    // DCR. They receive the first save's info (whether we wrote it just
    // now or another caller had already populated `cachedClientInfo`),
    // skip their own DCR, and proceed with the same client_id.
    if (this.dcrInFlight) {
      this.dcrInFlight.resolve(this.cachedClientInfo ?? info);
      this.dcrInFlight = null;
    }
  }

  /**
   * The persisted token pair, or `undefined`. The `OAuthClientProvider` seam.
   *
   * `ctx.issuer` is the authorization server a provider would key persisted
   * credentials by. This one has nothing to key: a provider instance is already
   * scoped to one (workspace, server) pair and holds exactly one token set. It
   * only stamps that issuer on tokens stored without one (`withIssuerStamp`),
   * so the SDK never saves a stamped copy of a read back over a rotation.
   *
   * Every SDK-side read is a `"transport"` read for audit purposes: one
   * `tokens()` serves both presenting the access token and exchanging the
   * refresh token, and which of the two follows is decided inside the SDK,
   * after the read — so a separate `"refresh"` purpose would be a guess. The
   * one call site that knows better goes through `readTokens` directly.
   */
  async tokens(ctx?: OAuthClientInformationContext): Promise<StoredOAuthTokens | undefined> {
    const tokens = withIssuerStamp(await this.readTokens("transport"), ctx?.issuer);
    const refresh = tokens?.refresh_token;
    if (refresh) {
      this.servedRefreshTokens.delete(refresh);
      this.servedRefreshTokens.add(refresh);
      if (this.servedRefreshTokens.size > SERVED_REFRESH_TOKENS_KEPT) {
        const oldest = this.servedRefreshTokens.values().next().value;
        if (oldest !== undefined) this.servedRefreshTokens.delete(oldest);
      }
    }
    return tokens;
  }

  /**
   * The token read proper. `purpose` is what the audit line says it was for.
   *
   * A store read that a cache change overtook is read again: the change may be
   * a save whose newer tokens the read predates, or an invalidation of the
   * tokens the read returned. Caching that read would serve a superseded token.
   */
  private async readTokens(purpose: "transport" | "revoke"): Promise<OAuthTokens | undefined> {
    for (;;) {
      if (this.cachedTokens) return this.cachedTokens;
      const generation = this.cachedTokensGeneration;
      const data = await this.records.read<OAuthTokens>("tokens", {
        caller: "oauth:tokens",
        purpose: `${purpose} ${this.serverName}`,
      });
      if (this.cachedTokensGeneration !== generation) continue;
      if (data) this.cachedTokens = data;
      return data ?? undefined;
    }
  }

  /** Set or clear the token cache, marking the change for reads in flight. */
  private setCachedTokens(tokens: OAuthTokens | null): void {
    this.cachedTokens = tokens;
    this.cachedTokensGeneration++;
  }

  saveTokens(tokens: OAuthTokens): Promise<void> {
    const saved = this.savingTokens.then(() => this.saveTokensInTurn(tokens));
    this.savingTokens = saved.catch(() => {});
    return saved;
  }

  private async saveTokensInTurn(tokens: OAuthTokens): Promise<void> {
    // A refresh result answers for the refresh token its exchange spent, which
    // the refresh fetch recorded against the token the result carries. When the
    // store holds neither the spent token nor this result's, the result is for
    // a stale copy (a replayed exchange, or one that settled after a later
    // rotation landed): writing it would roll the credential back to a token the
    // vendor has since revoked. Drop this provider's copy so its next read takes
    // the stored one.
    const received = tokens.refresh_token;
    const spent = this.exchangingCode || !received ? undefined : spentRefreshTokenHash(received);
    if (await this.droppedStaleResult(received, spent)) return;
    this.setCachedTokens(tokens);
    // Fresh tokens landed — a subsequent auth loss is a NEW episode, so
    // re-arm the one-shot `notifyAuthLost` guard. Without this, a connection
    // that went reauth_required, reconnected, then expired again would never
    // re-signal (the guard stays latched for the provider's lifetime).
    this.authLostNotified = false;
    await this.records.write("tokens", tokens);
    // A credential that works again is no longer lost.
    if (this.owner.type === "workspace" && this.authLostFlagged !== false) {
      this.authLostFlagged = false;
      await this.records.delete("auth_lost");
    }

    // Connector OAuth health — token hash tags and lifetime only, never token
    // values. A token response carrying no refresh_token means the connection
    // CANNOT refresh: it dies at access-token expiry and needs a full reconnect
    // every time. That silently degrades scheduled tasks (a daily run
    // lands after the access token has expired → dead connector). The usual
    // cause is a vendor that gates offline access behind a non-standard param
    // (Dropbox's `token_access_type=offline`, Google's `access_type=offline`)
    // that the connector entry didn't set. The MCP SDK's `refreshAuthorization`
    // (not a method on this class) carries a prior refresh_token forward — it
    // returns `{ refresh_token: <prior>, ...newTokens }` — so a present field
    // here means the connection stays refreshable across refreshes, and the warn
    // fires only for a genuinely non-refreshable connection, at connect time, by
    // name.
    if (received) {
      this.logRefreshOutcome("saved", {
        grant: this.savedGrant(spent),
        spent_refresh_hash: spent?.slice(0, 8),
        received_refresh_hash: refreshTokenTag(received),
        expires_in: tokens.expires_in,
      });
    } else {
      log.warn(
        `[oauth] ${this.serverName} token exchange returned NO refresh_token ` +
          `(expires_in=${tokens.expires_in ?? "?"}) — this connection cannot refresh and will ` +
          `require a manual reconnect at access-token expiry. If the vendor gates offline ` +
          `access behind a param (e.g. token_access_type=offline / access_type=offline), set ` +
          `it on the connector's additionalAuthorizationParams.`,
      );
    }

    // OIDC identity capture (best-effort). When the AS returns an
    // id_token alongside the tokens — Google, Microsoft, and Zoom all
    // do; many other OAuth 2.1 servers do too — parse the JWT payload
    // and store the relevant identity claims so the
    // Connections page can show "Connected as <email>". No signature
    // verification: TLS to the token endpoint is the trust anchor for
    // this token, and we treat the result as informational (not used
    // for access decisions). Failures here are silent — auth still
    // succeeds; the UI just doesn't get a display name.
    //
    // At a sign-in whose id_token names no account (absent, or `sub` only,
    // which OIDC permits when an access token is issued), the userinfo
    // endpoint is asked. Its `sub` must match the id_token's (OIDC Core
    // §5.3.2), or its claims are dropped.
    //
    // A code exchange is a new sign-in, possibly as a different account, so
    // its claims replace the record — and with no claims the record goes, or
    // the UI would name the previous account. A refresh keeps the record:
    // refresh responses commonly omit the id_token, and the account is
    // unchanged.
    try {
      const claims = await this.signedInAs(tokens);
      if (claims) {
        await this.records.write("identity", claims);
      } else if (this.exchangingCode) {
        await this.records.delete("identity");
      }
    } catch (err) {
      log.debug(
        "mcp",
        `[oauth] ${this.serverName} identity capture failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * The account a token response names: the id_token's claims, completed from
   * the userinfo endpoint at a sign-in whose id_token names no account. None at
   * a sign-in that went on without the identity scopes the server refused.
   */
  private async signedInAs(tokens: OAuthTokens): Promise<IdentityClaims | null> {
    if (this.exchangingCode && this.identityScopesRefused) return null;
    const idToken = (tokens as { id_token?: unknown }).id_token;
    const claims =
      typeof idToken === "string" && idToken.length > 0 ? parseIdTokenClaims(idToken) : null;
    if (!this.exchangingCode || namesAccount(claims)) return claims;
    const userinfo = await this.readUserinfo(tokens);
    if (!userinfo || (claims?.sub !== undefined && claims.sub !== userinfo.sub)) return claims;
    return { ...claims, ...userinfo };
  }

  /** The current issuer's identity metadata, read once per issuer. */
  private identityMetadata(): Promise<IdentityMetadata | undefined> {
    const issuer = this.issuer;
    if (!issuer) return Promise.resolve(undefined);
    if (this.identityMetadataCache?.issuer !== issuer) {
      const metadata = discoverIdentityMetadata(issuer, this.identityFetch()).catch(
        (err: unknown) => {
          log.debug(
            "mcp",
            `[oauth] ${this.serverName} identity metadata unavailable: ${err instanceof Error ? err.message : String(err)}`,
          );
          return undefined;
        },
      );
      this.identityMetadataCache = { issuer, metadata };
    }
    return this.identityMetadataCache.metadata;
  }

  /**
   * `fetch` for one identity read (a metadata discovery, or a userinfo call):
   * SSRF-guarded like a connector's own requests, since the URLs come from
   * remote metadata. One deadline covers every request of the read, across
   * discovery URLs and redirect hops, so a slow server holds up a sign-in by
   * at most `IDENTITY_FETCH_TIMEOUT_MS` a read.
   */
  private identityFetch(): FetchLike {
    const signal = AbortSignal.timeout(IDENTITY_FETCH_TIMEOUT_MS);
    return createSsrfGuardedFetch((input, init) => fetch(input, { ...init, signal }), {
      allowInsecure: this.allowInsecureRemotes,
      fleetInternal: false,
    });
  }

  /**
   * Add `openid` (and `email`) to the authorize URL's scope when
   * the server advertises them and the SDK's scope left them out. The SDK
   * takes the scope from the resource's challenge or metadata, which name the
   * resource's scopes and not OIDC's, so an OIDC server would otherwise never
   * return an id_token.
   */
  private async addIdentityScopes(url: URL): Promise<void> {
    const metadata = await this.identityMetadata();
    const scope = url.searchParams.get("scope");
    const add = identityScopesToAdd(scope, metadata);
    if (add.length > 0) url.searchParams.set("scope", [scope, ...add].join(" "));
  }

  /**
   * Ask an OpenID Connect server to authenticate the person again (`login` in
   * `prompt`, OIDC Core §3.1.2.1) on a sign-in a person started, and report
   * whether the request now asks. An authorization server keeps its own
   * browser session, which Sign out and Remove cannot end, so a request
   * without it signs the person back in as the account they left, on a consent
   * screen that may offer no other.
   *
   * Left alone: a request no person will see (a background start, the headless
   * probe), an operator's own `prompt` (`additionalAuthorizationParams`),
   * `prompt=none`, which admits no other value, and a server that is not asked
   * for OpenID Connect, where `prompt` is undefined: the configured scopes
   * leave `openid` out, or, with none configured, the server does not
   * advertise it.
   */
  private async askForFreshLogin(url: URL): Promise<boolean> {
    if (!this.interactiveAuthAllowed || this.headlessAuthProbe) return false;
    if (this.additionalAuthorizationParams?.prompt !== undefined) return false;
    const prompt = promptValues(url);
    if (prompt.includes("none") || prompt.includes("login")) return false;
    const oidc =
      this.scopes && this.scopes.length > 0
        ? this.scopes.includes("openid")
        : (await this.identityMetadata())?.scopesSupported.includes("openid");
    if (!oidc) return false;
    url.searchParams.set("prompt", ["login", ...prompt].join(" "));
    return true;
  }

  /**
   * The flow's fallback (`AuthorizeFallback`) for the parts of `url` this
   * provider added and a server may refuse: the identity scopes
   * (`addIdentityScopes`, refused with `invalid_scope`, leaving `scopeBefore`)
   * and the fresh login (`askForFreshLogin`, refused with `invalid_request`).
   * Each is left out once, and the request that results is reported through
   * `onInteractiveAuthRequired`, as the first was. A sign-in that went on
   * without `openid` names no account, and one that went on without `login`
   * may resume the server's session. None when the provider added neither.
   */
  private refusalFallback(
    url: URL,
    added: { scopeBefore: string | null; freshLogin: boolean },
  ): AuthorizeFallback | undefined {
    const request = new URL(url);
    const { scopeBefore } = added;
    let identityScopes = scopeBefore !== null && request.searchParams.get("scope") !== scopeBefore;
    let freshLogin = added.freshLogin;
    if (!identityScopes && !freshLogin) return undefined;
    return (error) => {
      if (error === "invalid_scope" && identityScopes && scopeBefore !== null) {
        identityScopes = false;
        request.searchParams.set("scope", scopeBefore);
        this.identityScopesRefused = !scopeBefore.split(" ").includes("openid");
      } else if (error === "invalid_request" && freshLogin) {
        freshLogin = false;
        removePromptValue(request, "login");
        log.info(
          `[oauth] ${this.serverName} refused a sign-in that asked for a fresh login (prompt=login); retrying without it`,
        );
      } else {
        return null;
      }
      this.notifyInteractiveAuthRequired(request);
      return request.toString();
    };
  }

  /**
   * The account from the server's userinfo endpoint, when the token response
   * did not name one. Only where the server publishes the endpoint, and not
   * when the granted scope is known to lack `openid`, which the endpoint
   * requires (OIDC Core §5.3).
   */
  private async readUserinfo(tokens: OAuthTokens): Promise<IdentityClaims | null> {
    if (tokens.scope !== undefined && !tokens.scope.split(" ").includes("openid")) return null;
    const endpoint = (await this.identityMetadata())?.userinfoEndpoint;
    if (!endpoint || !tokens.access_token) return null;
    try {
      return await fetchUserinfo(endpoint, tokens.access_token, this.identityFetch());
    } catch (err) {
      // A failed read names no account; it must not skip replacing the record.
      log.debug(
        "mcp",
        `[oauth] ${this.serverName} userinfo unavailable: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  /**
   * Run `finish` — the transport's `finishAuth(code, iss)`, which exchanges the
   * authorization code and lands the tokens through `saveTokens` — marked as a
   * code exchange, so `saveTokens` treats the tokens as a new sign-in.
   */
  async exchangeAuthorizationCode(finish: () => Promise<void>): Promise<void> {
    this.exchangingCode = true;
    try {
      await finish();
    } finally {
      this.exchangingCode = false;
    }
  }

  /**
   * Signal that an established connection lost its authorization mid-session
   * (a tool call threw `UnauthorizedError` because the persisted refresh token
   * was rejected). Fires the `onAuthLost` callback once per auth episode —
   * the wiring records `running → reauth_required`. De-duped because a burst of
   * concurrent tool calls can each surface the same failure; `saveTokens`
   * re-arms it after a successful reconnect. Best-effort: a throwing callback
   * is swallowed so it can never turn a tool-call failure into a worse one.
   */
  notifyAuthLost(): void {
    if (this.authLostNotified) return;
    this.authLostNotified = true;
    // Operator-visible, redacted: the credential was rejected and the
    // connection is flipping to reauth_required. The flip is otherwise only an
    // SSE event for the UI banner — this is the Loki-queryable signal. (A
    // Prometheus counter + alert on this is the tracked follow-up.)
    log.warn(
      `[oauth] ${this.serverName} authorization lost — connection flipping to reauth_required`,
    );
    // Persist the loss so it survives a restart. The SDK deletes the rejected
    // tokens on `invalid_grant`, after which the boot seed could no longer tell
    // this connection from one the user disconnected. Only a workspace
    // connection is seeded from it; a personal one derives its state elsewhere.
    if (this.owner.type === "workspace") {
      this.authLostFlagged = true;
      this.authLostWrite = this.records
        .write("auth_lost", { at: new Date().toISOString() })
        .catch((err) => {
          log.warn(
            `[oauth] ${this.serverName} could not persist auth_lost: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    }
    try {
      this.onAuthLost?.();
    } catch (err) {
      log.debug(
        "mcp",
        `[oauth] onAuthLost callback threw: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Read the captured OIDC identity claims for this principal. Returns
   * `null` when no identity record exists (the server named no account at
   * sign-in, or the connector predates identity capture). Used by the Connections
   * page to show "Connected as <email>".
   */
  async identity(): Promise<IdentityClaims | null> {
    return await this.records.read<IdentityClaims>("identity", {
      caller: "oauth:identity",
      purpose: `display the connected account for ${this.serverName}`,
    });
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    // Coalesce concurrent SDK `auth()` invocations. The SDK calls this
    // after `startAuthorization` generates a fresh PKCE pair — if N
    // concurrent auth() calls run on this provider, each calls us with
    // its own verifier and the last writer wins. The user has
    // already been committed to the FIRST flow's auth URL (returned by
    // the first state() / redirectToAuthorization), so its challenge is
    // what the vendor stored. Overwriting the verifier record with a later
    // call's value desynchronizes verifier from challenge → vendor
    // returns `invalid_code` on exchange.
    //
    // Claim the slot synchronously (no `await` between check and set) so
    // JS single-threading makes the first-writer-wins atomic. The
    // persisted write that follows is best-effort — even if it races with another
    // tick, the in-memory claim is the source of truth for which
    // verifier is part of this flow.
    if (this.pendingFlow) {
      if (this.pendingFlow.verifier) return; // already claimed by an earlier concurrent auth()
      this.pendingFlow.verifier = codeVerifier;
    }
    await this.records.write("verifier", { codeVerifier });
  }

  async codeVerifier(): Promise<string> {
    const data = await this.records.read<{ codeVerifier: string }>("verifier", {
      caller: "oauth:verifier",
      purpose: `PKCE code exchange for ${this.serverName}`,
    });
    if (!data) throw new Error("PKCE code verifier missing — OAuth flow corrupted");
    return data.codeVerifier;
  }

  async redirectToAuthorization(url: URL): Promise<void> {
    if (!this.pendingFlow) {
      throw new Error(
        "[workspace-oauth-provider] redirectToAuthorization called without an active flow",
      );
    }
    // Coalesce concurrent SDK `auth()` invocations. If an earlier concurrent
    // call already captured a URL and registered the flow with the
    // oauth-flow-registry, this call MUST NOT capture a different URL.
    if (this.pendingFlow.urlCaptured) {
      throw new UnauthorizedError(
        `Interactive OAuth already in progress for ${this.serverName} (concurrent auth() call coalesced).`,
      );
    }
    // PKCE coupling: only the auth() chain whose captured URL matches the
    // claimed verifier may proceed (see assertUrlPkceMatchesVerifier).
    this.assertUrlPkceMatchesVerifier(url);
    // Track A: append operator-supplied additional authorize params
    // (e.g. Google's access_type=offline + prompt=consent for refresh-
    // token issuance). Reserved keys are blocked at construction so we
    // can't accidentally overwrite client_id / state / PKCE here.
    if (this.additionalAuthorizationParams) {
      for (const [k, v] of Object.entries(this.additionalAuthorizationParams)) {
        url.searchParams.set(k, v);
      }
    }
    applyConfiguredScopes(url, this.scopes);
    // Claim the URL-capture slot synchronously, BEFORE any await. The
    // headless probe loop and interactive branch below both `await`, so
    // without this claim two concurrent calls could both reach the
    // capture phase and the second would clobber the first's state.
    this.pendingFlow.urlCaptured = true;
    // The person, not the browser's session at the server, picks the account.
    const freshLogin = await this.askForFreshLogin(url);
    // Configured scopes are the whole grant the operator chose; otherwise ask
    // an OIDC server for the account too, so "Connected as" can name it. A
    // server may advertise `openid` and still refuse it to this client
    // (`invalid_scope`), or refuse the fresh login (`invalid_request`), so the
    // flow keeps a fallback that leaves out what this provider added.
    const scopeBefore = url.searchParams.get("scope");
    if (!this.scopes || this.scopes.length === 0) await this.addIdentityScopes(url);
    const fallback = this.refusalFallback(url, { scopeBefore, freshLogin });
    // Local deferred for the headless branch. The interactive branch
    // doesn't use this — it swaps `pendingFlow.promise` for the flow
    // registry's promise instead.
    const d = this.pendingFlow.deferred;

    // Headless probe: follow the authorize redirect chain server-side and, if
    // it lands on our own callback with a code, resolve the flow in-process (no
    // browser). Returns true only for that headless-resolved case. Real
    // interactive providers never land on our callback, so this returns false
    // and we fall through to the interactive branch. See probeHeadlessRedirect.
    if (await this.probeHeadlessRedirect(url, d)) return;

    // Background/liveness gate. If this start attempt is NOT user-initiated
    // (boot auto-start or a HealthMonitor liveness reconnect), there is no user
    // to complete a browser flow. Registering an `oauth-flow-registry` flow here
    // would block `start()` on `awaitPendingFlow()` for the full 15-minute flow
    // TTL and then fail — the headless-reconnect crash loop. Flip the connection
    // to `reauth_required` (one-shot via `notifyAuthLost`) and fail fast; the
    // UI's Reconnect runs `startAuth`, which arms interactive for that attempt.
    if (!this.interactiveAuthAllowed) {
      log.debug(
        "mcp",
        `[oauth] ${this.serverName} interactive auth required but no user-initiated flow active — surfacing reauth_required (no headless block)`,
      );
      this.notifyAuthLost();
      // Boot-start lands here, and the seed reads the flag as soon as start()
      // throws, so the write must land first.
      await this.authLostWrite;
      const err = new BackgroundReauthRequiredError(this.serverName);
      // Settle the pending flow so any concurrently-coalesced auth() chain
      // awaiting `awaitPendingFlow()` rejects too instead of hanging. The extra
      // `.catch` swallows the no-awaiter case (the common one: start() fails
      // fast on this error and never calls awaitPendingFlow), so the deliberate
      // rejection can't surface as an unhandled rejection.
      this.pendingFlow.promise.catch(() => {});
      d?.reject(err);
      throw err;
    }

    // Interactive branch: real browser redirect required. Register the
    // flow with `oauth-flow-registry` so the HTTP callback route can
    // resolve it once the user completes the authorization. Replace the
    // provider-local promise with the registry's promise so
    // `awaitPendingFlow()` returns the registry-resolved code.
    //
    // Extract `state` from the authorize URL the SDK built. The SDK
    // takes our `state()` value and embeds it as `?state=...`; pulling
    // from the URL keeps us robust if the SDK ever munges the value
    // (e.g., wraps it for its own bookkeeping).
    const stateParam = url.searchParams.get("state") ?? this.currentState;
    if (!stateParam) {
      const err = new Error(
        "[workspace-oauth-provider] interactive flow requested but no state parameter in authorize URL",
      );
      d?.reject(err);
      throw err;
    }

    log.debug(
      "mcp",
      `[oauth] interactive flow: ${this.serverName} registering state=${stateParam.slice(0, 8)}… url=${url.origin}…`,
    );

    // The flow carries its owner so the callback lands the user back on the
    // right page — a workspace connector's settings page vs the user's profile.
    const flowOwner: FlowOwner =
      this.owner.type === "workspace"
        ? { kind: "workspace", wsId: this.owner.wsId }
        : { kind: "user", userId: this.owner.userId };
    const registryPromise = registerInteractiveFlow(
      stateParam,
      flowOwner,
      this.serverName,
      DEFAULT_FLOW_TTL_MS,
      fallback,
    );
    // Swap the promise to the registry's (which resolves on HTTP callback
    // delivering the code) and drop the headless-branch deferred (no longer
    // applicable on the interactive path). MUTATE rather than replace the
    // object — the existing flow's claim bits (`verifier`, `urlCaptured`)
    // belong to the same single in-flight flow and must remain observable
    // to any concurrent `saveCodeVerifier` / `redirectToAuthorization` that
    // arrives after this point. Replacement loses them and re-opens the
    // race this file is built to prevent.
    this.pendingFlow.promise = registryPromise;
    this.pendingFlow.deferred = undefined;
    this.pendingFlow.registeredState = stateParam;

    // Notify the lifecycle / UI so the connector transitions to pending_auth and
    // the banner appears (best-effort — see notifyInteractiveAuthRequired). The
    // registry registration above already lets the callback handler resolve the
    // flow even if the lifecycle notification path is broken.
    this.notifyInteractiveAuthRequired(url);

    // Throw the SDK's own UnauthorizedError so `Client.connect()` aborts
    // cleanly — `McpSource.start()` catches this and awaits
    // `awaitPendingFlow()`, which now returns the registry promise.
    throw new UnauthorizedError(
      `Interactive OAuth required for ${this.serverName} — pending user authorization at ${url.origin}.`,
    );
  }

  /**
   * PKCE coupling guard. `saveCodeVerifier` and `redirectToAuthorization` are
   * decoupled in time — different concurrent auth() chains can win each race
   * independently. If chain A's verifier is the stored one but chain B's URL captures
   * (different `code_challenge`), the user opens URL_B → vendor binds the code
   * to challenge_B → exchange POSTs verifier_A → vendor rejects. To preserve
   * PKCE correctness we let ONLY the chain whose verifier matches this URL's
   * challenge proceed to capture; other chains throw and let the matching chain
   * win. The matching chain is uniquely identified: the saveCodeVerifier winner
   * stored its verifier in `pendingFlow.verifier`, and only that chain's
   * startAuthorization output (URL + verifier from one closure) has the matching
   * SHA256(verifier) == code_challenge relation.
   */
  private assertUrlPkceMatchesVerifier(url: URL): void {
    const verifier = this.pendingFlow?.verifier;
    if (!verifier) return;
    // Gate on S256 — the SHA256 derivation only applies to
    // `code_challenge_method=S256`. For `plain` (rare in modern OAuth, not used
    // by the MCP SDK today) the challenge equals the verifier and the SHA256
    // comparison would falsely reject every chain. Defensive against a future
    // SDK / vendor that ever surfaces a non-S256 flow through this provider.
    if (url.searchParams.get("code_challenge_method") !== "S256") return;
    const expectedChallenge = createHash("sha256").update(verifier).digest("base64url");
    const urlChallenge = url.searchParams.get("code_challenge");
    if (urlChallenge && urlChallenge !== expectedChallenge) {
      // This auth() chain's URL is built from a DIFFERENT verifier than the one
      // we kept. Throw without capturing — wait for the matching chain's
      // redirectToAuthorization to win the capture.
      throw new UnauthorizedError(
        `Interactive OAuth: this chain's PKCE doesn't match the claimed verifier — deferring to matching chain.`,
      );
    }
  }

  /**
   * Follow the authorize redirect chain hop-by-hop for a HEADLESS provider.
   * Headless providers (Reboot `Anonymous`, client_credentials-style flows)
   * eventually 302 to our own callback with the authorization code already in
   * the URL, at which point we resolve the flow's deferred and return `true`.
   * Reboot specifically does two hops: /__/oauth/authorize → /__/oauth/callback
   * → our callback.
   *
   * We use manual redirect handling (not fetch's default follow) so we can
   * inspect every Location, stop as soon as one targets our callback, and avoid
   * actually dispatching a request to our own server (which would tangle our own
   * HTTP event loop into the probe).
   *
   * Headless-only (see `headlessAuthProbe`): a no-op returning `false` unless
   * that flag is set. A standard interactive provider must NOT be probed
   * server-side — fetching `/authorize` ourselves spins up a vendor
   * authorization session bound to our PKCE challenge before the user acts,
   * which makes the vendor reject the user's real code at exchange
   * (`invalid_code`) or strand the flow. Real interactive providers (Granola,
   * Claude.ai hosted) also redirect to a login page on a different origin — the
   * loop never lands on our callback — so we return `false` and the caller falls
   * through to the interactive branch. Throws (rejecting `d`) for authz-server
   * errors and SSRF blocks; swallows network failures and returns `false`.
   */
  private async probeHeadlessRedirect(
    url: URL,
    d: Deferred<AuthorizationResponse> | undefined,
  ): Promise<boolean> {
    if (!this.headlessAuthProbe) return false;
    const MAX_HOPS = 10;
    let current = url;
    try {
      for (let hop = 0; hop < MAX_HOPS; hop++) {
        const outcome = await this.followHeadlessHop(current, d, hop);
        if (outcome.resolved) return true;
        if (!outcome.next) break;
        current = outcome.next;
      }
    } catch (probeErr) {
      // Rethrow our own explicit errors (authz server error, SSRF block) so
      // callers see the real cause instead of the generic interactive-branch
      // surface. Swallow network failures and fall through to the interactive
      // branch.
      if (probeErr instanceof Error && probeErr.message.includes("[workspace-oauth-provider]")) {
        d?.reject(probeErr);
        throw probeErr;
      }
      log.debug("mcp", `[oauth] ${this.serverName} redirect probe failed: ${String(probeErr)}`);
    }
    return false;
  }

  /**
   * Follow one hop of the headless authorize-redirect chain. Returns
   * `{ resolved: true }` when it landed on our callback with a code (flow's `d`
   * already resolved), `{ next }` to keep probing that Location, or `{}` to stop
   * probing (non-redirect response, no Location, or our callback without a
   * code). Throws (with our marker prefix) on SSRF block or authz-server error.
   */
  private async followHeadlessHop(
    current: URL,
    d: Deferred<AuthorizationResponse> | undefined,
    hop: number,
  ): Promise<{ resolved?: boolean; next?: URL }> {
    this.validateProbeHop(current);
    // Honor lifecycle's timeout: when the controller aborts, the in-flight TCP
    // read terminates with an AbortError instead of running its full network
    // timeout in the background.
    // Dialed at the host alias on a local install; the hop was validated, and
    // the next one resolves, against `current` as stored.
    const dial = loopbackDial(current, {
      redirect: "manual",
      ...(this.abortSignal ? { signal: this.abortSignal } : {}),
    });
    const res = await fetch(dial.url.toString(), dial.init);
    // Non-redirect response — provider sent us a login page (200) or an error
    // (4xx/5xx). Not headless.
    if (res.status < 300 || res.status >= 400) return {};
    const location = res.headers.get("location");
    if (!location) return {};
    const next = new URL(location, current);
    if (canonicalEndpoint(next) !== this.canonicalCallback) return { next };
    return this.consumeHeadlessCallback(next, d, hop) ? { resolved: true } : {};
  }

  /**
   * SSRF-validate one authorize-chain hop. Validates EVERY hop (including the
   * initial URL the server handed us), not just the configured connector URL: the
   * authorize URL and every Location header are attacker-controlled — a
   * compromised remote MCP server could otherwise use our fetch() as an
   * internal-network probe tool (AWS IMDS, RFC1918 admin panels, loopback
   * services). Rethrows with our marker prefix so the probe's outer catch
   * rethrows instead of silently falling through to the interactive branch.
   */
  private validateProbeHop(current: URL): void {
    try {
      validateConnectorUrl(current, { allowInsecure: this.allowInsecureRemotes });
    } catch (err) {
      throw new Error(
        `[workspace-oauth-provider] SSRF block on ${current.toString()}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * Handle a redirect hop that landed on our own callback URL. Resolves the
   * flow's deferred and returns `true` when a `code` is present; throws
   * (rejecting `d`) on an `error` param; returns `false` when neither is present
   * (caller stops probing).
   */
  private consumeHeadlessCallback(
    next: URL,
    d: Deferred<AuthorizationResponse> | undefined,
    hop: number,
  ): boolean {
    const code = next.searchParams.get("code");
    const iss = next.searchParams.get("iss");
    const errParam = next.searchParams.get("error");
    if (code) {
      log.debug(
        "mcp",
        `[oauth] headless flow: ${this.serverName} got code=${code.slice(0, 8)}… after ${hop + 1} hop(s)`,
      );
      d?.resolve(iss === null ? { code } : { code, iss });
      return true;
    }
    if (errParam) {
      const err = new Error(
        `[workspace-oauth-provider] authorization server returned error: ${errParam}`,
      );
      d?.reject(err);
      throw err;
    }
    return false;
  }

  /**
   * Fire the `onInteractiveAuthRequired` callback so the lifecycle / UI can
   * transition the connector to pending_auth. Best-effort: a throwing receiver must
   * not break the OAuth dance, so errors are logged and swallowed.
   */
  private notifyInteractiveAuthRequired(url: URL): void {
    if (!this.onInteractiveAuthRequired) return;
    try {
      this.onInteractiveAuthRequired(url.toString());
    } catch (cbErr) {
      log.warn(
        `[oauth] onInteractiveAuthRequired callback threw: ${cbErr instanceof Error ? cbErr.message : String(cbErr)}`,
      );
    }
  }

  async invalidateCredentials(
    scope: "all" | "client" | "tokens" | "verifier" | "discovery",
  ): Promise<void> {
    if (scope === "all" || scope === "client") {
      this.cachedClientInfo = null;
      await this.records.delete("client");
      // Release any in-flight DCR coalesce so the SDK's post-invalidate
      // retry path can do a FRESH DCR. Without this, the retry's
      // clientInformation() would await the stale `dcrInFlight` promise
      // forever (it was meant to resolve from saveClientInformation, but
      // that already happened with the now-invalidated client).
      if (this.dcrInFlight) {
        this.dcrInFlight.resolve(undefined);
        this.dcrInFlight = null;
      }
    }
    if (scope === "tokens" && (await this.keptStoredTokens())) return;
    if (scope === "all" || scope === "tokens") {
      this.setCachedTokens(null);
      await this.records.delete("tokens");
      // A read that began during the delete may have cached the tokens it was
      // deleting; clearing again drops that copy and sends such a read round.
      this.setCachedTokens(null);
      // The identity record is bound 1:1 with tokens — when tokens go, the
      // captured identity is no longer meaningful (the user might
      // re-auth as someone else next time).
      await this.records.delete("identity");
    }
    if (scope === "all" || scope === "verifier") {
      await this.records.delete("verifier");
    }
    // 'discovery' is SDK-internal metadata; we don't persist it.
  }

  /**
   * Drop a refresh result answering for a token the store has moved past: the
   * store holds neither `spent` (the hash of the token its exchange spent) nor
   * `received` (the token it carries). True when dropped.
   */
  private async droppedStaleResult(
    received: string | undefined,
    spent: string | undefined,
  ): Promise<boolean> {
    if (received === undefined || spent === undefined) return false;
    const stored = await this.storedRefreshToken("save");
    if (stored === undefined || stored === received || refreshTokenHash(stored) === spent) {
      return false;
    }
    this.setCachedTokens(null);
    this.logRefreshOutcome("dropped-stale", {
      spent_refresh_hash: spent.slice(0, 8),
      received_refresh_hash: refreshTokenTag(received),
      stored_refresh_hash: refreshTokenTag(stored),
    });
    return true;
  }

  /** The grant a saved token response came from, when known. */
  private savedGrant(spent: string | undefined): string | undefined {
    if (this.exchangingCode) return "authorization_code";
    return spent === undefined ? undefined : "refresh_token";
  }

  /**
   * Whether an invalidation of the tokens keeps the stored ones. The SDK answers
   * `invalid_grant` by invalidating the tokens and authorizing again, and the
   * refresh fetch recorded which token the vendor refused. When that was a
   * token this provider served and the store holds a different, unrefused one,
   * the refused token was a copy someone else had since rotated (a stale cache,
   * another transport, another pod), and the stored credential is good: drop
   * only this provider's copy, so the SDK's retry reads the stored tokens and
   * refreshes with those.
   */
  private async keptStoredTokens(): Promise<boolean> {
    const stored = await this.storedRefreshToken("invalidate");
    if (stored === undefined) return false;
    const storedRefusal = refreshTokenRefusal(stored);
    const refusedServed = [...this.servedRefreshTokens]
      .reverse()
      .find((token) => refreshTokenRefusal(token) !== undefined);
    if (storedRefusal !== undefined || refusedServed === undefined) {
      this.logRefreshOutcome("invalidated", {
        error: storedRefusal,
        stored_refresh_hash: refreshTokenTag(stored),
      });
      return false;
    }
    this.setCachedTokens(null);
    this.logRefreshOutcome("kept-stored", {
      error: refreshTokenRefusal(refusedServed),
      spent_refresh_hash: refreshTokenTag(refusedServed),
      stored_refresh_hash: refreshTokenTag(stored),
    });
    return true;
  }

  /**
   * The stored refresh token, read from the store past the cache: it reflects a
   * rotation that landed after this provider read its copy.
   */
  private async storedRefreshToken(purpose: "save" | "invalidate"): Promise<string | undefined> {
    const stored = await this.records.read<OAuthTokens>("tokens", {
      caller: "oauth:tokens",
      purpose: `${purpose} ${this.serverName}`,
    });
    return stored?.refresh_token;
  }

  /**
   * One info line per refresh outcome, attributed to this connector and owner.
   * Tokens appear only as hash tags (`refreshTokenTag`), never as values.
   */
  private logRefreshOutcome(
    outcome: "saved" | "dropped-stale" | "invalidated" | "kept-stored",
    fields: Record<string, string | number | undefined>,
  ): void {
    log.info(`[oauth] ${this.serverName} refresh ${outcome}`, {
      connector: this.serverName,
      owner_type: this.owner.type,
      owner_id: this.owner.type === "workspace" ? this.owner.wsId : this.owner.userId,
      outcome,
      ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)),
    });
  }

  // ── Extensions used by McpSource.start() ──────────────────────────

  /**
   * Await the in-flight authorization to yield its response: the code and,
   * from an RFC 9207 server, its `iss`. Called by `McpSource.start()` after
   * catching `UnauthorizedError` so it can then call
   * `transport.finishAuth(code, iss)` and retry `connect()`.
   *
   * Fails fast if the flow was rejected (e.g., interactive OAuth).
   */
  async awaitPendingFlow(): Promise<AuthorizationResponse> {
    if (!this.pendingFlow) {
      throw new Error(
        "[workspace-oauth-provider] awaitPendingFlow called with no active flow — " +
          "redirectToAuthorization was never invoked on this provider",
      );
    }
    return this.pendingFlow.promise;
  }

  /**
   * End this provider's interactive flow if it is still waiting on the browser.
   * Called by `McpSource.stop()`: a flow belongs to the source that began it,
   * so a stopped source must not go on holding its start open for the flow's
   * TTL, or finish the sign-in of a connector that was disconnected meanwhile.
   * A flow that already settled is left alone.
   */
  abandonPendingFlow(): void {
    const state = this.pendingFlow?.registeredState;
    if (state) abandonInteractiveFlow(state);
  }

  /**
   * Best-effort revoke the persisted tokens at the upstream
   * authorization server (RFC 7009) and delete them locally.
   *
   * Order of operations:
   *
   *   1. Read the stored tokens + DCR client info (or static client
   *      from `oauthClient` / cached in-memory). A sealed record that
   *      cannot open skips revocation and goes straight to step 4,
   *      clearing every record and reporting `error`.
   *   2. Discover the AS's `revocation_endpoint` via the well-known
   *      OAuth metadata path: `<server-origin>/.well-known/oauth-authorization-server`.
   *      We bind discovery to the connector URL's origin since that's the
   *      only origin we know belongs to this server; servers that put
   *      their AS at a different origin can declare it via metadata
   *      but we don't currently support cross-origin discovery (rare
   *      in practice for the vendors we care about).
   *   3. POST `token` + `client_id` (+ `client_secret` for static
   *      clients with secret-based auth) to the revocation_endpoint.
   *      RFC 7009 says revoke both access + refresh in one call when
   *      revoking a refresh token (servers SHOULD cascade); we revoke
   *      whichever we have, refresh first when present.
   *   4. Delete the local tokens / verifier / identity records.
   *
   * Returns a structured result indicating which steps succeeded —
   * callers should log but not fail-the-whole-disconnect on partial
   * success: the local records are gone, the upstream may have stale
   * refresh tokens for at most their natural expiry. Best-effort is
   * the right discipline here.
   *
   * `connectorUrl` is the connector's MCP endpoint URL — used as the origin
   * for OAuth metadata discovery. `fetchImpl` is injectable for tests.
   */
  async revokeAndDeleteTokens(opts: { connectorUrl: string; fetchImpl?: typeof fetch }): Promise<{
    revoked: { access?: boolean; refresh?: boolean };
    deletedLocal: boolean;
    error?: string;
  }> {
    const baseFetcher = opts.fetchImpl ?? fetch;
    // Thread `this.abortSignal` into every revoke-path fetch (AS metadata
    // discovery + RFC 7009 POSTs) so an unresponsive server's TCP read
    // can be cut by the same controller that guards the redirect probe.
    // No caller in this path sets its own `init.signal`, so the spread
    // is unambiguous.
    const signal = this.abortSignal;
    const fetcher: FetchLike = (input, init) =>
      baseFetcher(input, signal ? { ...init, signal } : init);
    // Discovery URLs come from the connector and from remote metadata, so
    // discovery runs through the guard every connector request uses: each URL
    // and each redirect hop is validated, and only same-origin hops are
    // followed. The RFC 7009 POSTs carry credentials and follow no redirect
    // at all (`postRevoke`), so they use `fetcher` against an endpoint
    // validated in `fetchRevocationEndpoint`.
    const discoveryFetch = createSsrfGuardedFetch(fetcher, {
      allowInsecure: this.allowInsecureRemotes,
      fleetInternal: false,
    });
    const result: {
      revoked: { access?: boolean; refresh?: boolean };
      deletedLocal: boolean;
      error?: string;
    } = {
      revoked: {},
      deletedLocal: false,
    };
    let tokens: OAuthTokens | undefined;
    let clientInfo: OAuthClientInformationMixed | undefined;
    try {
      tokens = await this.readTokens("revoke");
      clientInfo = await this.clientInformation();
    } catch (err) {
      if (!(err instanceof CredentialSealError)) throw err;
      // Disconnect deliberately discards local credentials. A sealed record
      // that cannot open prevents upstream revocation, but must not strand the
      // connection in a state where Connect reads the same broken record.
      log.warn(
        `[oauth] ${this.serverName} skipping upstream revoke: stored credentials could not open (${err.reason}). Local records will be cleared.`,
      );
      await this.invalidateCredentials("all");
      result.deletedLocal = true;
      result.error = "Stored OAuth credentials could not be opened; upstream revocation skipped";
      return result;
    }

    // No tokens to revoke — just clear local state.
    if (!tokens) {
      await this.invalidateCredentials("tokens");
      await this.invalidateCredentials("verifier");
      result.deletedLocal = true;
      return result;
    }

    // Discover the revocation endpoint (best-effort — undefined when the server
    // advertises none, in which case there's nothing to revoke upstream).
    const revocationEndpoint = await this.discoverRevocationEndpoint(
      discoveryFetch,
      opts.connectorUrl,
    );

    if (!clientInfo) {
      // `clientInformation()` returned undefined despite tokens being
      // present — the canonical cause is drift detection discarding
      // the client record on this very call. Without a client_id we can't
      // authenticate the RFC 7009 POST, so we skip upstream revoke and
      // fall through to local cleanup. AS-side tokens stay valid until
      // their natural expiry. Logged so operators reading audit trails
      // understand why a particular disconnect didn't revoke.
      log.warn(
        `[oauth] ${this.serverName} skipping upstream revoke — no client info available ` +
          `(likely DCR redirect_uri drift just discarded the client record). Local tokens still cleaned.`,
      );
    }

    if (revocationEndpoint && clientInfo) {
      await this.revokeTokenPair(fetcher, revocationEndpoint, tokens, clientInfo, result);
    }

    // Always clear local state regardless of upstream revocation result.
    // `all` is broader than the literal "tokens" the method name implies,
    // and intentional: leaving the cached DCR client record behind across
    // a deliberate disconnect/reconnect is the well-trodden bug path. If the
    // tenant's canonical origin changes between a disconnect and the next
    // reconnect (e.g. a custom domain is added so `publicOrigin()` /
    // `NB_PLATFORM_HOST` resolves to a different host), the AS still has the
    // old `redirect_uri` registered to the cached `client_id`, and the next
    // /authorize comes back as `Invalid redirect_uri`. Re-registering on the
    // next reconnect costs one DCR roundtrip — cheap insurance against a
    // confusing prod failure mode. (Note: this is the *deliberate disconnect*
    // path; a passive host drift does NOT discard the client — see
    // `clientInformation`, which honors the stored registration on the
    // silent/background path and only re-registers on user-initiated reauth.)
    await this.invalidateCredentials("all");
    result.deletedLocal = true;
    return result;
  }

  /**
   * Discover the AS `revocation_endpoint` for a connector. Best-effort — returns
   * undefined when the server advertises none or on any network error.
   *
   * Discovery order:
   *   1. RFC 9728 Protected Resource Metadata at
   *      `<connectorOrigin>/.well-known/oauth-protected-resource`. This lists
   *      `authorization_servers[]` whose origins host the AS metadata. Required
   *      for vendors where the AS lives at a different origin than the resource
   *      (Google: AS at `oauth2.googleapis.com`, connector at
   *      `gmailmcp.googleapis.com`; Microsoft: AS at `login.microsoftonline.com`).
   *   2. RFC 8414 fallback at
   *      `<connectorOrigin>/.well-known/oauth-authorization-server` for vendors
   *      that co-locate the AS with the resource (Granola, Notion, HubSpot).
   */
  private async discoverRevocationEndpoint(
    fetcher: FetchLike,
    connectorUrl: string,
  ): Promise<string | undefined> {
    try {
      const connectorOrigin = new URL(connectorUrl).origin;
      const asOrigins = await discoverAuthorizationServerOrigins(fetcher, connectorOrigin);
      // Try each AS in order. First one that advertises a usable
      // revocation_endpoint (a well-formed URL that passes SSRF/scheme
      // validation) wins. An AS whose endpoint is malformed, relative, or
      // rejected yields undefined and we fall through to the next origin.
      for (const asOrigin of asOrigins) {
        const endpoint = await this.fetchRevocationEndpoint(fetcher, asOrigin);
        if (endpoint !== undefined) return endpoint;
      }
    } catch (err) {
      log.debug(
        "mcp",
        `[oauth] ${this.serverName} revocation discovery failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return undefined;
  }

  /**
   * Fetch one AS's RFC 8414 metadata and return its `revocation_endpoint`, or
   * undefined (SSRF-blocked, unreachable, non-2xx, or not advertised).
   */
  private async fetchRevocationEndpoint(
    fetcher: FetchLike,
    asOrigin: string,
  ): Promise<string | undefined> {
    const metadataUrl = `${asOrigin}/.well-known/oauth-authorization-server`;
    try {
      const res = await fetcher(metadataUrl);
      if (!res.ok) return undefined;
      const meta = (await res.json()) as { revocation_endpoint?: unknown };
      if (typeof meta.revocation_endpoint === "string") {
        // The endpoint is a URL lifted from the (attacker-influenceable) AS
        // metadata *body* — an independent target from the metadata URL
        // the guarded fetch validated, and one we POST the refresh token + client_secret
        // to. Re-validate it against the same SSRF/scheme rules so a
        // malicious server can't point revocation at a private/metadata
        // address or a non-HTTPS host. A malformed or rejected endpoint
        // throws into the catch below → treated as "none advertised", which
        // matches this method's best-effort contract (local cleanup still
        // runs; upstream tokens lapse at their natural expiry).
        validateConnectorUrl(new URL(meta.revocation_endpoint), {
          allowInsecure: this.allowInsecureRemotes,
        });
        return meta.revocation_endpoint;
      }
    } catch (innerErr) {
      log.debug(
        "mcp",
        `[oauth] ${this.serverName} AS metadata fetch failed at ${metadataUrl}: ${
          innerErr instanceof Error ? innerErr.message : String(innerErr)
        }`,
      );
    }
    return undefined;
  }

  /**
   * Revoke the refresh + access tokens at the endpoint (RFC 7009), recording
   * per-token outcomes onto `result`. Revokes the refresh token first because
   * it's the longer-lived credential — even if access-token revocation races a
   * separate caller's request, the AS won't issue a fresh one once the RT is
   * gone. Never throws: a revocation error is logged and stashed on
   * `result.error` so disconnect continues to local cleanup.
   */
  private async revokeTokenPair(
    fetcher: FetchLike,
    endpoint: string,
    tokens: OAuthTokens,
    clientInfo: OAuthClientInformationMixed,
    result: { revoked: { access?: boolean; refresh?: boolean }; error?: string },
  ): Promise<void> {
    try {
      if (tokens.refresh_token) {
        result.revoked.refresh = await postRevoke(
          fetcher,
          endpoint,
          tokens.refresh_token,
          "refresh_token",
          clientInfo,
        );
      }
      if (tokens.access_token) {
        result.revoked.access = await postRevoke(
          fetcher,
          endpoint,
          tokens.access_token,
          "access_token",
          clientInfo,
        );
      }
    } catch (err) {
      result.error = err instanceof Error ? err.message : String(err);
      log.warn(
        `[oauth] ${this.serverName} revocation failed: ${result.error} (continuing with local cleanup)`,
      );
    }
  }
}
