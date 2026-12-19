import { type Context, Hono } from "hono";
import { oauthClientIdentity } from "../../brand/index.ts";
import { WORKSPACE_PRINCIPAL_ID } from "../../connectors/runtime/connection.ts";
import {
  ConnectorAlreadyConnectedError,
  ConnectorBusyError,
} from "../../connectors/runtime/lifecycle.ts";
import { IdentityConnectorStore } from "../../identity/connector-store.ts";
import { getBouncerMode } from "../../oauth/bouncer-config.ts";
import {
  MCP_CLIENT_METADATA_PATH,
  mcpClientMetadataDocument,
} from "../../oauth/client-metadata.ts";
import {
  ENVELOPE_VERSION,
  EnvelopeError,
  signEnvelope,
  verifyEnvelopeAsTenant,
} from "../../oauth/envelope.ts";
import {
  browserBindingMatches,
  buildFlowCookie,
  mintBrowserBinding,
  readFlowCookie,
} from "../../oauth/flow-binding.ts";
import { mcpAuthCallbackUrl } from "../../oauth/mcp-callback-url.ts";
import { assertFleetIdentityProvisioned } from "../../oauth/tenant-key-mint.ts";
import { log } from "../../observability/log.ts";
import {
  addBrowserBinding,
  type FlowOwner,
  flowBrowserBindings,
  peekFlow,
  refuseFlow,
  resolveWithCode,
  setFlowReturnWorkspace,
  takeScopeFallback,
} from "../../tools/oauth-flow-registry.ts";
import { requireAuth } from "../middleware/auth.ts";
import { requireWorkspace, WORKSPACE_ROUTE_PREFIX } from "../middleware/workspace.ts";
import type {
  OAuthClientMetadataDocumentResponse,
  OAuthInitiateResponse,
} from "../schemas/responses.ts";
import { type AppContext, type AppEnv, apiError, json } from "../types.ts";
import {
  connectorReturnUrl,
  type ReturnedConnection,
  resolveReturnTarget,
} from "./connectors-redirect.ts";
import { reinitiateParagraph } from "./oauth-error-page.ts";

/**
 * OAuth integration routes for outbound flows where NimbleBrain is the
 * client against a remote MCP server's authorization server.
 *
 * Two endpoints:
 *
 * - `POST /v1/workspaces/:wsId/mcp-auth/initiate` (workspace-authed):
 *   launches an interactive flow. Looks up the captured authorization URL on
 *   the connector's pending Connection, binds the caller's browser to the
 *   flow with a random `nb_oauth_state` cookie, which only this host can set
 *   (`src/oauth/flow-binding.ts`), and returns the URL the client should
 *   navigate the user's browser to. **POST-only** so a malicious
 *   `<img>` or prefetch can't trigger a flow, and a browser's write from
 *   another origin is refused (`rejectCrossSiteWrites`, on every route).
 *
 * - `GET /v1/mcp-auth/client-metadata.json` (unauthenticated): this
 *   instance's Client ID Metadata Document, fetched by an authorization
 *   server that takes a URL as the `client_id`.
 * - `GET /v1/mcp-auth/callback?code&state` (unauthenticated): the return
 *   leg of the OAuth dance. Looks up the pending flow in
 *   `oauth-flow-registry` by state and admits the request only when its
 *   `nb_oauth_state` cookie is one of the bindings an initiate recorded on
 *   that flow. The cookie never appears in a URL, so a leaked `state`
 *   alone cannot complete a flow. Then it resolves the flow with the code.
 *   Stays unauthenticated by design — the user just came back from the AS
 *   and the platform's own session may not be present in this navigation
 *   context.
 */
// The redirect URI the platform registers with remote authorization
// servers is resolved by the single source of truth in
// `src/oauth/mcp-callback-url.ts` (bouncer-aware). Re-exported here
// because the web shell reaches it via the `manage_connectors` tool and
// existing callers import it from this route module.
export { mcpAuthCallbackUrl };

