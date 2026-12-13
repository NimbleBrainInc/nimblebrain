import { injectTraceparent } from "../observability/index.ts";
import { log } from "../observability/log.ts";
import { RefusedBeforeSendError } from "../tools/credential-provider.ts";
import { isSingleSend } from "../tools/single-send.ts";
import { WORKSPACE_ID_RE } from "../workspace/workspace-id-pattern.ts";
import { ALLOWED_TID_PATTERN, EnvelopeError, isUniformByte, signMacEnvelope } from "./envelope.ts";

/**
 * Tenant-key MINT grant — the machine plane.
 *
 * A tenant's runtime is authoritative over its own workspaces. To talk to a
 * platform data-plane service (artifacts, nimbletasks, web-search) it signs a
 * mint request with its per-tenant key — `NB_MCP_AUTHORIZER_TENANT_KEY` =
 * HKDF(authorizer-master, salt=tid, info="mcp-authorizer/v1"), provisioned at
 * deploy time — naming exactly the `(workspace, audience, scope)` it wants, and
 * POSTs it to the authorizer's `/token`. The authorizer re-derives the key from
 * the master, MAC-verifies, and mints a short-lived workspace-scoped service
 * token (`aud=<service>`, `workspace_id=<workspace>`). RLS in the service fences
 * the data by `(tenant_id, workspace_id)`.
 *
 * The request rides the SAME MAC envelope as the OAuth callback state
 * (`signEnvelope`) — one crypto construction, `signMacEnvelope` — with a payload
 * of `(workspace, audience, scope)`, plus `user: { id, email }` when the request
 * acts for a person. The authorizer verifies it with `verifyMintRequest`, and
 * mints `user` as the `user_id` and `email` claims for the audiences it allows
 * to carry a person; its allowlist is the one place that decides which do.
 *
 * A missing key here is a HARD error, not a graceful no-op: a service configured for tenant-key auth cannot be reached without it,
 * and silently falling back would surface as an opaque downstream 401. Fail at
 * the signer with a message that names the missing env var.
 */

/** Grant type — must byte-match the authorizer's `TENANT_KEY_GRANT`. */
const TENANT_KEY_GRANT = "urn:nimblebrain:params:oauth:grant-type:tenant-key";

/** Mirrors the authorizer's `verifyMintRequest` field caps so an over-long
 *  audience/scope fails at the signer with a clear cause rather than a generic
 *  400 from the wire. */
const MAX_AUDIENCE_LENGTH = 128;
const MAX_SCOPE_LENGTH = 512;
const MAX_USER_ID_LENGTH = 128;
/** The longest address SMTP carries (RFC 5321 path limit). */
const MAX_EMAIL_BYTES = 254;
const MIN_TENANT_KEY_BYTES = 32;

/**
 * TTL of the mint REQUEST envelope itself (not the minted token). The request
 * only has to survive the POST round-trip; the authorizer caps any envelope at
 * 30 min regardless. Short by design — a leaked request grants nothing the key
 * holder couldn't already mint, but there's no reason to let it linger.
 */
const MINT_REQUEST_TTL_SECONDS = 120;

/**
 * Re-mint this many seconds BEFORE the token's stated expiry. Covers clock skew
 * between runtime and service plus in-flight request latency, so a token handed
 * to a caller is never about to expire mid-request.
 */
const RENEW_SKEW_SECONDS = 30;

/**
 * The person a minted token names: the runtime's user id and that user's email.
 * Asserted by the runtime for the request it acts on, so it proves provenance
 * (this tenant's runtime says this person), not authority.
 */
export interface MintUser {
  id: string;
  email: string;
}

export interface MintRequestParams {
  tid: string;
  /** Workspace dimension — becomes the token's `workspace_id` claim. Validated
   *  against the runtime's canonical workspace-id grammar (`WORKSPACE_ID_RE`);
   *  the authorizer accepts it via its own bounded safe-id grammar. */
  workspace: string;
  audience: string;
  scope: string;
  /** The person the token names. Absent: a workspace token naming no one. */
  user?: MintUser;
  tenantKey: Buffer;
  ttlSeconds?: number;
  now?: number;
}

/** The authorizer's user-id grammar: an opaque id, never free text. */
const USER_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
/**
 * The authorizer's email grammar: printable ASCII with no space, exactly one
 * `@`, text on both sides. The email reaches the server as an HTTP header,
 * which carries no non-ASCII byte.
 */
