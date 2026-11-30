import { Hono } from "hono";
import { log } from "../observability/log.ts";
import { enableDefaultMetrics } from "./metrics.ts";
import { corsMiddleware } from "./middleware/cors.ts";
import { rejectCrossSiteWrites } from "./middleware/fetch-site.ts";
import { rejectUnlistedHost } from "./middleware/host.ts";
import { metricsMiddleware } from "./middleware/metrics.ts";
import { trustedBrowserOrigins } from "./middleware/origin.ts";
import { securityHeaders } from "./middleware/security-headers.ts";
import { tracingMiddleware } from "./middleware/tracing.ts";
import { authRoutes } from "./routes/auth.ts";
import { bootstrapRoutes } from "./routes/bootstrap.ts";
import { brandRoutes } from "./routes/brand.ts";
import { chatRoutes } from "./routes/chat.ts";
import { conversationEventRoutes } from "./routes/conversation-events.ts";
import { eventRoutes } from "./routes/events.ts";
import { healthRoutes } from "./routes/health.ts";
import { hooksRoutes } from "./routes/hooks.ts";
import { jobsRoutes } from "./routes/jobs.ts";
import { mcpRoutes } from "./routes/mcp.ts";
import { mcpAuthRoutes } from "./routes/mcp-auth.ts";
import { metricsRoutes } from "./routes/metrics.ts";
import { resourceRoutes } from "./routes/resources.ts";
import { runKeyRoutes } from "./routes/run-keys.ts";
import { toolRoutes } from "./routes/tools.ts";
import { wellKnownRoutes } from "./routes/well-known.ts";
import { type AppContext, apiError } from "./types.ts";

export function createApp(ctx: AppContext, allowedOrigins: Set<string> | null) {
  const app = new Hono();

  // Turn on process/runtime metrics for this server (idempotent).
  enableDefaultMetrics();

  // Tracing outermost so the HTTP span wraps the full chain (incl. metrics) and
  // establishes the trace context every downstream handler/span inherits.
  app.use("*", tracingMiddleware());

  // Request metrics first so it times the full handler chain.
  app.use("*", metricsMiddleware());

  // Without sign-in every request is the local admin, so only a request
  // addressed to a loopback or configured host is answered, on every route. A
  // page served under another hostname that resolves to this machine is
  // same-origin to the browser, and its GETs carry no Origin, so neither CORS
  // nor an Origin check sees it; its Host does (src/api/AGENTS.md).
  if (ctx.provider.capabilities.checksNoCredential) {
    app.use("*", rejectUnlistedHost(trustedBrowserOrigins(allowedOrigins)));
  }

  // Global CORS middleware
  app.use("*", corsMiddleware(allowedOrigins));
  app.use("*", securityHeaders());
  // Every route, like CORS: a browser attaches the session cookie to a write
  // on its own, so a write from another origin that no preflight stopped is
  // refused unless CORS allows that origin.
  app.use("*", rejectCrossSiteWrites(allowedOrigins));

  // Route groups. Each router chains its own middleware on each of its routes
  // (see src/api/AGENTS.md), so no router's middleware reaches another's
  // routes, and mount order matters only if two routers registered the same
  // method and path (the first handler to answer wins). The global middleware
  // above is registered first because Hono runs a middleware only when it
  // precedes the handler that answers.
  app.route("/", wellKnownRoutes(ctx));
  app.route("/", healthRoutes());
  // The run key set a gateway verifies turn credentials against; public, like health.
  app.route("/", runKeyRoutes(ctx.runtime));
  // The brand the login page paints before anyone signs in; public, like health.
  app.route("/", brandRoutes());
  // Prometheus scrape endpoint. Bare /metrics (never /v1/metrics) so the web
  // Caddy proxy doesn't expose it publicly; scraped in-cluster only.
  app.route("/", metricsRoutes());
  // The scheduler's job list, for an operator in-cluster. Bare /jobs, like /metrics.
  app.route("/", jobsRoutes(ctx.runtime));
  app.route("/", authRoutes(ctx));
  // Outbound-OAuth callback for remote MCP servers. Unauthenticated by
  // design — state param guards against unsolicited codes.
  app.route("/", mcpAuthRoutes(ctx));
  // Managed-connector providers own their HTTP callback surface (Composio's
  // `/v1/composio-auth/*`), mounted only for each REGISTERED provider, so a
  // provider-less deploy mounts nothing and 404s at the router (honest "not
  // installed") instead of hitting an internal config gate.
  for (const provider of ctx.runtime.getManagedConnectorRegistry().list()) {
    const providerRoutes = provider.routes?.(ctx);
    if (providerRoutes) app.route("/", providerRoutes);
  }

  // Inbound vendor webhooks. Unauthenticated by design for the same reason the
  // callbacks above are — a vendor's POST cannot carry a platform token. The
  // credential is the sealed capability in the path; everything under
  // `/v1/hooks/` that does not open one 404s. Returns null (mounts nothing)
  // when no hook key is provisioned, so a deployment without the capability
  // answers an honest router 404 rather than an internal config gate.
  const hooks = hooksRoutes(ctx);
  if (hooks) app.route("/", hooks);

  app.route("/", mcpRoutes(ctx, allowedOrigins));
  app.route("/", conversationEventRoutes(ctx));

  app.route("/", bootstrapRoutes(ctx));
  app.route("/", chatRoutes(ctx));
  app.route("/", toolRoutes(ctx, allowedOrigins));
  app.route("/", resourceRoutes(ctx));
  app.route("/", eventRoutes(ctx));

  // 404 fallback
  app.notFound(() => apiError(404, "not_found", "Not found"));

  // Centralized error handler
  app.onError((err) => {
    log.error("[nimblebrain] Unhandled error", {
      error: err instanceof Error ? err.message : String(err),
    });
    return apiError(500, "internal_error", "Internal server error");
  });

  return app;
}