export function mcpAuthRoutes(ctx: AppContext) {
  // Eagerly validate bouncer config (if any) so a misconfigured
  // deployment fails at server startup with a precise error, rather
  // than serving traffic until the first user clicks "connect" and
  // hitting a generic 500. Idempotent: returns the cached value on
  // subsequent calls in the route handlers below.
  getBouncerMode();
  // Same for the fleet: with an authorizer token endpoint set, a missing or
  // malformed tenant id or key refuses startup, since no fleet token can be minted
  // without them.
  assertFleetIdentityProvisioned();

  const app = new Hono<AppEnv>();

  // ── POST /v1/workspaces/:wsId/mcp-auth/initiate ───────────────────
  //
  // Workspace-authed. Body: { serverName }. Every URL connector
  // is workspace-scoped, so the principal is always `WORKSPACE_PRINCIPAL_ID`.
  // Personal connectors live on the identity plane, not here. Calls
  // `lifecycle.startAuth`, which is idempotent on double-click and tears
  // down stale sources (so disconnect → reconnect works without a
  // process restart).
  //
  // Auth + workspace middleware applied per-handler (not via .use("*"))
  // so the unauthenticated /callback below is unaffected. Hono's
  // sub-app `.use("*")` middleware applies to ALL routes under the
  // mount, which would otherwise gate /callback on authentication the
  // user's browser may not carry on a return-from-AS navigation.
  app.post(
    `${WORKSPACE_ROUTE_PREFIX}/mcp-auth/initiate`,
    requireAuth(ctx.authOptions),
    requireWorkspace(ctx),
    async (c) => {
      const parsed = await parseInitiateBody(c);
      if (parsed instanceof Response) return parsed;
      const { serverName } = parsed;

      const wsId = c.var.workspaceId;
      const lifecycle = ctx.runtime.getLifecycle();

      const instance = lifecycle.getInstance(serverName, wsId);
      if (!instance) {
        return apiError(404, "connector_not_found", `Connector "${serverName}" not installed.`);
      }

      // Every URL connector is workspace-scoped, so the workspace principal
      // is the only legal value here. `instance.oauthScope` is always
      // `"workspace"` or undefined.
      const principalId = WORKSPACE_PRINCIPAL_ID;

      const started = await startAuthorization(ctx, serverName, wsId, principalId);
      if (started instanceof Response) return started;
      // A null URL is the success signal: the source connected without an interactive
      // flow (provider-minted / already-authenticated) and is now running. Report it
      // so the UI refreshes state instead of redirecting to a nonexistent auth page,
      // rather than the old spurious 500 (#679).
      if (started === null) return json<OAuthInitiateResponse>({ authorizationUrl: null });

      // In bouncer mode the outbound URL carries a signed-envelope wrapping
      // of the SDK-built inner `state`; the flow is keyed on the inner one.
      const prepared = prepareAuthorization(started, serverName, wsId);
      if (prepared instanceof Response) return prepared;
      const { authorizationUrl, state } = prepared;
      return answerWithBinding(state, authorizationUrl, serverName, wsId);
    },
  );

  // ── POST /v1/mcp-auth/initiate-identity ───────────────────────────
  // The identity-plane sibling of `/initiate`: connect a PERSONAL connector on
  // the caller's own identity (the "Connect" click from the profile). No
  // workspace — the connector is resolved from the caller's `connectors.json`
  // and its OAuth binds `{type:"user"}`. Same cookie-bound state + callback as
  // the workspace flow. The callback lands the user on the Plugins page of
  // `returnWorkspaceId` when the body names one (the sign-in started there),
  // reopening the chat on `returnConversationId` when it names one too, else on
  // `/profile/connectors`.
  app.post("/v1/mcp-auth/initiate-identity", requireAuth(ctx.authOptions), async (c) => {
    const parsed = await parseInitiateBody(c);
    if (parsed instanceof Response) return parsed;
    const { serverName } = parsed;

    const userId = ctx.runtime.resolveRequestUserId(c.var.identity);
    const returnTarget = await resolveReturnTarget(ctx.workspaceStore, ctx.runtime, parsed, userId);
    if (returnTarget instanceof Response) return returnTarget;

    // Not-installed is a client error (404), not a server failure — mirror the
    // workspace `/initiate`'s `getInstance`→404. `startIdentityAuthorization`
    // reserves the generic 500 for genuine SDK / DNS / TLS failures.
    const installed = await new IdentityConnectorStore({
      workDir: ctx.runtime.getWorkDir(),
    }).get(userId, serverName);
    if (!installed) {
      return apiError(
        404,
        "connector_not_found",
        `"${serverName}" is not one of your personal connectors.`,
      );
    }

    const started = await startIdentityAuthorization(ctx, serverName, userId);
    if (started instanceof Response) return started;
    // A null URL is the success signal: connected without an interactive flow
    // (already authenticated). Report it so the UI refreshes state instead of
    // redirecting to nothing (#679).
    if (started === null) return json<OAuthInitiateResponse>({ authorizationUrl: null });

    const prepared = prepareAuthorization(started, serverName, `user:${userId}`);
    if (prepared instanceof Response) return prepared;
    const { authorizationUrl, state } = prepared;
    if (returnTarget) {
      setFlowReturnWorkspace(state, returnTarget.wsId, returnTarget.conversationId);
    }
    return answerWithBinding(state, authorizationUrl, serverName, `user:${userId}`);
  });

  // ── GET /v1/mcp-auth/client-metadata.json ─────────────────────────
  //
  // Unauthenticated: an authorization server fetches it, with no credential,
  // when a flow gives this URL as its `client_id`. It names the instance and
  // its callback and holds nothing secret. 404 when the instance offers no
  // document (`mcpClientMetadataUrl`), so a server never reads one this
  // instance would not send.
  app.get(MCP_CLIENT_METADATA_PATH, (c) => {
    const document = mcpClientMetadataDocument(oauthClientIdentity());
    if (!document) return c.notFound();
    // Short-lived: a changed callback or name must reach a server that
    // caches the document within minutes, not a day.
    return json<OAuthClientMetadataDocumentResponse>(document, 200, {
      "Cache-Control": "public, max-age=300",
    });
  });

  // ── GET /v1/mcp-auth/callback ─────────────────────────────────────
  //
  // Unauthenticated. Verifies the cookie matches before resolving the
  // flow. Returns minimal HTML in either branch so the user sees a clean
  // confirmation / error page.
  //
  // Every terminal outcome is logged exactly once, here or in
  // {@link answerProviderRefusal}, which settles a refused flow — see
  // {@link logCallbackOutcome} for why they own that rather than the
  // helpers they call.
  app.get("/v1/mcp-auth/callback", (c) => {
    // Belt-and-suspenders: an intermediate proxy caching the success page
    // (with `?code=...` in the URL) in a shared cache space is a classic
    // OAuth footgun. Codes are single-use so the real boundary is the
    // flow registry, but explicitly marking the response non-cacheable
    // kills the class entirely.
    c.header("Cache-Control", "no-store");
    c.header("Pragma", "no-cache");

    const params = readCallbackParams(c);
    if (isCallbackFailure(params)) {
      if (params.outcome !== "provider_error") return refuse(params);
      return answerProviderRefusal(c, params);
    }
    const { code, wireState, iss } = params;

    const state = sessionFlow(c, wireState);
    if (isCallbackFailure(state)) return refuse(state);

    // Recover the flow's owner *before* resolving (which deletes the registry
    // entry), so we can land the user back on the right page — a workspace
    // connector's settings page vs the user's profile. Synchronous +
    // single-process, so the peek can't race the resolve below.
    const flow = peekFlow(state);
    if (!resolveWithCode(state, code, iss)) {
      logCallbackOutcome("unknown_flow", { flow: flowId(state) });
      return c.html(
        "<html><body><h3>Unknown or expired OAuth flow.</h3>" +
          `${reinitiateParagraph()}</body></html>`,
        404,
      );
    }

    logCallbackOutcome("resolved", { flow: flowId(state), owner: flow?.owner.kind });
    return redirectHome(c, flow);
  });

  return app;
}