const EMAIL_RE = /^[\x21-\x3F\x41-\x7E]+@[\x21-\x3F\x41-\x7E]+$/;

/**
 * Refuse a user the authorizer would refuse, at the signer: an id outside
 * {@link USER_ID_RE}; an email outside {@link EMAIL_RE} or over
 * {@link MAX_EMAIL_BYTES} bytes. The messages name the field and never its
 * value: an email is never written to a log line.
 */
function assertMintUser(user: MintUser): void {
  if (typeof user.id !== "string" || !USER_ID_RE.test(user.id)) {
    throw new MintError(
      "invalid_user",
      `mint user id must be 1..${MAX_USER_ID_LENGTH} chars of [A-Za-z0-9_.:-]`,
    );
  }
  const email = user.email;
  if (typeof email !== "string" || email.length > MAX_EMAIL_BYTES || !EMAIL_RE.test(email)) {
    throw new MintError(
      "invalid_user",
      `mint user email must be one address of at most ${MAX_EMAIL_BYTES} bytes of printable ASCII with no spaces`,
    );
  }
}

/**
 * Build the signed mint-request wire string. Pure — no I/O, no env. Validates
 * the same shape the authorizer enforces so failures surface here with a named
 * field instead of a generic wire rejection.
 */
export function buildMintRequest(params: MintRequestParams): string {
  if (!ALLOWED_TID_PATTERN.test(params.tid)) {
    throw new EnvelopeError("invalid_tid");
  }
  // Validate against the runtime's OWN canonical workspace-id grammar — the
  // runtime is authoritative over its workspaces and mints only for real ids
  // (`WORKSPACE_ID_RE`). This is stricter than the authorizer's
  // generic safe-id gate, and fails loud here if a non-workspace string ever
  // reaches the signer. The real id flows through verbatim — no rewriting.
  if (!WORKSPACE_ID_RE.test(params.workspace)) {
    throw new MintError(
      "invalid_workspace",
      `mint workspace must be a valid NimbleBrain workspace id (got '${params.workspace}')`,
    );
  }
  if (
    typeof params.audience !== "string" ||
    params.audience.length === 0 ||
    params.audience.length > MAX_AUDIENCE_LENGTH
  ) {
    throw new MintError(
      "invalid_audience",
      `mint audience must be 1..${MAX_AUDIENCE_LENGTH} chars`,
    );
  }
  if (
    typeof params.scope !== "string" ||
    params.scope.length === 0 ||
    Buffer.byteLength(params.scope, "utf8") > MAX_SCOPE_LENGTH
  ) {
    throw new MintError("invalid_scope", `mint scope must be 1..${MAX_SCOPE_LENGTH} bytes`);
  }
  if (params.user) assertMintUser(params.user);
  if (params.tenantKey.length < MIN_TENANT_KEY_BYTES) {
    throw new MintError(
      "invalid_key",
      `tenant key must decode to >= ${MIN_TENANT_KEY_BYTES} bytes (got ${params.tenantKey.length})`,
    );
  }
  const now = params.now ?? Math.floor(Date.now() / 1000);
  const ttl = params.ttlSeconds ?? MINT_REQUEST_TTL_SECONDS;
  const payload = {
    tid: params.tid,
    workspace: params.workspace,
    audience: params.audience,
    scope: params.scope,
    ...(params.user ? { user: { id: params.user.id, email: params.user.email } } : {}),
    iat: now,
    exp: now + ttl,
  };
  return signMintPayload(payload, params.tenantKey);
}

/**
 * Sign a mint payload. The authorizer caps the encoded payload at the same size
 * the envelope does, so a request over it is refused here, naming the cause,
 * rather than at the wire.
 */
function signMintPayload(payload: { user?: MintUser }, tenantKey: Buffer): string {
  try {
    return signMacEnvelope(payload, tenantKey);
  } catch (err) {
    if (err instanceof EnvelopeError && err.code === "invalid_payload") {
      throw new MintError(
        "payload_too_large",
        `mint request payload exceeds the envelope's encoded cap${payload.user ? " (with its user)" : ""}`,
      );
    }
    throw err;
  }
}

export type MintFailureCode =
  | "invalid_workspace"
  | "invalid_audience"
  | "invalid_scope"
  | "invalid_user"
  | "payload_too_large"
  | "invalid_key"
  | "unprovisioned"
  | "http_error"
  | "bad_response";

