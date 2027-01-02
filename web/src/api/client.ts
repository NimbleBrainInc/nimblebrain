import type { McpUiResourceMeta } from "@modelcontextprotocol/ext-apps";
import type {
  ComposioConnectField,
  SecretHeaderRef,
} from "../_generated/connector-catalog/connectors/catalog/server-detail";
import type {
  CatalogListing,
  ConnectorCatalogEntry,
  RemoteOAuthInstall,
} from "../_generated/connector-catalog/connectors/catalog/types";
import type { ToolInput } from "../_generated/platform-schemas/catalog";
import type { PluginsListOutput } from "../_generated/platform-schemas/plugins";
import type { SkillDetail, SkillsSetHereOutput } from "../_generated/platform-schemas/skills";
import { addAuthBreadcrumb, captureLogout, setSentryWorkspace } from "../sentry";
import type {
  ApiErrorBody,
  BootstrapResponse,
  ChatRequest,
  ChatStartResponse,
  ComposioInitiateResponse,
  OAuthInitiateResponse,
  ReadResourceResponse,
  ShellResponse,
  ToolCallResponse,
  UploadResourceResponse,
} from "../types";
import { createFetchWithRefresh } from "./fetch-with-refresh";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const API_BASE = import.meta.env.VITE_API_BASE ?? "";

let authToken: string | null = null;
let onAuthError: (() => void) | null = null;
let activeWorkspaceId: string | null = null;
let platformVersion: string | null = null;
let platformBuildSha: string | null = null;

/** Get the current auth token. */
export function getAuthToken(): string | null {
  return authToken;
}

/**
 * Hooks fired on logout / auth-token change — used by stateful clients
 * that hold a session bound to the identity. Callers register via
 * `addAuthLifecycleHandler` and unsubscribe via the returned function;
 * `setAuthToken` iterates the set so each stateful client (the SSE event
 * clients) drops its identity-bound state on logout independently.
 * Stateless callers (REST helpers, `fetchWithRefresh`, the bridge's `/mcp`
 * sender) read the current token per-request and need no hook.
 *
 * A workspace switch does not fire these; clients holding workspace-bound
 * state register with `addWorkspaceLifecycleHandler` instead.
 */
const authLifecycleHandlers = new Set<() => void>();

/**
 * Hooks fired when the active workspace changes, for a client holding state
 * bound to one workspace. REST helpers and the bridge's `/mcp` sender read the
 * active workspace per request and need no hook.
 */
const workspaceLifecycleHandlers = new Set<() => void>();

/**
 * Register a hook to fire whenever the active workspace changes. Returns an
 * unsubscribe function. Errors in a handler are caught so a buggy registration
 * can't break others or block the switch.
 */
export function addWorkspaceLifecycleHandler(handler: () => void): () => void {
  workspaceLifecycleHandlers.add(handler);
  return () => {
    workspaceLifecycleHandlers.delete(handler);
  };
}

/**
 * Register a hook to fire whenever the auth token changes (login,
 * logout, refresh-to-different-token). Returns an unsubscribe function.
 *
 * Idempotent: registering the same callback twice has no effect (Set
 * semantics). Errors in a handler are caught so a buggy registration
 * can't break others or block the token update.
 */
export function addAuthLifecycleHandler(handler: () => void): () => void {
  authLifecycleHandlers.add(handler);
  return () => {
    authLifecycleHandlers.delete(handler);
  };
}

function fireAuthLifecycle(): void {
  for (const handler of authLifecycleHandlers) {
    try {
      handler();
    } catch (err) {
      console.warn("[client] auth lifecycle handler threw:", err);
    }
  }
}

/** Set the bearer token used for all authenticated requests. */
export function setAuthToken(token: string | null): void {
  if (authToken === token) return;
  authToken = token;
  fireAuthLifecycle();
}

/**
 * Set the active workspace: the one whose `/v1/workspaces/<wsId>/…` REST routes
 * the helpers below call, and whose `/mcp/<wsId>` the bridge talks to. Fires
 * the workspace lifecycle hooks on a real change, never the auth ones.
 */
export function setActiveWorkspaceId(id: string | null): void {
  if (activeWorkspaceId === id) return;
  activeWorkspaceId = id;
  // Single chokepoint for the focused workspace — keep the Sentry tag in sync
  // so crash reports are attributable to the right workspace (no-op if Sentry
  // is disabled).
  setSentryWorkspace(id);
  for (const handler of workspaceLifecycleHandlers) {
    try {
      handler();
    } catch (err) {
      console.warn("[client] workspace lifecycle handler threw:", err);
    }
  }
}

/** Get the active workspace ID (for modules that build their own URLs). */
export function getActiveWorkspaceId(): string | null {
  return activeWorkspaceId;
}

/**
 * The path of a workspace-scoped route: `/v1/workspaces/<wsId><suffix>`, in
 * `workspaceId` when given, else the active workspace, read per request so a
 * switch takes effect on the next call. Throws when neither names one: a
 * workspace-scoped request never goes out without one, and never falls back
 * to a route that names none.
 *
 * A caller that labels its result with a workspace passes that workspace here.
 * The active workspace is a module variable with more than one writer, so a
 * read addressed through it can answer for a different workspace than the one
 * its caller files the answer under.
 */
export function workspacePath(suffix: string, workspaceId?: string): string {
  const wsId = workspaceId ?? activeWorkspaceId;
  if (!wsId) {
    throw new ApiClientError(
      "no_active_workspace",
      `No active workspace; cannot call a workspace route (${suffix}).`,
      0,
    );
  }
  return `/v1/workspaces/${encodeURIComponent(wsId)}${suffix}`;
}

/**
 * The browser URL of a stored file: the caller's own file in a workspace,
 * `/v1/workspaces/<wsId>/files/<id>`. A file belongs to the workspace it was
 * stored in and is served from there alone, so the URL names it; a link to a
 * file opens it in that workspace whichever is active. Null when no workspace
 * is given or active.
 */
export function fileUrl(fileId: string, workspaceId?: string): string | null {
  const wsId = workspaceId ?? activeWorkspaceId;
  if (!wsId) return null;
  return `${API_BASE}${workspacePath(`/files/${encodeURIComponent(fileId)}`, wsId)}`;
}

/** Register a callback invoked on 401 responses. */
export function setOnAuthError(callback: (() => void) | null): void {
  onAuthError = callback;
}