// ── /initiate + /callback concern helpers ─────────────────────────
//
// Each returns either its success value or a ready-to-send `Response`
// (guards return `Response | null`); the handler forwards the
// `Response` (`instanceof Response`) and otherwise proceeds. The
// validation order and every status code / error string are the same
// as an inline implementation — these only move code, not behavior.

/**
 * Parse an initiate body: `serverName` must be a non-empty string, else an error
 * Response. `returnWorkspaceId` and `returnConversationId` are passed through
 * unread; only the personal initiate takes them (`resolveReturnTarget`).
 */
async function parseInitiateBody(
  c: Context<AppEnv>,
): Promise<
  { serverName: string; returnWorkspaceId: unknown; returnConversationId: unknown } | Response
> {
  let body: { serverName?: unknown; returnWorkspaceId?: unknown; returnConversationId?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return apiError(400, "bad_request", "Body must be JSON.");
  }
  const serverName = typeof body.serverName === "string" ? body.serverName : "";
  if (!serverName) {
    return apiError(400, "bad_request", "serverName is required.");
  }
  return {
    serverName,
    returnWorkspaceId: body.returnWorkspaceId,
    returnConversationId: body.returnConversationId,
  };
}

/**
 * Start the outbound OAuth flow via the connector lifecycle, returning the SDK
 * authorization URL, `null` when the source connected without an interactive flow
 * (provider-minted / already-authenticated — a success, not a failure; #679), or
 * an error Response.
 */