export class MintError extends RefusedBeforeSendError {
  readonly code: MintFailureCode;
  constructor(code: MintFailureCode, message: string) {
    super(message);
    this.code = code;
    this.name = "MintError";
  }
}

/** A minted service token plus the absolute epoch-second at which it expires. */
export interface ServiceToken {
  accessToken: string;
  /** Epoch seconds. Derived from the response `expires_in` at mint time. */
  expiresAt: number;
}

/** Identity the runtime mints AS — its own tenant. Read once from the env the
 *  authorizer provisioned. Exposed for override in tests. */
export interface TenantIdentity {
  tid: string;
  tenantKey: Buffer;
}

/**
 * Read `(tid, tenantKey)` from the deploy-provisioned env. Throws `unprovisioned`
 * — with the exact missing var — if either is absent, because a tenant-key
 * service is unreachable without them and a downstream 401 would not name the
 * cause.
 */
export function readTenantIdentityFromEnv(env: NodeJS.ProcessEnv = process.env): TenantIdentity {
  const tid = env.NB_TENANT_ID;
  const keyB64 = env.NB_MCP_AUTHORIZER_TENANT_KEY;
  if (!tid) {
    throw new MintError("unprovisioned", "NB_TENANT_ID is not set; cannot mint service tokens");
  }
  if (!keyB64) {
    throw new MintError(
      "unprovisioned",
      "NB_MCP_AUTHORIZER_TENANT_KEY is not set; cannot mint service tokens (run `make derive-authorizer-tenant-key`)",
    );
  }
  if (!ALLOWED_TID_PATTERN.test(tid)) {
    throw new MintError(
      "unprovisioned",
      `NB_TENANT_ID="${tid}" does not match the DNS-label grammar required for tenant ids`,
    );
  }
  const tenantKey = Buffer.from(keyB64, "base64");
  if (tenantKey.length < MIN_TENANT_KEY_BYTES) {
    throw new MintError(
      "invalid_key",
      `NB_MCP_AUTHORIZER_TENANT_KEY must decode to >= ${MIN_TENANT_KEY_BYTES} bytes (got ${tenantKey.length})`,
    );
  }
  // A placeholder would sign mint requests the authorizer rejects with no clear cause.
  if (isUniformByte(tenantKey, 0) || isUniformByte(tenantKey, 0xff)) {
    throw new MintError(
      "invalid_key",
      "NB_MCP_AUTHORIZER_TENANT_KEY is a placeholder pattern (all 0x00 or all 0xff); ensure HKDF derivation ran during onboarding",
    );
  }
  return { tid, tenantKey };
}

/**
 * Refuse a deployment that names a fleet authorizer but cannot sign to it, at
 * server start rather than at the first connect. `NB_FLEET_AUTHORIZER_TOKEN_URL`
 * is the signal: a tenant is on the fleet when it has a token endpoint to mint at.
 * With it unset, nothing here runs and the deployment has no fleet path.
 */
export function assertFleetIdentityProvisioned(env: NodeJS.ProcessEnv = process.env): void {
  if (!env.NB_FLEET_AUTHORIZER_TOKEN_URL) return;
  readTenantIdentityFromEnv(env);
}

/**
 * Resolve the authorizer's token endpoint (the POST target), which is separate
 * from the `iss` identity. A per-connection `tokenUrl` wins over the global
 * `NB_FLEET_AUTHORIZER_TOKEN_URL`, so a connection pinned to its own authorizer
 * is never redirected to the global one. The mint never inspects `iss` (only
 * verifiers do), so the endpoint can move (namespace/cluster) with no
 * token-contract change. Nothing is derived from the issuer. Returns `undefined`
 * when neither is set; the caller decides whether that is an error.
 */
export function resolveAuthorizerTokenUrl(tokenUrl?: string): string | undefined {
  return tokenUrl || process.env.NB_FLEET_AUTHORIZER_TOKEN_URL || undefined;
}

