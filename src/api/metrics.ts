/**
 * Prometheus metrics for the platform API.
 *
 * Exposed at bare `GET /metrics` (see routes/metrics.ts) and scraped in-cluster
 * by the kube-prometheus-stack ServiceMonitor on the platform service's `http`
 * port. It is NOT public: the ingress targets the web (Caddy) service, and the
 * Caddyfile only proxies `/v1/*`, `/mcp*`, and `/.well-known/*` to the
 * platform — `/metrics` falls through to the SPA catch-all and never reaches
 * this process from outside the cluster. Keep this endpoint at `/metrics`, NOT
 * `/v1/metrics`, or Caddy would proxy it publicly.
 *
 * Uses a dedicated Registry (not the global default) so importing this module
 * has no global side effects (importing it must not register the GC
 * PerformanceObserver that collectDefaultMetrics installs — that perturbs
 * timing-sensitive tests). Default process metrics are opt-in via
 * enableDefaultMetrics(), called once at server start.
 */
import { Counter, collectDefaultMetrics, Gauge, Histogram, Registry } from "prom-client";
import { SEAL_FAILURE_REASONS, type SealFailureReason } from "../tools/credential-store.ts";
import type { ConnectorHealth } from "../tools/health-monitor.ts";
import type { LlmCallOrigin } from "../usage/types.ts";

export const metricsRegistry = new Registry();

let defaultMetricsEnabled = false;

/**
 * Enable process/runtime metrics (CPU, memory, GC). Idempotent — safe to call
 * on every createApp(); only the first call registers the collectors. Call at
 * server start, never at import time.
 */
export function enableDefaultMetrics(): void {
  if (defaultMetricsEnabled) return;
  collectDefaultMetrics({ register: metricsRegistry });
  defaultMetricsEnabled = true;
}

/**
 * RED: request count by method, matched route pattern, and status code.
 *
 * `route` is the *matched route pattern* (e.g. `/v1/workspaces/:wsId/chat/start`), never the raw path,
 * so path params like conversation ids don't explode label cardinality.
 * `method` is clamped to the standard verb set (else "OTHER") and `route`
 * collapses unmatched paths to "/*", so neither label is client-unbounded.
 */
export const httpRequestsTotal = new Counter({
  name: "http_requests_total",
  help: "Total HTTP requests handled by the platform API.",
  labelNames: ["method", "route", "status"] as const,
  registers: [metricsRegistry],
});

/** RED: request duration in seconds, same label set. */
export const httpRequestDurationSeconds = new Histogram({
  name: "http_request_duration_seconds",
  help: "HTTP request duration in seconds.",
  labelNames: ["method", "route", "status"] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [metricsRegistry],
});

// ---------------------------------------------------------------------------
// Domain metrics — LLM tokens, calls, tool execution, and tool promotion.
//
// All labels are bounded: `direction` (input/output), `kind` (fresh/cache_read/
// cache_write/text), `ttl` (none/1h/5m — the cache-write TTL tier; `none` for
// non-write kinds), `source` (main + the forked fast-slot calls), `model`
// (the catalog set — bounded by deployment config today; if custom model ids
// ever become user-settable, this label would need capping), `ok`
// (true/false). No tool names or ids — those would be client-unbounded and
// aren't needed for fleet-level optimization. Per-tenant
// breakdown comes for free from the scrape (one pod per tenant); these are not
// labeled by tenant. Purely observe-only and process-local: they increment in
// memory whether or not anything scrapes `/metrics`, so they work identically
// in a local `bun run dev` with no Prometheus.
// ---------------------------------------------------------------------------

/**
 * LLM tokens processed. `kind` splits input into fresh / cache_read / cache_write
 * (the cache-cost story: a large `cache_read` next to small `fresh` is the
 * cheap-re-read pattern; a spike in `cache_write` is a prefix re-write). For
 * `cache_write`, `ttl` tiers the write by breakpoint stability: `1h` = the stable
 * prefix (system + tools), `5m` = the rolling history (see `model/cache-policy.ts`).
 * A high `cache_write{ttl="1h"}` rate is the smoking gun for a system-prompt prefix
 * rewritten every turn. `ttl="none"` on
 * non-write kinds. `sum`ing `kind="cache_write"` without grouping by `ttl` still
 * yields the total, so existing queries are unaffected.
 */
export const llmTokensTotal = new Counter({
  name: "nb_llm_tokens_total",
  help: "LLM tokens processed, by direction, cache kind, cache-write TTL tier, call source, origin, and model.",
  labelNames: ["direction", "kind", "ttl", "source", "origin", "model"] as const,
  registers: [metricsRegistry],
});

/**
 * The engine's PRE-FLIGHT estimate of input tokens, counted the same way and
 * over the same calls as `nb_llm_tokens_total{direction="input"}` — so the two
 * divide into the estimator's error:
 *
 *   sum(rate(nb_llm_tokens_total{direction="input",source="main"}[1h]))
 *     / sum(rate(nb_llm_input_tokens_estimated_total{source="main"}[1h]))
 *
 * A ratio of 1.0 means the estimate matches what the provider billed. Above
 * 1.0 the engine is under-counting, which matters because an estimate of this
 * kind — not the provider's count — is what `windowMessages` compares the
 * message budget against. An under-count is therefore a prompt larger than
 * `maxInputTokens` was meant to permit, with nothing in the system aware of it.
 *
 * The two are counted over different spans, and comparing them directly is a
 * mistake: this counter covers the WHOLE prompt (system + tools + messages),
 * because that is what `usage.inputTokens` bills and therefore the only basis
 * on which the ratio above is meaningful. `resolveMessageBudget` yields tokens
 * available for MESSAGE HISTORY alone, and that is what `windowMessages`
 * enforces. Subtract the system+tools prefix before reading this figure
 * against a configured `maxInputTokens`.
 *
 * A counter rather than a per-call ratio histogram: ratios do not aggregate
 * (averaging per-call ratios weights a 2k-token call like a 500k one), whereas
 * summing both sides and dividing is token-weighted and correct over any
 * window.
 *
 * Labels mirror the latency histograms (`source`, `origin`, `model`) rather
 * than the token counter's full set — `direction`/`kind`/`ttl` describe how the
 * provider billed a prompt, which a pre-flight estimate has no view of. Sum
 * those away on the numerator before dividing.
 */
