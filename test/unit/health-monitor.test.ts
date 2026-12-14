import { describe, expect, it, spyOn } from "bun:test";
import type { EngineEvent, EventSink } from "../../src/engine/types.ts";
import { createFakeClock } from "../../src/scheduling/fake-clock.ts";
import { createScheduler } from "../../src/scheduling/scheduler.ts";
import { HealthMonitor } from "../../src/tools/health-monitor.ts";
import type { McpSource } from "../../src/tools/mcp-source.ts";
import { payloadsOf } from "../helpers/engine-events.ts";
import { stub } from "../helpers/stub.ts";

interface MockControls {
  alive: boolean;
  userStopped: boolean;
  restartResult: boolean;
  restartCalls: number;
  /** Test helper: age the source so `uptime()` reports `ms` of continuous run. */
  setUptime: (ms: number) => void;
}

/** Minimal mock of McpSource exposing only what HealthMonitor needs. */
function makeMockSource(name: string): McpSource & MockControls {
  let startedAt: number | null = Date.now();
  const mock: McpSource & MockControls = Object.assign(
    stub<McpSource>({
      name,
      isAlive() {
        return mock.alive;
      },
      isStopped() {
        return mock.userStopped;
      },
      uptime() {
        return startedAt !== null ? Date.now() - startedAt : null;
      },
      async restart() {
        mock.restartCalls++;
        if (mock.restartResult) {
          mock.alive = true;
          startedAt = Date.now();
        }
        return mock.restartResult;
      },
    }),
    {
      alive: true,
      userStopped: false,
      restartResult: true,
      restartCalls: 0,
      setUptime(ms: number) {
        startedAt = Date.now() - ms;
      },
    },
  );
  return mock;
}

function makeEventCollector(): EventSink & { events: EngineEvent[] } {
  const events: EngineEvent[] = [];
  return {
    events,
    emit(event: EngineEvent) {
      events.push(event);
    },
  };
}

function eventNames(collector: { events: EngineEvent[] }): string[] {
  return payloadsOf(collector.events, "connector.health").map((d) => d.event);
}

