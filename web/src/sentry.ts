import type * as Sentry from "@sentry/react";
import { getConfig } from "./config";
import { isHttpUrl, withoutQuery } from "./lib/url-scrub";

/**
 * Sentry client-error tracking for the web app.
 *
 * Configured at runtime from `window.__NB_CONFIG__` (see config.ts), so a tenant
 * can be turned on/off and given a monitoring profile via Helm without a rebuild.
 * No-op when disabled or unconfigured — the OSS/local default and any tenant with
 * Sentry off get a silent client with zero network calls (mirrors telemetry.ts).
 *
 * Trust boundary — mirrors the server OTel rule: we stamp only `tenant_id`,
 * `workspace_id`, and an opaque `user.id`, and never send PII or client content
 * (email, display name, prompts, tool args/results, file contents). Enforced by
 * `sendDefaultPii: false` plus the `beforeSend` / `beforeSendTransaction` /
 * `beforeBreadcrumb` scrubs.
 */

// The Sentry SDK, supplied by the browser entry point (main.tsx → initSentry).
// This module is imported by api/client.ts, and the shared bridge protocol imports
// api/client, so it is reachable from non-browser consumers (the root unit suite
// exercises the bridge). Keeping @sentry/react a type-only import here — the value
// arrives by injection — means the browser SDK loads only where it runs, mirroring
// the server's out-of-kernel seam (instrument/sentry.ts). `sdk` is null until
// initialized, and stays null on every backend/test import, where each helper below
// no-ops. A truthy `sdk` is the "Sentry is live" signal.
let sdk: typeof import("@sentry/react") | null = null;
// One Sentry event per involuntary-logout *incident*, not per concurrent 401.
// The app fires parallel /v1 requests; a real logout resolves the single-flighted
// refresh as rejected for all of them, so each awaiting caller would otherwise
// call captureLogout. This guard makes singularity explicit rather than relying
// on Sentry's Dedupe integration. Reset on re-auth (setSentryUser).
let loggedOutCaptured = false;

/**
 * Test seam for the once-per-incident logout guard: returns `true` the first
 * time and `false` until {@link resetLogoutGuard} re-arms it. Exported so the
 * singularity can be unit-tested without initializing Sentry.
 */
export function consumeLogoutOnce(): boolean {
  if (loggedOutCaptured) return false;
  loggedOutCaptured = true;
  return true;
}

/** Re-arm the logout guard (called on re-auth). Exported for tests. */
export function resetLogoutGuard(): void {
  loggedOutCaptured = false;
}

export function initSentry(sentry: typeof import("@sentry/react")): void {
  if (sdk) return;
  const cfg = getConfig();
  const s = cfg.sentry;
  // Off unless a DSN is present and not explicitly disabled.
  if (!s?.dsn || s.enabled === false) return;
  sdk = sentry;

  sentry.init({
    dsn: s.dsn,
    environment: cfg.environment,
    release: cfg.release,
    sendDefaultPii: false,
    // Performance tracing only when a tenant opts in (sample rate > 0) — avoids
    // instrumenting fetch and appending sentry-trace/baggage headers for nothing.
    // No Session Replay either: replayIntegration records the DOM (prompts, tool
    // results, file contents) — the content the trust rule forbids (cf.
    // telemetry.ts disabling PostHog session recording).
    integrations: (s.tracesSampleRate ?? 0) > 0 ? [sentry.browserTracingIntegration()] : [],
    tracesSampleRate: s.tracesSampleRate ?? 0,
    // tracePropagationTargets is left at the SDK default (same-origin), which is
    // exactly our case — all API calls are same-origin /v1/* proxied to the
    // platform. Note browserTracingIntegration propagates Sentry's own
    // sentry-trace + baggage headers (not W3C traceparent), so this does not
    // auto-link into the kernel's OTLP traces; the platform ignores the headers.
    beforeSend,
    beforeBreadcrumb,
    // Strip query strings and fragments from every URL a transaction carries. The
    // SDK reads the page's address when the page load starts, before the shell has
    // removed `?ask=` from it, and stamps it on the root span (`contexts.trace`)
    // and as the name of the page-load timing spans. Inlined for the SDK's
    // contextual typing.
    beforeSendTransaction: (event) => {
      if (event.transaction) event.transaction = withoutQuery(event.transaction);
      if (event.request?.url) event.request.url = withoutQuery(event.request.url);
      const referer = event.request?.headers?.Referer;
      if (event.request?.headers && referer) {
        event.request.headers.Referer = withoutQuery(referer);
      }
      scrubSpanData(event.contexts?.trace?.data);
      for (const span of event.spans ?? []) {
        if (isHttpUrl(span.description)) span.description = withoutQuery(span.description);
        scrubSpanData(span.data);
      }
      return event;
    },
  });

  // tenant_id is a deployment constant (NB_TENANT_ID via runtime config) — stamp
  // it once. workspace_id and user are per-session (set via the helpers below).
  if (cfg.tenantId) sentry.setTag("tenant_id", cfg.tenantId);
}

