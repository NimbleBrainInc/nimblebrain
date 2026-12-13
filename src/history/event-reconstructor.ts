/**
 * Event-to-message reconstructor.
 *
 * Converts ConversationEvent[] to StoredMessage[] — the core of the
 * "derive at read time" strategy used by history(), the LLM context
 * builder, and the web client.
 */

import type { LanguageModelV4Content, LanguageModelV4ReasoningPart } from "@ai-sdk/provider";
import { approvalReplays } from "../conversation/tool-decision.ts";
import type {
  ConnectorSkillInjectedEvent,
  ConversationEvent,
  HistoryCompactedEvent,
  LlmResponseEvent,
  RunStartEvent,
  SkillActivatedEvent,
  StoredMessage,
  ToolDoneEvent,
  UserContentPart,
  UserMessageEvent,
} from "../conversation/types.ts";
import { TURN_CONTEXT } from "../conversation/types.ts";
import { unwrapCall } from "../engine/call-tool.ts";
import { boundToolResultForModel } from "../engine/content-helpers.ts";
import { guidanceByToolCall, withGuidance } from "../engine/skill-delivery.ts";
import { CONNECTOR_SKILL_SYNTHETIC, SKILL_ACTIVATED_SYNTHETIC } from "../engine/types.ts";
import { normalizeForReplay } from "../model/inbound-fit.ts";
import { formatConnectorSkillBlock } from "../prompt/containment.ts";
import { estimateCost } from "../usage/cost.ts";
import {
  compactionSummaryMessages,
  type RetainedOperatorMessage,
  selectRetainedOperatorMessages,
} from "./compaction.ts";

/**
 * Per-finishReason placeholder text for empty turns. The marker becomes
 * the assistant message body so the model sees honest context on its
 * next turn ("your last attempt was cut off") and the UI has something
 * to render (the friendly banner is keyed off `metadata.finishReason`).
 */
const TRUNCATION_MARKERS: Record<string, string> = {
  length: "[Previous turn was cut off at the output-token limit before producing visible content.]",
  "content-filter": "[Previous turn was blocked by content filtering.]",
  error: "[Previous turn ended with a model error.]",
  "tool-calls": "[Previous turn declared tool calls but emitted none.]",
  other: "[Previous turn ended without producing content.]",
  stop: "[Previous turn ended without producing content.]",
};

/**
 * Marker for the case where the LLM produced tool calls but the run was
 * cut short before any of them executed (process death, abort, stalled
 * call). Without this placeholder the reconstructed history would skip
 * the turn entirely, producing two adjacent `user` messages on the next
 * append — which Anthropic rejects with
 * `"This model does not support assistant message prefill."`. The marker
 * preserves the role-alternation invariant and tells the model honestly
 * what happened.
 */
const ORPHANED_TOOL_CALLS_MARKER =
  "[Previous turn called tools but tool execution did not complete (the run was cut short before any tool returned). The tool calls were dropped on reload.]";

/**
 * Marker for a stopped run (`run.done` stopReason "cancelled": the run's abort
 * signal fired, whether from the Stop button or another abort). The model would
 * otherwise read a stopped turn as one that ended normally, or as one that
 * produced nothing. It
 * ends the stopped run's messages, so the next user message still follows an
 * assistant turn.
 */
const CANCELLED_RUN_MARKER = "[This turn was stopped before it finished.]";

/**
 * Generic marker for a run scope that emitted no messages at all (no
 * llm.response events between `run.start` and the run's terminator —
 * process died before any model call returned, or some other edge case).
 * Used by the final invariant pass to repair user→user adjacency that
 * the per-run logic didn't catch.
 */
const ABANDONED_RUN_MARKER = "[Previous turn ended without producing any response.]";

/**
 * Marker for a run whose last messages are tool results: it ended without the
 * response that would have followed them (stopped at its step limit, its input
 * or spend cap, or an error). It sits between those results and the next user
 * message, which some Chat Completions APIs reject directly after a tool
 * message with a 400.
 */
const ENDED_ON_TOOL_RESULTS_MARKER =
  "[Previous turn ended after its tool calls, without a final response.]";

/**
 * Parse tool-call input from its persisted form.
 * The AI SDK V4 stream emits tool-call input as a JSON string, which gets
 * written to the JSONL event log as-is. When reconstructing messages for
 * the LLM API, input must be a parsed object (dictionary), not a string.
 */