async function startAuthorization(
  ctx: AppContext,
  serverName: string,
  wsId: string,
  principalId: string,
): Promise<string | null | Response> {
  try {
    const callbackUrl = mcpAuthCallbackUrl();
    const result = await ctx.runtime.getLifecycle().startAuth(serverName, wsId, principalId, {
      workDir: ctx.runtime.getWorkDir(),
      callbackUrl,
      allowInsecureRemotes: ctx.runtime.getAllowInsecureRemotes(),
    });
    return result.authorizationUrl;
  } catch (err) {
    if (err instanceof ConnectorAlreadyConnectedError) {
      return apiError(
        409,
        "connector_already_connected",
        "This connector is already connected. Sign out before connecting another account.",
      );
    }
    // Don't leak SDK / DNS / TLS details in the response body.
    // Workspace-authed callers, but the surface is wide and the
    // body crosses trust boundaries (proxies, browser dev tools,
    // HAR export). Log raw server-side; return a generic shape.
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`[mcp-auth] startAuth failed for ${serverName} in ${wsId}: ${msg}`);
    return apiError(
      500,
      "auth_start_failed",
      "Failed to start OAuth flow. Check server logs for details.",
    );
  }
}

/**
 * Begin an interactive identity-plane OAuth flow, returning the authorization URL,
 * `null` when the connector connected without an interactive flow (already
 * authenticated — a success; #679), or an error Response.
 */
async function startIdentityAuthorization(
  ctx: AppContext,
  serverName: string,
  userId: string,
): Promise<string | null | Response> {
  try {
    const result = await ctx.runtime.getLifecycle().startIdentityAuth(serverName, userId, {
      workDir: ctx.runtime.getWorkDir(),
      allowInsecureRemotes: ctx.runtime.getAllowInsecureRemotes(),
    });
    return result.authorizationUrl;
  } catch (err) {
    // A concurrent Connect / dispatch already holds the start gate for this
    // connector. Retriable and not a server fault — return a 409 with a
    // Retry-After so the client backs off, rather than a 500 that tells the
    // user to read logs.
    if (err instanceof ConnectorBusyError) {
      return apiError(
        409,
        "connector_busy",
        "A connection for this connector is already in progress. Retry shortly.",
        undefined,
        { "Retry-After": "2" },
      );
    }
    // Don't leak SDK / DNS / TLS details in the response body (same posture as
    // startAuthorization above). Log raw server-side; return a generic shape.
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`[mcp-auth] startIdentityAuth failed for ${serverName} (user ${userId}): ${msg}`);
    return apiError(
      500,
      "auth_start_failed",
      "Failed to start OAuth flow. Check server logs for details.",
    );
  }
}