export const llmInputTokensEstimatedTotal = new Counter({
  name: "nb_llm_input_tokens_estimated_total",
  help: "Engine pre-flight estimate of LLM input tokens, by call source, origin, and model. Divide the actual input-token counter by this to get estimator drift.",
  labelNames: ["source", "origin", "model"] as const,
  registers: [metricsRegistry],
});

/**
 * LLM calls, by source (main loop vs forked fast-slot), origin (who the call
 * was for), and model.
 *
 * `source` and `origin` answer different questions and neither substitutes for
 * the other: `source="main"` covers interactive chat AND task runs alike,
 * which is precisely how task spend stayed invisible — it sat in
 * `source="main"` beside human turns with nothing to separate them.
 */
export const llmCallsTotal = new Counter({
  name: "nb_llm_calls_total",
  help: "LLM calls, by source, origin, and model.",
  labelNames: ["source", "origin", "model"] as const,
  registers: [metricsRegistry],
});

/**
 * LLM request latency in seconds — the wall-clock of one provider round-trip
 * (streaming included), observed on the main agentic loop's `llm.done`. Drives
 * the p99-latency alert. Buckets run long (to 300s): an agentic call with a
 * large context and tool streaming sits far right of an HTTP histogram, so the
 * 0.005–10s bucket set used for `http_request_duration_seconds` would clip the
 * tail the alert cares about. Forked fast-slot calls (compaction / title)
 * are not observed here — they emit no `llm.done` and record usage at
 * their own call sites (same boundary as the token counters).
 *
 * Completed-calls SLI: only successful calls (`llm.done`) are sampled. A call
 * that fails terminally records no latency sample — it bumps `nb_llm_errors_total`
 * instead — so this is "p99 of completed calls" and the latency alert is
 * intentionally blind to slow-then-failed calls. That degradation surfaces via
 * the error rate, not here; keeping failures out preserves the success-latency
 * semantics (no `outcome` label needed).
 */
export const llmRequestDurationSeconds = new Histogram({
  name: "nb_llm_request_duration_seconds",
  help: "LLM request latency in seconds, by call source, origin, and model.",
  labelNames: ["source", "model", "origin"] as const,
  buckets: [0.25, 0.5, 1, 2, 5, 10, 20, 30, 45, 60, 90, 120, 180, 300],
  registers: [metricsRegistry],
});

/**
 * LLM time-to-first-token in seconds — from stream start (pre-`doStream`) to the
 * first output part. Isolates the connect + provider-queue + prefill slice that
 * `nb_llm_request_duration_seconds` buries under decode: a long reasoning answer
 * makes the round-trip histogram fire even when prefill is a fast cache hit, so
 * TTFT is the discriminator between the actionable pathology (a large context
 * re-prefilled cold — prefix cache thrash) and expected decode (nothing to fix).
 *
 * Buckets top out at 60s: a TTFT past that is already pathological — the whole
 * point is that healthy prefill, even on a very large cached context, is single-
 * digit seconds. Same completed-calls SLI as the round-trip histogram (only
 * `llm.done` is sampled; terminal failures bump `nb_llm_errors_total`).
 *
 * A call that emits no output part (empty completion, or a provider that streams
 * a tool-call with no preceding `tool-input-start`) records no sample — TTFT is
 * undefined there rather than a misleading 0 or full-duration reading.
 */
export const llmTtftSeconds = new Histogram({
  name: "nb_llm_ttft_seconds",
  help: "LLM time-to-first-token in seconds (connect + prefill), by call source, origin, and model.",
  labelNames: ["source", "model", "origin"] as const,
  buckets: [0.25, 0.5, 1, 2, 5, 10, 20, 30, 45, 60],
  registers: [metricsRegistry],
});

/**
 * LLM calls that failed terminally — the provider call threw and the engine's
 * in-call retry (3 attempts with backoff) was exhausted, or a context overflow
 * could not be recovered. User-initiated cancellations (abort signal) are NOT
 * counted — they aren't provider failures. Pairs with `nb_llm_calls_total`
 * (which counts successes) to form the error rate `errors / (errors + calls)`
 * the alert thresholds on. No error dimension, to keep cardinality bounded; a
 * bounded `kind` (rate_limit / timeout / server) can be added later if triage
 * needs it.
 */
export const llmErrorsTotal = new Counter({
  name: "nb_llm_errors_total",
  help: "LLM calls that failed terminally (provider error after retries), by source and model.",
  labelNames: ["source", "model"] as const,
  registers: [metricsRegistry],
});

/** Tool executions, by outcome and door: `run` (an agent run), `mcp` (an outside client) or `app` (an app view). */
export const toolCallsTotal = new Counter({
  name: "nb_tool_calls_total",
  help: "Tool executions, by outcome and door (run, mcp, app).",
  labelNames: ["ok", "door"] as const,
  registers: [metricsRegistry],
});

/**
 * Usage report entries received from tool calls (ADR-0084), one per entry, by
 * the server that sent them and whether its figure is `final` or `estimated`.
 * Never labeled by meter or unit: a meter is the server's own string, so as a
 * label it would let any connected server mint series.
 */
export const toolUsageReportsTotal = new Counter({
  name: "nb_tool_usage_reports_total",
  help: "Tool usage report entries received, by server and status (final, estimated).",
  labelNames: ["server", "status"] as const,
  registers: [metricsRegistry],
});