/**
 * Hook fired when any data call fails with `workspace_error` — the active
 * workspace in the request's URL is one the server rejects (deleted, lost
 * membership, or malformed). The shell registers a handler that drops the
 * stale selection and bounces to `/`, where bootstrap re-resolves a valid
 * workspace. Symmetric to `onAuthError` for 401s: a bad workspace context is
 * recoverable by re-resolving, not by showing the raw error.
 */
let onWorkspaceError: (() => void) | null = null;
export function setOnWorkspaceError(callback: (() => void) | null): void {
  onWorkspaceError = callback;
}

/** Store platform version info from bootstrap. */
export function setPlatformVersion(version: string, buildSha: string | null): void {
  platformVersion = version;
  platformBuildSha = buildSha;
}

/** Get platform version info. */
export function getPlatformVersion(): { version: string | null; buildSha: string | null } {
  return { version: platformVersion, buildSha: platformBuildSha };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function headers(extra?: Record<string, string>): Record<string, string> {
  const h: Record<string, string> = {
    "Content-Type": "application/json",
    ...extra,
  };
  if (authToken && authToken !== "__cookie__") {
    h.Authorization = `Bearer ${authToken}`;
  }
  return h;
}

// ---------------------------------------------------------------------------
// Silent token refresh interceptor
// ---------------------------------------------------------------------------

const refreshInterceptor = createFetchWithRefresh({
  // Late-bind globalThis.fetch on each call so tests can swap in a mock; in
  // production globalThis.fetch is stable so this is equivalent to .bind().
  // Cast widens the call signature back to `typeof fetch` (the option type
  // includes the static .preconnect method, which the interceptor never calls).
  fetch: ((input, init) => globalThis.fetch(input, init)) as typeof fetch,
  refreshUrl: `${API_BASE}/v1/auth/refresh`,
  onAuthError: () => onAuthError?.(),
  // Telemetry: breadcrumb every refresh outcome. captureLogout then emits a
  // single Sentry event only for the *reportable* logout (`retry_401`);
  // `refresh_rejected` is the expected end-of-session signal and stays
  // breadcrumb-only (see isReportableLogout in sentry.ts).
  onRefreshOutcome: (outcome) => addAuthBreadcrumb(`refresh:${outcome}`),
  onLogout: captureLogout,
});

/**
 * The shared silent-refresh interceptor: fetch with automatic 401 → refresh →
 * retry. Every REST helper below goes through it, as does the `/mcp` bridge
 * client (`mcp-bridge-client.ts`).
 *
 * Any caller on this session MUST reuse this instance rather than build its
 * own: `createFetchWithRefresh` dedupes concurrent refreshes through a single
 * in-flight promise, and two instances would race two `POST /v1/auth/refresh`
 * calls against a rotating refresh token — one invalidating the other.
 *
 * The SSE streams (`sse.ts`, `conversation-stream.ts`) authenticate against the
 * same session but cannot use this wrapper: a streaming GET is not
 * transparently replayable, so they drive `refreshSession` (this same
 * instance's `tryRefresh`) and reconnect instead. One coalescer, two recovery
 * shapes.
 */
export const fetchWithRefresh = refreshInterceptor;

// ---------------------------------------------------------------------------

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetchWithRefresh(`${API_BASE}${path}`, {
    ...init,
    credentials: "include",
    headers: {
      ...headers(),
      ...(init?.headers as Record<string, string> | undefined),
    },
  });

  if (res.status === 401) {
    const body: ApiErrorBody = await res.json().catch(() => ({
      error: "unauthorized",
      message: "Unauthorized",
    }));
    throw new ApiClientError(body.error, body.message, 401);
  }

  if (!res.ok) {
    const body: ApiErrorBody = await res.json().catch(() => ({
      error: "unknown",
      message: res.statusText,
    }));
    throw errorFromResponse(body, res.status);
  }

  return res.json() as Promise<T>;
}

// ---------------------------------------------------------------------------
// Error class
// ---------------------------------------------------------------------------

export class ApiClientError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ApiClientError";
  }
}

/**
 * Build the `ApiClientError` for a non-ok response, firing the
 * workspace-error hook as a side effect when the failure is a stale/invalid
 * workspace. Centralized so every REST helper inherits the redirect-home
 * behavior rather than re-checking the code at each call site. The error is
 * still thrown so callers' local error handling runs unchanged; the hook is
 * additive recovery, not a replacement.
 *
 * Exported so the hook-firing seam is unit-testable directly. Driving it
 * through `callTool` → `request` → fetch is unreliable in the full suite
 * (the `mock.module("../api/client", ...)` stubs in other test files clobber
 * `callTool` depending on evaluation order), so tests assert on this pure
 * function instead.
 */
export function errorFromResponse(body: ApiErrorBody, status: number): ApiClientError {
  if (body.error === "workspace_error") onWorkspaceError?.();
  return new ApiClientError(body.error, body.message, status, body.details);
}

// ---------------------------------------------------------------------------
// Resources & Tools
// ---------------------------------------------------------------------------

/**
 * Strip the `ui://` scheme prefix from a resource URI, returning the path
 * that `/v1/workspaces/:wsId/apps/:name/resources/*` expects. Single source of truth for
 * the transform — consumers rendering iframes from `resourceUri` call this
 * rather than redoing the regex locally.
 */