describe("HealthMonitor", () => {
  it("does not restart a source disconnected during backoff", async () => {
    const source = makeMockSource("disconnected-connector");
    source.alive = false;
    const sink = makeEventCollector();
    const monitor = new HealthMonitor(() => [source], sink, { baseDelayMs: 1 });

    const checking = monitor.check();
    source.userStopped = true;
    await checking;

    expect(source.restartCalls).toBe(0);
    expect(monitor.getStatus()[0]?.state).toBe("dead");
    expect(eventNames(sink)).not.toContain("connector.recovered");
  });

  it("marks a source dead when a stop during its restart makes the restart fail", async () => {
    const source = makeMockSource("disconnected-mid-restart");
    source.alive = false;
    source.restart = async () => {
      source.restartCalls++;
      source.userStopped = true;
      return false;
    };
    const monitor = new HealthMonitor(() => [source], makeEventCollector(), { baseDelayMs: 1 });

    await monitor.check();

    expect(source.restartCalls).toBe(1);
    expect(monitor.getStatus()[0]?.state).toBe("dead");
  });

  it("detects crashed subprocess and restarts it", async () => {
    const source = makeMockSource("test-connector");
    const sink = makeEventCollector();
    const monitor = new HealthMonitor(() => [source], sink, {
      checkIntervalMs: 60_000,
      baseDelayMs: 1,
    });

    // Kill the subprocess
    source.alive = false;

    // Run a check
    await monitor.check();

    // Should have emitted crashed, restarting, recovered
    const events = eventNames(sink);
    expect(events).toContain("connector.crashed");
    expect(events).toContain("connector.restarting");
    expect(events).toContain("connector.recovered");

    // Status should show healthy after recovery
    const status = monitor.getStatus();
    expect(status[0]!.state).toBe("healthy");
    expect(status[0]!.restartCount).toBe(1);
  });

  it("backs off to cooldown after the quick-retry budget — not terminal — and stops hammering", async () => {
    const source = makeMockSource("flaky-connector");
    const sink = makeEventCollector();
    // Large cooldown so the source stays in the cooling window across the checks
    // below; the self-heal-after-cooldown case is covered by its own test.
    const monitor = new HealthMonitor(() => [source], sink, {
      checkIntervalMs: 60_000,
      baseDelayMs: 1,
      cooldownMs: 60_000,
    });

    // Each restart "succeeds" but the subprocess immediately dies again — a
    // crash loop that spends the whole quick-retry budget.
    for (let i = 0; i < 5; i++) {
      source.alive = false;
      await monitor.check();
      source.alive = false;
    }

    // 6th crash exhausts the budget → cooldown, NOT terminal dead.
    source.alive = false;
    await monitor.check();

    const status = monitor.getStatus();
    expect(status[0]!.state).toBe("cooldown");

    const events = eventNames(sink);
    expect(events).toContain("connector.cooldown");
    // The crash path emits no terminal event — a crash never ends terminal.
    expect(events).not.toContain("connector.dead");

    // While cooling, further checks neither restart nor re-emit `connector.crashed`
    // — a throttling upstream is not hammered, and the crash-rate metric (which
    // counts `connector.crashed`) is not inflated during the quiet window.
    const restartsBefore = source.restartCalls;
    const crashedBefore = eventNames(sink).filter((e) => e === "connector.crashed").length;
    await monitor.check();
    await monitor.check();
    expect(source.restartCalls).toBe(restartsBefore);
    expect(eventNames(sink).filter((e) => e === "connector.crashed").length).toBe(crashedBefore);
  });

  it("self-heals: after the cooldown window elapses it retries and recovers", async () => {
    const source = makeMockSource("recoverable-connector");
    const sink = makeEventCollector();
    // Tiny cooldown so the window elapses within the test.
    const monitor = new HealthMonitor(() => [source], sink, {
      checkIntervalMs: 60_000,
      baseDelayMs: 1,
      cooldownMs: 5,
    });

    // Spend the budget → enter cooldown.
    for (let i = 0; i < 5; i++) {
      source.alive = false;
      await monitor.check();
      source.alive = false;
    }
    source.alive = false;
    await monitor.check();
    expect(monitor.getStatus()[0]!.state).toBe("cooldown");
    const restartsAtCooldown = source.restartCalls;

    // Upstream recovers: let the next restart stick (mock.restart sets alive).
    // Wait well past the 5ms cooldown window (generous margin so a jittery CI
    // clock can't race it), then a check resumes the burst and recovers.
    await new Promise((r) => setTimeout(r, 50));
    await monitor.check();

    const status = monitor.getStatus();
    expect(status[0]!.state).toBe("healthy");
    expect(source.restartCalls).toBeGreaterThan(restartsAtCooldown);
    // A recovery event fires once the source comes back — no operator action.
    expect(eventNames(sink)).toContain("connector.recovered");
  });

  it("a deliberate stop while cooling goes terminal dead (not re-probed)", async () => {
    const source = makeMockSource("cooling-then-stopped");
    const sink = makeEventCollector();
    const monitor = new HealthMonitor(() => [source], sink, {
      checkIntervalMs: 60_000,
      baseDelayMs: 1,
      cooldownMs: 60_000,
    });

    // Spend the budget → cooldown.
    for (let i = 0; i < 5; i++) {
      source.alive = false;
      await monitor.check();
      source.alive = false;
    }
    source.alive = false;
    await monitor.check();
    expect(monitor.getStatus()[0]!.state).toBe("cooldown");

    // Operator disconnects it mid-cooldown → deliberate teardown is terminal.
    source.userStopped = true;
    await monitor.check();
    expect(monitor.getStatus()[0]!.state).toBe("dead");

    // Terminal: no further re-probe.
    const restartsBefore = source.restartCalls;
    await monitor.check();
    expect(source.restartCalls).toBe(restartsBefore);
  });

  it("a cooling source that comes back out of band goes healthy within one tick", async () => {
    const source = makeMockSource("cooling-then-alive");
    const sink = makeEventCollector();
    // Long cooldown: if the isAlive check didn't precede the cooldown gate, the
    // source would stay reported as `cooldown` for the whole window despite
    // being alive — a gauge false-positive. This asserts it recovers on the very
    // next tick.
    const monitor = new HealthMonitor(() => [source], sink, {
      checkIntervalMs: 60_000,
      baseDelayMs: 1,
      cooldownMs: 60_000,
    });

    for (let i = 0; i < 5; i++) {
      source.alive = false;
      await monitor.check();
      source.alive = false;
    }
    source.alive = false;
    await monitor.check();
    expect(monitor.getStatus()[0]!.state).toBe("cooldown");

    // Inline recovery (readResource/callTool self-heal) brought it back.
    source.alive = true;
    await monitor.check();
    expect(monitor.getStatus()[0]!.state).toBe("healthy");
  });

  it("resets restartCount after sustained recovery so a flapping-but-recovering source never dies", async () => {
    const source = makeMockSource("flapping-connector");
    const sink = makeEventCollector();
    const checkIntervalMs = 1000;
    const monitor = new HealthMonitor(() => [source], sink, { checkIntervalMs, baseDelayMs: 1 });

    // Eight independent drop episodes (> MAX_RESTARTS), each followed by a
    // SUSTAINED recovery: the source stays up beyond one full check interval
    // before the next drop. Under the lifetime-counter bug this dies at the
    // 6th episode; with the fix the counter clears on each sustained
    // recovery, so it never escalates to dead.
    for (let i = 0; i < 8; i++) {
      source.alive = false;
      await monitor.check(); // crashed → restarting → recovered (restartCount = 1)
      expect(monitor.getStatus()[0]!.state).toBe("healthy");
      expect(monitor.getStatus()[0]!.restartCount).toBe(1);

      // Source has now stayed up for a full check interval — next sweep
      // observes it alive + sustained and clears the counter.
      source.setUptime(checkIntervalMs);
      await monitor.check();
      expect(monitor.getStatus()[0]!.restartCount).toBe(0);
    }

    expect(monitor.getStatus()[0]!.state).toBe("healthy");
    expect(eventNames(sink)).not.toContain("connector.dead");

    // Backoff resets between episodes: every restarting attempt fires at the
    // base delay (2 ** 0), never the escalated delays a climbing counter
    // would produce.
    const delays = payloadsOf(sink.events, "connector.health")
      .filter((d) => d.event === "connector.restarting")
      .map((d) => d.delayMs);
    expect(delays.length).toBe(8);
    for (const d of delays) expect(d).toBe(1);
  });

  it("does not reset restartCount when recovery is not sustained — still escalates to cooldown", async () => {
    const source = makeMockSource("brief-flapper");
    const sink = makeEventCollector();
    const checkIntervalMs = 1000;
    const monitor = new HealthMonitor(() => [source], sink, {
      checkIntervalMs,
      baseDelayMs: 1,
      cooldownMs: 60_000,
    });

    // Recovery is real but never sustained: the source is briefly alive with
    // sub-interval uptime, so it must NOT earn the reset. This guards against
    // an unconditional reset that would let a fast-flapping source burst
    // forever instead of escalating to the slow-re-probe cooldown.
    for (let i = 0; i < 5; i++) {
      source.alive = false;
      await monitor.check(); // recovers, counter climbs
      source.setUptime(10); // alive, but only 10ms << 1000ms interval
      await monitor.check(); // observed alive but NOT sustained → no reset
      expect(monitor.getStatus()[0]!.restartCount).toBe(i + 1);
    }

    // 6th drop spends the budget → cooldown (not terminal).
    source.alive = false;
    await monitor.check();
    expect(monitor.getStatus()[0]!.state).toBe("cooldown");
    expect(eventNames(sink)).toContain("connector.cooldown");
    expect(eventNames(sink)).not.toContain("connector.dead");
  });

  it("getStatus reflects current state for each connector", async () => {
    const healthy = makeMockSource("healthy-one");
    const crashed = makeMockSource("crashed-one");
    const sink = makeEventCollector();
    const monitor = new HealthMonitor(() => [healthy, crashed], sink, {
      checkIntervalMs: 60_000,
      baseDelayMs: 1,
    });

    // Verify initial state
    let status = monitor.getStatus();
    expect(status).toHaveLength(2);
    expect(status[0]!.name).toBe("healthy-one");
    expect(status[0]!.state).toBe("healthy");
    expect(status[0]!.restartCount).toBe(0);
    expect(status[1]!.name).toBe("crashed-one");
    expect(status[1]!.state).toBe("healthy");

    // Kill one source
    crashed.alive = false;
    await monitor.check();

    status = monitor.getStatus();
    expect(status[0]!.state).toBe("healthy");
    expect(status[0]!.restartCount).toBe(0);
    expect(status[1]!.state).toBe("healthy"); // recovered
    expect(status[1]!.restartCount).toBe(1);
    expect(status[1]!.uptime).not.toBeNull();
  });

  it("does not restart healthy connectors", async () => {
    const source = makeMockSource("stable-connector");
    const sink = makeEventCollector();
    const monitor = new HealthMonitor(() => [source], sink, {
      checkIntervalMs: 60_000,
      baseDelayMs: 1,
    });

    await monitor.check();

    expect(source.restartCalls).toBe(0);
    expect(sink.events).toHaveLength(0);

    const status = monitor.getStatus();
    expect(status[0]!.state).toBe("healthy");
    expect(status[0]!.restartCount).toBe(0);
  });

  it("checks every interval with no jitter, first one interval in, until cancelled", async () => {
    const source = makeMockSource("interval-connector");
    const sink = makeEventCollector();
    const monitor = new HealthMonitor(() => [source], sink, {
      checkIntervalMs: 30_000,
      baseDelayMs: 1,
    });
    const clock = createFakeClock();
    const scheduler = createScheduler({ clock, random: () => 0.99 });
    const check = spyOn(monitor, "check");
    const handle = monitor.schedule(scheduler);
    scheduler.start();
    await clock.advance(29_999);
    expect(check).toHaveBeenCalledTimes(0);
    await clock.advance(1);
    expect(check).toHaveBeenCalledTimes(1);
    await clock.advance(30_000);
    expect(check).toHaveBeenCalledTimes(2);
    expect(scheduler.status()[0]).toMatchObject({ name: "connectors.health", exclusive: false });

    await handle.cancel();
    source.alive = false;
    await clock.advance(10 * 30_000);
    expect(check).toHaveBeenCalledTimes(2);
    expect(sink.events).toHaveLength(0);
  });
});