/** Parse the SDK authorization URL, extract its `state`, and (in bouncer mode) wrap that state in a signed envelope — returning the final URL and inner state, or an error Response. */
function prepareAuthorization(
  authorizationUrl: string,
  serverName: string,
  flowContext: string,
): { authorizationUrl: string; state: string } | Response {
  let urlObj: URL;
  try {
    urlObj = new URL(authorizationUrl);
  } catch {
    return apiError(500, "internal_error", "Captured authorization URL is invalid.");
  }
  const state = urlObj.searchParams.get("state");
  if (!state) {
    return apiError(
      500,
      "internal_error",
      "Authorization URL is missing required state parameter.",
    );
  }

  // In bouncer mode, wrap the SDK-generated state in a signed
  // envelope so the bouncer can route the callback back to this
  // tenant. The inner state is what's bound to the cookie and what
  // `oauth-flow-registry` is keyed on — both unchanged. The vendor
  // sees only the wrapped value.
  const bouncer = getBouncerMode();
  if (!bouncer) {
    return { authorizationUrl, state };
  }
  try {
    const wrapped = signEnvelope({
      tid: bouncer.tid,
      inner: state,
      tenantKey: bouncer.tenantKey,
    });
    urlObj.searchParams.set("state", wrapped);
    return { authorizationUrl: urlObj.toString(), state };
  } catch (err) {
    // signEnvelope rejects inputs that violate the envelope's
    // own contract (oversize inner, invalid tid). Both are
    // pre-validated above (tid at config load, inner from the
    // SDK), so reaching here implies a regression elsewhere.
    // Match the error posture of the startAuth catch above:
    // log the cause, surface a generic 500.
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`[mcp-auth] envelope wrap failed for ${serverName} (${flowContext}): ${msg}`);
    return apiError(500, "internal_error", "Failed to wrap OAuth state.");
  }
}

const OAUTH_STATE_COOKIE = "nb_oauth_state";
/** Seconds the binding cookie lives: the flow registry's TTL. */
const BINDING_COOKIE_MAX_AGE = 900;

/** Serialize the `__Host-nb_oauth_state` flow cookie. */
function buildOAuthStateCookie(value: string, maxAge: number): string {
  return buildFlowCookie(OAUTH_STATE_COOKIE, value, maxAge);
}

/**
 * Bind the caller's browser to the pending flow for `state` and answer the
 * initiate with the authorization URL and the binding cookie. Every initiate
 * that hands out the URL mints its own binding, so a second member joining a
 * pending workspace flow, or a person resuming their own sign-in, gets a
 * cookie that completes it. A 500 when no flow is pending for `state`: the
 * provider registers the flow before it reports the URL, so a missing one is
 * a flow that ended between the two, and the person connects again.
 */
function answerWithBinding(
  state: string,
  authorizationUrl: string,
  serverName: string,
  flowContext: string,
): Response {
  const binding = mintBrowserBinding();
  if (!addBrowserBinding(state, binding.bindingHash)) {
    log.warn(`[mcp-auth] no pending flow to bind for ${serverName} (${flowContext})`);
    return apiError(
      500,
      "auth_start_failed",
      "The sign-in ended before it started. Connect again.",
    );
  }
  return json<OAuthInitiateResponse>({ authorizationUrl }, 200, {
    "Set-Cookie": buildOAuthStateCookie(binding.cookieValue, BINDING_COOKIE_MAX_AGE),
  });
}

