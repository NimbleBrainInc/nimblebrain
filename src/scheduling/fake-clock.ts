import type { Clock } from "./types.ts";

interface Sleeper {
  /** Due on the elapsed-time line, which a wall-clock jump does not move. */
  due: number;
  resolve: () => void;
  signal: AbortSignal;
  onAbort: () => void;
}

/** A `Clock` that tests drive by hand. */
export interface FakeClock extends Clock {
  /**
   * Let `ms` pass: every sleep that comes due fires in order, with pending
   * promise work settled after each, and then the wall clock reads `ms` later.
   */
  advance(ms: number): Promise<void>;
  /**
   * Move the wall clock by `ms` (either way) without any time passing: no
   * sleep fires, as with a real timer when the system clock is set.
   */
  jump(ms: number): void;
  /** Settle pending promise work without letting time pass. */
  flush(): Promise<void>;
  /** Every duration a sleep was asked for, in order. */
  readonly sleeps: readonly number[];
  /** How many sleeps are waiting. */
  pending(): number;
}

/**
 * A fake clock for tests. Time moves only through `advance` (elapsed time and
 * the wall clock together) and `jump` (the wall clock alone), so a sleep is
 * due by elapsed time, as a real timer is.
 */
export function createFakeClock(start = Date.UTC(2026, 0, 1)): FakeClock {
  let elapsed = 0;
  let offset = start;
  const sleepers: Sleeper[] = [];
  const sleeps: number[] = [];

  const flush = async (): Promise<void> => {
    for (let i = 0; i < 10; i++) await new Promise<void>((r) => setImmediate(r));
  };

  return {
    now: () => elapsed + offset,
    sleep(ms, signal) {
      sleeps.push(ms);
      if (signal.aborted) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const sleeper: Sleeper = {
          due: elapsed + ms,
          resolve,
          signal,
          onAbort: () => {
            const i = sleepers.indexOf(sleeper);
            if (i >= 0) sleepers.splice(i, 1);
            resolve();
          },
        };
        sleepers.push(sleeper);
        signal.addEventListener("abort", sleeper.onAbort, { once: true });
      });
    },
    async advance(ms) {
      const target = elapsed + ms;
      await flush();
      while (true) {
        let next: Sleeper | undefined;
        for (const s of sleepers) if (s.due <= target && (!next || s.due < next.due)) next = s;
        if (!next) break;
        sleepers.splice(sleepers.indexOf(next), 1);
        next.signal.removeEventListener("abort", next.onAbort);
        elapsed = Math.max(elapsed, next.due);
        next.resolve();
        await flush();
      }
      elapsed = target;
      await flush();
    },
    jump(ms) {
      offset += ms;
    },
    flush,
    sleeps,
    pending: () => sleepers.length,
  };
}