export function uiPathFromUri(uri: string): string {
  return uri.replace(/^ui:\/\//, "");
}

/**
 * Fetch an app's ui:// resource. Used by the iframe mounting path
 * (SlotRenderer, InlineAppView) to load app views into sandboxed frames.
 *
 * Returns the HTML text plus any `_meta.ui.*` the server attached (ext-apps
 * extension — CSP domain allowlists, permissions, layout hints). The endpoint
 * returns a JSON envelope mirroring the MCP `ReadResourceResult` shape so
 * callers see the protocol directly; callers that only want the HTML
 * destructure `{ html }` and ignore `metaUi`.
 *
 * For binary artifacts (PDFs, images, etc.), use {@link readResource}.
 */
export async function getResources(
  appName: string,
  path: string,
): Promise<{ html: string; metaUi?: McpUiResourceMeta }> {
  const res = await fetchWithRefresh(
    `${API_BASE}${workspacePath(`/apps/${encodeURIComponent(appName)}/resources/${path}`)}`,
    {
      credentials: "include",
      headers: headers(),
    },
  );

  if (res.status === 401) {
    throw new ApiClientError("unauthorized", "Unauthorized", 401);
  }

  if (!res.ok) {
    const body: ApiErrorBody = await res.json().catch(() => ({
      error: "unknown",
      message: res.statusText,
    }));
    throw errorFromResponse(body, res.status);
  }

  const envelope = (await res.json()) as {
    contents?: Array<{ text?: string; _meta?: { ui?: McpUiResourceMeta } }>;
  };
  const entry = envelope.contents?.[0];
  if (!entry) {
    throw new ApiClientError("invalid_response", "resource response missing `contents[0]`", 500);
  }
  return {
    html: entry.text ?? "",
    metaUi: entry._meta?.ui,
  };
}

/**
 * Invoke a tool directly.
 *
 * `args` is type-checked against the catalog at `@platform/schemas/catalog`.
 * For a `(server, tool)` pair registered there, callers must pass a payload
 * matching the schema-derived type. Unregistered pairs fall through to
 * `Record<string, unknown>`, so a tool with no catalog entry stays callable
 * untyped.
 */
export async function callTool<S extends string, T extends string>(
  server: S,
  tool: T,
  args?: ToolInput<S, T>,
  opts?: { workspaceId?: string },
): Promise<ToolCallResponse> {
  return request<ToolCallResponse>(workspacePath("/tools/call", opts?.workspaceId), {
    method: "POST",
    body: JSON.stringify({ server, tool, arguments: args }),
  });
}

/**
 * Call a kernel tool that acts on the caller or the org, with no workspace:
 * `POST /v1/tools/call`. For the org and profile settings and the shell's own
 * startup reads, which are in no workspace. The server calls only tools that
 * declare they need none and answers any other as not found (ADR-0043).
 */
export async function callToolWithoutWorkspace<S extends string, T extends string>(
  server: S,
  tool: T,
  args?: ToolInput<S, T>,
): Promise<ToolCallResponse> {
  return request<ToolCallResponse>("/v1/tools/call", {
    method: "POST",
    body: JSON.stringify({ server, tool, arguments: args }),
  });
}

/** Read an MCP resource via POST /v1/workspaces/<wsId>/resources/read. */
export async function readResource(server: string, uri: string): Promise<ReadResourceResponse> {
  return request<ReadResourceResponse>(workspacePath("/resources/read"), {
    method: "POST",
    body: JSON.stringify({ server, uri }),
  });
}

/**
 * Upload one or more files to the workspace file store via multipart
 * POST. Bytes go over the right pipe (HTTP multipart, streamed) instead
 * of being base64-encoded into a tool-call argument.
 */
export async function uploadResource(files: File[]): Promise<UploadResourceResponse> {
  const formData = new FormData();
  // Use `files` (plural) — the server's multipart route accepts either
  // `files` or `file`, but one canonical spelling avoids surprises.
  for (const file of files) {
    formData.append("files", file, file.name);
  }

  // Build headers WITHOUT Content-Type — let the browser set the
  // multipart boundary. Standard pattern for FormData uploads.
  const h: Record<string, string> = {};
  if (authToken && authToken !== "__cookie__") {
    h.Authorization = `Bearer ${authToken}`;
  }

  const res = await fetchWithRefresh(`${API_BASE}${workspacePath("/resources")}`, {
    method: "POST",
    credentials: "include",
    headers: h,
    body: formData,
  });

  if (res.status === 401) {
    throw new ApiClientError("unauthorized", "Unauthorized", 401);
  }
  if (!res.ok) {
    const body: ApiErrorBody = await res.json().catch(() => ({
      error: "unknown",
      message: res.statusText,
    }));
    throw errorFromResponse(body, res.status);
  }
  return res.json() as Promise<UploadResourceResponse>;
}

// ---------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------

/**
 * Start a server-authoritative turn. Returns the conversation id immediately;
 * the turn runs to completion on the server regardless of this client. Watch
 * it via `connectConversationStream` in the same workspace. `workspaceId`
 * defaults to the active workspace.
 */
export async function startChatTurn(
  req: ChatRequest,
  workspaceId?: string,
): Promise<ChatStartResponse> {
  const res = await fetchWithRefresh(`${API_BASE}${workspacePath("/chat/start", workspaceId)}`, {
    method: "POST",
    credentials: "include",
    headers: headers(),
    body: JSON.stringify(req),
  });
  if (res.status === 401) throw new ApiClientError("unauthorized", "Unauthorized", 401);
  if (!res.ok) {
    const body: ApiErrorBody = await res.json().catch(() => ({
      error: "unknown",
      message: res.statusText,
    }));
    throw errorFromResponse(body, res.status);
  }
  return res.json() as Promise<ChatStartResponse>;
}

/** Start a server-authoritative turn with file attachments (multipart). */
export async function startChatTurnMultipart(
  req: ChatRequest,
  files: File[],
  workspaceId?: string,
): Promise<ChatStartResponse> {
  const formData = new FormData();
  formData.append("message", req.message);
  if (req.conversationId) formData.append("conversationId", req.conversationId);
  if (req.model) formData.append("model", req.model);
  if (req.appContext) formData.append("appContext", JSON.stringify(req.appContext));
  for (const file of files) formData.append("files", file, file.name);

  const h: Record<string, string> = {};
  if (authToken && authToken !== "__cookie__") h.Authorization = `Bearer ${authToken}`;

  const res = await fetchWithRefresh(`${API_BASE}${workspacePath("/chat/start", workspaceId)}`, {
    method: "POST",
    credentials: "include",
    headers: h,
    body: formData,
  });
  if (res.status === 401) throw new ApiClientError("unauthorized", "Unauthorized", 401);
  if (!res.ok) {
    const body: ApiErrorBody = await res.json().catch(() => ({
      error: "unknown",
      message: res.statusText,
    }));
    throw errorFromResponse(body, res.status);
  }
  return res.json() as Promise<ChatStartResponse>;
}

/**
 * Explicitly stop an in-flight turn (the Stop button). `workspaceId` is the
 * workspace the conversation lives in: the server looks for it there only.
 */
export async function cancelChatTurn(conversationId: string, workspaceId: string): Promise<void> {
  await fetchWithRefresh(
    `${API_BASE}${workspacePath(`/conversations/${encodeURIComponent(conversationId)}/cancel`, workspaceId)}`,
    { method: "POST", credentials: "include", headers: headers() },
  ).catch(() => {
    // Best-effort — the turn may have already finished.
  });
}

// ---------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------

/** Fetch a workspace's shell manifest (placement slots, endpoints). */
export async function getShell(workspaceId?: string): Promise<ShellResponse> {
  return request<ShellResponse>(workspacePath("/shell", workspaceId));
}

/** Attempt to refresh the session using the refresh token cookie. Exposed for SSE modules. */
export const refreshSession = refreshInterceptor.tryRefresh;

// ---------------------------------------------------------------------------
// Auth (session persistence)
// ---------------------------------------------------------------------------

/**
 * Initiate an interactive OAuth flow for a remote URL connector that's in
 * `pending_auth`. Sets a session-bound `nb_oauth_state` cookie scoped
 * to `/v1/mcp-auth/callback` and returns the authorization URL the
 * caller must navigate the user's browser to (typically via
 * `window.location.assign(authorizationUrl)`).
 *
 * Pairs with the workspace's pending-auth banner — clicking "Connect"
 * calls this, then redirects.
 */
export async function initiateMcpOAuth(
  serverName: string,
  principalId?: string,
): Promise<OAuthInitiateResponse> {
  // `authorizationUrl` is null when the source connected without an interactive
  // flow (provider-minted / already-authenticated) — caller must not redirect.
  return request<OAuthInitiateResponse>(workspacePath("/mcp-auth/initiate"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(principalId ? { serverName, principalId } : { serverName }),
  });
}

/**
 * Begin the interactive OAuth flow to connect a PERSONAL connector on the
 * caller's identity. Returns the authorization URL to send the browser to; the
 * callback lands back on the Plugins page of `returnWorkspaceId` (the workspace
 * the sign-in is started from), or on `/profile/connectors` without one. With
 * `returnConversationId` (the caller's conversation in that workspace) it also
 * reopens the chat on it. The identity-plane sibling of `initiateMcpOAuth`: the
 * connection belongs to no workspace either way.
 */
export async function initiateIdentityConnect(
  serverName: string,
  returnWorkspaceId?: string,
  returnConversationId?: string,
): Promise<OAuthInitiateResponse> {
  // `authorizationUrl` is null when the connector connected without an interactive
  // flow (already authenticated) — caller must not redirect.
  return request<OAuthInitiateResponse>("/v1/mcp-auth/initiate-identity", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      serverName,
      ...returnTargetBody(returnWorkspaceId, returnConversationId),
    }),
  });
}