/** Span attributes that hold a URL's query or fragment on its own. */
const QUERY_ATTRIBUTES = ["http.query", "http.fragment", "url.query", "url.fragment"];

/** Strip the query and fragment from every URL in a span's attributes, in place. */
function scrubSpanData(data: Record<string, unknown> | undefined): void {
  if (!data) return;
  for (const key of QUERY_ATTRIBUTES) delete data[key];
  for (const [key, value] of Object.entries(data)) {
    // `url` is the address as the caller wrote it, so it can be relative.
    if (isHttpUrl(value) || (key === "url" && typeof value === "string")) {
      data[key] = withoutQuery(value);
    }
  }
}

/** Drop PII from the event envelope before it leaves the browser. Exported for tests. */
export function beforeSend(event: Sentry.ErrorEvent): Sentry.ErrorEvent {
  if (event.request) {
    event.request.cookies = undefined;
    event.request.headers = undefined;
    // The page URL's query names what the person is looking at (`?chat=`, an app's record).
    if (event.request.url) event.request.url = withoutQuery(event.request.url);
  }
  if (event.transaction) event.transaction = withoutQuery(event.transaction);
  // Keep only the opaque id; never email / username / ip.
  if (event.user) {
    event.user = event.user.id ? { id: event.user.id } : {};
  }
  return event;
}

/** Drop leak-prone default breadcrumbs (console output, URL query strings). Exported for tests. */
export function beforeBreadcrumb(crumb: Sentry.Breadcrumb): Sentry.Breadcrumb | null {
  // App logs can carry prompts / PII — never breadcrumb them.
  if (crumb.category === "console") return null;
  // Strip query strings and fragments from fetch/xhr URLs (`url`) and navigation
  // breadcrumbs (`from`, `to`). (Opaque ids in the URL *path* — e.g. /w/<wsId> —
  // are within the trust boundary: they're tagged anyway and aren't the content
  // the rule forbids, so we don't rewrite path segments.)
  const data = crumb.data;
  if (data) {
    for (const key of ["url", "from", "to"] as const) {
      const value = data[key];
      if (typeof value === "string") data[key] = withoutQuery(value);
    }
  }
  return crumb;
}

/** Set the per-session opaque user id (never email/displayName). */
export function setSentryUser(userId: string | null | undefined): void {
  if (!sdk) return;
  // A new authenticated session starts a fresh logout incident.
  if (userId) resetLogoutGuard();
  sdk.setUser(userId ? { id: userId } : null);
}

/** Keep the `workspace_id` tag in sync with the focused workspace. */
export function setSentryWorkspace(workspaceId: string | null | undefined): void {
  if (!sdk) return;
  sdk.setTag("workspace_id", workspaceId ?? undefined);
}

/** Clear per-session identity on logout (tenant_id stays — it's deployment-wide). */
export function clearSentryContext(): void {
  if (!sdk) return;
  sdk.setUser(null);
  sdk.setTag("workspace_id", undefined);
}

/** Record a refresh-outcome breadcrumb (see fetch-with-refresh.ts). */
export function addAuthBreadcrumb(message: string): void {
  if (!sdk) return;
  sdk.addBreadcrumb({ category: "auth", message, level: "info" });
}

