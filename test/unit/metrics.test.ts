import { afterAll, describe, expect, it, spyOn } from "bun:test";
import type { Counter } from "prom-client";
import { MAX_TRACKED_RUNS, MetricsEventSink } from "../../src/adapters/metrics-events.ts";
import {
  connectorCrashedTotal,
  connectorUnhealthy,
  llmCallsTotal,
  llmErrorsTotal,
  llmInputTokensEstimatedTotal,
  llmRequestDurationSeconds,
  llmTokensTotal,
  llmTtftSeconds,
  recordConnectorCrash,
  recordLlmUsage,
  registerConnectorHealthGauge,
  toolCallsTotal,
  toolPromotionsTotal,
} from "../../src/api/metrics.ts";
import { CUT_OFF_FINISH_RAW } from "../../src/engine/types.ts";
import { log } from "../../src/observability/log.ts";
import { runWithRequestContext } from "../../src/runtime/request-context.ts";
import type { ConnectorHealth } from "../../src/tools/health-monitor.ts";
import {
  engineEvent,
  llmDonePayload,
  runStartPayload,
  toolDonePayload,
} from "../helpers/engine-events.ts";

/** A run's end, with neutral counters. */
function runDone(runId: string) {
  return engineEvent("run.done", { runId, stopReason: "complete", iterations: 1, totalMs: 0 });
}

/** A run's failure. */
function runError(runId: string) {
  return engineEvent("run.error", { runId, error: "boom", type: "Error" });
}

// Read one label-series value off a counter. Tests use deltas (read → act →
// read) rather than reset(), so they're robust to the shared process-global
// registry that other test files also touch.
// biome-ignore lint/suspicious/noExplicitAny: prom-client's generic Counter is awkward to type structurally here.
async function read(counter: Counter<any>, labels: Record<string, string> = {}): Promise<number> {
  const metric = await counter.get();
  for (const s of metric.values) {
    if (Object.entries(labels).every(([k, v]) => s.labels[k] === v)) return s.value;
  }
  return 0;
}

// Sum across every label-series of a counter — for asserting "nothing changed".
// biome-ignore lint/suspicious/noExplicitAny: same as read().
async function readTotal(counter: Counter<any>): Promise<number> {
  const metric = await counter.get();
  return metric.values.reduce((acc, s) => acc + s.value, 0);
}

describe("recordLlmUsage", () => {
  it("splits input into fresh/cache_read/cache_write and counts output + calls", async () => {
    const base = { source: "compaction", origin: "system", model: "tm-record" };
    const fresh = { direction: "input", kind: "fresh", ttl: "none", ...base };
    const cr = { direction: "input", kind: "cache_read", ttl: "none", ...base };
    // 300 writes with no 1h split reported → all-1h (the conservative tier).
    const cw = { direction: "input", kind: "cache_write", ttl: "1h", ...base };
    const out = { direction: "output", kind: "text", ttl: "none", ...base };

    const before = {
      fresh: await read(llmTokensTotal, fresh),
      cr: await read(llmTokensTotal, cr),
      cw: await read(llmTokensTotal, cw),
      out: await read(llmTokensTotal, out),
      calls: await read(llmCallsTotal, base),
    };

    // fresh = 1000 - 600 - 300 = 100
    recordLlmUsage(
      "compaction",
      "tm-record",
      { inputTokens: 1000, outputTokens: 50, cacheReadTokens: 600, cacheWriteTokens: 300 },
      "system",
    );

    expect((await read(llmTokensTotal, fresh)) - before.fresh).toBe(100);
    expect((await read(llmTokensTotal, cr)) - before.cr).toBe(600);
    expect((await read(llmTokensTotal, cw)) - before.cw).toBe(300);
    expect((await read(llmTokensTotal, out)) - before.out).toBe(50);
    expect((await read(llmCallsTotal, base)) - before.calls).toBe(1);
  });

  it("tiers cache_write into 1h/5m when the engine reports the 1h portion", async () => {
    const base = { source: "main", origin: "chat", model: "tm-ttl" };
    const cw1h = { direction: "input", kind: "cache_write", ttl: "1h", ...base };
    const cw5m = { direction: "input", kind: "cache_write", ttl: "5m", ...base };
    const before = { h: await read(llmTokensTotal, cw1h), m: await read(llmTokensTotal, cw5m) };

    // 500 cache writes, 200 on the 1h (stable-prefix) tier → 300 are the 5m remainder.
    recordLlmUsage(
      "main",
      "tm-ttl",
      {
        inputTokens: 500,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 500,
        cacheWrite1hTokens: 200,
      },
      "chat",
    );

    expect((await read(llmTokensTotal, cw1h)) - before.h).toBe(200);
    expect((await read(llmTokensTotal, cw5m)) - before.m).toBe(300);
  });
});