/**
 * Begin the Composio Connect flow for a PERSONAL connector on the caller's
 * identity. The composio sibling of {@link initiateIdentityConnect}: keyed on the
 * catalog connector id (Composio auth is per-toolkit), and returning to the
 * Plugins page of `returnWorkspaceId` (reopening `returnConversationId` when
 * given), or `/profile/connectors` without one. `alreadyConnected` is returned
 * when an existing active Composio account was adopted without a second OAuth
 * round-trip.
 */
export async function initiateComposioIdentityConnect(
  connectorId: string,
  returnWorkspaceId?: string,
  returnConversationId?: string,
): Promise<ComposioInitiateResponse> {
  return request<ComposioInitiateResponse>("/v1/composio-auth/initiate-identity", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      connectorId,
      ...returnTargetBody(returnWorkspaceId, returnConversationId),
    }),
  });
}

/** The return fields a personal initiate sends: none, the workspace, or the workspace and conversation. */
function returnTargetBody(
  returnWorkspaceId: string | undefined,
  returnConversationId: string | undefined,
): { returnWorkspaceId?: string; returnConversationId?: string } {
  if (!returnWorkspaceId) return {};
  return returnConversationId ? { returnWorkspaceId, returnConversationId } : { returnWorkspaceId };
}

/**
 * Begin an OAuth flow for a Composio-backed connector. Parallel to
 * {@link initiateMcpOAuth} but keyed on the catalog connector id
 * (e.g. `com.google/gmail`) rather than the slugified server name,
 * because Composio's auth is per-toolkit and the catalog entry's
 * `_meta.composio` block is the authoritative source for the
 * `auth_config_id` env var and toolkit slug.
 *
 * Returns the URL the browser should navigate to (Composio's hosted
 * Connect Link, which 302s to the vendor's OAuth consent screen).
 */
export async function initiateComposioOAuth(
  connectorId: string,
): Promise<ComposioInitiateResponse> {
  return request<ComposioInitiateResponse>(workspacePath("/composio-auth/initiate"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ connectorId }),
  });
}

/**
 * Per-workspace installed view. Returns every connector visible in the
 * workspace. Personal connectors live on the caller's identity, not here.
 *
 * `scope` is always `"workspace"`.
 */
export interface InstalledConnector {
  serverName: string;
  connectorName: string;
  /** The name to show a person, resolved by the server (catalog name, the
   *  connector's declared host name, else the server name). Never re-derive it. */
  displayName: string;
  /** Whether Disconnect means anything: the connection rests on a credential a
   *  person authorized. False for a fleet connector or a static credential. */
  disconnectable: boolean;
  /** Declared version — the catalog/manifest's stated version. */
  version: string;
  /**
   * The version the running server reports in its MCP `initialize` handshake
   * (serverInfo.version). What's *actually* connected, vs `version` (declared).
   * Absent when the source is stopped or the server reports none. Untrusted,
   * display-only.
   */
  handshakeVersion?: string;
  state: string;
  scope: "workspace";
  /** Whether this connector exposes a UI surface (auto-mounts a sidebar entry). */
  interactive: boolean;
  toolCount: number;
  /**
   * The bare names of this connector's tools the caller may call, decided by
   * the server with the same gate that refuses a call. Empty when the
   * connector is not running. Handed to the connector's apps as
   * `hostContext.connector.allowedTools`.
   */
  allowedTools: string[];
  /**
   * Brand icon URL from the connector's catalog match. Falls through to the
   * deterministic letter avatar when unset (the connector isn't in any
   * enabled registry, or the fetch failed).
   */
  iconUrl?: string;
  // ── Optional fields, only populated for catalog-matched connectors ──
  url?: string;
  catalogId?: string | null;
  catalog?: ConnectorCatalogEntry;
  authorizationUrl?: string;
  identity?: { email?: string; name?: string };
  missingOAuthClient?: boolean;
  /** Last connection error for crashed / dead / reauth_required states. */
  lastError?: string;
  /**
   * OAuth client config — present only for static-auth
   * connectors the workspace has configured. The Configure page reads
   * this to render the audit line + Edit affordance. Secret never
   * appears here.
   */
  workspaceOAuthClient?: {
    clientId: string;
    configuredAt: string;
    configuredBy: string;
    /** Best-effort display name/email for configuredBy. */
    configuredByLabel?: string;
  };
  /**
   * Generic, type-agnostic UI status. Derived server-side from the
   * underlying ConnectionState + credential probes so list-page pills,
   * detail-page hero, and any future surface read one value.
   *
   *   ready          — works
   *   needs_setup    — admin must configure the OAuth client
   *   not_connected  — installed, no connection (never connected, or
   *                     disconnected): at rest, not an error
   *   needs_auth     — a working connection broke (credential revoked or
   *                     expired): someone must reconnect
   *   connecting     — OAuth flow in flight
   *   failed         — dead, no actionable next step
   *   starting       — connection being established
   */
  status:
    | "ready"
    | "needs_setup"
    | "not_connected"
    | "needs_auth"
    | "connecting"
    | "failed"
    | "starting";
  /** Human-readable detail for `status` (tooltip / banner copy). */
  statusReason?: string;
}