/**
 * Terminal outcomes of the callback leg. Each is logged exactly once, because
 * the absence of a line is itself the diagnosis: a connector that never
 * connects is either a user who never came back from the vendor — nothing
 * arrives at all — or a callback that one of these checks refused. Those have
 * opposite causes and opposite owners, and the log line is what separates them.
 */
type CallbackOutcome =
  | "resolved"
  | "scope_fallback"
  | "unknown_flow"
  | "cookie_mismatch"
  | "envelope_missing"
  | "envelope_invalid"
  | "missing_params"
  | "provider_error";

/** A refused callback: the response to send, which check refused it, and any fields worth logging. */
interface CallbackFailure {
  response: Response;
  outcome: CallbackOutcome;
  fields?: Record<string, unknown>;
}

function isCallbackFailure(v: unknown): v is CallbackFailure {
  return typeof v === "object" && v !== null && "outcome" in v && "response" in v;
}

/**
 * Number of leading `state` characters used as the flow's log id. Matches the
 * prefix `oauth-flow-registry`'s TTL message carries, so a callback line and
 * the expiry of the same flow correlate.
 */
const FLOW_ID_CHARS = 8;

function flowId(state: string): string {
  return state.slice(0, FLOW_ID_CHARS);
}

/**
 * Log one terminal outcome of the callback.
 *
 * **Never logs `code`, `state`, or the cookie.** An authorization code is a
 * live credential, the full state is the flow's key, and the cookie is the
 * browser binding that admits a callback. The `flow` field is a truncated
 * state prefix: enough to identify a flow across log lines, not enough to be
 * used as one.
 *
 * The handler calls this rather than each helper logging its own refusal, so
 * one read of the route shows every outcome and its level, and a new branch
 * cannot quietly ship unlogged.
 */
function logCallbackOutcome(outcome: CallbackOutcome, fields: Record<string, unknown> = {}): void {
  const message = `[mcp-auth] callback ${outcome}`;
  const structured = { event: "mcp_auth.callback", outcome, ...fields };
  if (outcome === "resolved" || outcome === "scope_fallback") log.info(message, structured);
  else log.warn(message, structured);
}

/** Log a refusal and return its response — the handler's one-line exit for every failure branch. */
function refuse(failure: CallbackFailure, extra: Record<string, unknown> = {}): Response {
  logCallbackOutcome(failure.outcome, { ...extra, ...failure.fields });
  return failure.response;
}

/** Read `code` / `state` / `iss` from the callback query, surfacing the provider `error` param or missing params as a refusal. */
function readCallbackParams(
  c: Context<AppEnv>,
): { code: string; wireState: string; iss?: string } | CallbackFailure {
  const code = c.req.query("code");
  const wireState = c.req.query("state");
  // RFC 9207's issuer identifier. Passed through untouched: the SDK compares it
  // to the discovered issuer before redeeming the code.
  const iss = c.req.query("iss");
  const error = c.req.query("error");

  if (error) {
    return {
      outcome: "provider_error",
      // The vendor's own error code (`access_denied`, `invalid_scope`, …) is
      // not a secret and is the whole diagnosis when a user declines consent.
      // Truncated so a hostile query can't write an unbounded log line.
      fields: { providerError: error.slice(0, 64) },
      response: c.html(
        `<html><body><h3>Authorization failed</h3><pre>${escapeHtml(error)}</pre></body></html>`,
        400,
      ),
    };
  }
  if (!code || !wireState) {
    return { outcome: "missing_params", response: c.text("missing code or state", 400) };
  }
  return iss === undefined ? { code, wireState } : { code, wireState, iss };
}

/**
 * Answer a callback the authorization server refused (`?error=`).
 *
 * The session that began the flow settles it: an `invalid_scope` refusal is
 * retried once on the flow's fallback, and any other refusal, or a refusal of
 * the fallback, ends the flow. Ending it is what frees the connector: its
 * start waits on the flow, so a flow left pending holds the connection in
 * "connecting", and a personal connector's Connect at 409, until the TTL.
 *
 * The browser binding is checked like a code's before anything is taken or
 * ended, so a callback from a browser the flow did not bind settles nothing.
 */
