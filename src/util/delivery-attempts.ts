/**
 * How often an unattended delivery calls its tool before it is recorded failed, and the waits
 * between: one policy for a notification route's tool target (`src/notifications/routes.ts`)
 * and a task's `deliver` target (`src/runtime/task-delivery.ts`).
 *
 * Three attempts spanning five minutes: immediately, a minute later, four minutes after that.
 * Long enough to ride out a connector restart or a brief upstream outage, short enough that a
 * person watching learns the answer while still watching. Beyond that the failure is not
 * transient, and a fourth attempt is a message nobody is waiting for any more.
 *
 * Delivery is at least once: a call that times out may have run, so a retried target can call
 * its tool twice. Bounding the attempts is the mitigation.
 */

export const MAX_DELIVERY_ATTEMPTS = 3;
const DELIVERY_RETRY_DELAYS_MS = [60_000, 240_000] as const;

/** How long to wait before attempt `attempts + 1`: the ladder's step for it, the last step once past its end. */
export function deliveryRetryDelayMs(attempts: number): number {
  if (attempts <= 0) return 0;
  return DELIVERY_RETRY_DELAYS_MS[Math.min(attempts - 1, DELIVERY_RETRY_DELAYS_MS.length - 1)] ?? 0;
}
