import type { RunEventPayloads } from "./events.ts";
import type { RunEvent, RunEventType } from "./types.ts";

/** Handlers for some event types, each given its own type's payload. */
export type RunEventHandlers<R = void> = {
  [K in RunEventType]?: (data: RunEventPayloads[K]) => R;
};

/**
 * Call the handler for `event.type` with its payload, if there is one.
 *
 * The map's type pairs each handler with its event's payload. TypeScript cannot
 * carry that pairing through `handlers[event.type](event.data)` (it types the
 * lookup and the argument as independent unions), so the one cast lives here
 * rather than in every sink.
 */
export function dispatchRunEvent<R>(handlers: RunEventHandlers<R>, event: RunEvent): R | undefined {
  const handler = handlers[event.type] as ((data: RunEvent["data"]) => R) | undefined;
  return handler?.(event.data);
}