export interface MintServiceTokenOptions {
  /** The authorizer's token endpoint, e.g. `http://mcp-authorizer.mcp-shared.svc/token`.
   *  This is the physical POST target — deployment plumbing, NOT the `iss` identity.
   *  The mint never inspects `iss` (only verifiers do), so location and identity are
   *  decoupled: the endpoint can move (namespace/cluster) without any token-contract
   *  change. Resolve via `resolveAuthorizerTokenUrl()`. */
  tokenUrl: string;
  workspace: string;
  audience: string;
  scope: string;
  /** The person the token names; absent for a workspace token. */
  user?: MintUser;
  identity: TenantIdentity;
  /** Injectable for tests; defaults to global `fetch`. */
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/**
 * Mint one workspace-scoped service token via a single `/token` POST. No retry,
 * no cache — that's the cache layer's job. Throws `MintError` on any non-200 or
 * malformed response.
 */
export async function mintServiceToken(opts: MintServiceTokenOptions): Promise<ServiceToken> {
  const nowSeconds = (opts.now ?? (() => Math.floor(Date.now() / 1000)))();
  const wire = buildMintRequest({
    tid: opts.identity.tid,
    workspace: opts.workspace,
    audience: opts.audience,
    scope: opts.scope,
    ...(opts.user ? { user: opts.user } : {}),
    tenantKey: opts.identity.tenantKey,
    now: nowSeconds,
  });

  const tokenUrl = opts.tokenUrl;
  const body = new URLSearchParams({ grant_type: TENANT_KEY_GRANT, tenant_assertion: wire });
  const doFetch = opts.fetchImpl ?? fetch;

  let res: Response;
  try {
    res = await doFetch(tokenUrl, {
      method: "POST",
      // Continue the trace into the authorizer (a traced mesh service). The
      // traceparent is correlation only — the tenant assertion in the body is
      // the authority. No-op when there's no active span (e.g. boot-time mint).
      headers: injectTraceparent({ "Content-Type": "application/x-www-form-urlencoded" }),
      body: body.toString(),
    });
  } catch (cause) {
    throw new MintError(
      "http_error",
      `mint POST to ${tokenUrl} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  if (!res.ok) {
    // The authorizer returns an OAuth-style form error; include its text so a
    // misconfig (audience not allowed, key drift) is diagnosable from logs. A
    // user is named by id only: the email never reaches a log line.
    const detail = await res.text().catch(() => "");
    const user = opts.user ? ` user=${opts.user.id}` : "";
    throw new MintError(
      "http_error",
      `mint for aud=${opts.audience} workspace=${opts.workspace}${user} rejected ${res.status}: ${detail.slice(0, 300)}`,
    );
  }

  let json: { access_token?: unknown; expires_in?: unknown };
  try {
    json = (await res.json()) as typeof json;
  } catch {
    throw new MintError("bad_response", "mint response was not JSON");
  }
  if (typeof json.access_token !== "string" || json.access_token.length === 0) {
    throw new MintError("bad_response", "mint response missing access_token");
  }
  if (
    typeof json.expires_in !== "number" ||
    !Number.isFinite(json.expires_in) ||
    json.expires_in <= 0
  ) {
    throw new MintError("bad_response", "mint response missing a positive expires_in");
  }
  return { accessToken: json.access_token, expiresAt: nowSeconds + json.expires_in };
}

/** Cache key — one minted token per distinct `(tokenUrl, tid, workspace, audience,
 *  scope, user)`. tid is included so a key-rotation that changes identity can't
 *  serve a stale token; tokenUrl namespaces by authorizer endpoint. A token that
 *  names a person is keyed by that person (id and the email it carries), so one
 *  person's token is never presented for another, and a workspace token (no
 *  user) never shares a slot with one that names someone. */
function cacheKey(tid: string, req: TokenRequest): string {
  const user = req.user ? [req.user.id, req.user.email] : null;
  return JSON.stringify([req.tokenUrl, tid, req.workspace, req.audience, req.scope, user]);
}

interface CacheSlot {
  token?: ServiceToken;
  /** Single-flight: concurrent callers awaiting an in-progress mint share it. */
  inflight?: Promise<ServiceToken>;
}

export interface TokenRequest {
  /** Authorizer token endpoint (POST target), not the `iss` identity. */
  tokenUrl: string;
  workspace: string;
  audience: string;
  scope: string;
  /** The person the token names; absent for a workspace token. */
  user?: MintUser;
}

/**
 * Expiry-aware, single-flight cache over `mintServiceToken`. One instance backs
 * all tenant-key connections in a runtime: it dedupes concurrent mints for the
 * same `(tokenUrl, tid, workspace, audience, scope, user)` and re-mints just before expiry
 * (or on demand after a 401).
 *
 * Identity (`tid` + key) is read once from the env at construction and reused —
 * the runtime mints only ever AS its own tenant.
 */
export class ServiceTokenCache {
  private readonly slots = new Map<string, CacheSlot>();
  private readonly identity: TenantIdentity;
  private readonly fetchImpl?: typeof fetch;
  private readonly now: () => number;

  constructor(
    opts: { identity?: TenantIdentity; fetchImpl?: typeof fetch; now?: () => number } = {},
  ) {
    this.identity = opts.identity ?? readTenantIdentityFromEnv();
    this.fetchImpl = opts.fetchImpl;
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  }

  /**
   * Return a valid bearer for the request, minting (and caching) if none is
   * fresh. `forceRefresh` discards any cached token first — the 401-retry path.
   */
  async getToken(req: TokenRequest, opts: { forceRefresh?: boolean } = {}): Promise<string> {
    const key = cacheKey(this.identity.tid, req);
    const nowSeconds = this.now();
    const slot = this.slots.get(key) ?? {};

    if (opts.forceRefresh) {
      slot.token = undefined;
    }

    if (slot.token && slot.token.expiresAt - RENEW_SKEW_SECONDS > nowSeconds) {
      return slot.token.accessToken;
    }
    if (slot.inflight) {
      return (await slot.inflight).accessToken;
    }
    this.dropExpired(nowSeconds);

    const inflight = mintServiceToken({
      tokenUrl: req.tokenUrl,
      workspace: req.workspace,
      audience: req.audience,
      scope: req.scope,
      ...(req.user ? { user: req.user } : {}),
      identity: this.identity,
      fetchImpl: this.fetchImpl,
      now: this.now,
    });
    slot.inflight = inflight;
    this.slots.set(key, slot);

    try {
      const token = await inflight;
      slot.token = token;
      return token.accessToken;
    } finally {
      // Clear the in-flight marker whether the mint resolved or threw, so a
      // failed mint doesn't pin every future caller to the rejected promise.
      slot.inflight = undefined;
    }
  }

  /** How many tokens and mints in flight the cache holds, for inspection. */
  get size(): number {
    return this.slots.size;
  }

  /**
   * Drop every slot whose token has expired and has no mint in flight. Run on
   * each mint, so a slot for a person who stopped calling is gone by the next
   * mint after their token expires, and the cache holds only live tokens.
   */
  private dropExpired(nowSeconds: number): void {
    for (const [key, slot] of this.slots) {
      if (!slot.inflight && (!slot.token || slot.token.expiresAt <= nowSeconds)) {
        this.slots.delete(key);
      }
    }
  }
}

/**
 * Process-wide default cache. One instance backs every tenant-key connection in
 * the runtime, so concurrent connections to the same `(workspace, audience,
 * scope)` share a single minted token. Lazily constructed so a runtime with no
 * tenant-key connectors never reads the (possibly absent) provisioning env.
 */
let defaultCache: ServiceTokenCache | undefined;
export function getDefaultServiceTokenCache(): ServiceTokenCache {
  if (!defaultCache) defaultCache = new ServiceTokenCache();
  return defaultCache;
}

/**
 * The person a request acts for, resolved when the request is sent: the chat
 * user, or the owner of an unattended run. `undefined` when the request acts for
 * no one: no person is in scope, their email cannot be resolved, or the work is
 * shared host work that names no one.
 */
export type CallingUserResolver = () => Promise<MintUser | undefined>;

export interface MintingFetchOptions {
  cache: ServiceTokenCache;
  /** Authorizer token endpoint the cache mints against (POST target, not `iss`). */
  tokenUrl: string;
  workspace: string;
  audience: string;
  scope: string;
  /**
   * The person each request acts for, read when it is sent, so one connection
   * serves every person in the workspace with a token naming each. Absent: every
   * token names no one.
   */
  callingUser?: CallingUserResolver;
  /** Underlying fetch the authorized request is sent with. Defaults to global. */
  baseFetch?: typeof fetch;
}

/** The refusals that mean the person cannot be named, though a token naming no one can be minted. */
const UNNAMEABLE_USER = new Set<MintFailureCode>(["invalid_user", "payload_too_large"]);

/** JSON-RPC methods the protocol itself sends to keep a connection up. */
const PROTOCOL_UPKEEP_METHODS = new Set(["initialize", "ping"]);

function isProtocolUpkeepMessage(message: unknown): boolean {
  if (message === null || typeof message !== "object") return false;
  const method = (message as { method?: unknown }).method;
  // A response to a request the server sent carries no method.
  if (method === undefined) return "result" in message || "error" in message;
  return (
    typeof method === "string" &&
    (PROTOCOL_UPKEEP_METHODS.has(method) || method.startsWith("notifications/"))
  );
}

/**
 * Whether the protocol fixes a request as acting for no one, whatever context
 * it is sent in: the standalone stream and its resumption (`GET`), the session
 * close (`DELETE`), and a `POST` whose every JSON-RPC message is `initialize`,
 * `ping`, a notification, or a response. The transport sends these on its own,
 * so no caller can declare them. Every other request acts for the person in its
 * context, if it has one.
 */
export function protocolActsForNoOne(init?: Parameters<typeof fetch>[1]): boolean {
  const method = (init?.method ?? "GET").toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "DELETE") return true;
  if (typeof init?.body !== "string") return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(init.body);
  } catch {
    return false;
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  return messages.length > 0 && messages.every(isProtocolUpkeepMessage);
}

/**
 * Build a `fetch` that authorizes every outbound request with a freshly-minted
 * (cached) tenant-key service token for one `(workspace, audience, scope)`. On a
 * 401/403 — the service rejected the token (early expiry, key rotation) — it
 * force-re-mints and retries exactly once, then surfaces the result.
 *
 * A request that acts for a person carries a token naming that person
 * (`callingUser`, read at send time); the authorizer decides whether the
 * audience receives the person. A request that acts for no one
 * ({@link protocolActsForNoOne}, or a context with no person) carries a token
 * naming no one, and a server that acts only for a person refuses it. A person
 * the authorizer would refuse (an email outside its grammar, a payload over
 * its cap) is not named: the request carries a token naming no one, and a
 * warning names the person by id only, so a connector that does not need the
 * person keeps working for them.
 *
 * Intended as the MCP transport's `fetch` override, so the runtime reaches a
 * tenant-key data-plane service unattended: no interactive OAuth, no static
 * secret, a short-lived workspace-scoped bearer minted on demand.
 */
export function createMintingFetch(opts: MintingFetchOptions): typeof fetch {
  const base = opts.baseFetch ?? fetch;
  const workspaceToken: TokenRequest = {
    tokenUrl: opts.tokenUrl,
    workspace: opts.workspace,
    audience: opts.audience,
    scope: opts.scope,
  };
  const tokenRequestFor = async (init?: Parameters<typeof fetch>[1]): Promise<TokenRequest> => {
    if (!opts.callingUser || protocolActsForNoOne(init)) return workspaceToken;
    const user = await opts.callingUser();
    return user ? { ...workspaceToken, user } : workspaceToken;
  };
  const tokenFor = async (req: TokenRequest, forceRefresh: boolean): Promise<string> => {
    try {
      return await opts.cache.getToken(req, { forceRefresh });
    } catch (err) {
      if (!req.user || !(err instanceof MintError) || !UNNAMEABLE_USER.has(err.code)) throw err;
      log.warn("[mint] the calling person cannot be named in a token; sending naming no one", {
        audience: opts.audience,
        user_id: req.user.id,
        reason: err.code,
      });
      return opts.cache.getToken(workspaceToken, { forceRefresh });
    }
  };
  const minting = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    const req = await tokenRequestFor(init);
    const send = async (forceRefresh: boolean): Promise<Response> => {
      const token = await tokenFor(req, forceRefresh);
      // We own Authorization for this connection; the transport's own headers
      // (content-type, session id) ride through via `init`.
      const headers = new Headers(init?.headers);
      headers.set("Authorization", `Bearer ${token}`);
      // Propagate the active trace onto the authenticated remote-MCP request so
      // the span continues on the same hop as the verified service identity.
      injectTraceparent(headers);
      return base(input, { ...init, headers });
    };
    const res = await send(false);
    // The single-send guard is outside this fetch and cannot see this retry (ADR-0079).
    if ((res.status === 401 || res.status === 403) && !isSingleSend()) {
      return send(true);
    }
    return res;
  };
  return minting as typeof fetch;
}