describe("MetricsEventSink", () => {
  it("records main-loop tokens, tool outcomes, and promotions", async () => {
    const sink = new MetricsEventSink();
    const fresh = { direction: "input", kind: "fresh", source: "main", model: "tm-sink" };

    const before = {
      fresh: await read(llmTokensTotal, fresh),
      okTrue: await read(toolCallsTotal, { ok: "true", door: "run" }),
      okFalse: await read(toolCallsTotal, { ok: "false", door: "run" }),
    };

    sink.emit({
      type: "llm.done",
      data: llmDonePayload({
        model: "tm-sink",
        usage: { inputTokens: 200, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }),
    });
    sink.emit(engineEvent("tool.done", toolDonePayload({ runId: "r-sink", name: "a", ok: true })));
    sink.emit(engineEvent("tool.done", toolDonePayload({ runId: "r-sink", name: "b", ok: false })));

    expect((await read(llmTokensTotal, fresh)) - before.fresh).toBe(200);
    expect((await read(toolCallsTotal, { ok: "true", door: "run" })) - before.okTrue).toBe(1);
    expect((await read(toolCallsTotal, { ok: "false", door: "run" })) - before.okFalse).toBe(1);
  });

  it("counts a call outside a run by its door, and not the shell's own REST calls", async () => {
    const sink = new MetricsEventSink();
    const doors = ["mcp", "app", "shell"] as const;
    const before = Object.fromEntries(
      await Promise.all(
        doors.map(async (d) => [d, await read(toolCallsTotal, { ok: "true", door: d })]),
      ),
    );
    for (const via of doors) {
      sink.emit(
        engineEvent("bridge.tool.done", {
          name: "x__y",
          id: `id_${via}`,
          ok: true,
          ms: 1,
          userId: "usr_1",
          workspaceId: "ws_1",
          via,
        }),
      );
    }
    expect((await read(toolCallsTotal, { ok: "true", door: "mcp" })) - before.mcp).toBe(1);
    expect((await read(toolCallsTotal, { ok: "true", door: "app" })) - before.app).toBe(1);
    expect((await read(toolCallsTotal, { ok: "true", door: "shell" })) - before.shell).toBe(0);
  });

  it("labels promotions used=true when the promoted tool is called, false otherwise", async () => {
    const sink = new MetricsEventSink();
    const beforeTrue = await read(toolPromotionsTotal, { used: "true" });
    const beforeFalse = await read(toolPromotionsTotal, { used: "false" });

    // Run 1: promote two tools, call only one, then finish.
    sink.emit({ type: "tool.promoted", data: { runId: "r1", toolName: "used-tool" } });
    sink.emit({ type: "tool.promoted", data: { runId: "r1", toolName: "unused-tool" } });
    sink.emit(
      engineEvent("tool.done", toolDonePayload({ runId: "r1", name: "used-tool", ok: true })),
    );
    // Nothing should be counted until the run terminates.
    expect((await read(toolPromotionsTotal, { used: "true" })) - beforeTrue).toBe(0);
    sink.emit(runDone("r1"));

    expect((await read(toolPromotionsTotal, { used: "true" })) - beforeTrue).toBe(1);
    expect((await read(toolPromotionsTotal, { used: "false" })) - beforeFalse).toBe(1);
  });

  it("does not double-count or leak across interleaved runs; run.error finalizes too", async () => {
    const sink = new MetricsEventSink();
    const beforeFalse = await read(toolPromotionsTotal, { used: "false" });

    // Interleaved runs, neither tool called; one ends via run.error.
    sink.emit({ type: "tool.promoted", data: { runId: "rA", toolName: "tA" } });
    sink.emit({ type: "tool.promoted", data: { runId: "rB", toolName: "tB" } });
    sink.emit(runDone("rA"));
    sink.emit(runError("rB"));
    // A second terminator for an already-finalized run is a no-op.
    sink.emit(runDone("rA"));

    expect((await read(toolPromotionsTotal, { used: "false" })) - beforeFalse).toBe(2);
  });

  it("warns (not silently) and drops the oldest run when the tracked-run cap is exceeded", async () => {
    const sink = new MetricsEventSink();
    const warnings: string[] = [];
    const warnSpy = spyOn(log, "warn").mockImplementation((msg?: unknown) => {
      warnings.push(String(msg));
    });
    try {
      const before = await read(toolPromotionsTotal, { used: "false" });
      // The first run is the oldest, so it's evicted once the cap is exceeded.
      sink.emit({ type: "tool.promoted", data: { runId: "evict-me", toolName: "t" } });
      for (let i = 0; i <= MAX_TRACKED_RUNS; i++) {
        sink.emit({ type: "tool.promoted", data: { runId: `filler-${i}`, toolName: "t" } });
      }
      // Its terminator now finds no state → no sample recorded (the loss the
      // warn surfaces).
      sink.emit(runDone("evict-me"));

      expect((await read(toolPromotionsTotal, { used: "false" })) - before).toBe(0);
      expect(warnings.some((w) => w.includes("evict-me"))).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("ignores events it doesn't track", async () => {
    const sink = new MetricsEventSink();
    // Must not throw on an unrelated event.
    expect(() =>
      sink.emit(engineEvent("run.start", runStartPayload({ runId: "r1" }))),
    ).not.toThrow();
  });
});

describe("connector crash metric", () => {
  it("test_connector_health_crashed_increments_counter_with_source_and_remote", async () => {
    const sink = new MetricsEventSink();
    const labels = { source: "com-dropbox-mcp", remote: "true" };
    const before = await read(connectorCrashedTotal, labels);
    // Mirrors HealthMonitor's emission: connector.health with the
    // connector.crashed event, a `source` name, and `remote: true`.
    sink.emit({
      type: "connector.health",
      data: { source: "com-dropbox-mcp", event: "connector.crashed", remote: true },
    });
    expect((await read(connectorCrashedTotal, labels)) - before).toBe(1);
  });

  it("test_local_source_connector_crashed_records_remote_false", async () => {
    const sink = new MetricsEventSink();
    const labels = { source: "synapse-crm", remote: "false" };
    const before = await read(connectorCrashedTotal, labels);
    // An in-process source: HealthMonitor omits the `remote` field entirely.
    sink.emit({
      type: "connector.health",
      data: { source: "synapse-crm", event: "connector.crashed" },
    });
    expect((await read(connectorCrashedTotal, labels)) - before).toBe(1);
  });

  it("test_events_other_than_connector_crashed_do_not_increment", async () => {
    const sink = new MetricsEventSink();
    const before = await readTotal(connectorCrashedTotal);
    // An ordinary run error, a normal run completion and a non-crash health
    // event must not touch the crash counter — only connector.crashed counts.
    sink.emit(runError("r1"));
    sink.emit(runDone("r2"));
    sink.emit({
      type: "connector.health",
      data: { source: "com-dropbox-mcp", event: "connector.restarting", remote: true },
    });
    expect((await readTotal(connectorCrashedTotal)) - before).toBe(0);
  });

  it("test_unsafe_source_name_buckets_to_other", async () => {
    const labels = { source: "other", remote: "false" };
    const before = await read(connectorCrashedTotal, labels);
    recordConnectorCrash("Weird Name!! /etc", false);
    recordConnectorCrash(undefined, false);
    recordConnectorCrash("", false);
    expect((await read(connectorCrashedTotal, labels)) - before).toBe(3);
  });
});

describe("connector unhealthy gauge", () => {
  // Read one `nb_connector_unhealthy` series; `.get()` triggers the collect
  // callback. Returns undefined when the series is absent (collect resets each
  // scrape, so a recovered source disappears entirely rather than going to 0).
  async function readGauge(source: string): Promise<number | undefined> {
    const metric = await connectorUnhealthy.get();
    for (const s of metric.values) {
      if (s.labels.source === source) return s.value;
    }
    return undefined;
  }

  const status = (
    ...records: Array<Partial<ConnectorHealth> & { name: string; state: ConnectorHealth["state"] }>
  ): ConnectorHealth[] => records.map((r) => ({ uptime: null, restartCount: 0, ...r }));

  // Leave the gauge inert for other test files sharing the process-global
  // registry (a full-registry scrape elsewhere would otherwise invoke our
  // collect with a stale provider).
  afterAll(() => registerConnectorHealthGauge(() => []));

  it("test_connector_unhealthy_gauge_excludes_deliberately_stopped_dead_source", async () => {
    // `dead` is now reachable only via deliberate teardown (disconnect /
    // uninstall) — not an involuntary outage, so it must NOT page.
    registerConnectorHealthGauge(() => status({ name: "com-dropbox-mcp", state: "dead" }));
    expect(await readGauge("com-dropbox-mcp")).toBeUndefined();
  });

  it("test_connector_unhealthy_gauge_absent_for_healthy_source", async () => {
    registerConnectorHealthGauge(() => status({ name: "synapse-crm", state: "healthy" }));
    expect(await readGauge("synapse-crm")).toBeUndefined();
  });

  it("test_connector_unhealthy_gauge_reports_1_for_restarting_source", async () => {
    // `restarting` (an active backoff burst) is one of the two involuntary-down
    // states — it must assert so the series stays continuous across the
    // burst→cooldown→burst cycle (the `for: 10m` alert needs that continuity; a
    // genuine transient blip is de-flapped by `for:`, not by excluding this).
    registerConnectorHealthGauge(() => status({ name: "ai-granola-mcp", state: "restarting" }));
    expect(await readGauge("ai-granola-mcp")).toBe(1);
  });

  it("test_connector_unhealthy_gauge_reports_1_for_cooldown_source", async () => {
    // `cooldown` (crashed, spent its quick-retry budget, now on slow re-probe)
    // can stay down indefinitely — the other involuntary-down state.
    registerConnectorHealthGauge(() =>
      status({ name: "com-example-enrich-mcp", state: "cooldown" }),
    );
    expect(await readGauge("com-example-enrich-mcp")).toBe(1);
  });

  it("test_connector_unhealthy_gauge_resolves_when_source_recovers", async () => {
    registerConnectorHealthGauge(() => status({ name: "com-dropbox-mcp", state: "cooldown" }));
    expect(await readGauge("com-dropbox-mcp")).toBe(1);
    // Source recovers → collect resets → series disappears → alert can resolve.
    registerConnectorHealthGauge(() => status({ name: "com-dropbox-mcp", state: "healthy" }));
    expect(await readGauge("com-dropbox-mcp")).toBeUndefined();
  });

  it("test_connector_unhealthy_gauge_separate_series_per_source", async () => {
    registerConnectorHealthGauge(() =>
      status(
        { name: "com-dropbox-mcp", state: "cooldown" },
        { name: "ai-granola-mcp", state: "cooldown" },
        { name: "synapse-crm", state: "healthy" },
      ),
    );
    expect(await readGauge("com-dropbox-mcp")).toBe(1);
    expect(await readGauge("ai-granola-mcp")).toBe(1);
    expect(await readGauge("synapse-crm")).toBeUndefined();
  });

  it("test_connector_unhealthy_gauge_unsafe_source_buckets_to_other", async () => {
    registerConnectorHealthGauge(() => status({ name: "Weird Name!! /etc", state: "cooldown" }));
    expect(await readGauge("other")).toBe(1);
  });
});

describe("LLM latency + error metrics", () => {
  // Cumulative count in one bucket of the round-trip histogram, for a model
  // label-series. Absent bucket reads 0, so a delta stays meaningful whether or
  // not the boundary exists.
  async function readBucket(le: number, model: string): Promise<number> {
    const metric = await llmRequestDurationSeconds.get();
    for (const s of metric.values) {
      if (
        // biome-ignore lint/suspicious/noExplicitAny: prom-client value shape.
        (s as any).metricName === "nb_llm_request_duration_seconds_bucket" &&
        s.labels.model === model &&
        // prom-client adds `le` to each bucket sample; the label type omits it.
        (s.labels as { le?: string | number }).le === le
      ) {
        return s.value;
      }
    }
    return 0;
  }

  it("test_llm_latency_histogram_resolves_calls_beyond_two_minutes", async () => {
    const model = "tm-long-tail";
    const before180 = await readBucket(180, model);
    const before300 = await readBucket(300, model);

    llmRequestDurationSeconds.labels("main", model, "chat").observe(240);

    // A 240s call falls past the 180s boundary and lands at 300s. Without a
    // finite bucket out there it reaches only `+Inf`, and `histogram_quantile`
    // pegs the p99 at the top finite boundary instead of the real tail.
    expect((await readBucket(180, model)) - before180).toBe(0);
    expect((await readBucket(300, model)) - before300).toBe(1);
  });

  // Read a histogram's _sum / _count for a label-series. prom-client emits the
  // aggregate as sibling series named `<name>_sum` / `<name>_count`.
  async function readHistogram(
    suffix: "sum" | "count",
    labels: Record<string, string>,
  ): Promise<number> {
    const metric = await llmRequestDurationSeconds.get();
    const want = `nb_llm_request_duration_seconds_${suffix}`;
    for (const s of metric.values) {
      if (
        // biome-ignore lint/suspicious/noExplicitAny: prom-client value shape.
        (s as any).metricName === want &&
        Object.entries(labels).every(([k, v]) => s.labels[k] === v)
      ) {
        return s.value;
      }
    }
    return 0;
  }

  it("test_llm_done_observes_latency_histogram_seconds", async () => {
    const sink = new MetricsEventSink();
    const labels = { source: "main", model: "tm-latency" };
    const beforeCount = await readHistogram("count", labels);
    const beforeSum = await readHistogram("sum", labels);
    // 2400ms call → 2.4s observed.
    sink.emit(
      engineEvent("llm.done", llmDonePayload({ runId: "r1", model: "tm-latency", llmMs: 2400 })),
    );
    expect((await readHistogram("count", labels)) - beforeCount).toBe(1);
    expect((await readHistogram("sum", labels)) - beforeSum).toBeCloseTo(2.4, 5);
  });

  it("test_llm_done_cut_off_or_unmeasured_does_not_observe_latency", async () => {
    const sink = new MetricsEventSink();
    const labels = { source: "main", model: "tm-no-latency" };
    const before = await readHistogram("count", labels);
    // A call a cancel cut off did not run its course, and an external agent's
    // call carries no latency (0): neither is a round-trip sample.
    sink.emit(
      engineEvent(
        "llm.done",
        llmDonePayload({
          runId: "r1",
          model: "tm-no-latency",
          llmMs: 4000,
          finishReasonRaw: CUT_OFF_FINISH_RAW,
        }),
      ),
    );
    sink.emit(
      engineEvent("llm.done", llmDonePayload({ runId: "r1", model: "tm-no-latency", llmMs: 0 })),
    );
    expect((await readHistogram("count", labels)) - before).toBe(0);
  });

  // Same shape as readHistogram, against the TTFT histogram.
  async function readTtft(
    suffix: "sum" | "count",
    labels: Record<string, string>,
  ): Promise<number> {
    const metric = await llmTtftSeconds.get();
    const want = `nb_llm_ttft_seconds_${suffix}`;
    for (const s of metric.values) {
      if (
        // biome-ignore lint/suspicious/noExplicitAny: prom-client value shape.
        (s as any).metricName === want &&
        Object.entries(labels).every(([k, v]) => s.labels[k] === v)
      ) {
        return s.value;
      }
    }
    return 0;
  }

  it("test_llm_done_observes_ttft_histogram_seconds", async () => {
    const sink = new MetricsEventSink();
    const labels = { source: "main", model: "tm-ttft" };
    const beforeCount = await readTtft("count", labels);
    const beforeSum = await readTtft("sum", labels);
    // 1800ms to first token → 1.8s observed; the long round-trip (60s) is the
    // decode this metric deliberately looks past.
    sink.emit({
      type: "llm.done",
      data: llmDonePayload({ runId: "r1", model: "tm-ttft", llmMs: 60000, ttftMs: 1800 }),
    });
    expect((await readTtft("count", labels)) - beforeCount).toBe(1);
    expect((await readTtft("sum", labels)) - beforeSum).toBeCloseTo(1.8, 5);
  });

  it("test_llm_done_without_ttftMs_does_not_observe_ttft", async () => {
    const sink = new MetricsEventSink();
    const labels = { source: "main", model: "tm-no-ttft" };
    const before = await readTtft("count", labels);
    // An empty completion (no output part) carries no ttftMs; it must not record
    // a 0s (or NaN) TTFT sample. The round-trip latency still observes.
    sink.emit(
      engineEvent("llm.done", llmDonePayload({ runId: "r1", model: "tm-no-ttft", llmMs: 5000 })),
    );
    expect((await readTtft("count", labels)) - before).toBe(0);
  });

  // The point of the `origin` label is that a p99 can separate a person waiting
  // from a task nobody is watching. A label that is present but always
  // the same value would satisfy a shape assertion and still answer nothing, so
  // these drive the two origins through the real derivation (the request
  // context) rather than asserting the label exists.
  it("test_latency_histograms_carry_origin_task_for_unattended_runs", async () => {
    const sink = new MetricsEventSink();
    const labels = { source: "main", model: "tm-origin-task", origin: "task" };
    const beforeLatency = await readHistogram("count", labels);
    const beforeTtft = await readTtft("count", labels);
    runWithRequestContext({ identity: null, unattended: true }, () => {
      sink.emit({
        type: "llm.done",
        data: llmDonePayload({ runId: "r1", model: "tm-origin-task", llmMs: 90000, ttftMs: 1200 }),
      });
    });
    expect((await readHistogram("count", labels)) - beforeLatency).toBe(1);
    expect((await readTtft("count", labels)) - beforeTtft).toBe(1);
  });

  it("test_latency_histograms_carry_origin_chat_for_interactive_runs", async () => {
    const sink = new MetricsEventSink();
    const labels = { source: "main", model: "tm-origin-chat", origin: "chat" };
    const beforeLatency = await readHistogram("count", labels);
    const beforeTtft = await readTtft("count", labels);
    runWithRequestContext({ identity: null, conversationId: "conv-1" }, () => {
      sink.emit({
        type: "llm.done",
        data: llmDonePayload({ runId: "r1", model: "tm-origin-chat", llmMs: 3000, ttftMs: 800 }),
      });
    });
    expect((await readHistogram("count", labels)) - beforeLatency).toBe(1);
    expect((await readTtft("count", labels)) - beforeTtft).toBe(1);
    // And the same model under the other origin stayed empty — the two are
    // genuinely separable, which is the whole reason for the label.
    expect(
      await readHistogram("count", { source: "main", model: "tm-origin-chat", origin: "task" }),
    ).toBe(0);
  });

  it("test_llm_error_increments_errors_counter_with_model", async () => {
    const sink = new MetricsEventSink();
    const labels = { source: "main", model: "tm-err" };
    const before = await read(llmErrorsTotal, labels);
    sink.emit({ type: "llm.error", data: { runId: "r1", model: "tm-err" } });
    expect((await read(llmErrorsTotal, labels)) - before).toBe(1);
  });

  it("test_llm_done_does_not_increment_error_counter", async () => {
    const sink = new MetricsEventSink();
    const before = await readTotal(llmErrorsTotal);
    sink.emit(
      engineEvent("llm.done", llmDonePayload({ runId: "r1", model: "tm-err", llmMs: 100 })),
    );
    expect((await readTotal(llmErrorsTotal)) - before).toBe(0);
  });
});

describe("estimate-vs-actual instrumentation", () => {
  it("test_llm_done_records_estimated_input_tokens", async () => {
    const sink = new MetricsEventSink();
    const labels = { source: "main", model: "tm-est" };
    const before = await read(llmInputTokensEstimatedTotal, labels);

    sink.emit({
      type: "llm.done",
      data: llmDonePayload({
        runId: "r-est",
        model: "tm-est",
        // A real llm.done always carries usage; the estimate is only recorded
        // when its counterpart on the actual side is too.
        usage: { inputTokens: 800_000, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        estimatedInputTokens: 512_000,
      }),
    });

    expect((await read(llmInputTokensEstimatedTotal, labels)) - before).toBe(512_000);
  });

  // The whole point of the counter is to be divided by the actual input-token
  // counter. Both must move on the same call, or the ratio silently compares
  // different populations.
  it("test_llm_done_records_estimate_and_actual_on_the_same_call", async () => {
    const sink = new MetricsEventSink();
    const model = "tm-ratio";
    const actualLabels = { direction: "input", kind: "fresh", source: "main", model };
    const estLabels = { source: "main", model };
    const beforeActual = await read(llmTokensTotal, actualLabels);
    const beforeEst = await read(llmInputTokensEstimatedTotal, estLabels);

    sink.emit({
      type: "llm.done",
      data: llmDonePayload({
        runId: "r-ratio",
        model,
        usage: { inputTokens: 800_000, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        estimatedInputTokens: 500_000,
      }),
    });

    const actual = (await read(llmTokensTotal, actualLabels)) - beforeActual;
    const estimated = (await read(llmInputTokensEstimatedTotal, estLabels)) - beforeEst;
    expect(actual).toBe(800_000);
    expect(estimated).toBe(500_000);
    // 1.6x — the estimator drift this instrumentation exists to make visible.
    expect(actual / estimated).toBeCloseTo(1.6, 5);
  });

  // The actual side records nothing for a zero input, so recording an estimate
  // there would advance the denominator alone and pull actual/estimated toward
  // zero — indistinguishable from "the estimator is fine", which is the one
  // conclusion this metric must never manufacture.
  it("test_llm_done_with_zero_actual_records_no_estimate", async () => {
    const sink = new MetricsEventSink();
    const before = await readTotal(llmInputTokensEstimatedTotal);

    sink.emit({
      type: "llm.done",
      data: llmDonePayload({
        runId: "r-zero-actual",
        model: "tm-zero-actual",
        // A stream that ends without a finish part leaves the usage totals at
        // their zero initializers.
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        estimatedInputTokens: 400_000,
      }),
    });

    expect(await readTotal(llmInputTokensEstimatedTotal)).toBe(before);
  });

  it("test_llm_done_with_a_zero_estimate_records_nothing", async () => {
    const sink = new MetricsEventSink();
    const before = await readTotal(llmInputTokensEstimatedTotal);
    // A zero estimate is not a real measurement — recording it would drag the
    // ratio toward infinity rather than leaving the series untouched.
    sink.emit({
      type: "llm.done",
      data: llmDonePayload({ runId: "r-zero", model: "tm-zero", estimatedInputTokens: 0 }),
    });
    expect(await readTotal(llmInputTokensEstimatedTotal)).toBe(before);
  });
});
