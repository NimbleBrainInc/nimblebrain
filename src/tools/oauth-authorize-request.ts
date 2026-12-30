/**
 * The authorize request a connector's sign-in sends: what NimbleBrain adds to
 * the URL the MCP SDK builds, in one order, and what it takes back out when a
 * server refuses. `WorkspaceOAuthProvider` sends the request this builds. The
 * catalog probe (`scripts/check-catalog-dcr.ts`) sends the same one to learn
 * how a vendor answers it, so a change here changes both, and neither can
 * build a request the other does not.
 *
 * Pure: no I/O and no flow state. The caller reads the server's identity
 * metadata and owns the flow.
 */

import { type IdentityMetadata, identityScopesToAdd } from "./oauth-identity.ts";

/** What a connector's configuration says about its authorize request. */
export interface AuthorizeRequestConfig {
  /** Configured scopes (a catalog entry's `requiredScopes`): the whole grant when present. */
  scopes?: string[];
  /** Extra authorize parameters, set as written; a `prompt` here is the operator's. */
  additionalAuthorizationParams?: Record<string, string>;
}

/** What the request is built for, beyond the connector's configuration. */
export interface AuthorizeRequestContext {
  /**
   * Whether a person will see the request. A background start and the headless
   * probe show it to no one, so it does not ask for a fresh login.
   */
  personWillSee: boolean;
  /**
   * The authorization server's identity metadata. Read only when no scopes are
   * configured: configured scopes decide the grant without it.
   */
  identity: IdentityMetadata | undefined;
}

/** What `buildSignInAuthorizeRequest` added that a server may refuse. */
export interface AuthorizeAdditions {
  /** `login` joined `prompt`. A server may refuse it with `invalid_request`. */
  freshLogin: boolean;
  /** Why `login` did not join, when it did not. */
  noFreshLogin?: "unseen" | "operator-prompt" | "prompt-set" | "not-openid";
  /**
   * The scope before the identity scopes joined it, or `null` when none did. A
   * server may refuse them with `invalid_scope`.
   */
  scopeBeforeIdentity: string | null;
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
 * `none`, which admits no other value (OIDC Core §3.1.2.1).
 */
function applyConfiguredScopes(url: URL, scopes: string[] | undefined): void {
  if (!scopes || scopes.length === 0) return;
  url.searchParams.set("scope", scopes.join(" "));
  const prompt = promptValues(url);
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
 * Ask an OpenID Connect server to authenticate the person again (`login` in
 * `prompt`, OIDC Core §3.1.2.1), and say why not when it does not. An
 * authorization server keeps its own browser session, which Sign out and
 * Remove cannot end, so a request without it signs the person back in as the
 * account they left, on a consent screen that may offer no other.
 *
 * Left alone: a request no person will see, an operator's own `prompt`,
 * `prompt=none`, which admits no other value, and a server that is not asked
 * for OpenID Connect, where `prompt` is undefined: the configured scopes leave
 * `openid` out, or, with none configured, the server does not advertise it.
 */
function joinFreshLogin(
  url: URL,
  config: AuthorizeRequestConfig,
  context: AuthorizeRequestContext,
): AuthorizeAdditions["noFreshLogin"] {
  if (!context.personWillSee) return "unseen";
  if (config.additionalAuthorizationParams?.prompt !== undefined) return "operator-prompt";
  const prompt = promptValues(url);
  if (prompt.includes("none") || prompt.includes("login")) return "prompt-set";
  const oidc =
    config.scopes && config.scopes.length > 0
      ? config.scopes.includes("openid")
      : context.identity?.scopesSupported.includes("openid");
  if (!oidc) return "not-openid";
  url.searchParams.set("prompt", ["login", ...prompt].join(" "));
  return undefined;
}

/**
 * Turn the SDK-built authorize `url` into the request sign-in sends, in place,
 * and report what was added that a server may refuse:
 *
 * 1. Every `additionalAuthorizationParams` key, as written (e.g. Google's
 *    `access_type=offline`). Reserved keys are refused where a connector's
 *    configuration is read, so none can overwrite `client_id`, `state` or PKCE.
 * 2. The configured scopes in place of the SDK's (`applyConfiguredScopes`).
 * 3. `login` in `prompt`, for a person signing in to an OpenID Connect server.
 * 4. The identity scopes (`openid`, and `email` where advertised), when no
 *    scopes are configured and the URL carries a scope, so the connection can
 *    name its account. The SDK takes its scope from the resource's challenge
 *    or metadata, which name the resource's scopes and not OIDC's. Configured
 *    scopes are the whole grant the operator chose, so nothing joins them, and
 *    a URL with no scope asks for the server's default grant, which identity
 *    scopes alone would narrow.
 */
export function buildSignInAuthorizeRequest(
  url: URL,
  config: AuthorizeRequestConfig,
  context: AuthorizeRequestContext,
): AuthorizeAdditions {
  for (const [key, value] of Object.entries(config.additionalAuthorizationParams ?? {})) {
    url.searchParams.set(key, value);
  }
  applyConfiguredScopes(url, config.scopes);
  const noFreshLogin = joinFreshLogin(url, config, context);
  let scopeBeforeIdentity: string | null = null;
  if (!config.scopes || config.scopes.length === 0) {
    const scope = url.searchParams.get("scope");
    const add = identityScopesToAdd(scope, context.identity);
    if (add.length > 0) {
      url.searchParams.set("scope", [scope, ...add].join(" "));
      scopeBeforeIdentity = scope;
    }
  }
  return {
    freshLogin: noFreshLogin === undefined,
    ...(noFreshLogin ? { noFreshLogin } : {}),
    scopeBeforeIdentity,
  };
}

/**
 * Take out of `request` the addition a server's refusal names, and out of
 * `remaining` so each is left out once: the identity scopes on `invalid_scope`,
 * the fresh login on `invalid_request`. Says which, or `null` when the error
 * names nothing still in the request, which ends the sign-in. A sign-in that
 * goes on without `openid` names no account, and one that goes on without
 * `login` may resume the server's session.
 */
export function leaveOutRefused(
  request: URL,
  remaining: AuthorizeAdditions,
  error: string,
): "identity-scopes" | "fresh-login" | null {
  if (error === "invalid_scope" && remaining.scopeBeforeIdentity !== null) {
    request.searchParams.set("scope", remaining.scopeBeforeIdentity);
    remaining.scopeBeforeIdentity = null;
    return "identity-scopes";
  }
  if (error === "invalid_request" && remaining.freshLogin) {
    removePromptValue(request, "login");
    remaining.freshLogin = false;
    return "fresh-login";
  }
  return null;
}