/**
 * Connector management — all-in-one tool surface. The web shell calls
 * `nb__manage_connectors` (alias `manage_connectors` on the `nb`
 * source) for catalog browse, installed list, install, and disconnect.
 * No dedicated REST routes — the platform's tool-call surface is the
 * canonical first-party API.
 *
 * The OAuth flow itself stays on routes (`/v1/workspaces/:wsId/mcp-auth/initiate` +
 * `/callback`) because it sets a session-bound state cookie and the
 * callback is a browser redirect target — neither composes cleanly
 * over `/v1/workspaces/<wsId>/tools/call`.
 */

function unwrapStructured<T>(result: ToolCallResponse, what: string): T {
  if (result.isError) {
    const text = result.content?.[0]?.type === "text" ? result.content[0].text : "";
    throw new Error(text || `${what} failed.`);
  }
  return result.structuredContent as T;
}

export async function getInstalledConnectors(opts?: {
  scope?: "all" | "workspace";
  workspaceId?: string;
}): Promise<{ installed: InstalledConnector[] }> {
  const result = await callTool(
    "nb",
    "manage_connectors",
    { action: "list_installed", scope: opts?.scope ?? "all" },
    { workspaceId: opts?.workspaceId },
  );
  return unwrapStructured(result, "list_installed");
}

/**
 * Single-connector counterpart to {@link getInstalledConnectors}.
 * Returns one entry by serverName, or null if not installed in the
 * caller's scope. Saves the wire weight + server work of building
 * entries for every other connector when you only need one.
 */
export async function getInstalledConnector(
  serverName: string,
): Promise<{ installed: InstalledConnector | null }> {
  const result = await callTool("nb", "manage_connectors", {
    action: "get_installed",
    serverName,
  });
  return unwrapStructured(result, "get_installed");
}

/** How a skill reaches the model, as the runtime's `resolveLoadingMechanism` decides it. */
export type SkillLoadingMechanismName = "always" | "tool_affinity" | "trigger" | "on_request";

/**
 * A curated overlay materialized for a connector: surfaced into the
 * conversation once, on the first call to a tool it is bound to.
 */
export interface ConnectorOverlaySkill {
  server: string;
  name: string;
  description?: string;
  /** Which curated overlay and pinned version the copy came from. */
  source?: string;
  toolAffinity: string[];
}

/** A skill a connected server publishes through the MCP Skills extension. */
export interface PublishedConnectorSkill {
  server: string;
  name: string;
  description: string;
  /** The skill's `SKILL.md` URI on the server. */
  uri: string;
  loadingStrategy: "always" | "dynamic";
  priority: number;
  toolAffinity: string[];
  triggers?: string[];
  mechanism: SkillLoadingMechanismName;
}

/**
 * Every skill the workspace's connectors contribute to the model's context,
 * without bodies. A server with a curated overlay lists only the overlay: the
 * runtime does not load that server's published skills.
 */
export async function listConnectorSkills(
  workspaceId: string,
): Promise<{ overlays: ConnectorOverlaySkill[]; published: PublishedConnectorSkill[] }> {
  const result = await callTool(
    "nb",
    "manage_connectors",
    { action: "list_bound_skills" },
    { workspaceId },
  );
  return unwrapStructured(result, "list_bound_skills");
}

/** One connector skill's body, as the model receives it. */
export async function readConnectorSkill(
  workspaceId: string,
  serverName: string,
  skillName: string,
): Promise<{ kind: "overlay" | "published"; body: string }> {
  const result = await callTool(
    "nb",
    "manage_connectors",
    { action: "read_bound_skill", serverName, skillName },
    { workspaceId },
  );
  return unwrapStructured(result, "read_bound_skill");
}

/**
 * One skill's stored body, by the id a listing gives it: `skills__list`'s `id`,
 * or a plugin listing's for a skill bound to none of its servers. `overLimitBy`
 * is set when the body is longer than the platform delivers, by that many
 * characters: its last sections are cut when the skill loads.
 */
export async function readSkillBody(
  workspaceId: string,
  id: string,
): Promise<{ body: string; overLimitBy?: number }> {
  const result = await callTool("skills", "read", { id }, { workspaceId });
  const detail = unwrapStructured<SkillDetail>(result, "read");
  return {
    body: detail.content,
    ...(detail.overLimitBy ? { overLimitBy: detail.overLimitBy } : {}),
  };
}

/**
 * Turn one of the caller's own skills on or off in a workspace. `skillId` is
 * the path `skills__list` reports for a `user`-scope skill; that listing's
 * `onHere` is the current state.
 */
export async function setSkillOnHere(
  workspaceId: string,
  skillId: string,
  on: boolean,
): Promise<SkillsSetHereOutput> {
  const result = await callTool("skills", "set_here", { id: skillId, on }, { workspaceId });
  return unwrapStructured(result, "set_here");
}

/**
 * The plugins in a workspace: its own, and the caller's personal ones with
 * whether each is granted there. Each plugin says whose it is, and each of its
 * servers the account it is signed in as.
 */
export async function listPlugins(workspaceId: string): Promise<PluginsListOutput> {
  const result = await callTool(
    "nb",
    "manage_connectors",
    { action: "list_plugins" },
    { workspaceId },
  );
  return unwrapStructured(result, "list_plugins");
}

