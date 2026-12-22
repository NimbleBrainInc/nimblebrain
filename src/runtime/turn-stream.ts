import type { ControlFrame, ConversationStreamEvents, TurnFrame } from "../api/schemas/events.ts";
import type { RunEvent } from "../run/types.ts";

/** The run events a turn's viewers receive: the conversation stream catalog's engine entries. */
type StreamedRunEvent = Exclude<keyof ConversationStreamEvents, TurnFrame | ControlFrame>;

/**
 * Every run event a conversation's viewers receive. Keyed by the catalog, so
 * the set and `ConversationStreamEvents` cannot disagree: an entry missing here,
 * or one the catalog does not declare, fails the build. Any other run event a
 * run emits (its system prompt in `run.start`, connector skill bodies, context
 * accounting) stays on the server.
 */
export const STREAMED_RUN_EVENTS: { readonly [K in StreamedRunEvent]: true } = {
  "chat.start": true,
  "text.delta": true,
  "reasoning.delta": true,
  "tool.start": true,
  "tool.done": true,
  "llm.done": true,
  "skills.loaded": true,
};

/** Whether a run's run event is one its viewers receive. */
export function isStreamedRunEvent(
  event: RunEvent,
): event is Extract<RunEvent, { type: StreamedRunEvent }> {
  return Object.hasOwn(STREAMED_RUN_EVENTS, event.type);
}