/**
 * Tools promoted into the active set via nb__manage_tools (the model
 * activating a tool it intends to call), labeled by whether the promoted tool
 * was actually called later in the same run. `used="false"` is the
 * wasted-promotion signal — a cache-prefix re-write for a tool the model never
 * used — so `used="false" / total` is the promoted-but-never-called rate.
 * Counted at run end (not at promote time) so the correlation is known.
 */
export const toolPromotionsTotal = new Counter({
  name: "nb_tool_promotions_total",
  help: "Tools promoted into the active set, by whether the tool was used in the run.",
  labelNames: ["used"] as const,
  registers: [metricsRegistry],
});

/**
 * Inbound vendor deliveries reaching the hooks door, by outcome.
 *
 * `outcome` is a closed set and carries NO identity: no tenant, no workspace,
 * no connector, no vendor, no key id. One pod per tenant means the scrape
 * namespace already attributes these, and every other dimension a label could
 * add is either client-controlled (an attacker picks the path segments) or
 * discloses which tenant integrates with which vendor. What a delivery was for
 * belongs in the log line, which is access-controlled; what happened to it
 * belongs here.
 *
 *   `forwarded`      — opened, checked, and handed to the connector.
 *   `rejected`       — 404 (unknown/retired/mismatched) or 413 or 405. All
 *                      three collapse deliberately: splitting them would put a
 *                      prober's oracle in the metric that the response body is
 *                      careful not to be.
 *   `rate_limited`   — 429, from either bucket.
 *   `upstream_error` — the connector could not be reached, or refused the
 *                      forward at the transport level (502/504 to the vendor,
 *                      which is the case a vendor retry can actually fix).
 *
 * A sustained `rejected` rate on one runtime is the alert: nobody guesses a
 * hook path by accident, so it means someone is probing.
 */
export const hooksReceivedTotal = new Counter({
  name: "nb_hooks_received_total",
  help: "Inbound webhook deliveries handled by the hooks door, by outcome.",
  labelNames: ["outcome"] as const,
  registers: [metricsRegistry],
});

/** Wall-clock of the forward hop alone — the connector's own latency plus the
 *  edge, excluding token work. The door is thin by contract, so this is where a
 *  slow delivery path shows up. */
export const hooksForwardSeconds = new Histogram({
  name: "nb_hooks_forward_seconds",
  help: "Duration of the hooks door's forward hop to the connector, in seconds.",
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [metricsRegistry],
});

/**
 * Host resolutions of `artifact://` resource links, by outcome. `result` is a
 * closed set: `ok` | `not_found` | `too_large` | `malformed` | `error`.
 *
 * The `not_found` rate is the high-signal detector: the host emitted a
 * `resource_link` and then could not resolve it — most often a cross-workspace
 * reference whose artifact lives in a workspace the viewing read token can't
 * reach (RLS-denied, collapsed to 404). That failure is otherwise silent (the
 * data plane returns a deliberate 404, the host renders a benign banner), so
 * this counter is the only fleet-level signal it happened. No tenant/workspace
 * label — one pod per tenant, so the scrape namespace attributes it, and a
 * workspace label would be client-unbounded.
 */
export const artifactResolutionsTotal = new Counter({
  name: "nb_artifact_resolutions_total",
  help: "Host artifact:// resolutions, by result.",
  labelNames: ["result"] as const,
  registers: [metricsRegistry],
});

/**
 * Task runs recorded, by terminal status: `success`, `degraded`,
 * `failure`, `timeout`, `cancelled`, or `skipped`. `degraded` is a run that
 * finished with a failed tool call no later call made good, so part of its
 * work did not happen; the ratio of `degraded` plus `failure` to the total is
 * the task health signal. Counted where the run record is written, so
 * every run the run list shows is counted once. No task or workspace
 * label: both are tenant-unbounded, and one pod per tenant already attributes
 * it. The run record names the task.
 */
export const taskRunsTotal = new Counter({
  name: "nb_task_runs_total",
  help: "Task runs recorded, by terminal status.",
  labelNames: ["status"] as const,
  registers: [metricsRegistry],
});

// ---------------------------------------------------------------------------
// Agent runtimes (`src/execution/`) — the runtime a run executes on, and how
// one that is not the native engine fails. No runtime, workspace or model
// label: one pod per tenant attributes the scrape, and `execution.default` is
// one runtime per installation.
// ---------------------------------------------------------------------------

/**
 * The `code` values `nb_agent_runtime_failures_total` keeps as they are. Every
 * other code (an `agent_<code>` the agent classified, which its worker names)
 * counts as `agent_other`, so a worker cannot mint a series.
 */
export const AGENT_RUNTIME_FAILURE_CODES = [
  "agent_busy",
  "agent_unreachable",
  "agent_contract_mismatch",
  "agent_model_unavailable",
  "agent_connection_lost",
  "agent_other",
] as const;
export type AgentRuntimeFailureCode = (typeof AGENT_RUNTIME_FAILURE_CODES)[number];

/**
 * What a failed run was for, the `source` of `nb_agent_runtime_failures_total`:
 * a turn (a chat turn or a task run), or the door's own model work run as an
 * internal run (a conversation's title, a history fold's summary), which emits
 * no `run.error` into any turn's sink.
 */
export const AGENT_RUNTIME_FAILURE_SOURCES = ["turn", "title", "compaction"] as const;
export type AgentRuntimeFailureSource = (typeof AGENT_RUNTIME_FAILURE_SOURCES)[number];