describe("HealthMonitor — initial state reflects the source, not an assumption", () => {
  const sink: EventSink = { emit: () => {} };

  it("seeds an already-down source as not-healthy, before the first sweep", () => {
    // A source can be registered and already down when the monitor is
    // constructed — a boot start that failed, or one waiting on interactive
    // auth. Seeding a constant `healthy` made those read healthy, and kept them
    // out of `nb_connector_unhealthy`, for a whole check interval.
    const down = makeMockSource("down-at-boot");
    down.alive = false;
    const up = makeMockSource("up-at-boot");

    const monitor = new HealthMonitor(() => [down, up], sink);
    const status = monitor.getStatus();

    expect(status.find((s) => s.name === "down-at-boot")?.state).not.toBe("healthy");
    expect(status.find((s) => s.name === "up-at-boot")?.state).toBe("healthy");
  });
});

describe("HealthMonitor — same-named sources are distinct records", () => {
  it("monitors and restarts each instance independently", async () => {
    // Pins the invariant `Runtime.mcpSources()`'s identity de-dup depends on, and
    // which lives in this file rather than that one: `records` is keyed by source
    // object, not by name.
    //
    // A URL connector's source name carries no workspace, so the same connector in N
    // workspaces yields N distinct McpSource objects under one name. If `records`
    // were ever keyed by name, the sync would collapse them again
    // and the sources this monitor exists to heal would go unmonitored — with the
    // rest of the suite green, because every other fixture here uses a distinct
    // name.
    const healthy = makeMockSource("people");
    const down = makeMockSource("people");
    down.alive = false;
    down.restartResult = false;

    const monitor = new HealthMonitor(() => [healthy, down], makeEventCollector(), {
      checkIntervalMs: 60_000,
      baseDelayMs: 1,
    });
    try {
      await monitor.check();

      expect(monitor.getStatus()).toHaveLength(2);
      // Each instance is judged on its own liveness, not on its name's.
      expect(down.restartCalls).toBe(1);
      expect(healthy.restartCalls).toBe(0);
    } finally {
    }
  });
});