function parseToolInput(input: unknown): Record<string, unknown> {
  if (typeof input === "string") {
    try {
      return JSON.parse(input) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  if (input && typeof input === "object") return input as Record<string, unknown>;
  return {};
}

/** Mutable conversation metadata derived from append-only metadata events. */
export interface DerivedConversationMeta {
  title: string | null;
}

/**
 * Derive mutable conversation metadata from metadata events.
 * Scans for `metadata.title` events; falls back to `defaults` when none are
 * present.
 */
export function deriveConversationMeta(
  events: readonly ConversationEvent[],
  defaults: DerivedConversationMeta,
): DerivedConversationMeta {
  let { title } = defaults;

  for (const event of events) {
    if (event.type === "metadata.title") {
      title = event.title;
    }
  }

  return { title };
}

/** Aggregate usage metrics derived from llm.response events. */
export interface UsageMetrics {
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
  lastModel: string | null;
}

/**
 * Reconstruct StoredMessage[] from a chronological list of ConversationEvents.
 *
 * Algorithm:
 * 1. Walk events in order.
 * 2. `user.message` → emit a user-role StoredMessage.
 * 3. For each `run.start`→`run.done` span, process inner events:
 *    - `llm.response` with tool-call content → assistant message (tool calls in metadata)
 *    - `tool.done` events → tool-result messages (role: "tool")
 *    - `llm.response` with text content → assistant message with text
 * 4. Per-run metrics accumulate into assistant message metadata.
 */
export function reconstructMessages(
  events: readonly ConversationEvent[],
  opts?: { ignoreCompaction?: boolean },
): StoredMessage[] {
  // `ignoreCompaction` reconstructs the FULL verbatim history, replaying every
  // turn and skipping the summary seed entirely. This is the conversation's
  // truth — what the UI and export show — as opposed to the default
  // (compacted) projection, which is a model-context optimization. Callers
  // that feed the model want the compacted view; callers that display the
  // conversation want this one.
  if (!opts?.ignoreCompaction) {
    // Honor the most recent compaction: every event before its boundary is
    // represented by the summary seed; turns at or after the boundary replay
    // verbatim. The latest compaction's summary already subsumes any earlier
    // one (it was produced from the prior summary plus the turns since), so
    // only the last one matters.
    let lastCompaction: HistoryCompactedEvent | undefined;
    for (const e of events) {
      if (e.type === "ai.nimblebrain.history.compacted") lastCompaction = e;
    }

    if (lastCompaction) {
      const boundary = lastCompaction.compactedThroughTs;
      // Planning is index-based on the reconstructed array; replay is this
      // timestamp filter. They agree as long as event timestamps are monotonic
      // across the boundary. A same-millisecond collision on a pre-boundary
      // event would keep one extra turn verbatim (it also appears in the
      // summary) — a harmless over-keep, never data loss, and absorbed by
      // ensureRoleAlternation below.
      const tail = events.filter(
        (e) => e.type !== "ai.nimblebrain.history.compacted" && e.ts >= boundary,
      );
      // Re-derive the retained operator turns from the immutable event log (NOT
      // the summary) so corrections survive compaction verbatim, and identically
      // whether the seed is freshly computed by the runtime or rebuilt here on
      // load. Older compacted conversations gain this on next load for free — the
      // user.message events were never deleted, only summarized over.
      const retained = selectRetainedOperatorMessages(extractOperatorTurns(events), boundary);
      const messages = [
        ...compactionSummaryMessages(lastCompaction.summary, boundary, retained),
        ...buildMessagesFromEvents(tail),
      ];
      return ensureRoleAlternation(messages);
    }
  }

  // No compaction (or ignored): replay all real turns. `history.compacted`
  // events carry no message of their own, so dropping them is a no-op for the
  // un-compacted log and the correct verbatim view when compaction is ignored.
  const messages = buildMessagesFromEvents(
    events.filter((e) => e.type !== "ai.nimblebrain.history.compacted"),
  );
  return ensureRoleAlternation(messages);
}

/** One executed tool-call block from an llm.response's content array. */
type ToolCallPart = LanguageModelV4Content & { type: "tool-call" };

/** The events collected within a single run span (before message shaping). */
interface RunCollections {
  llmResponses: LlmResponseEvent[];
  toolDones: Map<string, ToolDoneEvent>;
  toolInputs: Map<string, unknown>;
  /**
   * Overlays surfaced during this run, each tagged with how many `llm.response`
   * events preceded it. An overlay fires at `tool.start`, so that count
   * identifies the iteration whose tool calls triggered it.
   *
   * The tag is derived from event order at read time, not stored on the event,
   * so conversations recorded before this placement existed reposition
   * correctly with no migration.
   *
   * It is what lets replay put the overlay back where the live run put it:
   * immediately after that iteration's tool results, before the model's next
   * action. Without it replay could only append at end-of-run, and the
   * reconstructed history would disagree with the history the run actually
   * executed against — the model would have acted on guidance that replay
   * shows arriving later, and the next turn's prefix would not match the one
   * this turn built.
   */
  connectorSkills: Array<{ event: ConnectorSkillInjectedEvent; afterResponses: number }>;
  /** `skill.activated` events keyed by the activating tool call's id. */
  skillActivations: Map<string, SkillActivatedEvent>;
}

/** A collected run span plus the index of the first event past it. */
interface CollectedRun extends RunCollections {
  nextIndex: number;
  /** Timestamp of the run's `run.done` when its stopReason is "cancelled". */
  cancelledAt?: string;
}

function buildMessagesFromEvents(events: readonly ConversationEvent[]): StoredMessage[] {
  const messages: StoredMessage[] = [];
  const heads = savedHeadsByRun(events);
  // The user message a run opened on: the last one since the previous run.start.
  let opening: number | undefined;

  for (let i = 0; i < events.length; ) {
    const event = events[i];
    if (!event) {
      i++;
      continue;
    }

    if (event.type === "user.message") {
      opening = messages.length;
      messages.push(buildUserMessage(event));
      i++;
      continue;
    }

    if (event.type === "run.start") {
      const head = heads.get(event.runId);
      if (head !== undefined && opening !== undefined) {
        messages[opening] = withSavedHead(messages[opening] as StoredMessage, head);
      }
      opening = undefined;
      i = appendRunMessages(events, i, messages);
      continue;
    }

    // Skip events outside a run context (shouldn't normally happen)
    i++;
  }

  return messages;
}

/**
 * Each run's saved `<runtime-context>` head, by run id. Keyed by run, not by
 * position, so another event written between the user message and the run's
 * start cannot detach a head from its message.
 */
function savedHeadsByRun(events: readonly ConversationEvent[]): Map<string, string> {
  const heads = new Map<string, string>();
  for (const e of events) {
    if (e.type === TURN_CONTEXT) heads.set(e.runId, e.text);
  }
  return heads;
}

/** A user message with its run's saved head in metadata, never in its content. */
function withSavedHead(message: StoredMessage, head: string): StoredMessage {
  return { ...message, metadata: { ...message.metadata, runtimeContext: head } };
}

/** Verbatim text of a user-message event — its text parts joined; non-text
 *  parts (file `resource_link`s) contribute nothing. Empty when the turn is
 *  attachments-only. */
function userMessageText(event: UserMessageEvent): string {
  return event.content
    .filter((c): c is UserContentPart & { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n")
    .trim();
}

/**
 * The conversation's operator (user-authored) turns, verbatim, in order —
 * every `user.message` event carrying text. This is the source of truth for
 * compaction retention (`selectRetainedOperatorMessages`): sourcing it from the
 * append-only event log, never the compacted projection, is what makes operator
 * corrections immune to summary-of-summary decay across repeated compaction.
 */
export function extractOperatorTurns(
  events: readonly ConversationEvent[],
): RetainedOperatorMessage[] {
  const turns: RetainedOperatorMessage[] = [];
  for (const e of events) {
    if (e.type !== "user.message") continue;
    const text = userMessageText(e);
    if (text.length > 0) turns.push({ text, ts: e.ts });
  }
  return turns;
}

/**
 * Skills the operator suppressed for THIS conversation and has not restored.
 * Last event per name wins, so a restore after a suppress clears it.
 *
 * Deliberately NOT boundary-aware, unlike {@link collectDeliveredSkillNames}
 * directly below. That one drops pre-compaction records because a delivered
 * BODY was folded into the summary and re-delivering it is merely wasteful.
 * A suppression is not a payload — it is a standing preference for the rest of
 * the conversation. Expiring it at a compaction boundary would silently switch
 * a skill back on mid-conversation, which is the same class of invisible state
 * reversal this whole mechanism exists to remove, one layer down.
 */
export function collectSuppressedSkillNames(events: readonly ConversationEvent[]): Set<string> {
  const state = new Map<string, boolean>();
  for (const e of events) {
    if (e.type !== "ai.nimblebrain.skill.suppression") continue;
    state.set(e.skillName, e.suppressed);
  }
  const names = new Set<string>();
  for (const [name, suppressed] of state) {
    if (suppressed) names.add(name);
  }
  return names;
}

/**
 * Names of skills whose full body has already been delivered into this
 * conversation — via surface-once overlay injection (`connector.skill.injected`)
 * or explicit activation (`skill.activated`). The `nb__use_skill` tool's
 * already-delivered check reads this so it answers "already loaded" instead of
 * delivering a second copy.
 *
 * Compaction consistency: deliveries whose record sits BEFORE the most recent
 * `history.compacted` boundary are excluded — their verbatim block was folded
 * into the summary, so one re-delivery is acceptable. This matches the
 * reconstruction semantics the message-metadata dedup markers get for free
 * (their carrier messages disappear from the compacted projection).
 */
export function collectDeliveredSkillNames(events: readonly ConversationEvent[]): Set<string> {
  let boundary: string | undefined;
  for (const e of events) {
    if (e.type === "ai.nimblebrain.history.compacted") boundary = e.compactedThroughTs;
  }
  const names = new Set<string>();
  for (const e of events) {
    if (
      e.type !== "ai.nimblebrain.connector.skill.injected" &&
      e.type !== "ai.nimblebrain.skill.activated"
    )
      continue;
    if (boundary !== undefined && e.ts < boundary) continue;
    names.add(e.skillName);
  }
  return names;
}

/** Build a user-role StoredMessage from a `user.message` event. */
function buildUserMessage(event: UserMessageEvent): StoredMessage {
  return {
    role: "user",
    content: event.content.flatMap(toUserContentPart),
    timestamp: event.ts,
    ...(event.userId ? { userId: event.userId } : {}),
    ...(event.files || event.pluginRequestAnswer
      ? {
          metadata: {
            ...(event.files ? { files: event.files } : {}),
            ...(event.pluginRequestAnswer
              ? { pluginRequestAnswer: event.pluginRequestAnswer }
              : {}),
          },
        }
      : {}),
  };
}

/**
 * Whether `inner` is an explicit terminator (`run.done`/`run.error`) for this
 * run. A foreign-run terminal is NOT a terminator — it is skipped like any
 * unrelated event.
 */
function isExplicitRunTerminator(inner: ConversationEvent, runId: string): boolean {
  return (inner.type === "run.done" || inner.type === "run.error") && inner.runId === runId;
}

/** Route one non-terminator run event into the run's collections (mutates `acc`). */
function accumulateRunEvent(inner: ConversationEvent, runId: string, acc: RunCollections): void {
  if (inner.type === "llm.response" && inner.runId === runId) {
    acc.llmResponses.push(inner);
  } else if (inner.type === "tool.done" && inner.runId === runId) {
    acc.toolDones.set(inner.id, inner);
  } else if (inner.type === "tool.start" && inner.runId === runId) {
    if (inner.input !== undefined) {
      acc.toolInputs.set(inner.id, inner.input);
    }
  } else if (inner.type === "ai.nimblebrain.connector.skill.injected") {
    acc.connectorSkills.push({ event: inner, afterResponses: acc.llmResponses.length });
  } else if (inner.type === "ai.nimblebrain.skill.activated" && inner.runId === runId) {
    acc.skillActivations.set(inner.toolCallId, inner);
  }
  // tool.progress and other events are skipped for reconstruction
}

/**
 * Collect the events of one run span, walking from `startIndex` until a
 * terminator. `run.done`/`run.error` for this run are consumed (the returned
 * `nextIndex` steps past them). An implicit terminator (`user.message`/
 * `run.start`) is left for the outer loop to reprocess — without this,
 * subsequent user messages get swallowed by the run loop and the conversation
 * appears to skip turns on reload. Running out of events without a terminator
 * still returns what was collected (handles incomplete runs).
 */
function collectRunEvents(
  events: readonly ConversationEvent[],
  startIndex: number,
  runId: string,
): CollectedRun {
  const acc: RunCollections = {
    llmResponses: [],
    toolDones: new Map(),
    toolInputs: new Map(),
    connectorSkills: [],
    skillActivations: new Map(),
  };

  let i = startIndex;
  while (i < events.length) {
    const inner = events[i];
    if (!inner) {
      i++;
      continue;
    }

    if (isExplicitRunTerminator(inner, runId)) {
      i++;
      if (inner.type === "run.done" && inner.stopReason === "cancelled") {
        return { ...acc, nextIndex: i, cancelledAt: inner.ts };
      }
      break;
    }

    // Implicit run end: a new user.message or run.start means the previous run
    // never closed cleanly. Break WITHOUT advancing `i` so the outer loop
    // processes the event itself.
    if (inner.type === "user.message" || inner.type === "run.start") {
      break;
    }

    accumulateRunEvent(inner, runId, acc);
    i++;
  }

  return { ...acc, nextIndex: i };
}

/**
 * A call that waited for a person (ADR-0079) replays with what it came to, in its
 * own tool result: a connector's words keep the trust of a tool's answer. Its result
 * lands after its run, so it is looked for past the run's end.
 */
function applyApprovalResults(
  events: readonly ConversationEvent[],
  runId: string,
  toolDones: Map<string, ToolDoneEvent>,
): void {
  for (const [toolCallId, replay] of approvalReplays(events, runId)) {
    const done = toolDones.get(toolCallId);
    if (!done) continue;
    const { modelOutput: _pending, ...rest } = done;
    toolDones.set(toolCallId, { ...rest, ...replay });
  }
}

/**
 * Process a `run.start` span beginning at `runStartIndex`: collect its inner
 * events, emit the run's assistant/tool/connector messages into `messages`, and
 * return the index of the first event past the run.
 */
function appendRunMessages(
  events: readonly ConversationEvent[],
  runStartIndex: number,
  messages: StoredMessage[],
): number {
  const runStart = events[runStartIndex] as RunStartEvent;
  const run = collectRunEvents(events, runStartIndex + 1, runStart.runId);
  applyApprovalResults(events, runStart.runId, run.toolDones);
  const runFirstMessage = messages.length;

  // Faithful replay shape: each llm.response becomes ONE assistant message whose
  // content array preserves the provider's original block ordering — text,
  // reasoning, and executed tool-calls in the exact order Anthropic returned
  // them. Unexecuted (orphaned) tool-calls are filtered out (the API rejects
  // orphans), but no other reordering happens.
  //
  // Why ordering matters: Anthropic validates the LATEST assistant message
  // byte-for-byte ("thinking blocks in the latest assistant message cannot be
  // modified"). Grouping content by category (reasoning / text / tool-call) and
  // emitting them as separate messages is a 400 on multi-iteration runs with
  // thinking enabled. The chat UI reads the conversations plugin's own display
  // projection (`conversations__get`); this function is the LLM-replay
  // projection.
  // Overlays are placed where the live run put them: inside the tool results
  // of the iteration that delivered them (the call a body held, else the
  // iteration's last result), through the engine's own `guidanceByToolCall`,
  // so the model reads the guidance before its next action and a resumed
  // conversation carries the text the live run sent. A tool result, not a
  // message after it: a user message directly after a tool message is a 400 on
  // some Chat Completions APIs. The `<connector-skill>` containment is the
  // per-prompt injection defense; `metadata.connectorSkills` lets the runtime
  // detect an already-surfaced overlay and never re-inject it.
  let responsesEmitted = 0;
  for (const llmResp of run.llmResponses) {
    const emitted = messagesForLlmResponse(
      llmResp,
      run.toolDones,
      run.toolInputs,
      run.llmResponses.length,
      run.skillActivations,
    );
    responsesEmitted++;
    const delivered = run.connectorSkills
      .filter((cs) => cs.afterResponses === responsesEmitted)
      .map((cs) => cs.event);
    messages.push(...withConnectorSkills(emitted, delivered));
  }

  // An overlay recorded before this run produced any `llm.response` has no
  // iteration to sit after, so it lands at the end of the run rather than
  // being dropped — it was delivered, so it should still reach the model.
  // (`afterResponses` is captured as a count that only grows, so it can never
  // exceed the final total; zero is the only unplaceable case.)
  for (const cs of run.connectorSkills) {
    if (cs.afterResponses === 0) messages.push(buildConnectorSkillMessage(cs.event));
  }

  if (run.cancelledAt !== undefined) {
    appendCancelledMarker(messages, runFirstMessage, run.cancelledAt);
  }

  return run.nextIndex;
}

/**
 * Tell the model this run was stopped. The marker goes on the run's last
 * message when that is a text-only assistant message (partial text beside a
 * tool call that never returned, or the orphaned-tool-calls placeholder), and
 * otherwise becomes its own assistant message after the run's tool results, or
 * after the user message when the stop came before any model call returned.
 *
 * An assistant message carrying reasoning is left as it is: Anthropic rejects a
 * latest assistant message whose thinking content differs from what it returned,
 * and a second assistant message after it would be merged into it.
 */
function appendCancelledMarker(
  messages: StoredMessage[],
  runFirstMessage: number,
  ts: string,
): void {
  const last = messages.length > runFirstMessage ? messages[messages.length - 1] : undefined;
  if (last?.role === "assistant") {
    if (last.content.every((c) => c.type === "text")) {
      last.content = [...last.content, { type: "text", text: CANCELLED_RUN_MARKER }];
    }
    return;
  }
  messages.push({
    role: "assistant",
    content: [{ type: "text", text: CANCELLED_RUN_MARKER }],
    timestamp: ts,
    metadata: {
      usage: { inputTokens: 0, outputTokens: 0 },
      llmMs: 0,
      iterations: 0,
    },
  });
}

/** Assistant-message metadata shared by every message derived from one llm.response. */
function baseResponseMetadata(llmResp: LlmResponseEvent, iterations: number) {
  return {
    usage: llmResp.usage,
    model: llmResp.model,
    llmMs: llmResp.llmMs,
    iterations,
    finishReason: llmResp.finishReason,
  };
}

/**
 * Tool-call metadata for the chat UI (input/output rendering). Carried on the
 * assistant message; not part of the LLM replay.
 */
function buildToolCallMeta(
  tc: ToolCallPart,
  toolDones: Map<string, ToolDoneEvent>,
  toolInputs: Map<string, unknown>,
) {
  const done = toolDones.get(tc.toolCallId)!;
  const call = unwrapCall(tc.toolName, parseToolInput(tc.input));
  return {
    id: tc.toolCallId,
    name: call.name,
    input: (toolInputs.get(tc.toolCallId) ?? call.input) as Record<string, unknown>,
    output: done.output,
    ok: done.ok ?? true,
    ms: done.ms ?? 0,
  };
}

/**
 * Build the tool-result message for one executed tool-call. Replays the BOUNDED
 * model view, not the full output: new events carry `modelOutput` (exactly what
 * the model saw live); legacy events without it are bounded here at read time.
 * This stops large tool results from re-entering the prompt at full size on
 * every subsequent run — the primary driver of runaway context growth and
 * cache-write churn.
 */
function buildToolResultMessage(
  tc: ToolCallPart,
  toolDones: Map<string, ToolDoneEvent>,
  fallbackTs: string,
  skillActivations?: Map<string, SkillActivatedEvent>,
): StoredMessage {
  const done = toolDones.get(tc.toolCallId)!;
  // A `nb__use_skill` activation delivered a skill body in THIS tool result.
  // Stamp the dedup marker the engine and runtime scan for — the activation
  // counterpart of a connector overlay's `connectorSkills`. It rides the tool
  // message, so compaction folds it with the body it marks.
  const activation = skillActivations?.get(tc.toolCallId);
  const value = done.modelOutput ?? boundToolResultForModel(done.output);
  return {
    role: "tool",
    content: [
      {
        type: "tool-result" as const,
        toolCallId: tc.toolCallId,
        toolName: tc.toolName,
        // The engine sends a failed call's result as `error-text` (a held call
        // included: nothing ran), so replay does too, byte for byte.
        output: done.ok === false ? { type: "error-text", value } : { type: "text", value },
      },
    ],
    timestamp: done.ts ?? fallbackTs,
    ...(activation || done.schemaRead
      ? {
          metadata: {
            ...(activation
              ? { synthetic: SKILL_ACTIVATED_SYNTHETIC, skill: activation.skillName }
              : {}),
            ...(done.schemaRead ? { schemaRead: done.schemaRead } : {}),
          },
        }
      : {}),
  };
}

/**
 * Step 4a — replay honesty. When an llm.response emitted no real content,
 * decide whether an honesty placeholder is needed and build it. Reasons a turn
 * has no real content:
 *   1. The turn produced reasoning only (extended thinking that ran out of
 *      budget before any visible content).
 *   2. The turn produced literally nothing AND the model didn't end cleanly
 *      (length / content_filter / error).
 *   3. The turn produced tool calls that NEVER executed (process death, abort,
 *      stalled call). Without a placeholder, the next user message lands
 *      directly after the prior user message and Anthropic rejects the
 *      conversation on reload with "model does not support assistant message
 *      prefill".
 *
 * Reasoning content is ONLY usable as the placeholder body when it carries
 * provider metadata that lets it round-trip (e.g. Anthropic's signature).
 * Without that, the AI SDK provider drops the block on the next prompt →
 * content: [] → API 400. For the orphaned-tool-calls case we always use marker
 * text: the reasoning may end mid-tool-call-intent, and the marker is the
 * load-bearing signal to the model on retry.
 *
 * When a turn has both signed and unsigned reasoning blocks, only the signed
 * ones are kept in the placeholder — the reconstructed message accurately
 * reflects what the next call will actually send (the AI SDK provider drops
 * unsigned reasoning with an "unsupported reasoning metadata" warning).
 *
 * Returns null when no placeholder should be emitted.
 */
function buildPlaceholderMessage(
  llmResp: LlmResponseEvent,
  replayContent: ReturnType<typeof normalizeForReplay>,
  hasOrphanedToolCalls: boolean,
  metadata: ReturnType<typeof baseResponseMetadata>,
): StoredMessage | null {
  const reasoningWithMeta = replayContent.filter(
    (c): c is LanguageModelV4ReasoningPart => c.type === "reasoning" && c.providerOptions != null,
  );
  const hasAbnormalFinish = llmResp.finishReason !== "stop";
  const hasAnyReasoning = replayContent.some((c) => c.type === "reasoning");
  const shouldEmitPlaceholder = hasOrphanedToolCalls || hasAnyReasoning || hasAbnormalFinish;

  if (!shouldEmitPlaceholder) return null;

  const placeholderText = hasOrphanedToolCalls
    ? ORPHANED_TOOL_CALLS_MARKER
    : (TRUNCATION_MARKERS[llmResp.finishReason] ?? TRUNCATION_MARKERS.other!);
  const reasoningRoundTrips = !hasOrphanedToolCalls && reasoningWithMeta.length > 0;
  // Inferred type: ReasoningPart[] | [{type:"text",text:string}]. Both are
  // assignable to the assistant variant's content union; an explicit
  // `LanguageModelV4Content[]` annotation here is the wrong type (stream-side,
  // doesn't include `providerOptions`).
  const placeholderContent = reasoningRoundTrips
    ? reasoningWithMeta
    : [{ type: "text" as const, text: placeholderText }];

  return {
    role: "assistant",
    content: placeholderContent,
    timestamp: llmResp.ts,
    metadata,
  };
}

/**
 * Build the messages for one llm.response: on the normal path, one assistant
 * message (original block order, orphaned tool-calls filtered out) followed by
 * one tool-result message per executed tool-call (so role alternation runs
 * assistant→tool→tool→… cleanly). When the turn produced no real content,
 * returns a single honesty placeholder (or nothing). See buildPlaceholderMessage.
 */
function messagesForLlmResponse(
  llmResp: LlmResponseEvent,
  toolDones: Map<string, ToolDoneEvent>,
  toolInputs: Map<string, unknown>,
  iterations: number,
  skillActivations?: Map<string, SkillActivatedEvent>,
): StoredMessage[] {
  const executedToolCalls = llmResp.content.filter(
    (c): c is ToolCallPart => c.type === "tool-call" && toolDones.has(c.toolCallId),
  );
  const totalToolCalls = llmResp.content.filter((c) => c.type === "tool-call").length;
  const hasOrphanedToolCalls = totalToolCalls > executedToolCalls.length;

  // Filter out orphaned tool-calls; preserve all other blocks in their original
  // order. normalizeForReplay then handles the stream→prompt shape mismatches
  // (reasoning providerMetadata→providerOptions, tool-call input string→object).
  const replayContent = normalizeForReplay(
    llmResp.content.filter((c) => c.type !== "tool-call" || toolDones.has(c.toolCallId)),
  );

  const metadata = baseResponseMetadata(llmResp, iterations);

  const hasRealContent =
    replayContent.some((c) => c.type === "text") || executedToolCalls.length > 0;

  if (!hasRealContent) {
    // Orphaned tool-calls (if any) were already filtered out of replayContent;
    // text alongside them would count as real content above, so reaching here
    // means the turn is genuinely empty.
    const placeholder = buildPlaceholderMessage(
      llmResp,
      replayContent,
      hasOrphanedToolCalls,
      metadata,
    );
    return placeholder ? [placeholder] : [];
  }

  const toolCallsMeta = executedToolCalls.map((tc) => buildToolCallMeta(tc, toolDones, toolInputs));
  const messages: StoredMessage[] = [
    {
      role: "assistant",
      content: replayContent,
      timestamp: llmResp.ts,
      metadata: {
        ...metadata,
        ...(toolCallsMeta.length > 0 ? { toolCalls: toolCallsMeta } : {}),
      },
    },
  ];

  for (const tc of executedToolCalls) {
    messages.push(buildToolResultMessage(tc, toolDones, llmResp.ts, skillActivations));
  }

  return messages;
}

/**
 * One iteration's messages with the overlays it delivered placed in its tool
 * results, as the live run placed them. An iteration with no tool result to
 * carry them (its calls never returned) gets each as a message of its own
 * after it.
 */
function withConnectorSkills(
  emitted: StoredMessage[],
  delivered: ConnectorSkillInjectedEvent[],
): StoredMessage[] {
  if (delivered.length === 0) return emitted;
  const toolCallIds = emitted.flatMap((m) =>
    m.role === "tool"
      ? m.content.flatMap((p) => (p.type === "tool-result" ? [p.toolCallId] : []))
      : [],
  );
  const guidance = guidanceByToolCall(toolCallIds, delivered);
  if (guidance.size === 0) return [...emitted, ...delivered.map(buildConnectorSkillMessage)];
  return emitted.map((m) => {
    if (m.role !== "tool") return m;
    const skills = m.content.flatMap((p) =>
      p.type === "tool-result" ? (guidance.get(p.toolCallId)?.skills ?? []) : [],
    );
    if (skills.length === 0) return m;
    return {
      ...m,
      content: m.content.map((p) =>
        p.type === "tool-result" ? withGuidance(p, guidance.get(p.toolCallId)) : p,
      ),
      metadata: { ...m.metadata, connectorSkills: skills },
    };
  });
}

/**
 * Synthesize the message carrying a connector-skill overlay that has no tool
 * result to ride: the overlay body wrapped in `<connector-skill>` containment,
 * tagged with `metadata.synthetic`/`skill` so the runtime detects an
 * already-surfaced overlay and never re-injects it.
 */
function buildConnectorSkillMessage(cs: ConnectorSkillInjectedEvent): StoredMessage {
  return {
    // `user`, not `assistant`: a trailing assistant message is an Anthropic
    // prefill the model continues rather than answers.
    role: "user",
    content: [
      {
        type: "text",
        text: formatConnectorSkillBlock(
          cs.skillName,
          cs.scope,
          cs.skillBody,
          cs.heldToolCallId !== undefined,
        ),
      },
    ],
    timestamp: cs.ts,
    metadata: { synthetic: CONNECTOR_SKILL_SYNTHETIC, skill: cs.skillName },
  };
}

/** The marker {@link ensureRoleAlternation} puts between `prev` and `msg`, if any. */
function markerBetween(prev: StoredMessage, msg: StoredMessage): string | undefined {
  if (msg.role !== "user") return undefined;
  if (prev.role === "tool") return ENDED_ON_TOOL_RESULTS_MARKER;
  const isOverlay = (m: StoredMessage): boolean =>
    m.metadata?.synthetic === CONNECTOR_SKILL_SYNTHETIC;
  if (prev.role === "user" && !(isOverlay(prev) && isOverlay(msg))) return ABANDONED_RUN_MARKER;
  return undefined;
}

/**
 * Invariant pass: a `user` message never follows a `user` message (a gap
 * this pass names) or a `tool` message (a provider requirement). Two adjacent
 * `user` messages are not a provider requirement —
 * `@ai-sdk/anthropic` coalesces consecutive user/tool messages into one block.
 * It is a fidelity one: two user turns in a row means a run produced no
 * response, and replaying that as though the user spoke twice hides the gap
 * from both the model and the reader. The marker names it instead.
 *
 * The per-run step-4a handler covers the cases we've seen in production
 * (orphaned tool-calls, length-truncated empty turns). This pass catches
 * anything we haven't enumerated — e.g. a run scope that emitted zero
 * `llm.response` events because the process died before the model
 * returned. Cheap O(n) scan; the user-after-user case never fires on healthy data.
 *
 * Two connector overlays in a row are exempt. An overlay with no tool result
 * to ride becomes a user-role message but not a user TURN — two delivered
 * together land together, and no response is missing between them, so the
 * marker would assert a failure that did not happen.
 *
 * An overlay followed by a REAL user turn is not exempt: that only happens when
 * a run ended without its closing response, which is precisely what the marker
 * is for, and the live run has no next-turn user message to disagree about.
 *
 * A `user` message after a `tool` message gets {@link ENDED_ON_TOOL_RESULTS_MARKER}:
 * the run ended on its tool results, and some Chat Completions APIs reject that
 * order with a 400 ("Unexpected role 'user' after role 'tool'"). Overlays are
 * not exempt here, since the API rejects any user message in that position.
 * A run that is cancelled is already closed by its own marker.
 */
function ensureRoleAlternation(messages: StoredMessage[]): StoredMessage[] {
  if (messages.length < 2) return messages;

  const result: StoredMessage[] = [];
  for (const msg of messages) {
    const prev = result[result.length - 1];
    const marker = prev ? markerBetween(prev, msg) : undefined;
    if (prev && marker) {
      // Place the synthetic turn 1ms after the previous message so it
      // sorts between the two instead of collapsing onto the
      // next user's timestamp (the UI sorts strictly by `timestamp`, and a
      // tied-timestamp placeholder rendered after the user it precedes
      // looks like the user replied to themselves). Clamp to the next
      // message's timestamp when it's already <1ms ahead — clock skew or
      // tight bursts can produce equal/backwards timestamps.
      const prevTime = Date.parse(prev.timestamp);
      const msgTime = Date.parse(msg.timestamp);
      const placeholderTs =
        Number.isFinite(prevTime) && Number.isFinite(msgTime)
          ? new Date(Math.min(prevTime + 1, msgTime)).toISOString()
          : msg.timestamp;
      result.push({
        role: "assistant",
        content: [{ type: "text" as const, text: marker }],
        timestamp: placeholderTs,
        // Carry minimal metadata so the chat UI can render the same
        // truncation banner it uses for length / content-filter cases.
        // `finishReason: "other"` is the closest enum value — there was no
        // real LLM call, so the categorical reasons (length, error, etc.)
        // don't apply.
        metadata: {
          finishReason: "other",
          usage: { inputTokens: 0, outputTokens: 0 },
          llmMs: 0,
          iterations: 0,
        },
      });
    }
    result.push(msg);
  }
  return result;
}

/**
 * Derive aggregate usage metrics from a list of conversation events.
 * Scans all `llm.response` events and sums tokens, computes total cost.
 */
export function deriveUsageMetrics(events: readonly ConversationEvent[]): UsageMetrics {
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCostUsd = 0;
  let lastModel: string | null = null;

  for (const event of events) {
    if (event.type === "llm.response") {
      totalInputTokens += event.usage.inputTokens;
      totalOutputTokens += event.usage.outputTokens;
      lastModel = event.model;
      totalCostUsd += estimateCost(event.model, event.usage);
    }
  }

  return { totalInputTokens, totalOutputTokens, totalCostUsd, lastModel };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Pass-through projection for user-message content. Preserves text and
 * MCP `resource_link` blocks; drops anything else (defensive — the
 * persisted shape is `UserContentPart[]`, but JSONL is forgiving and a
 * future schema migration shouldn't crash old logs).
 */
function toUserContentPart(c: UserContentPart): UserContentPart[] {
  if (c.type === "text") return [{ type: "text", text: c.text }];
  if (c.type === "resource_link") {
    return [
      {
        type: "resource_link",
        uri: c.uri,
        mimeType: c.mimeType,
        name: c.name,
      },
    ];
  }
  return [];
}