/** A personal connector (a remote MCP connection owned by the caller's identity) + where it's granted. */
export interface PersonalConnector {
  serverName: string;
  displayName: string;
  description: string | null;
  /** Brand icon from the catalog; absent when the connector ships none. */
  iconUrl?: string;
  state: string;
  /**
   * Auth type — drives which Connect route the profile uses: `dcr` keys on
   * `serverName`, `composio` on `connectorId`.
   */
  auth: "dcr" | "composio";
  /**
   * Composio connectors: the catalog connector id (e.g. `com.google/gmail`) the
   * composio Connect route keys on. Absent for DCR connectors.
   */
  connectorId?: string;
  /** The account the connection is signed in as, when one was recorded. */
  identity?: { email?: string; name?: string };
  grantedWorkspaces: string[];
}

/**
 * The caller's personal connectors and, for each, the workspaces it's
 * granted to. The server reads them from the caller's identity, so the answer is the same whichever workspace the call goes
 * through — safe to call from `/profile`, which has no workspace of its own.
 */
export async function listPersonalConnectors(): Promise<{ connectors: PersonalConnector[] }> {
  const result = await callToolWithoutWorkspace("nb", "manage_connectors", {
    action: "list_personal_connectors",
  });
  return unwrapStructured(result, "list_personal_connectors");
}

/**
 * The curated set of connectors offered for personal (identity-plane) connection
 * — the profile "Add a connector" picker. Workspace-independent (safe from
 * `/profile`, which has no workspace of its own); the server filters to DCR
 * connectors the caller hasn't already installed on their identity.
 */
export async function listPersonalCatalog(): Promise<{ catalog: CatalogListing[] }> {
  const result = await callToolWithoutWorkspace("nb", "manage_connectors", {
    action: "list_personal_catalog",
  });
  return unwrapStructured(result, "list_personal_catalog");
}

/**
 * Grant the caller's personal connector `serverName` for use inside `wsId`. A
 * personal connector is identity-bound and must be granted into every workspace
 * it is used in. Its tools then surface to the agent in that workspace. Only the
 * person grants (ADR-0069): this is their own choice in Profile → Connectors,
 * and an agent cannot call the action.
 */
export async function grantConnector(serverName: string, wsId: string): Promise<void> {
  const result = await callToolWithoutWorkspace("nb", "manage_connectors", {
    action: "grant_connector",
    serverName,
    wsId,
  });
  unwrapStructured(result, "grant_connector");
}

/** Revoke the caller's grant of `serverName` from `wsId`. */
export async function revokeConnector(serverName: string, wsId: string): Promise<void> {
  const result = await callToolWithoutWorkspace("nb", "manage_connectors", {
    action: "revoke_connector",
    serverName,
    wsId,
  });
  unwrapStructured(result, "revoke_connector");
}

/**
 * Turn the caller's own plugin at `address` on or off in `wsId`, for one that
 * has no connection: it brings only skills, so there is no connector to grant.
 */
export async function setPluginOn(address: string, wsId: string, on: boolean): Promise<void> {
  const action = on ? "grant_connector" : "revoke_connector";
  const result = await callToolWithoutWorkspace("nb", "manage_connectors", {
    action,
    address,
    wsId,
  });
  unwrapStructured(result, action);
}

/**
 * Sign a PERSONAL connector out and keep it: deletes the identity credentials
 * and ends its live connection. The install, every workspace it is on in, and
 * its tool permissions stay, so Connect signs it back in.
 */
export async function signOutPersonalConnector(
  serverName: string,
): Promise<{ ok: boolean; scope: "identity"; serverName: string }> {
  const result = await callToolWithoutWorkspace("nb", "manage_connectors", {
    action: "disconnect",
    scope: "identity",
    serverName,
  });
  return unwrapStructured(result, "disconnect");
}

/**
 * Fully remove a PERSONAL connector from the caller's identity: revokes every
 * workspace grant, deletes the identity credentials, and drops the install
 * record. The inverse of {@link installPersonalConnector} + Connect + grant; the
 * connector returns to the "Add a connector" picker. `revokedWorkspaces` is how
 * many grants were cleared.
 */
export async function removePersonalConnector(
  serverName: string,
): Promise<{ ok: boolean; scope: "identity"; serverName: string; revokedWorkspaces: number }> {
  const result = await callToolWithoutWorkspace("nb", "manage_connectors", {
    action: "uninstall",
    scope: "identity",
    serverName,
  });
  return unwrapStructured(result, "uninstall");
}

export async function disconnectConnector(
  serverName: string,
  scope?: "workspace",
): Promise<{
  ok: boolean;
  scope: "workspace";
  revoked: { access?: boolean; refresh?: boolean };
  deletedLocal: boolean;
  revokeError?: string;
}> {
  const result = await callTool("nb", "manage_connectors", {
    action: "disconnect",
    serverName,
    ...(scope ? { scope } : {}),
  });
  return unwrapStructured(result, "disconnect");
}

/** What an uninstall did with the stored secrets its connections declare. */
export interface RemovedSecrets {
  deletedSecretKeys?: string[];
  failedSecretKeys?: string[];
  retainedSecretKeys?: string[];
  secretDeleteError?: string;
}

/** What removing a plugin did to the connections it left in place. */
export interface KeptConnectionChanges {
  /** Moved to the remaining plugin's settings, so each has to be signed in to again. */
  reconnectedConnectors?: string[];
  /** Why one could not move to them, or did not start on them, and what to do. */
  warning?: string;
}

/**
 * Remove a workspace connector (the `uninstall` action) — works for any
 * connector type. For OAuth connectors, revokes tokens upstream first; for local
 * connectors, just removes from workspace.json. Drops tool permissions associated with the connector.
 *
 * The workspace secrets the connector's catalog entry declares go with it.
 * Which keys those are is the server's decision, read from the connector's own
 * declaration — this call names none, because a key from here would be a delete
 * pointed at any secret in the workspace.
 *
 * `deletedSecretKeys` is what actually went, and `failedSecretKeys` names what
 * did not — the connector is gone and those are still stored, which is a state
 * to report rather than an uninstall to retry. `retainedSecretKeys` is the
 * different case of a key deliberately left because another installed connector
 * still resolves it.
 */
export async function uninstallConnector(
  serverName: string,
  scope: "workspace",
): Promise<{ ok: boolean; scope: "workspace"; serverName: string } & RemovedSecrets> {
  const result = await callTool("nb", "manage_connectors", {
    action: "uninstall",
    serverName,
    scope,
  });
  return unwrapStructured(result, "uninstall");
}

