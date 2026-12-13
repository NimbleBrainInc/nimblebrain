/**
 * The per-turn `<runtime-context>` head: where it rides, how it is saved, and
 * how a later turn puts it back.
 *
 * The head (task identity, current date, app state, focused app, suggested
 * tools, matched skill) changes every turn, so it stays out of the 1h-cached
 * system block and leads the latest user message instead. The door saves the
 * head it sent as a `TurnContextEvent`, and every later turn replays that
 * message with the same head, through the same function, so the message's
 * bytes match what the provider cached.
 */

import type { LanguageModelV4Message, LanguageModelV4TextPart } from "@ai-sdk/provider";
import { type StoredMessage, TURN_CONTEXT, type TurnContextEvent } from "../conversation/types.ts";
import type { RunConversationBinding } from "./run-spec.ts";

type UserMessage = Extract<LanguageModelV4Message, { role: "user" }>;

/**
 * A user message with `head` as its leading text part. The one shape of a
 * message that carries a head, for the live turn and for replay alike.
 */
export function withRuntimeContext(message: UserMessage, head: string): UserMessage {
  const headPart: LanguageModelV4TextPart = { type: "text", text: head };
  return { ...message, content: [headPart, ...message.content] };
}

/**
 * Prepend the head to the latest user message. Mutates `messages`. Returns
 * false when there is no user message to carry it.
 */
function prependRuntimeContextToLastUserMessage(
  messages: LanguageModelV4Message[],
  volatileHead: string,
): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "user") continue;
    messages[i] = withRuntimeContext(m, volatileHead);
    return true;
  }
  return false;
}

/**
 * Fold the volatile head back into the system string with the canonical
 * separator. The budget and telemetry sizing and the engine-side fallback both
 * go through here, so the token estimate matches the prompt sent.
 */
export function foldVolatileHead(stableSystem: string, volatileHead: string): string {
  return volatileHead ? `${stableSystem}\n\n${volatileHead}` : stableSystem;
}

/**
 * Resolve the system string handed to the engine. The head leads the latest
 * user message and the stable system goes out unchanged; with no user message
 * to carry it, the head folds back into the system string so nothing is
 * dropped. Mutates `messages`. `attached` says whether a user message carries
 * the head, which is when the door saves it.
 */
export function resolveEngineSystem(
  messages: LanguageModelV4Message[],
  stableSystem: string,
  volatileHead: string,
): { system: string; attached: boolean } {
  if (!volatileHead) return { system: stableSystem, attached: false };
  if (prependRuntimeContextToLastUserMessage(messages, volatileHead)) {
    return { system: stableSystem, attached: true };
  }
  return { system: foldVolatileHead(stableSystem, volatileHead), attached: false };
}

/**
 * Put each saved head back on the user message it was sent with. `stored` is
 * the history the messages were rehydrated from, one message per message, so
 * index `i` in each is the same message. Mutates `messages`.
 */
export function replaySavedHeads(
  stored: readonly StoredMessage[],
  messages: LanguageModelV4Message[],
): void {
  for (let i = 0; i < stored.length; i++) {
    const head = stored[i]?.metadata?.runtimeContext;
    const message = messages[i];
    if (head === undefined || message?.role !== "user") continue;
    messages[i] = withRuntimeContext(message, head);
  }
}

/** The stored record of the head a run's opening message carried. */
export function turnContextEvent(runId: string, head: string): TurnContextEvent {
  return { ts: new Date().toISOString(), type: TURN_CONTEXT, runId, text: head };
}

/**
 * The door's one step for the head. Put each saved head back on its earlier
 * message, put the fresh head on the newest message, and save the fresh head
 * for the next turn. Returns the system string for the engine. Mutates
 * `messages`.
 *
 * The save goes straight to the store, not through the engine's events, so it
 * never streams to a client. The store's per-conversation queue keeps it in
 * order with the run's own events.
 */
export function sendTurnContext(turn: {
  /** The history `messages` were rehydrated from, one message per message. */
  stored: readonly StoredMessage[];
  messages: LanguageModelV4Message[];
  stableSystem: string;
  volatileHead: string;
  runId: string;
  binding: RunConversationBinding | undefined;
}): string {
  replaySavedHeads(turn.stored, turn.messages);
  const { system, attached } = resolveEngineSystem(
    turn.messages,
    turn.stableSystem,
    turn.volatileHead,
  );
  if (attached && turn.binding) {
    turn.binding.store.appendEvent(
      turn.binding.conversation.id,
      turnContextEvent(turn.runId, turn.volatileHead),
    );
  }
  return system;
}