/**
 * Which involuntary-logout reasons warrant a captured Sentry event.
 *
 * `refresh_rejected` is the EXPECTED end-of-session signal: the refresh endpoint
 * gave a definitive 401 because the refresh token was absent, expired, or
 * revoked — i.e. every returning user whose session lapsed, every environment
 * reopened after a while. It is not an error condition; capturing it per
 * incident buries the project in normal re-logins (and pages on every routine
 * deploy of an env that was left open). It stays a breadcrumb — emitted by the
 * refresh-outcome hook (`refresh:rejected`) — so it still decorates the trail of
 * a *real* error that fires later.
 *
 * `retry_401` is the genuine anomaly worth an event: the refresh SUCCEEDED, we
 * minted a fresh access token, and the very next request rejected it anyway —
 * "a token we just issued is already invalid", which points at an actual bug.
 *
 * Exported as a test seam (cf. consumeLogoutOnce) so the policy is unit-testable
 * without initializing the Sentry client.
 */
export function isReportableLogout(reason: string): boolean {
  return reason !== "refresh_rejected";
}

/**
 * Emit ONE event per *reportable* involuntary-logout incident (see
 * {@link isReportableLogout}), carrying the preceding auth breadcrumb trail —
 * turns a "random logout" into a reconstructable sequence. Idempotent across the
 * concurrent 401s that resolve one rejected refresh; reset by setSentryUser on
 * re-auth. Not called on manual user logout. The once-guard is consumed ONLY on
 * the reportable path, so a suppressed `refresh_rejected` never disarms a later
 * genuine `retry_401` in the same session.
 */
export function captureLogout(reason: string): void {
  if (!sdk || !isReportableLogout(reason) || !consumeLogoutOnce()) return;
  sdk.captureMessage(`involuntary logout: ${reason}`, "warning");
}

/**
 * What the MCP bridge client records when a request's timer fires late (the
 * page was suspended) or a request times out (see `mcp-bridge-client.ts`).
 * Numbers, a method name and page visibility only: never the request's params,
 * a tool name or its result.
 */
export interface McpTimeoutReport {
  /** The JSON-RPC method, e.g. `resources/read`. */
  method: string;
  /** How far past its deadline the timer that fired ran, in ms. */
  latenessMs: number;
  /** The suspension observed across the whole request, in ms (0 when none). */
  suspendedMs: number;
  /** `document.visibilityState` when the timer was armed, and when it fired. */
  visibilityAtArm: string;
  visibilityAtFire: string;
  /** Whether the request was sent again after a late timer. */
  resent: boolean;
  /** `resent`: a read sent again after a suspension; `timed_out`: answered `-32001`. */
  outcome: "resent" | "timed_out";
}

/**
 * At most one `-32001` event per this window. A tab resumed from a long sleep
 * can time out every request it had in flight at once; one event carries the
 * trail, and the rest stay breadcrumbs.
 */
export const MCP_TIMEOUT_EVENT_INTERVAL_MS = 5 * 60_000;
let lastMcpTimeoutEventAt = Number.NEGATIVE_INFINITY;

/**
 * Whether a `-32001` at `now` gets an event, consuming the window when it does.
 * Exported as a test seam (cf. consumeLogoutOnce).
 */
export function consumeMcpTimeoutEvent(now: number): boolean {
  if (now - lastMcpTimeoutEventAt < MCP_TIMEOUT_EVENT_INTERVAL_MS) return false;
  lastMcpTimeoutEventAt = now;
  return true;
}

/** Re-open the `-32001` event window. Exported for tests. */
export function resetMcpTimeoutEventWindow(): void {
  lastMcpTimeoutEventAt = Number.NEGATIVE_INFINITY;
}

/**
 * Record a bridge request's resend or timeout: a breadcrumb every time, and for
 * a `-32001` an event, rate-limited by {@link consumeMcpTimeoutEvent}, so the
 * next timeout says whether the page slept or the server was slow.
 */
export function reportMcpTimeout(report: McpTimeoutReport): void {
  if (!sdk) return;
  const { outcome, ...data } = report;
  sdk.addBreadcrumb({ category: "mcp", message: `mcp:${outcome}`, level: "info", data });
  if (outcome === "timed_out" && consumeMcpTimeoutEvent(Date.now())) {
    sdk.captureMessage(`mcp request timed out: ${report.method}`, {
      level: "warning",
      extra: { ...data },
    });
  }
}