/**
 * Runs (a chat turn or a task run, from any door, and the door's own internal
 * runs) that ended because their agent runtime failed, by `code` and `source`:
 *
 *   `agent_busy`              — every agent worker stayed at its session cap
 *                               for the whole wait (an internal run does not
 *                               wait). The contention alert: a sustained rate
 *                               means the worker pool is too small for the load.
 *   `agent_unreachable`       — the worker never answered `initialize`.
 *   `agent_contract_mismatch` — the agent answered, and its driver refused it
 *                               (an agent release the runtime was not tested with).
 *   `agent_model_unavailable` — the agent refused the run's model.
 *   `agent_connection_lost`   — the worker went away mid-turn (a rollout, a crash).
 *   `agent_other`             — a failure the agent classified itself
 *                               (`agent_signed_out`, `agent_plan_limit`, ...).
 *
 * Counted once per run, from the run's `run.error`, which every run on an agent
 * runtime emits when it fails: a turn's reaches the metrics sink (`source`
 * `turn`), an internal run's is counted by the door (`src/runtime/aux-run.ts`)
 * under its work. A run its own signal ended (a cancel, its deadline) records
 * no failure, so it is not counted; nor is a run on the native engine, whose
 * failures are `nb_llm_errors_total`'s. Every series starts at 0, so the first
 * failure after boot moves `increase()`.
 */
export const agentRuntimeFailuresTotal = new Counter({
  name: "nb_agent_runtime_failures_total",
  help: "Runs that ended because their agent runtime failed, by code (agent_busy, agent_unreachable, agent_contract_mismatch, agent_model_unavailable, agent_connection_lost, agent_other) and source (turn, title, compaction).",
  labelNames: ["code", "source"] as const,
  registers: [metricsRegistry],
});
for (const code of AGENT_RUNTIME_FAILURE_CODES) {
  for (const source of AGENT_RUNTIME_FAILURE_SOURCES) {
    agentRuntimeFailuresTotal.inc({ code, source }, 0);
  }
}

/** Count one run its agent runtime failed, its `code` bounded to the closed set. */
export function recordAgentRuntimeFailure(
  code: string,
  source: AgentRuntimeFailureSource = "turn",
): void {
  const known = (AGENT_RUNTIME_FAILURE_CODES as readonly string[]).includes(code);
  agentRuntimeFailuresTotal.inc({ code: known ? code : "agent_other", source });
}

/** The run terms a default agent runtime may be unable to hold, for `nb_native_fallback_total`. */
export const NATIVE_FALLBACK_TERMS = ["spend_accounts", "max_run_input_tokens"] as const;
export type NativeFallbackTerm = (typeof NATIVE_FALLBACK_TERMS)[number];

/**
 * Runs the door sent to the native runtime because the installation's default
 * (`execution.default`) cannot hold their terms, by the `term` it could not
 * hold: `spend_accounts` (the run names spend accounts) or
 * `max_run_input_tokens` (the run caps its input tokens). A runtime holds them
 * with a spend gate, or when its model calls cross a gateway that holds the
 * run to its grant. Only an installation with a gateway that does not hold it
 * falls back; without a gateway the door refuses the run
 * (`budget_needs_gateway`), which is not counted here.
 *
 * The retirement signal for the native path an agent-runtime installation keeps
 * only for these runs: once it reads 0 over a long window, nothing needs it.
 * An installation whose default is the native runtime never counts, since
 * nothing falls back there. Every term starts at 0.
 */
export const nativeFallbackTotal = new Counter({
  name: "nb_native_fallback_total",
  help: "Runs sent to the native runtime because the default agent runtime cannot hold their terms, by term (spend_accounts, max_run_input_tokens).",
  labelNames: ["term"] as const,
  registers: [metricsRegistry],
});
for (const term of NATIVE_FALLBACK_TERMS) nativeFallbackTotal.inc({ term }, 0);

/**
 * App-server notifications relayed to the server's own views, by outcome.
 * `outcome` is a closed set: `forwarded` counts deliveries sent to views;
 * `coalesced` counts notifications that arrived inside an open coalescing
 * window and so produced no delivery of their own. A flood of N notifications
 * inside one window reads `forwarded` 2 (the leading and the trailing
 * delivery), `coalesced` N-1. `unattributed` counts notifications from a
 * person's own app that named no person, which are dropped: the host announces
 * for a named owner, so a nonzero rate is a write path that forgot to.
 *
 * `coalesced` rises in ordinary use: a chat turn appends to its conversation
 * many times, and each append announces, so every streaming turn coalesces by
 * design. Read a climb as a problem only against that baseline — a sustained
 * rise with no matching chat traffic is a server announcing faster than any
 * view can use. No server or workspace label: both are tenant-unbounded, and
 * one pod per tenant already attributes it.
 */
export const serverNotificationsRelayedTotal = new Counter({
  name: "nb_server_notifications_relayed_total",
  help: "App-server notifications relayed to the server's views, by outcome (forwarded, coalesced, or unattributed).",
  labelNames: ["outcome"] as const,
  registers: [metricsRegistry],
});

/**
 * Remote/local MCP connector (connector) crashes detected by the HealthMonitor
 * liveness loop, by connector and transport kind. A "crash" here is one
 * HealthMonitor sweep finding a source down (transport gone) that was NOT
 * deliberately stopped — so a connector that stays down increments once per
 * sweep (~30s) until it recovers or escalates to dead. That per-sweep cadence
 * is exactly the alertable signal: a sustained nonzero rate for one connector
 * is a real liveness problem the host would otherwise only learn about from a
 * user noticing failed tool calls.
 *
 * `source` is the MCP source name, sanitized to a bounded charset (see
 * recordConnectorCrash) so a malformed/unbounded name can't explode cardinality.
 * `remote` separates remote (HTTP/SSE) connectors from in-process sources.
 * No tenant/workspace label — one pod per tenant, so the scrape namespace
 * attributes it (same rationale as nb_artifact_resolutions_total).
 *
 * This is a crash-RATE signal (good for dashboards / spotting active
 * crash-looping). It is NOT the right primitive for "is this connector down
 * right now": a crashed source retries in a quick burst and then re-probes on a
 * slow cooldown, so the counter carries a low floor (one burst per cooldown)
 * rather than a steady level while the connector stays down. Use
 * `nb_connector_unhealthy` (below) for down-alerting.
 */
export const connectorCrashedTotal = new Counter({
  name: "nb_connector_crashed_total",
  help: "MCP connector crashes detected by the health monitor, by source and transport kind.",
  labelNames: ["source", "remote"] as const,
  registers: [metricsRegistry],
});

