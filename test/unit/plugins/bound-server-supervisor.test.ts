/**
 * The supervisor's backoff and cap, on a fake clock. A server that never comes back
 * is retried at `restartDelayMs` per attempt and stops after `MAX_SUPERVISED_RESTARTS`,
 * however long the attempts take; only a connection that stayed up resets the count.
 */

import { afterEach, describe, expect, jest, test } from "bun:test";
import {
  MAX_SUPERVISED_RESTARTS,
  type RestartTarget,
  restartDelayMs,
  STABLE_UPTIME_MS,
  superviseRestarts,
} from "../../../src/plugins/bound-servers.ts";

/** A target whose restarts fail (or succeed) at once, recording when each began. */
function target(succeeds: () => boolean): RestartTarget & { restarts: number[] } {
  const restarts: number[] = [];
  return {
    restarts,
    isStopped: () => false,
    isAlive: () => false,
    restart: async () => {
      restarts.push(Date.now());
      return succeeds();
    },
  };
}

/** Advance the clock by `ms`, letting each restart's continuation run. */
async function advance(ms: number): Promise<void> {
  jest.advanceTimersByTime(ms);
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

afterEach(() => {
  jest.useRealTimers();
});

describe("the bound server supervisor", () => {
  test("stops after the cap, with the backoff sequence, when every restart fails", async () => {
    jest.useFakeTimers();
    const server = target(() => false);
    const supervisor = superviseRestarts("test server", server);
    supervisor.connected();
    const exitedAt = Date.now();
    supervisor.exited();

    const delays = Array.from({ length: MAX_SUPERVISED_RESTARTS }, (_, i) => restartDelayMs(i + 1));
    // The downtime passes the stable window, so a count reset by it would never cap.
    expect(delays.reduce((a, b) => a + b, 0)).toBeGreaterThan(STABLE_UPTIME_MS);
    for (const delay of delays) await advance(delay);
    await advance(restartDelayMs(MAX_SUPERVISED_RESTARTS) * 4);

    expect(server.restarts).toHaveLength(MAX_SUPERVISED_RESTARTS);
    const gaps = server.restarts.map((at, i) => at - (i === 0 ? exitedAt : server.restarts[i - 1]));
    expect(gaps).toEqual(delays);
    expect(delays.slice(0, 3)).toEqual([500, 1_000, 2_000]);
  });

  test("a connection that stayed up resets the count; a short one does not", async () => {
    jest.useFakeTimers();
    const server = target(() => true);
    const supervisor = superviseRestarts("test server", server);

    supervisor.connected();
    supervisor.exited();
    await advance(restartDelayMs(1));
    supervisor.connected();
    // Up briefly: the next exit is the second in a row.
    await advance(1_000);
    supervisor.exited();
    await advance(restartDelayMs(1));
    expect(server.restarts).toHaveLength(1);
    await advance(restartDelayMs(2) - restartDelayMs(1));
    expect(server.restarts).toHaveLength(2);

    supervisor.connected();
    await advance(STABLE_UPTIME_MS);
    supervisor.exited();
    await advance(restartDelayMs(1));
    expect(server.restarts).toHaveLength(3);
  });
});