/**
 * Remove a catalog plugin by its address (`uninstall`): everything its record
 * lists goes, its connections and its skills, except a connection another
 * installed plugin uses. The address says which of those plugins goes; the
 * connection's name cannot, and the server refuses it. A workspace plugin is
 * removed in `workspaceId`; a person's own plugin from their identity.
 *
 * `leaving` is the connections the person was told will go. The server removes
 * nothing, and this throws, when the removal would take any other.
 */
export async function uninstallPlugin(
  address: string,
  owner: "workspace" | "person",
  workspaceId: string,
  leaving: readonly string[],
): Promise<{ ok: boolean } & RemovedSecrets & KeptConnectionChanges> {
  const result = await callTool(
    "nb",
    "manage_connectors",
    {
      action: "uninstall",
      address,
      confirmedConnectors: leaving,
      ...(owner === "person" ? { scope: "identity" } : {}),
    },
    { workspaceId },
  );
  return unwrapStructured(result, "uninstall");
}

/**
 * Apply a catalog plugin's update (`update_plugin`): replace what it runs with
 * what its catalog lists now. A workspace plugin is updated in `workspaceId`;
 * a person's own plugin on their identity.
 */
export async function updatePlugin(
  address: string,
  owner: "workspace" | "person",
  workspaceId: string,
): Promise<{ ok: boolean; address: string; updated: boolean; reconnectedConnectors?: string[] }> {
  const result = await callTool(
    "nb",
    "manage_connectors",
    { action: "update_plugin", address, ...(owner === "person" ? { scope: "identity" } : {}) },
    { workspaceId },
  );
  return unwrapStructured(result, "update_plugin");
}

/**
 * Install a connector. Pass the full `CatalogListing` the user clicked.
 * The connector installs into the workspace the shell is currently in —
 * the one in the URL `callTool` already calls (set from the `/w/<slug>`
 * route). That's the same workspace every follow-up call
 * (`initiateMcpOAuth`, list_tools, status) reads, so install and connect
 * can't drift apart. Pass an explicit `wsId` only to install into a
 * different workspace than the one in view (not used by the shell today).
 * Idempotent; already-installed connectors return `alreadyInstalled: true`.
 * Does NOT start OAuth — caller follows up with `initiateMcpOAuth(serverName)`
 * for remote-OAuth installs.
 */
export async function installConnector(
  entry: CatalogListing,
  wsId?: string,
): Promise<{
  ok: boolean;
  alreadyInstalled: boolean;
  serverName: string;
  scope: "workspace";
  wsId: string;
  /**
   * Set when the install landed but something about it is wrong — most often
   * an eager start that threw, leaving the connector unconnected.
   */
  warning?: string;
}> {
  const result = await callTool("nb", "manage_connectors", {
    action: "install",
    entry,
    // Omit `wsId` so the server defaults to the request's workspace (the one
    // in its URL). Only send it when the caller explicitly targets a
    // different workspace.
    ...(wsId ? { wsId } : {}),
  });
  return unwrapStructured(result, "install");
}

/**
 * Install a connector on the caller's OWN identity (a personal connector), not
 * into a workspace — `scope: "identity"`. DCR and composio install here; the
 * server rejects static/provider on the identity plane. Idempotent: re-installing
 * an already-installed connector returns `alreadyInstalled: true` without minting
 * a new session. Does NOT start the Connect flow — follow up with the auth-typed
 * initiate (`initiateIdentityConnect` / `initiateComposioIdentityConnect`).
 */
export async function installPersonalConnector(
  entry: CatalogListing,
  grantWsId?: string,
): Promise<{
  ok: boolean;
  alreadyInstalled?: boolean;
  serverName: string;
  scope: "identity";
  /** The workspace the install granted the connector into, when `grantWsId` was given. */
  grantedWsId?: string;
}> {
  const result = await callToolWithoutWorkspace("nb", "manage_connectors", {
    action: "install",
    scope: "identity",
    entry,
    // Installing from inside a workspace grants it there in the same act
    // (ADR-0069). The grant needs only the install, so it holds across the
    // Connect round trip that follows.
    ...(grantWsId ? { wsId: grantWsId } : {}),
  });
  return unwrapStructured(result, "install");
}

/**
 * One key the workspace has set, and when it was last written. Deliberately no
 * value: `list_secret_keys` does not return one, and a "show current value"
 * affordance would be a new way out of the store for one cosmetic gain.
 */
export interface WorkspaceSecretKey {
  key: string;
  updatedAt: string;
}

/**
 * Write a workspace secret, creating or replacing it. Replacing IS the rotation
 * path — the next request that carries a reference to this key sends the new
 * value, with no reconnect, no restart and no config edit.
 *
 * The shell calls the tool over `…/tools/call` like every other connector
 * action. That is not "setting it in the chat": the value goes from the input to
 * the credential store over one request. Typing it into a conversation is what
 * puts it in a transcript, a model's context, and whatever that conversation is
 * persisted to, which is the whole reason this function exists.
 *
 * ws_admin gated server-side.
 */
export async function setWorkspaceSecret(key: string, value: string): Promise<{ ok: boolean }> {
  const result = await callTool("nb", "manage_connectors", { action: "set_secret", key, value });
  return unwrapStructured(result, "set_secret");
}

/** Which keys this workspace has set, and when each was written. Never values. */
export async function listWorkspaceSecretKeys(): Promise<{ keys: WorkspaceSecretKey[] }> {
  const result = await callTool("nb", "manage_connectors", { action: "list_secret_keys" });
  return unwrapStructured(result, "list_secret_keys");
}

/**
 * The connector-directory wire shapes, as the server declares them.
 *
 * These are re-exports, not declarations. The web shell held its own copies of
 * `CatalogListing` and `ConnectorCatalogEntry` and they drifted — `providerAuth`
 * and `secretHeaders` rode the wire for a release with neither field on the
 * client, so a whole credential class was invisible to the UI and nothing in the
 * build noticed. The `_generated/connector-catalog` tree comes from
 * `src/connectors/catalog/types.ts` via `bun run codegen`, and `check:codegen` fails CI
 * when the server type moves without a regen.
 *
 * `ComposioField` keeps its shell-side name because the components read
 * better for it; the shape is the server's.
 */
export type {
  CatalogListing,
  ComposioConnectField as ComposioField,
  RemoteOAuthInstall,
  SecretHeaderRef,
};

export interface ConnectorTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface DirectoryResult {
  entries: CatalogListing[];
  errors: Array<{ file: string; message: string }>;
}

