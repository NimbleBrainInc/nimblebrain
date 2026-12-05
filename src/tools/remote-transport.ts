import type { FetchLike, OAuthClientProvider, Transport } from "@modelcontextprotocol/client";
import { SSEClientTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { RemoteTransportConfig } from "../connectors/runtime/types.ts";
import { isMintedFleetSource } from "../oauth/minted-credential-provider.ts";
import { getCredentialProvider } from "./credential-provider.ts";
import { type CredentialValue, isCredentialRef } from "./credential-ref.ts";
import { createCredentialRequiredFetch } from "./credential-required-fetch.ts";
import { type CredentialScope, resolveCredentialValue } from "./credential-store.ts";
import { createInBandAuthRejectionFetch } from "./in-band-auth-rejection-fetch.ts";
import { createOAuthRefreshFetch } from "./oauth-refresh-fetch.ts";
import { createResponseBudgetFetch } from "./response-budget.ts";
import { createSingleSendFetch } from "./single-send.ts";
import { createSsrfGuardedFetch } from "./ssrf-guarded-fetch.ts";

/** One outgoing header as config declares it: the secret itself, or a reference to one. */
interface HeaderSource {
  name: string;
  value: CredentialValue;
  /** Prepended to the resolved value — `Bearer ` for bearer auth. */
  prefix?: string;
}

/** Every header config puts on a request (arbitrary + static auth), in the order a later one wins. */
function headerSources(config?: RemoteTransportConfig): HeaderSource[] {
  const sources: HeaderSource[] = Object.entries(config?.headers ?? {}).map(([name, value]) => ({
    name,
    value,
  }));
  if (config?.auth?.type === "bearer") {
    sources.push({ name: "Authorization", value: config.auth.token, prefix: "Bearer " });
  } else if (config?.auth?.type === "header") {
    sources.push({ name: config.auth.name, value: config.auth.value });
  }
  return sources;
}

/**
 * Resolve header sources to values, dereferencing any `{ ref: "credential", key }`
 * against the connection's own workspace.
 *
 * Workspace scope is not a parameter: a connection belongs to exactly one
 * workspace, and that is the only scope a tenant-editable `workspace.json` may
 * reach. A reference with no workspace in scope is refused rather than resolved
 * somewhere else — the alternative is a header silently filled from another
 * tenant's key.
 */
async function resolveHeaderSources(
  sources: readonly HeaderSource[],
  workspaceId?: string,
): Promise<Record<string, string>> {
  const scope: CredentialScope | undefined = workspaceId
    ? { kind: "workspace", wsId: workspaceId }
    : undefined;

  /** Dereference one header value, naming the header in the audit trail. */
  const resolve = async (value: CredentialValue, headerName: string): Promise<string> => {
    if (!isCredentialRef(value)) return value;
    if (!scope) {
      throw new Error(
        `[remote-transport] header "${headerName}" references credential ` +
          `"${value.key}" but the connection has no workspace; a credential ` +
          "reference resolves only at the connection's own workspace scope",
      );
    }
    return resolveCredentialValue(value, scope, {
      caller: "transport:header",
      purpose: `outbound MCP request header ${headerName}`,
    });
  };

  const headers: Record<string, string> = {};
  for (const source of sources) {
    headers[source.name] = `${source.prefix ?? ""}${await resolve(source.value, source.name)}`;
  }
  return headers;
}

/** Build the outgoing header map (arbitrary + static auth), every reference resolved now. */
function buildRequestHeaders(
  config?: RemoteTransportConfig,
  workspaceId?: string,
): Promise<Record<string, string>> {
  return resolveHeaderSources(headerSources(config), workspaceId);
}

/**
 * Wrap a transport's `fetch` so the connector's headers go to the connector's
 * own origin and nowhere else, filling in only names the SDK left unset.
 *
 * A header the SDK built wins over a connector header of the same name. The SDK
 * sets the protocol's own headers (`Accept`, `Content-Type`, `Last-Event-ID`,
 * an OAuth request's client authentication, the OAuth bearer), and a connector
 * value in their place breaks the request rather than configuring it.
 *
 * Only on the connector's origin. The SDK sends OAuth discovery, client
 * registration, and token exchange and refresh through this same fetch, and it
 * merges `requestInit.headers` into every one of them. An authorization server
 * on another origin has no claim on anything the workspace configured for the
 * connector, so no connector header rides `requestInit`; each is applied here.
 * The rule is the origin, not the request's purpose: an authorization server on
 * the connector's own origin receives them, as the connector does.
 *
 * `fixed` is resolved at build: literal values and a provider's static headers.
 * A credential reference names a value the workspace can replace at any time,
 * and a live source can outlive a rotation by days, so `referenced` is resolved
 * as each request is sent. That is the rule the hooks forward and the
 * `credential` provider already follow: a `put` reaches the next request, and a
 * deleted key fails the next request naming the key.
 *
 * Outermost, over the redirect guard, so one request is one resolve however many
 * same-origin hops it follows. The inner fetch (minting, OAuth-refresh) sees
 * these headers in `init` and keeps them, as it keeps the SDK's own.
 */
function createConnectorHeaderFetch(
  baseFetch: FetchLike,
  fixed: Readonly<Record<string, string>>,
  referenced: readonly HeaderSource[],
  endpoint: URL,
  workspaceId?: string,
): FetchLike {
  return async (input, init) => {
    if (new URL(input.toString()).origin !== endpoint.origin) return baseFetch(input, init);
    const headers = new Headers(init?.headers);
    const fill = (entries: Record<string, string>) => {
      for (const [name, value] of Object.entries(entries)) {
        if (!headers.has(name)) headers.set(name, value);
      }
    };
    fill(fixed);
    fill(await resolveHeaderSources(referenced, workspaceId));
    return baseFetch(input, { ...init, headers });
  };
}

/** Resolve a `provider`-auth credential: merge its headers into `headers` and return its minting fetch. */
function applyProviderAuth(
  config: RemoteTransportConfig | undefined,
  headers: Record<string, string>,
  workspaceId?: string,
): FetchLike | undefined {
  // Provider-backed machine-plane auth: a named credential provider produces a
  // `fetch` (or headers) for this connection. NOT a static header (the built-in
  // `minted` provider re-mints a short-lived token on expiry / 401) and NOT
  // OAuth (no interactive flow). The provider + its `config` are opaque here;
  // the kernel just asks for a credential. Fail loud if the named provider isn't
  // registered — a downstream 401 would not name the cause.
  if (config?.auth?.type !== "provider") return undefined;

  const provider = getCredentialProvider(config.auth.provider);
  if (!provider) {
    throw new Error(
      `transport auth provider "${config.auth.provider}" is not registered ` +
        "(call registerBuiltinCredentialProviders() at the composition root)",
    );
  }

  const credential = provider.credentialFor(workspaceId, config.auth.config);
  if (credential.headers) {
    for (const [k, v] of Object.entries(credential.headers)) headers[k] = v;
  }
  return credential.fetch;
}

/**
 * The credential one connection presents, resolved from its transport config:
 * static headers plus, for `provider` auth, the fetch wrapper that mints and
 * re-mints a token per request.
 *
 * Exported because the MCP transport is not the only thing that calls a
 * connector's server. The hooks door forwards an inbound vendor delivery to a
 * route the SAME connector declared, and it must present the SAME credential —
 * resolving it a second way is how the two drift into disagreeing about how a
 * connection authenticates.
 *
 * `authProvider` (interactive OAuth) is deliberately NOT part of this: it lives
 * inside the SDK transport and is user-bound, so there is nothing here to hand
 * a non-MCP caller. A caller that needs a credential and gets neither `headers`
 * nor `fetch` back is looking at an interactive-OAuth connection and must
 * refuse rather than send an unauthenticated request.
 */
export async function resolveTransportCredential(
  config: RemoteTransportConfig | undefined,
  workspaceId?: string,
): Promise<{ headers: Record<string, string>; fetch?: FetchLike }> {
  const headers = await buildRequestHeaders(config, workspaceId);
  const fetch = applyProviderAuth(config, headers, workspaceId);
  return fetch ? { headers, fetch } : { headers };
}

/**
 * OAuth provider applies only when no `auth` is configured — any declared auth,
 * `none` included, is the explicit contract.
 */
function selectAuthProvider(
  config: RemoteTransportConfig | undefined,
  authProvider?: OAuthClientProvider,
): OAuthClientProvider | undefined {
  return config?.auth ? undefined : authProvider;
}

/**
 * Transport fetch: the minting fetch or the global one, read within the answer
 * budget, and wrapped in an OAuth-refresh fetch for an OAuth connector.
 */
function selectTransportFetch(
  mintingFetch: FetchLike | undefined,
  effectiveAuthProvider: OAuthClientProvider | undefined,
): FetchLike {
  // Answers are counted as they come off the network, below every wrapper that
  // reads one, so none of them (the refresh fetch's copy of a token answer
  // included) holds more than the host budget (`createResponseBudgetFetch`).
  const networkFetch = createSingleSendFetch(
    createResponseBudgetFetch(mintingFetch ?? ((input, init) => fetch(input, init))),
  );
  // For an OAuth connector (no static auth, no minting provider), wrap the
  // transport's `fetch` so transient token-endpoint refresh failures are
  // retried in place instead of bubbling up as a fabricated `UnauthorizedError`
  // that wrongly flips the connection to `reauth_required`. The SDK threads
  // this `fetch` into its refresh POST, the one seam where the
  // transient-vs-dead-token distinction is still recoverable — see
  // `oauth-refresh-fetch.ts`. `mintingFetch` and OAuth are mutually exclusive
  // (a `provider` auth is not `none`, so `effectiveAuthProvider` is unset when
  // `mintingFetch` is set), so a minting fetch is never wrapped for refresh.
  return effectiveAuthProvider
    ? createOAuthRefreshFetch({ fetchImpl: networkFetch })
    : networkFetch;
}

/** Streamable-HTTP reconnection options derived from config, or undefined when not configured. */
function buildReconnectionOptions(config?: RemoteTransportConfig) {
  if (!config?.reconnection) return undefined;
  return {
    maxReconnectionDelay: config.reconnection.maxReconnectionDelay ?? 30_000,
    initialReconnectionDelay: config.reconnection.initialReconnectionDelay ?? 1_000,
    reconnectionDelayGrowFactor: 1.5,
    maxRetries: config.reconnection.maxRetries ?? 5,
  };
}

/**
 * Create a remote MCP transport from a URL and optional config.
 * Default transport: Streamable HTTP. Use type: "sse" for legacy SSE servers.
 *
 * Auth precedence: static header auth (`config.auth`) wins if present. An
 * `authProvider` is only attached when no static auth is configured —
 * servers using API keys in headers don't trigger OAuth flows they might
 * not support. When attached, the MCP SDK handles discovery (RFC 9728),
 * dynamic client registration (RFC 7591), PKCE, and token refresh.
 *
 * **Credential references** apply to every value in the outgoing header map —
 * `config.auth`'s bearer token / header value AND arbitrary entries in
 * `config.headers`. A value may be the secret itself or
 * `{ ref: "credential", key }`, dereferenced from the connection's workspace
 * scope on every request. A literal is fixed for the life of the transport. A
 * reference whose key is unset throws with the key and scope named — at build,
 * and on any later request after the key is deleted — rather than sending a
 * blank header and reading the vendor's 401 a hop later.
 *
 * **Every connector header is sent to the connector's origin only**, literal or
 * reference, static auth or a provider's static header. None reaches the SDK's
 * `requestInit`, which the SDK would also send to an OAuth authorization server
 * on any origin.
 */
export async function createRemoteTransport(
  url: URL,
  config?: RemoteTransportConfig,
  authProvider?: OAuthClientProvider,
  opts?: {
    /** Workspace of the connection — passed to a credential provider (e.g. the
     *  dimension a `provider`-auth token is scoped to). Threaded from the
     *  McpSource's `ConnectorMcpContext`. */
    workspaceId?: string;
    /** Dev-mode flag (`allowInsecureRemotes`) threaded to the SSRF redirect
     *  guard so http://localhost endpoints still work under local development.
     *  Defaults to false (production posture). */
    allowInsecure?: boolean;
    /** The catalog entry's in-band token-rejection text. An OAuth connection
     *  that declares it reads a matching `tools/call` answer as a 401
     *  (`createInBandAuthRejectionFetch`). */
    inBandAuthErrors?: readonly string[];
    /** The connection is OAuth-only: a request to the server without a token
     *  is answered with a 401 and not sent (`createCredentialRequiredFetch`),
     *  so a server that serves discovery anonymously still starts sign-in. */
    requireCredential?: boolean;
  },
): Promise<Transport> {
  // The last source for a name wins, compared case-insensitively as header names
  // are — the outcome `buildForwardHeaders` reaches on the hooks path.
  const sources = [
    ...new Map(headerSources(config).map((s) => [s.name.toLowerCase(), s])).values(),
  ];
  const referenced = sources.filter((source) => isCredentialRef(source.value));
  // Literals are fixed now; a reference's value is the per-request wrapper's to
  // supply. The references are still resolved once here, so a connection whose
  // key is unset fails at build naming the key.
  const fixed = await resolveHeaderSources(
    sources.filter((source) => !isCredentialRef(source.value)),
  );
  await resolveHeaderSources(referenced, opts?.workspaceId);
  const mintingFetch = applyProviderAuth(config, fixed, opts?.workspaceId);
  // A provider's static header outranks a same-name reference, as it does in
  // `resolveTransportCredential`. No literal shares a reference's name after the
  // dedupe above, so a match here is the provider's.
  const fixedNames = new Set(Object.keys(fixed).map((name) => name.toLowerCase()));
  const perRequest = referenced.filter((source) => !fixedNames.has(source.name.toLowerCase()));
  const effectiveAuthProvider = selectAuthProvider(config, authProvider);
  const transportFetch = selectTransportFetch(mintingFetch, effectiveAuthProvider);

  // SSRF redirect guard: the SDK transports follow redirects automatically
  // (fetch default `redirect: "follow"`). For a tenant-supplied remote URL,
  // that would let a hostile server 30x our fetch into the cluster network or
  // cloud metadata. Interpose manual, per-hop-validated redirect handling over
  // whatever fetch the transport would otherwise use (minting / OAuth-refresh /
  // global). A `minted` source is the operator-vetted fleet rail and may point at
  // an in-cluster `http://*.svc` endpoint, so its configured URL is validated
  // with `fleetInternal`. Redirect targets inherit it too — deliberately: hops
  // are same-origin only (`resolveRedirect`), which is the primary control, and
  // the per-hop `validateConnectorUrl` is its backstop. Other credential providers
  // (brokered connectors) get no such exception at all.
  const guardedFetch: FetchLike = createSsrfGuardedFetch(transportFetch, {
    allowInsecure: opts?.allowInsecure ?? false,
    fleetInternal: isMintedFleetSource(config),
  });
  // No header, no wrapper. A connection carrying only literals still reads
  // nothing from the store on any request: `perRequest` is empty.
  const headerFetch =
    Object.keys(fixed).length > 0 || perRequest.length > 0
      ? createConnectorHeaderFetch(guardedFetch, fixed, perRequest, url, opts?.workspaceId)
      : guardedFetch;
  // Only a token the SDK can renew is worth a 401: a static-auth or minting
  // remote has no refresh, and its in-band rejection surfaces as the server sent it.
  const inBandAuthErrors = opts?.inBandAuthErrors ?? [];
  const tokenFetch =
    effectiveAuthProvider && !mintingFetch && inBandAuthErrors.length > 0
      ? createInBandAuthRejectionFetch(headerFetch, inBandAuthErrors)
      : headerFetch;
  // Outside every other wrapper, so it reads the headers the SDK built: only
  // the SDK's own bearer counts as the credential.
  const requestFetch =
    effectiveAuthProvider && !mintingFetch && opts?.requireCredential
      ? createCredentialRequiredFetch(tokenFetch, url)
      : tokenFetch;

  if (config?.type === "sse") {
    return new SSEClientTransport(url, {
      authProvider: effectiveAuthProvider,
      fetch: requestFetch,
    });
  }

  return new StreamableHTTPClientTransport(url, {
    authProvider: effectiveAuthProvider,
    fetch: requestFetch,
    reconnectionOptions: buildReconnectionOptions(config),
    sessionId: config?.sessionId,
  });
}