/**
 * MCP source names allowed through as a metric label unmodified. The curated
 * connector ids are lower kebab/dot tokens (e.g. `com-dropbox-mcp`,
 * `synapse-crm`), so this is generous; anything else buckets to "other" so an
 * unexpectedly-shaped name can't mint an unbounded series.
 */
const SAFE_SOURCE = /^[a-z0-9_.-]+$/;

/**
 * Record one health-monitor-detected connector crash. `source` is the MCP source
 * name (sanitized to a bounded label); `remote` is true for HTTP/SSE connectors
 * and false for in-process sources. Defensive: a missing/empty/odd name
 * buckets to "other".
 */
export function recordConnectorCrash(source: string | undefined, remote: boolean): void {
  const safe = source && SAFE_SOURCE.test(source) ? source : "other";
  connectorCrashedTotal.inc({ source: safe, remote: remote ? "true" : "false" });
}

/**
 * Gauge: which MCP connectors are currently DOWN involuntarily, by source.
 * `1` = down. Asserts on the two involuntary-down states a crashed source
 * cycles through — `restarting` (an active backoff burst) and `cooldown` (the
 * slow re-probe between bursts) — so the series stays CONTINUOUSLY `1` for the
 * whole outage.
 *
 * That continuity is load-bearing. The `TenantConnectorDown` alert is
 * `== 1 for: 10m`; if the gauge de-asserted during each re-burst (the
 * source oscillates cooldown → restarting → cooldown for a sustained outage),
 * the `for:` timer would reset every cycle and a genuine multi-day outage would
 * never page — the exact incident the alert exists to catch.
 *
 * Excludes `healthy` (up), `dead` (a DELIBERATE teardown — disconnect /
 * uninstall — not an outage to page on), and `awaiting_reconnect` (a rejected
 * credential, which `nb_connector_reauth_required` reports). So this gauge is a
 * transport outage only. A genuine transient blip that recovers within the
 * first burst asserts for only ~1-2 min and is de-flapped by the alert's
 * `for: 10m` — no false page.
 *
 * Why a gauge, not the `nb_connector_crashed_total` counter: the counter is a
 * crash RATE (a burst per cooldown), so an `increase()`-based alert would
 * mis-track a steady outage. This gauge is the correct down-detector; it clears
 * only when the source recovers (or is deliberately stopped). Driven at scrape
 * time from the live HealthMonitor via {@link registerConnectorHealthGauge}; the
 * collect callback resets first, so a recovered source's series disappears.
 *
 * No tenant/workspace label — one pod per tenant, scrape namespace attributes it.
 */
export const connectorUnhealthy = new Gauge({
  name: "nb_connector_unhealthy",
  help: 'MCP connectors whose transport is down involuntarily (HealthMonitor state "restarting" or "cooldown"), by source. 1 = down. A connection that needs Reconnect is nb_connector_reauth_required, not this.',
  labelNames: ["source"] as const,
  registers: [metricsRegistry],
  collect() {
    // Runs at scrape time (prom-client invokes this in `.get()`). Reset so a
    // source that has since recovered drops out of the series entirely (the
    // gauge is absent for healthy sources), letting the alert resolve.
    this.reset();
    const status = healthStatusProvider?.() ?? [];
    for (const connector of status) {
      // Both involuntary-down states assert, so the series stays continuously 1
      // across the whole burst→cooldown→burst cycle (the `for: 10m` alert needs
      // that continuity): `restarting` (active backoff burst) and `cooldown`
      // (slow re-probe between bursts). `healthy` is up; `dead` is a DELIBERATE
      // teardown, not an outage; `awaiting_reconnect` is a credential, not a
      // transport, and is the reauth gauge's.
      if (connector.state !== "restarting" && connector.state !== "cooldown") continue;
      const safe = connector.name && SAFE_SOURCE.test(connector.name) ? connector.name : "other";
      this.set({ source: safe }, 1);
    }
  },
});

/**
 * Live HealthMonitor status provider read by the `nb_connector_unhealthy` gauge's
 * collect callback. `null` until wired (e.g. local dev with no server start, or
 * a test that hasn't registered one), in which case the gauge reports nothing.
 */
let healthStatusProvider: (() => ConnectorHealth[]) | null = null;

/**
 * Wire the `nb_connector_unhealthy` gauge to a live HealthMonitor. Call once at
 * server start, right after the HealthMonitor is constructed, with
 * `() => healthMonitor.getStatus()`. Last registration wins (so tests can swap
 * in a stub); the gauge reads through this provider at every scrape.
 */
export function registerConnectorHealthGauge(getStatus: () => ConnectorHealth[]): void {
  healthStatusProvider = getStatus;
}

/**
 * Gauge: how many connections of each connector need the user's Reconnect
 * (lifecycle state `reauth_required`), by source. Absent when none do.
 *
 * Read from the lifecycle's connection records, not the HealthMonitor. A
 * rejected credential is credential state, which the lifecycle owns and keeps
 * across a restart (the `auth_lost` flag the boot seed reads), while the
 * HealthMonitor sees only transport liveness of a registered source. After a
 * restart such a connection has no source to monitor, so a liveness signal
 * resolves while the connection still needs a person. This one stays asserted
 * until the user reconnects or disconnects.
 *
 * `source` is the server name, through the same `SAFE_SOURCE` guard as
 * `nb_connector_unhealthy`, so the two join on it. No tenant/workspace label —
 * one pod per tenant, scrape namespace attributes it; two workspaces with the
 * same connector both waiting count 2.
 */
export const connectorReauthRequired = new Gauge({
  name: "nb_connector_reauth_required",
  help: "Connector connections that need the user to Reconnect (lifecycle state reauth_required), by source.",
  labelNames: ["source"] as const,
  registers: [metricsRegistry],
  collect() {
    // Reset so a reconnected connection's series disappears and the alert resolves.
    this.reset();
    for (const name of reauthRequiredProvider?.() ?? []) {
      this.inc({ source: name && SAFE_SOURCE.test(name) ? name : "other" });
    }
  },
});