function answerProviderRefusal(c: Context<AppEnv>, refusal: CallbackFailure): Response {
  const error = c.req.query("error") ?? "";
  const wireState = c.req.query("state");
  const flow = wireState ? sessionFlow(c, wireState) : null;
  if (flow === null || isCallbackFailure(flow)) {
    // No flow pending for the state: the provider's refusal is the diagnosis,
    // and it ended nothing.
    if (flow?.outcome === "unknown_flow") {
      return refuse(refusal, { ...flow.fields, flowEnded: false });
    }
    // Which check failed is the diagnosis only where the callback asked for
    // something (the fallback); otherwise the provider's refusal is.
    return refuse(flow !== null && error === "invalid_scope" ? flow : refusal);
  }

  const retry = error === "invalid_scope" ? retryWithoutIdentityScopes(flow) : null;
  if (retry && !isCallbackFailure(retry)) {
    logCallbackOutcome("scope_fallback", { flow: flowId(flow) });
    return c.redirect(retry.authorizationUrl, 302);
  }
  const flowEnded = refuseFlow(flow, error);
  return refuse(retry ?? refusal, { flow: flowId(flow), flowEnded });
}

/**
 * The flow a callback's state names, once the request's cookie is one of the
 * flow's browser bindings; otherwise the check that refused it.
 */
function sessionFlow(c: Context<AppEnv>, wireState: string): string | CallbackFailure {
  const state = recoverInnerState(c, wireState);
  if (isCallbackFailure(state)) return state;
  const mismatch = verifyBrowserBinding(c, state);
  if (mismatch) return { ...mismatch, fields: { ...mismatch.fields, flow: flowId(state) } };
  return state;
}

/**
 * The retry for an `invalid_scope` refusal: the flow's fallback, the same
 * authorize request without the identity scopes the provider added (`openid`,
 * `email`), which a server may advertise and still refuse to this client. Same
 * state and PKCE challenge, so the same cookie and pending flow carry on, and
 * the fallback is taken once, so a second refusal ends the flow. Returns null
 * when there is no fallback to take, and the failure when the one taken could
 * not be sent.
 */
function retryWithoutIdentityScopes(
  state: string,
): { authorizationUrl: string; state: string } | CallbackFailure | null {
  const url = takeScopeFallback(state);
  if (!url) return null;
  const prepared = prepareAuthorization(url, "callback", flowId(state));
  if (prepared instanceof Response) {
    return {
      outcome: "provider_error",
      fields: { providerError: "invalid_scope" },
      response: prepared,
    };
  }
  return prepared;
}

/** Recover the inner OAuth state: unwrap the signed envelope in bouncer mode (rejecting an unwrapped or invalid envelope), else the wire state verbatim. Returns the inner state or a refusal. */
function recoverInnerState(c: Context<AppEnv>, wireState: string): string | CallbackFailure {
  // In bouncer mode the URL state arrives wrapped — unwrap it to
  // recover the inner state, which is what the cookie binding and
  // flow registry are keyed on. In direct mode (single-instance
  // self-hosts) the wire state is the inner state. We refuse to
  // unwrap an inner-shaped state in bouncer mode: a callback that
  // bypassed the bouncer is either a stale flow from before bouncer
  // mode was enabled (rare, user should re-initiate) or an attacker
  // probing the platform's direct hostname.
  const bouncer = getBouncerMode();
  if (!bouncer) {
    return wireState;
  }
  if (!wireState.startsWith(`${ENVELOPE_VERSION}.`)) {
    return {
      outcome: "envelope_missing",
      response: c.html(
        "<html><body><h3>Authorization state envelope missing.</h3>" +
          `${reinitiateParagraph()}</body></html>`,
        400,
      ),
    };
  }
  try {
    const payload = verifyEnvelopeAsTenant({
      wire: wireState,
      tenantKey: bouncer.tenantKey,
      expectedTid: bouncer.tid,
    });
    return payload.inner;
  } catch (err) {
    // Log the specific failure code for ops, but show the user a
    // generic message — leaking which check failed gives an attacker
    // an oracle for probing the envelope format.
    const code = err instanceof EnvelopeError ? err.code : "unknown";
    return {
      outcome: "envelope_invalid",
      // The specific check that failed goes to the operator, never to the
      // user: naming it in the page would hand an attacker an oracle for
      // probing the envelope format.
      fields: { reason: code },
      response: c.html(
        "<html><body><h3>Authorization session invalid.</h3>" +
          `${reinitiateParagraph()}</body></html>`,
        400,
      ),
    };
  }
}

