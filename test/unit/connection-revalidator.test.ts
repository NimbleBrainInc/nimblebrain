import { describe, expect, it, spyOn } from "bun:test";
import type { ConnectionState } from "../../src/connectors/runtime/connection.ts";
import type {
  ConnectionHealthProbe,
  ConnectionLiveness,
  ProbeTarget,
} from "../../src/connectors/runtime/connection-probe.ts";
import {
  ConnectionRevalidator,
  revalidatorIntervalMsFromEnv,
} from "../../src/connectors/runtime/connection-revalidator.ts";
import type { ConnectorLifecycleManager } from "../../src/connectors/runtime/lifecycle.ts";
import type { ConnectorInstance } from "../../src/connectors/runtime/types.ts";
import { createFakeClock } from "../../src/scheduling/fake-clock.ts";
import { createScheduler } from "../../src/scheduling/scheduler.ts";
import { MAX_SLEEP_MS } from "../../src/scheduling/types.ts";
import { stub } from "../helpers/stub.ts";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

type FakeInstance = Pick<
  ConnectorInstance,
  "serverName" | "wsId" | "state" | "ref" | "connections"
>;

interface Flip {
  serverName: string;
  wsId: string;
  principalId: string;
  newState: ConnectionState;
}

function composioInstance(serverName: string, wsId = "ws_0002ee92e8791c13"): FakeInstance {
  return {
    serverName,
    wsId,
    state: "running",
    ref: {
      url: "https://backend.composio.dev/x/mcp",
      serverName,
      brokered: { provider: "composio", connectorId: "com.x" },
    },
    connections: new Map([[`_workspace`, { principalId: "_workspace", state: "running" }]]),
  };
}

function fakeLifecycle(instances: FakeInstance[]) {
  const flips: Flip[] = [];
  const lifecycle = stub<ConnectorLifecycleManager>({
    getInstances: () => instances.map((i) => stub<ConnectorInstance>(i)),
    getInstance: (serverName: string, wsId: string) =>
      stub<ConnectorInstance>(
        instances.find((i) => i.serverName === serverName && i.wsId === wsId),
      ),
    recordConnectionStateChange: (
      serverName: string,
      wsId: string,
      principalId: string,
      newState: ConnectionState,
    ) => {
      flips.push({ serverName, wsId, principalId, newState });
      // Reflect the flip so the connection is no longer "running".
      const inst = instances.find((i) => i.serverName === serverName && i.wsId === wsId);
      const conn = inst?.connections.get(principalId);
      if (conn) conn.state = newState;
      if (inst) inst.state = newState;
    },
  });
  return { lifecycle, flips };
}

/** Probe whose verdict for every target is whatever `current` holds — flip
 *  between sweeps to script a sequence. */
