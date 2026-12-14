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

import type { ToolResult } from "../engine/types.ts";

export const MAX_DELIVERY_ATTEMPTS = 3;
const DELIVERY_RETRY_DELAYS_MS = [60_000, 240_000] as const;

/** How long to wait before attempt `attempts + 1`: the ladder's step for it, the last step once past its end. */
export function deliveryRetryDelayMs(attempts: number): number {
  if (attempts <= 0) return 0;
  return DELIVERY_RETRY_DELAYS_MS[Math.min(attempts - 1, DELIVERY_RETRY_DELAYS_MS.length - 1)] ?? 0;
}

/**
 * Whether a call that did not complete, as attempt `attempts`, is tried again: while the ladder
 * has a rung left, unless the tool said the failure is not worth one. A tool states that in the
 * platform error envelope, `structuredContent.error.retryable === false` (bad input, a missing
 * record): the same call fails the same way a minute later. Anything else that did not complete
 * (a timeout, an absent source, a thrown call, an error with `retryable: true` or no marking) is
 * transient until the ladder ends.
 */
export function deliveryRetryOwed(failure: { result?: ToolResult }, attempts: number): boolean {
  return attempts < MAX_DELIVERY_ATTEMPTS && !markedNotRetryable(failure.result);
}

function markedNotRetryable(result: ToolResult | undefined): boolean {
  const envelope = result?.structuredContent?.error;
  if (envelope === null || typeof envelope !== "object" || Array.isArray(envelope)) return false;
  return (envelope as { retryable?: unknown }).retryable === false;
}