/**
 * Server names of the connections in `reauth_required`, one entry per
 * connection, read by the `nb_connector_reauth_required` gauge at scrape time.
 * `null` until wired, in which case the gauge reports nothing.
 */
let reauthRequiredProvider: (() => readonly string[]) | null = null;

/**
 * Wire the `nb_connector_reauth_required` gauge to the lifecycle. Call once at
 * server start. Last registration wins (so tests can swap in a stub).
 */
export function registerConnectorReauthGauge(getReauthRequired: () => readonly string[]): void {
  reauthRequiredProvider = getReauthRequired;
}

// ---------------------------------------------------------------------------
// Credential store — the states of sealing that must reach an alert rather
// than sit in a workspace log. `reason` is the only label anywhere here: a key
// name discloses which vendors a tenant uses, and a workspace or user id is
// unbounded. The audit line that accompanies every increment carries both, so
// the metric says THAT something failed and the log says WHERE.
// ---------------------------------------------------------------------------

/**
 * Stored secrets that failed to become a usable value, by `reason` — the closed
 * set `audit.credential_seal_failure` carries. One increment per audit line.
 *
 * Every reason starts at 0, so the first failure after boot moves `increase()`
 * instead of creating a series that is born at 1 and reads as no change.
 */
export const credentialSealFailuresTotal = new Counter({
  name: "nb_credential_seal_failures_total",
  help: "Stored secrets that could not be opened, re-sealed, or were refused as plaintext, by reason.",
  labelNames: ["reason"] as const,
  registers: [metricsRegistry],
});
for (const reason of Object.keys(SEAL_FAILURE_REASONS)) {
  credentialSealFailuresTotal.inc({ reason }, 0);
}

export function recordCredentialSealFailure(reason: SealFailureReason): void {
  credentialSealFailuresTotal.inc({ reason });
}

/**
 * `1` while a store with a sealing key configured still accepts plaintext — its
 * boot sweep could not prove every secret sealed, so the control that refuses a
 * planted plaintext file is off. `0` otherwise, including for a store with no
 * key, which accepts plaintext by design. Set from the store's boot reconcile
 * event; nothing else changes strict mode, so it holds until the next boot.
 */
export const credentialStorePlaintextAccepted = new Gauge({
  name: "nb_credential_store_plaintext_accepted",
  help: "1 when a sealing credential store still accepts plaintext secrets (strict mode off), else 0.",
  registers: [metricsRegistry],
});

/**
 * `1` when the credential store has a sealing key configured, `0` when it keeps
 * secrets as plaintext files. The plaintext-accepted gauge reads `0` for both a
 * clean sealed sweep and no key at all; this one tells them apart, so a
 * deployment that dropped its `seal` block can be alerted on. Set from the same
 * boot reconcile event.
 */
export const credentialStoreSealed = new Gauge({
  name: "nb_credential_store_sealed",
  help: "1 when the credential store has a sealing key configured, else 0.",
  registers: [metricsRegistry],
});

/** Token usage subset needed for metrics — a structural slice of `TokenUsage`. */
interface UsageForMetrics {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /**
   * 1-hour-TTL portion of `cacheWriteTokens` (the stable system+tools prefix).
   * Absent = no split reported; treated as all-1h (mirrors `usage/cost.ts`) so
   * 1h-tier thrash is never undercounted. The 5-minute remainder is derived.
   */
  cacheWrite1hTokens?: number;
}

/**
 * Origin of an LLM call. Closed set by design — the whole point of these
 * metrics is bounded label cardinality, so a typo at a call site is a compile
 * error rather than a silently-minted new series.
 */
export type LlmUsageSource = "main" | "title" | "compaction";

/**
 * Count one entry of a tool call's usage report. Reached only from
 * `src/usage/record.ts` (`recordToolUsage`), which also writes the ledger line,
 * so the counter and the ledger cannot disagree about which entries arrived;
 * `scripts/check-usage-record.ts` enforces it.
 */
export function recordToolUsageReport(server: string, status: "final" | "estimated"): void {
  toolUsageReportsTotal.inc({ server, status });
}

/**
 * Record one LLM call's usage: a call increment plus token counts split into
 * fresh / cache_read / cache_write / output. Called for both the main agentic
 * loop (`source: "main"`) and the forked fast-slot calls (`compaction` /
 * `title`), so fleet token spend is attributable by origin.
 */
export function recordLlmUsage(
  source: LlmUsageSource,
  model: string,
  usage: UsageForMetrics,
  origin: LlmCallOrigin,
): void {
  const cacheRead = usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  const fresh = Math.max(usage.inputTokens - cacheRead - cacheWrite, 0);
  // TTL split mirrors `usage/cost.ts`: an absent 1h figure means "no split
  // reported", treated as all-1h (the conservative tier) so 1h thrash is never
  // undercounted. The 5-minute remainder is derived.
  const cacheWrite1h = Math.min(usage.cacheWrite1hTokens ?? cacheWrite, cacheWrite);
  const cacheWrite5m = Math.max(cacheWrite - cacheWrite1h, 0);

  // The attribution labels every series below shares. Built once so a new
  // bucket cannot be added with a partial label set — prom-client would mint it
  // as a separate series rather than error.
  const base = { source, origin, model };

  llmCallsTotal.inc(base);
  if (fresh > 0)
    llmTokensTotal.inc({ direction: "input", kind: "fresh", ttl: "none", ...base }, fresh);
  if (cacheRead > 0)
    llmTokensTotal.inc({ direction: "input", kind: "cache_read", ttl: "none", ...base }, cacheRead);
  if (cacheWrite1h > 0)
    llmTokensTotal.inc(
      { direction: "input", kind: "cache_write", ttl: "1h", ...base },
      cacheWrite1h,
    );
  if (cacheWrite5m > 0)
    llmTokensTotal.inc(
      { direction: "input", kind: "cache_write", ttl: "5m", ...base },
      cacheWrite5m,
    );
  if (usage.outputTokens > 0)
    llmTokensTotal.inc(
      { direction: "output", kind: "text", ttl: "none", ...base },
      usage.outputTokens,
    );
}