class ScriptedProbe implements ConnectionHealthProbe {
  readonly providerId = "composio";
  current: ConnectionLiveness = "live";
  calls: ProbeTarget[] = [];
  async probe(target: ProbeTarget): Promise<ConnectionLiveness> {
    this.calls.push(target);
    return this.current;
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("ConnectionRevalidator — anti-flap streak", () => {
  it("flips to reauth_required only after 2 consecutive credential_lost", async () => {
    const { lifecycle, flips } = fakeLifecycle([composioInstance("teams")]);
    const probe = new ScriptedProbe();
    const rv = new ConnectionRevalidator(lifecycle, [probe]);

    probe.current = "credential_lost";
    await rv.sweep();
    expect(flips).toHaveLength(0); // streak 1

    await rv.sweep();
    expect(flips).toHaveLength(1); // streak 2 → flip
    expect(flips[0]).toMatchObject({ serverName: "teams", newState: "reauth_required" });
  });

  it("a `live` verdict resets the streak", async () => {
    const { lifecycle, flips } = fakeLifecycle([composioInstance("teams")]);
    const probe = new ScriptedProbe();
    const rv = new ConnectionRevalidator(lifecycle, [probe]);

    probe.current = "credential_lost";
    await rv.sweep(); // streak 1
    probe.current = "live";
    await rv.sweep(); // reset
    probe.current = "credential_lost";
    await rv.sweep(); // streak 1 again

    expect(flips).toHaveLength(0);
  });

  it("`indeterminate` preserves the streak (no-op, not a reset)", async () => {
    const { lifecycle, flips } = fakeLifecycle([composioInstance("teams")]);
    const probe = new ScriptedProbe();
    const rv = new ConnectionRevalidator(lifecycle, [probe]);

    probe.current = "credential_lost";
    await rv.sweep(); // streak 1
    probe.current = "indeterminate";
    await rv.sweep(); // streak stays 1
    probe.current = "credential_lost";
    await rv.sweep(); // streak 2 → flip

    expect(flips).toHaveLength(1);
  });
});

describe("ConnectionRevalidator — circuit breaker", () => {
  it("aborts the sweep and flips nothing when too many would flip at once", async () => {
    const instances = Array.from({ length: 10 }, (_, i) => composioInstance(`c${i}`));
    const { lifecycle, flips } = fakeLifecycle(instances);
    const probe = new ScriptedProbe();
    const rv = new ConnectionRevalidator(lifecycle, [probe]);

    probe.current = "credential_lost";
    await rv.sweep(); // all streak 1, no candidates
    await rv.sweep(); // all streak 2 → 10 candidates > breaker(5) → abort

    expect(flips).toHaveLength(0);
  });
});

describe("ConnectionRevalidator — dispatch & filtering", () => {
  it("never probes a non-running connection", async () => {
    const inst = composioInstance("teams");
    inst.state = "reauth_required";
    inst.connections.get("_workspace")!.state = "reauth_required";
    const { lifecycle, flips } = fakeLifecycle([inst]);
    const probe = new ScriptedProbe();
    const rv = new ConnectionRevalidator(lifecycle, [probe]);

    probe.current = "credential_lost";
    await rv.sweep();

    expect(probe.calls).toHaveLength(0);
    expect(flips).toHaveLength(0);
  });

  it("never probes a connection with no matching provider probe", async () => {
    const inst = composioInstance("plain");
    inst.ref = { url: "https://example.com/mcp", serverName: "plain" }; // no brokered provider
    const { lifecycle, flips } = fakeLifecycle([inst]);
    const probe = new ScriptedProbe();
    const rv = new ConnectionRevalidator(lifecycle, [probe]);

    probe.current = "credential_lost";
    await rv.sweep();
    await rv.sweep();

    expect(probe.calls).toHaveLength(0);
    expect(flips).toHaveLength(0);
  });

  it("schedules nothing when no probes are registered", () => {
    const { lifecycle } = fakeLifecycle([composioInstance("teams")]);
    const rv = new ConnectionRevalidator(lifecycle, []);
    const scheduler = createScheduler({ clock: createFakeClock() });
    expect(rv.schedule(scheduler)).toBeNull();
    expect(scheduler.status()).toEqual([]);
  });
});

describe("revalidatorIntervalMsFromEnv", () => {
  it("undefined (use the revalidator default) when unset", () => {
    expect(revalidatorIntervalMsFromEnv({})).toBeUndefined();
  });

  it("converts a positive seconds value from the generic env to ms", () => {
    expect(revalidatorIntervalMsFromEnv({ NB_CONNECTION_REVALIDATE_INTERVAL_SECONDS: "300" })).toBe(
      300_000,
    );
    expect(revalidatorIntervalMsFromEnv({ NB_CONNECTION_REVALIDATE_INTERVAL_SECONDS: "120" })).toBe(
      120_000,
    );
  });

  it("a blank value → undefined (default)", () => {
    expect(
      revalidatorIntervalMsFromEnv({ NB_CONNECTION_REVALIDATE_INTERVAL_SECONDS: "" }),
    ).toBeUndefined();
    expect(
      revalidatorIntervalMsFromEnv({ NB_CONNECTION_REVALIDATE_INTERVAL_SECONDS: "   " }),
    ).toBeUndefined();
  });

  it("ignores COMPOSIO_MONITOR_INTERVAL_SECONDS", () => {
    expect(
      revalidatorIntervalMsFromEnv({ COMPOSIO_MONITOR_INTERVAL_SECONDS: "900" }),
    ).toBeUndefined();
  });

  it("undefined on non-positive / unparseable values", () => {
    expect(
      revalidatorIntervalMsFromEnv({ NB_CONNECTION_REVALIDATE_INTERVAL_SECONDS: "0" }),
    ).toBeUndefined();
    expect(
      revalidatorIntervalMsFromEnv({ NB_CONNECTION_REVALIDATE_INTERVAL_SECONDS: "-5" }),
    ).toBeUndefined();
    expect(
      revalidatorIntervalMsFromEnv({ NB_CONNECTION_REVALIDATE_INTERVAL_SECONDS: "abc" }),
    ).toBeUndefined();
  });
});

describe("ConnectionRevalidator — schedule", () => {
  const INTERVAL = 300_000;

  /** Times of each sweep, relative to the scheduler's start, under a fixed `random`. */
  async function sweepTimes(random: number, intervalMs: number, span: number) {
    const { lifecycle } = fakeLifecycle([]);
    const rv = new ConnectionRevalidator(lifecycle, [new ScriptedProbe()], { intervalMs });
    const clock = createFakeClock();
    const t0 = clock.now();
    const scheduler = createScheduler({ clock, random: () => random });
    const times: number[] = [];
    const sweep = rv.sweep.bind(rv);
    spyOn(rv, "sweep").mockImplementation(async (signal) => {
      times.push(clock.now() - t0);
      return sweep(signal);
    });
    rv.schedule(scheduler);
    scheduler.start();
    await clock.advance(span);
    return { times, scheduler, clock };
  }

  it("sweeps first at a random offset within one interval", async () => {
    expect((await sweepTimes(0, INTERVAL, 1)).times).toEqual([0]);
    expect((await sweepTimes(0.5, INTERVAL, INTERVAL)).times[0]).toBe(INTERVAL / 2);
  });

  it("sweeps every interval with ±20% jitter, as an exclusive job", async () => {
    const low = await sweepTimes(0, INTERVAL, 3 * INTERVAL);
    expect(low.times).toEqual([0, 0.8 * INTERVAL, 1.6 * INTERVAL, 2.4 * INTERVAL]);
    const high = await sweepTimes(0.75, INTERVAL, 3 * INTERVAL);
    // First at 0.75 × interval, then 1 + 0.2 × (2 × 0.75 − 1) = 1.1 intervals apart.
    expect(high.times[1]).toBeCloseTo(0.75 * INTERVAL + 1.1 * INTERVAL, 6);
    expect(high.scheduler.status()[0]).toMatchObject({
      name: "connections.revalidate",
      exclusive: true,
    });
  });

  it("keeps an interval longer than a timer holds without a hot loop", async () => {
    const ONE_YEAR_MS = 31_536_000_000;
    const { times, clock } = await sweepTimes(0.5, ONE_YEAR_MS, ONE_YEAR_MS);
    expect(times).toEqual([ONE_YEAR_MS / 2]);
    expect(Math.max(...clock.sleeps)).toBeLessThanOrEqual(MAX_SLEEP_MS);
    expect(Math.min(...clock.sleeps)).toBeGreaterThan(1);
  });
});
