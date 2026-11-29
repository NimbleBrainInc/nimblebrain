import type { Clock } from "./types.ts";

/**
 * The process's clock: `Date.now()` and an unref'd `setTimeout`, so a pending
 * sleep never keeps the process alive.
 */
export const realClock: Clock = {
  now: () => Date.now(),
  sleep(ms, signal) {
    if (signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      timer.unref?.();
      signal.addEventListener("abort", done, { once: true });
    });
  },
};