// ---------------------------------------------------------------------------
// Notifications — the outbox poll.
//
// The poll is a standing cost the runtime pays on a tenant's behalf, so these
// answer "what does it cost" rather than "what did it carry": duration, how
// often a read had to revive an idle-closed transport first, and how often the
// budget pushed work to the next tick. `source` is the connector's MCP source
// name, bucketed through the same `SAFE_SOURCE` guard the crash counter uses,
// so a malformed name cannot mint an unbounded series. No workspace label —
// one pod per tenant, and a workspace label would be client-unbounded.
// ---------------------------------------------------------------------------

/** Envelopes read off a connector's outbox and admitted by the parser. */
export const notificationsPulledTotal = new Counter({
  name: "nb_notifications_pulled_total",
  help: "Notification envelopes pulled from a connector's outbox, by source.",
  labelNames: ["source"] as const,
  registers: [metricsRegistry],
});

/**
 * Wall-clock of one outbox read, including any on-demand reconnect it had to
 * do first. Buckets run out to 30s because a poll that had to re-`initialize`
 * a remote connector is the slow case this exists to make visible.
 */
export const notificationsPollSeconds = new Histogram({
  name: "nb_notifications_poll_seconds",
  help: "Duration of one notification outbox read, in seconds.",
  labelNames: ["source"] as const,
  buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  registers: [metricsRegistry],
});

/**
 * Polls that found the transport torn down and revived it before reading.
 *
 * The sizing rule in the notifications design budgets three edge requests per
 * poll on the assumption that a reconnect costs `initialize` + `initialized` +
 * the read. A rate near zero means the assumption is pessimistic and the
 * budget can be widened; a rate near one means idle-close is the steady state.
 */
export const notificationsPollReconnectsTotal = new Counter({
  name: "nb_notifications_poll_reconnects_total",
  help: "Outbox polls that had to reconnect a torn-down transport first, by source.",
  labelNames: ["source"] as const,
  registers: [metricsRegistry],
});

/**
 * Sources a tick left unpolled because the workspace's poll budget was spent.
 *
 * Unlabelled by source deliberately: deferral is a property of the workspace's
 * budget, and the sources it defers rotate, so attributing it to whichever one
 * happened to be last in the rotation would read as a fault of that connector.
 */
export const notificationsPollDeferredTotal = new Counter({
  name: "nb_notifications_poll_deferred_total",
  help: "Outbox polls deferred to a later tick because the workspace poll budget was spent.",
  registers: [metricsRegistry],
});

/**
 * Polls answered `truncated: true` — the outbox dropped undelivered events to
 * stay under its row cap, so the inbox has a hole. Any nonzero rate is a real
 * data-loss signal and belongs on a dashboard next to the emitting server's
 * own cap metric.
 */
export const notificationsTruncatedTotal = new Counter({
  name: "nb_notifications_truncated_total",
  help: "Outbox polls that reported a gap (truncated), by source.",
  labelNames: ["source"] as const,
  registers: [metricsRegistry],
});

// ---------------------------------------------------------------------------
// Notification routing — what the poll CARRIED, once an operator wrote a route.
//
// These three answer the operator's questions rather than the poll's: is my
// route firing at all, is it getting through, and is its template resolving.
// ---------------------------------------------------------------------------

/**
 * Route targets that reached a terminal ledger outcome.
 *
 * `kind` is `tool` or `agent`; `outcome` is the ledger's terminal vocabulary
 * (`delivered`, `denied`, `skipped`, `failed`) — never `pending` or `deferred`,
 * which are the two states a target passes THROUGH, so counting one would put
 * a target in this total twice. Both labels are closed sets defined in this
 * repo, so the series count is fixed. Deliberately NOT labelled by route or by
 * tool: a route id is admin-chosen and unbounded, and the ledger on the item is
 * where "which route, which target" is answered.
 */
export const notificationsDeliveredTotal = new Counter({
  name: "nb_notifications_delivered_total",
  help: "Notification route targets that reached a terminal outcome, by kind and outcome.",
  labelNames: ["kind", "outcome"] as const,
  registers: [metricsRegistry],
});

/**
 * Notifications a route matched, by the source that emitted them.
 *
 * Counted per `(item, route)` pair, so a workspace with three routes matching
 * one item moves this by three — the question it answers is "is anything
 * firing", and one item that fans out to three deliveries is three deliveries.
 * A rate of zero against a nonzero `nb_notifications_pulled_total` is the
 * signature of a route that matches nothing, which is otherwise invisible: the
 * inbox fills up exactly as it would with no route at all.
 */
export const notificationsRoutesMatchedTotal = new Counter({
  name: "nb_notifications_routes_matched_total",
  help: "Route matches against a notification — one per matching route, by source.",
  labelNames: ["source"] as const,
  registers: [metricsRegistry],
});

/**
 * Placeholders in a route's template that named nothing the runtime resolves.
 *
 * Each one rendered empty. Unlabelled: the write-time validator refuses an
 * unknown placeholder, so anything counted here came off a record written by
 * an older version or edited by hand, and what an operator needs to know is
 * that it happened at all. A known name with no value (`{{body}}` on an item
 * without one) is not counted — that is the ordinary case.
 */
export const notificationsTemplateMissesTotal = new Counter({
  name: "nb_notifications_template_misses_total",
  help: "Route template placeholders that named nothing the runtime resolves, rendered empty.",
  registers: [metricsRegistry],
});

/**
 * The `source` label for one connector, bucketed to "other" when the name is
 * not one the label charset admits. Exported so every notification metric
 * sanitizes identically — `SAFE_SOURCE` is the same guard `recordConnectorCrash`
 * applies, and two copies of that decision is how one call site comes to mint
 * the unbounded series the guard exists to prevent.
 */