/**
 * Refuse unless a flow is pending for `state` and the request's
 * `nb_oauth_state` cookie is one of the browser bindings recorded on it;
 * null when it is. Nothing in the callback URL can satisfy this: the cookie
 * value is a random secret an initiate gave this browser, and the flow holds
 * only its hash.
 */
function verifyBrowserBinding(c: Context<AppEnv>, state: string): CallbackFailure | null {
  const bindings = flowBrowserBindings(state);
  if (!bindings) {
    return {
      outcome: "unknown_flow",
      response: c.html(
        "<html><body><h3>Unknown or expired OAuth flow.</h3>" +
          `${reinitiateParagraph()}</body></html>`,
        404,
      ),
    };
  }
  const cookieHeader = c.req.header("cookie");
  if (!browserBindingMatches(cookieHeader, OAUTH_STATE_COOKIE, bindings)) {
    const cookieValue = readFlowCookie(cookieHeader, OAUTH_STATE_COOKIE);
    return {
      outcome: "cookie_mismatch",
      // Whether the state cookie was absent or present-but-wrong separates a
      // browser that dropped it (a third-party-cookie or cross-origin return)
      // from a genuine session mismatch. Neither value is logged.
      //
      // The key is `binding`, not `cookie`: the JSON sink redacts by key name
      // (`SECRET_KEY` in `observability/log.ts` matches "cookie" as a
      // substring), so a field called `cookie` reads fine in pretty dev output
      // and arrives as "[redacted]" on a deployed pod — the one place the
      // distinction is needed.
      fields: { binding: cookieValue ? "mismatched" : "absent" },
      response: c.html(
        "<html><body><h3>Authorization session mismatch.</h3>" +
          `${reinitiateParagraph()}</body></html>`,
        400,
      ),
    };
  }
  return null;
}

/**
 * Clear the one-shot state cookie and send the browser back to the Plugins page
 * the sign-in started from, naming the connector that connected and whose it
 * is. The page confirms it; the callback draws nothing, so the confirmation is
 * in the app's own theme.
 */
function redirectHome(
  c: Context<AppEnv>,
  flow: {
    owner: FlowOwner;
    serverName: string;
    returnWsId?: string;
    returnConversationId?: string;
  } | null,
): Response {
  // Clear the one-shot state cookie so the callback URL can't be replayed.
  c.header("Set-Cookie", buildOAuthStateCookie("", 0));

  // A workspace connector returns to its own workspace; a personal one to the
  // workspace its sign-in was started from (reopening the conversation it was
  // started in, if any), else the profile. `flow` is
  // non-null here (resolveWithCode succeeded just above, so the flow existed
  // when we peeked it).
  const owner = flow?.owner;
  const returnWsId = owner?.kind === "workspace" ? owner.wsId : flow?.returnWsId;
  const connected: ReturnedConnection | undefined = flow
    ? { serverName: flow.serverName, owner: owner?.kind === "workspace" ? "workspace" : "person" }
    : undefined;
  const returnConversationId = owner?.kind === "workspace" ? undefined : flow?.returnConversationId;
  return c.redirect(connectorReturnUrl(returnWsId, connected, returnConversationId), 302);
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return ch;
    }
  });
}