describe("HealthMonitor — follows the live set of sources", () => {
  it("test_source_added_after_construction_is_monitored_and_healed", async () => {
    const boot = makeMockSource("boot");
    const sources = [boot];
    const monitor = new HealthMonitor(() => sources, makeEventCollector(), {
      checkIntervalMs: 60_000,
      baseDelayMs: 1,
    });
    try {
      const installed = makeMockSource("installed-later");
      installed.alive = false;
      sources.push(installed);

      expect(monitor.getStatus().map((s) => s.name)).toEqual(["boot", "installed-later"]);
      await monitor.check();
      expect(installed.restartCalls).toBe(1);
      expect(monitor.getStatus().find((s) => s.name === "installed-later")?.state).toBe("healthy");
    } finally {
    }
  });

  it("test_source_removed_from_the_set_is_dropped", async () => {
    const kept = makeMockSource("kept");
    const replaced = makeMockSource("replaced");
    let sources = [kept, replaced];
    const monitor = new HealthMonitor(() => sources, makeEventCollector(), {
      checkIntervalMs: 60_000,
      baseDelayMs: 1,
    });
    try {
      // A reconnect builds a fresh source and removes the old one.
      const fresh = makeMockSource("replaced");
      sources = [kept, fresh];
      replaced.alive = false;

      await monitor.check();
      expect(monitor.getStatus()).toHaveLength(2);
      expect(replaced.restartCalls).toBe(0);
    } finally {
    }
  });

  it("test_record_state_survives_a_sync", async () => {
    const source = makeMockSource("flaky");
    source.alive = false;
    source.restartResult = false;
    const monitor = new HealthMonitor(() => [source], makeEventCollector(), {
      checkIntervalMs: 60_000,
      baseDelayMs: 1,
    });
    try {
      await monitor.check();
      await monitor.check();
      // The backoff counter is per outage, so a sync must not reset it.
      expect(monitor.getStatus()[0]?.restartCount).toBe(2);
    } finally {
    }
  });
});