export async function listDirectory(): Promise<DirectoryResult> {
  const result = await callTool("nb", "manage_connectors", { action: "list_directory" });
  return unwrapStructured(result, "list_directory");
}

/**
 * Configure the workspace's OAuth client for a static-auth catalog
 * connector. Upsert — calling this on an already-configured connector
 * rotates both pieces. ws_admin gated.
 */
export async function setConnectorOAuthClient(
  catalogId: string,
  clientId: string,
  clientSecret: string,
  /** A Browse row's address, when its server is a plugin's not installed yet. */
  address?: string,
): Promise<{ ok: boolean; catalogId: string; clientId: string }> {
  const result = await callTool("nb", "manage_connectors", {
    action: "set_oauth_client",
    catalogId,
    clientId,
    clientSecret,
    ...(address ? { address } : {}),
  });
  return unwrapStructured(result, "set_oauth_client");
}

/**
 * A Browse row with its full install action. A row marked `setupFromArtifact`
 * shows only its server's auth; the server reads the rest (an OAuth client
 * portal and secret key, a broker's fields, secret headers) from that one
 * plugin's verified artifact. Any other row comes back as listed.
 */
export async function getCatalogSetup(address: string): Promise<CatalogListing> {
  const result = await callTool("nb", "manage_connectors", { action: "get_setup", address });
  return unwrapStructured<{ entry: CatalogListing }>(result, "get_setup").entry;
}

/**
 * Connect a non-redirect (API-key) Composio connector. Collects the
 * connector's declared `fields` (e.g. generic_api_key, subdomain) and
 * hands them to Composio at connect time; the platform persists only the
 * opaque connectedAccountId. A first connect is member-level; re-connect
 * (rotation, when a connection already exists) is ws_admin gated server-side.
 */
export async function connectComposioApiKey(
  catalogId: string,
  fields: Record<string, string>,
): Promise<{ connected: boolean; serverName: string; status: string }> {
  const result = await callTool("nb", "manage_connectors", {
    action: "connect_api_key",
    catalogId,
    fields,
  });
  return unwrapStructured(result, "connect_api_key");
}

/**
 * The exact redirect URI the platform sends to vendor OAuth servers.
 * OAuthClientSetupModal shows this to admins so they can register the
 * same value in the vendor's OAuth client config; a mismatch yields a
 * vendor-side `redirect_uri does not match` error after the user is
 * already redirected away.
 */
export async function getOAuthRedirectUri(): Promise<{ redirectUri: string }> {
  const result = await callTool("nb", "manage_connectors", {
    action: "get_redirect_uri",
  });
  return unwrapStructured(result, "get_redirect_uri");
}

export type ToolPolicy = "allow" | "disallow";

/**
 * Which connector a permission call addresses: the active workspace's install,
 * or the caller's personal connector of that name. The response names the
 * policy owner the server resolved (`user` for a personal connector).
 */
export type PermissionScope = "workspace" | "identity";
export type PermissionOwnerScope = "workspace" | "user";

/**
 * Combined fetch — returns the connector's tool list AND the policy
 * map in one round-trip. Used by ToolPermissionsTable, which needs
 * both on mount; the previous two-call shape doubled the page-load
 * REST traffic for no benefit.
 */
export async function listConnectorToolsWithPermissions(
  serverName: string,
  scope?: PermissionScope,
): Promise<{
  scope: PermissionOwnerScope;
  serverName: string;
  tools: ConnectorTool[];
  permissions: Record<string, ToolPolicy>;
}> {
  // A personal connector is no workspace's, so its permissions are read with none.
  const call = scope === "identity" ? callToolWithoutWorkspace : callTool;
  const result = await call("nb", "manage_connectors", {
    action: "list_tools_with_permissions",
    serverName,
    ...(scope ? { scope } : {}),
  });
  return unwrapStructured(result, "list_tools_with_permissions");
}

export async function setConnectorPermissions(
  serverName: string,
  scope: PermissionScope,
  tools: Record<string, ToolPolicy>,
): Promise<{ ok: boolean; scope: PermissionOwnerScope; serverName: string }> {
  const call = scope === "identity" ? callToolWithoutWorkspace : callTool;
  const result = await call("nb", "manage_connectors", {
    action: "set_permissions",
    serverName,
    scope,
    tools,
  });
  return unwrapStructured(result, "set_permissions");
}

/** Clear the server-side session cookie. Fails silently on error. */
export async function logout(): Promise<void> {
  try {
    await fetch(`${API_BASE}/v1/auth/logout`, {
      method: "POST",
      credentials: "include",
      headers: headers(),
    });
  } catch {
    // Fail-open: clear local state even if server call fails
  }
}

/**
 * Try to bootstrap (unauthenticated-safe). Returns bootstrap data if
 * authenticated, null if 401 or network error. Used as the single auth check.
 *
 * Routes through {@link fetchWithRefresh} so a returning user with an expired
 * access-token cookie but a valid `__Host-nb_refresh` cookie is silently re-authed
 * on cold load instead of being bounced to the login screen. `onAuthError`
 * is null at this point in the App lifecycle (App.tsx wires it inside
 * initFromBootstrap, after this call) so a failed refresh just leaves the
 * 401 in place and we return null — same behavior as before.
 *
 * Bootstrap names no workspace. Which workspace the user is in is owned by the
 * URL (`/w/:slug`), resolved AFTER bootstrap by the route guard — not by a
 * remembered selection. The server defaults the focus to the user's default
 * workspace on its own.
 */
export async function tryBootstrap(): Promise<BootstrapResponse | null> {
  const probe = await probeBootstrap();
  return probe.kind === "signedIn" ? probe.data : null;
}

/**
 * What one bootstrap call says about the session. `signedOut` is only the
 * server refusing it (401, after the silent refresh); a network error or any
 * other status is `unavailable`, since a server that is starting or failing has
 * said nothing about whether anyone is signed in.
 */
export type BootstrapProbe =
  { kind: "signedIn"; data: BootstrapResponse } | { kind: "signedOut" } | { kind: "unavailable" };

export async function probeBootstrap(): Promise<BootstrapProbe> {
  try {
    const res = await fetchWithRefresh(`${API_BASE}/v1/bootstrap`, {
      credentials: "include",
      headers: headers(),
    });
    if (res.ok) return { kind: "signedIn", data: (await res.json()) as BootstrapResponse };
    return res.status === 401 ? { kind: "signedOut" } : { kind: "unavailable" };
  } catch {
    return { kind: "unavailable" };
  }
}