export function notificationSourceLabel(source: string | undefined): string {
  return source && SAFE_SOURCE.test(source) ? source : "other";
}

/**
 * Whether the model gateway has said which providers it serves, read through
 * this provider at scrape time. `null` without a gateway (the gauge then reports
 * nothing).
 */
let gatewayProvidersStatus: (() => { known: boolean }) | null = null;

/** Wire `nb_model_gateway_providers_unknown` to the runtime's gateway provider watch. */
export function registerGatewayProvidersGauge(status: (() => { known: boolean }) | null): void {
  gatewayProvidersStatus = status;
}

/**
 * Gauge: 1 while the runtime has a model gateway that has not yet said which
 * providers it serves (`GET <gateway>/providers`), 0 once it has. Until then the
 * runtime offers every provider it knows, so a model the gateway does not serve
 * stays selectable and fails when called; a steady 1 means the runtime cannot
 * reach or authenticate to its gateway. Absent without a gateway.
 */
export const modelGatewayProvidersUnknown = new Gauge({
  name: "nb_model_gateway_providers_unknown",
  help: "1 while the model gateway has not answered which providers it serves (every provider is offered meanwhile); 0 once it has. Absent without a gateway.",
  registers: [metricsRegistry],
  collect() {
    this.reset();
    const status = gatewayProvidersStatus?.();
    if (status) this.set(status.known ? 0 : 1);
  },
});

// ---------------------------------------------------------------------------
// Kernel scheduler jobs (`src/scheduling/`). `job` is the job's registered
// name, a fixed set the kernel declares; a keyed job's key is never a label,
// since keys (workspace ids) are unbounded.
// ---------------------------------------------------------------------------

/**
 * Runs of each scheduler job, by how they ended: `ok` (returned), `error`
 * (threw), `deadline` (overran `deadlineMs`), `not_owner` (an exclusive job
 * another process owns).
 */
export const jobRunsTotal = new Counter({
  name: "nb_job_runs_total",
  help: "Scheduler job runs, by job and outcome (ok, error, deadline, not_owner).",
  labelNames: ["job", "outcome"] as const,
  registers: [metricsRegistry],
});

/** How long each scheduler job's runs took, start to settle, in seconds. */
export const jobDurationSeconds = new Histogram({
  name: "nb_job_duration_seconds",
  help: "Scheduler job run duration in seconds, by job.",
  labelNames: ["job"] as const,
  buckets: [0.01, 0.05, 0.1, 0.5, 1, 5, 15, 30, 60, 300, 900],
  registers: [metricsRegistry],
});

/**
 * When each scheduler job last returned, epoch seconds. `time() - this` past
 * a job's backstop means it has stopped succeeding.
 */
export const jobLastSuccessTimestamp = new Gauge({
  name: "nb_job_last_success_timestamp",
  help: "Epoch seconds of each scheduler job's last run that returned.",
  labelNames: ["job"] as const,
  registers: [metricsRegistry],
});

/** One slot's planned next run, as the next-run gauge reads it from the scheduler. */
export interface JobNextRun {
  name: string;
  nextAt: number | null;
}

/** The scheduler's live slots, read at every scrape; `null` until a scheduler is wired. */
let jobNextRunProvider: (() => readonly JobNextRun[]) | null = null;

/**
 * When each scheduler job next runs, epoch seconds: the earliest planned run
 * among the job's slots (one, or one per key). Read from the live scheduler at
 * scrape time, reset first, so a job with no planned run (running now, or a
 * keyed job with no keys) has no series. `this - time()` far past a job's
 * backstop means it is no longer being planned.
 */
export const jobNextRunTimestamp = new Gauge({
  name: "nb_job_next_run_timestamp",
  help: "Epoch seconds of each scheduler job's earliest planned run.",
  labelNames: ["job"] as const,
  registers: [metricsRegistry],
  collect() {
    this.reset();
    const earliest = new Map<string, number>();
    for (const slot of jobNextRunProvider?.() ?? []) {
      if (slot.nextAt === null) continue;
      const known = earliest.get(slot.name);
      if (known === undefined || slot.nextAt < known) earliest.set(slot.name, slot.nextAt);
    }
    for (const [job, at] of earliest) this.set({ job }, at / 1000);
  },
});

/**
 * Wire the `nb_job_next_run_timestamp` gauge to the process's scheduler, with
 * `() => scheduler.status()`. Last registration wins; the gauge reads through it
 * at every scrape.
 */
export function registerJobNextRunGauge(getSlots: () => readonly JobNextRun[]): void {
  jobNextRunProvider = getSlots;
}

// ---------------------------------------------------------------------------
// The kernel's own calls to the servers bound to contracts (`BoundServer.call`,
// `src/plugins/contract-calls.ts`). `contract` is a contract id and `tool` one of
// its tools, both fixed by the contract documents the runtime binds; never a
// plugin, workspace or owner.
// ---------------------------------------------------------------------------

/**
 * The kernel's contract calls, by how each ended: `ok`, `tool_error` (the server
 * answered a contract error), `answer_invalid` (an answer outside the contract),
 * `refused` (the host refused it before sending), `timeout` (past its deadline),
 * `aborted` (its caller cancelled it), `unavailable` (the server was not running)
 * or `error`.
 */
export const contractCallsTotal = new Counter({
  name: "nb_contract_calls_total",
  help: "The kernel's calls to contract servers, by contract, tool and outcome.",
  labelNames: ["contract", "tool", "outcome"] as const,
  registers: [metricsRegistry],
});

/** How long each kernel contract call took, whatever its outcome, in seconds. */
export const contractCallDurationSeconds = new Histogram({
  name: "nb_contract_call_duration_seconds",
  help: "Duration of the kernel's calls to contract servers in seconds, by contract and tool.",
  labelNames: ["contract", "tool"] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15, 60, 300],
  registers: [metricsRegistry],
});
