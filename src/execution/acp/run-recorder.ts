/**
 * An ACP turn, recorded in the run's own event vocabulary.
 *
 * The conversation log and the browser stream read `run.*`, `text.delta`,
 * `llm.done` and `tool.*` events and nothing else. The recorder emits exactly
 * those for an agent the engine never saw, stamped with the door's run id, so
 * neither can tell which runtime ran the turn:
 *
 *  - Message chunks stream as `text.delta`. Thought chunks stream as
 *    `reasoning.delta`. Reasoning persists when the agent closes it with its
 *    provider metadata (`PROVIDER_METADATA_META_KEY` on an empty
 *    `agent_thought_chunk`); otherwise it only streams. A closed block is a
 *    `reasoning` part of its segment, in arrival order among the text, with
 *    empty text when the agent streamed none (redacted thinking). Metadata of
 *    the wrong shape or over `MAX_PROVIDER_METADATA_BYTES` is dropped and
 *    logged, and the block only streams: a bad blob would fail every later
 *    turn of the conversation that replays it.
 *  - A turn is cut into segments, one per model message, and each segment is
 *    one `llm.done` holding the message's text and reasoning, then the
 *    `tool-call`s that end it. That is the shape history replays from
 *    (`reconstructMessages`): one assistant message with every call, then the
 *    calls' results, so a later turn on any runtime reads this one back as
 *    the model wrote it. A segment cut at a
 *    tool call is `transcriptOnly`: usage is known only when the turn ends, so
 *    it is not a model call and nothing counts or prices it.
 *  - Calls that name the same model message (`callStarting`'s `messageId`,
 *    from `MODEL_MESSAGE_ID_META_KEY`) join one segment, however their
 *    dispatch interleaves. Late text or reasoning chunks naming the open
 *    segment's `messageId` stay inside it ahead of its tool calls, and chunks
 *    for an already-closed `messageId` are ignored. The segment is emitted
 *    when anything else arrives: text or reasoning from another message or
 *    with no id, a call from another message or with no id, the turn's end,
 *    or a delivered skill body (`events`). So a message's `llm.done` follows
 *    its calls' `tool.start`, which no reader orders by, and precedes
 *    everything replay places by its position among the run's model messages.
 *    A call with no id is a segment of its own, emitted before its
 *    `tool.start`.
 *  - Tool calls are recorded from the tool projection, which dispatched them,
 *    not from the agent's `tool_call` updates, which describe them.
 *  - Usage is priced per model call when the driver reads the agent's calls
 *    (`AcpOutcome.calls`): each loop call is its own `llm.done`, as the engine
 *    records them, and each summary is billed as the door bills a fold. An agent
 *    that reports only ACP's turn total is priced as one call. A cancelled turn
 *    is priced the same way from what the agent reported of the calls that
 *    finished before the cancel; an agent that never answers the cancel
 *    reports nothing, so nothing is priced.
 *  - A turn that failed on a model call, as its agent reported it, prices the
 *    calls it reported finishing before that one, as a cancelled turn does,
 *    then records `llm.error` and `run.error`: the agent's loop retries a call
 *    before it fails a turn, so the call failed terminally. A cancelled turn,
 *    a spend limit (the gateway refusing the run's budget, not a provider
 *    failing) and a failure that was not a model call's record no `llm.error`.
 *  - A model call carries the `llmMs` its agent reported for it. ACP reports
 *    no per-call timing, and the agent's calls run outside the runtime, so a
 *    call the agent did not time, and a segment that is not a call, carry 0,
 *    which means untimed. Latency consumers skip a call with 0.
 *  - The result carries the turn's text twice: `output`, every message joined,
 *    and `finalText`, the last message alone (`createFinalTextTracker`).
 */

import type * as acp from "@agentclientprotocol/sdk/unstable";
import type { ProviderMetadata, ResponseContent } from "../../conversation/message.ts";
import { log } from "../../observability/log.ts";
import {
  type EventSink,
  type FinishReason,
  PROVIDER_METADATA_META_KEY,
  type RunResult,
  type StopReason,
  type ToolCall,
  type ToolCallRecord,
} from "../../run/types.ts";
import { addUsage, emptyUsage, type TokenUsage } from "../../usage/types.ts";
import { AgentRuntimeError } from "../agent-runtime-error.ts";
import type { ResolvedRun, RunIO } from "../types.ts";
import { AgentConnectionLostError } from "./connection-lost.ts";
import type { AcpModelFailure, AcpOutcome, ReportedModelCall } from "./driver.ts";

/**
 * The most a reasoning block's provider metadata may hold, serialized. It fits
 * Anthropic's redacted thinking and OpenAI's encrypted reasoning content.
 */
export const MAX_PROVIDER_METADATA_BYTES = 128 * 1024;

/** How deep provider metadata may nest below the provider key. */
const MAX_PROVIDER_METADATA_DEPTH = 8;

export interface AcpRunRecorder {
  start(): void;
  /** One `session/update` from the agent. */
  update(update: acp.SessionUpdate): void;
  /**
   * The tool projection is about to run a call: record it in the segment of
   * the model message it came from (`messageId`, when the agent names one),
   * or, with none, close the segment it ends.
   */
  callStarting(call: ToolCall, messageId?: string): void;
  /**
   * The sink the tool projection records through. A delivered skill body
   * (`connector.skill.injected`) emits the open segment first: replay places
   * a body in the tool results of the model message recorded before it.
   */
  readonly events: EventSink;
  /** The turn ended with a response, and what the driver read from it. */
  finish(response: acp.PromptResponse, outcome: AcpOutcome, toolCalls: ToolCallRecord[]): RunResult;
  /**
   * The turn ended without a response, stopped rather than failed: a spend
   * limit (`spendAccountId` naming it) refused its next model call. What the
   * agent reported of the turn before that is recorded as `finish` records it.
   */
  stopped(
    stop: { stopReason: StopReason; spendAccountId?: string },
    outcome: AcpOutcome,
    toolCalls: ToolCallRecord[],
  ): RunResult;
  /**
   * The turn was cancelled. The model calls the agent reported finishing
   * before the cancel (`outcome`, else ACP's turn total on `response`) are
   * priced, since they were made and billed. What the agent had written goes to
   * the door (`RunIO.stoppedWith`).
   */
  cancelled(response?: acp.PromptResponse, outcome?: AcpOutcome): void;
  /**
   * The turn failed. When a model call failed it (`modelFailed`, the agent's
   * report), the calls the agent reported finishing before it are priced, as
   * they were made and billed, and the failed call is recorded as `llm.error`.
   */
  failed(err: unknown, modelFailed?: AcpModelFailure): void;
  /** Whether the run's end (`run.done` or `run.error`) has been recorded. */
  ended(): boolean;
}

export function createAcpRunRecorder(
  run: ResolvedRun,
  io: Pick<RunIO, "events" | "billSummary" | "stoppedWith">,
  /** The model the run is recorded under: the runtime's own, when it brings one. */
  model: string = run.config.model,
): AcpRunRecorder {
  const { events } = io;
  const { runId } = run;
  const started = performance.now();
  // The segment's parts in arrival order: closed parts, then the text and the
  // reasoning still streaming. Reasoning joins the parts only when the agent
  // closes it with its metadata; until then it is held apart, and dropped when
  // anything else arrives first.
  let segmentParts: ResponseContent[] = [];
  let segmentText = "";
  let thought: string | undefined;
  let thoughtMessageId: string | undefined;
  // The segment of the model message whose calls are still arriving. Carries
  // any in-flight thought buffer for the same messageId so a call that arrives
  // ahead of the closing thought chunk does not drop its prefix.
  let open: { messageId: string; content: ResponseContent[]; thought?: string } | undefined;
  // Model message ids whose segments have already been emitted, so a late chunk
  // for one never closes the next message or leaks into its segment.
  const closedMessageIds = new Set<string>();
  // The run's whole reply, joined the way the engine joins its turns.
  let output = "";
  const finalText = createFinalTextTracker();
  let segments = 0;
  let ended = false;

  const messageIdOf = (id: string | null | undefined): string | undefined =>
    typeof id === "string" && id.length > 0 ? id : undefined;

  const appendOutput = (text: string, separate: boolean) => {
    if (!text) return;
    if (separate && output.length > 0 && !output.endsWith("\n")) output += "\n\n";
    output += text;
  };

  const insertBeforeToolCalls = (content: ResponseContent[], part: ResponseContent) => {
    const firstCall = content.findIndex((p) => p.type === "tool-call");
    if (firstCall < 0) content.push(part);
    else content.splice(firstCall, 0, part);
  };

  const emitSegment = (
    content: ResponseContent[],
    usage: TokenUsage,
    finish: FinishReason,
    callModel: string = model,
    llmMs = 0,
  ) => {
    segments++;
    events.emit({
      type: "llm.done",
      data: {
        runId,
        model: callModel,
        content,
        usage,
        llmMs,
        finishReason: finish,
      },
    });
  };

  // A segment cut before the turn's usage is known: replayed, but not a model
  // call, so usage consumers neither count nor price it.
  const emitTranscript = (content: ResponseContent[], finish: FinishReason) => {
    segments++;
    events.emit({
      type: "llm.done",
      data: {
        runId,
        model,
        content,
        usage: emptyUsage(),
        llmMs: 0,
        finishReason: finish,
        transcriptOnly: true,
      },
    });
  };

  // A model call's usage on its own, for a call whose content an earlier
  // segment already recorded: priced, but no segment of its own. Empty content
  // with finish `stop` replays as nothing (`reconstructMessages`); any other
  // finish would replay as a truncation marker.
  const emitUsage = (callModel: string, usage: TokenUsage, llmMs = 0) => {
    events.emit({
      type: "llm.done",
      data: {
        runId,
        model: callModel,
        content: [],
        usage,
        llmMs,
        finishReason: "stop",
      },
    });
  };

  // The model message whose calls were arriving is complete: record it.
  const closeMessage = () => {
    if (!open) return;
    const { messageId, content } = open;
    open = undefined;
    closedMessageIds.add(messageId);
    emitTranscript(content, "tool-calls");
  };

  const closeText = () => {
    if (!segmentText) return;
    appendOutput(segmentText, true);
    segmentParts.push({ type: "text", text: segmentText });
    segmentText = "";
  };

  // The agent closed the reasoning it was streaming (or, with none, a block it
  // could not show: redacted thinking) and sent the block's metadata.
  const closeReasoning = (sent: unknown) => {
    const text = thought ?? "";
    thought = undefined;
    thoughtMessageId = undefined;
    const checked = providerMetadataOf(sent);
    if ("rejected" in checked) {
      log.warn("[execution] ACP reasoning metadata dropped; the block only streams", {
        runId,
        reason: checked.rejected,
      });
      return;
    }
    closeText();
    finalText.blockEnded();
    segmentParts.push({ type: "reasoning", text, providerMetadata: checked.metadata });
  };

  // A thought chunk streams its text; one carrying the metadata closes the
  // block, and an empty closer streams nothing of its own.
  const onThought = (text: string, meta: acp.ContentChunk["_meta"], msgId?: string) => {
    const closing = meta?.[PROVIDER_METADATA_META_KEY];
    if (text || closing === undefined) {
      thought = (thought ?? "") + text;
      thoughtMessageId = msgId;
      events.emit({ type: "reasoning.delta", data: { runId, text } });
    }
    if (closing !== undefined) closeReasoning(closing);
  };

  // A late text chunk for the open tool-call segment stays inside that segment
  // ahead of its tool calls instead of leaking into the next message.
  const appendLateTextToOpen = (text: string) => {
    if (!open) return;
    open.thought = undefined;
    if (text) {
      const firstCall = open.content.findIndex((p) => p.type === "tool-call");
      const before = firstCall < 0 ? open.content.at(-1) : open.content[firstCall - 1];
      if (before?.type === "text") {
        before.text += text;
        appendOutput(text, false);
      } else {
        insertBeforeToolCalls(open.content, { type: "text", text });
        appendOutput(text, true);
      }
    }
    events.emit({ type: "text.delta", data: { runId, text } });
  };

  // A late thought chunk or closer for the open tool-call segment stays inside
  // that segment ahead of its tool calls, preserving any thought prefix buffered
  // before the tool call arrived.
  const appendLateThoughtToOpen = (text: string, meta: acp.ContentChunk["_meta"]) => {
    if (!open) return;
    const closing = meta?.[PROVIDER_METADATA_META_KEY];
    if (text || closing === undefined) {
      open.thought = (open.thought ?? "") + text;
      events.emit({ type: "reasoning.delta", data: { runId, text } });
    }
    if (closing === undefined) return;
    const thoughtText = open.thought ?? "";
    open.thought = undefined;
    const checked = providerMetadataOf(closing);
    if ("rejected" in checked) {
      log.warn("[execution] ACP reasoning metadata dropped; the block only streams", {
        runId,
        reason: checked.rejected,
      });
      return;
    }
    finalText.blockEnded();
    insertBeforeToolCalls(open.content, {
      type: "reasoning",
      text: thoughtText,
      providerMetadata: checked.metadata,
    });
  };

  const handleMessageChunk = (text: string, rawMessageId: string | null | undefined) => {
    const msgId = messageIdOf(rawMessageId);
    if (msgId !== undefined && open?.messageId === msgId) {
      finalText.text(text, msgId);
      appendLateTextToOpen(text);
      return;
    }
    if (msgId !== undefined && closedMessageIds.has(msgId)) {
      log.debug("execution", "[acp] dropped late message chunk for closed segment", {
        runId,
        messageId: msgId,
      });
      return;
    }
    closeMessage();
    thought = undefined;
    thoughtMessageId = undefined;
    finalText.text(text, msgId);
    segmentText += text;
    events.emit({ type: "text.delta", data: { runId, text } });
  };

  const handleThoughtChunk = (
    text: string,
    meta: acp.ContentChunk["_meta"],
    rawMessageId: string | null | undefined,
  ) => {
    const msgId = messageIdOf(rawMessageId);
    if (msgId !== undefined && open?.messageId === msgId) {
      appendLateThoughtToOpen(text, meta);
      return;
    }
    if (msgId !== undefined && closedMessageIds.has(msgId)) {
      log.debug("execution", "[acp] dropped late thought chunk for closed segment", {
        runId,
        messageId: msgId,
      });
      return;
    }
    closeMessage();
    onThought(text, meta, msgId);
  };

  // The segment's content, in arrival order. Reasoning still open was never
  // closed with its metadata, so it only streamed unless handed off to an open
  // segment for the same model message.
  const takeContent = (
    forMessageId?: string,
  ): { content: ResponseContent[]; carriedThought: string | undefined } => {
    closeText();
    const carriedThought =
      forMessageId !== undefined && thought !== undefined && thoughtMessageId === forMessageId
        ? thought
        : undefined;
    thought = undefined;
    thoughtMessageId = undefined;
    const content = segmentParts;
    segmentParts = [];
    return { content, carriedThought };
  };

  // The turn's closing segment and its usage: each reported model call priced
  // on its own, as the engine records them, or ACP's turn total on the last
  // segment. Summaries are billed as the door bills a fold.
  const recordUsage = (
    turnTotal: TokenUsage,
    outcome: AcpOutcome,
    content: ResponseContent[],
    finishReason: FinishReason,
  ): { usage: TokenUsage; iterations: number } => {
    const reported = outcome.calls ?? [];
    for (const call of reported) {
      if (call.purpose === "summary") io.billSummary(call.model, call.usage, callMs(call));
    }
    const loopCalls = reported.filter((c) => c.purpose === "turn");
    const last = loopCalls.at(-1);
    if (last) {
      for (const call of loopCalls.slice(0, -1)) emitUsage(call.model, call.usage, callMs(call));
      emitSegment(content, last.usage, finishReason, last.model, callMs(last));
      return { usage: sumUsage(loopCalls), iterations: loopCalls.length };
    }
    const usage = turnTotal;
    if (content.length > 0 || segments === 0 || usage.inputTokens + usage.outputTokens > 0) {
      emitSegment(content, usage, finishReason);
    }
    return { usage, iterations: segments };
  };

  // The usage of a turn that ended without its answer (cancelled, or failed on
  // a model call): each reported model call priced on its own with no content,
  // which replays as nothing, so the turn replays the same whether or not its
  // agent reported usage. ACP's turn total stands in for an agent that reports
  // no calls. Returns how many loop calls were reported.
  const recordUnansweredUsage = (turnTotal: TokenUsage, outcome: AcpOutcome): number => {
    const reported = outcome.calls ?? [];
    for (const call of reported) {
      if (call.purpose === "summary") io.billSummary(call.model, call.usage, callMs(call));
    }
    const loopCalls = reported.filter((c) => c.purpose === "turn");
    for (const call of loopCalls) emitUsage(call.model, call.usage, callMs(call));
    if (loopCalls.length === 0 && turnTotal.inputTokens + turnTotal.outputTokens > 0) {
      emitUsage(model, turnTotal);
    }
    return loopCalls.length;
  };

  const done = (stopReason: StopReason, iterations = segments) => {
    ended = true;
    events.emit({
      type: "run.done",
      data: { runId, stopReason, iterations, totalMs: performance.now() - started },
    });
  };

  return {
    start() {
      const { messages, tools, system } = run;
      events.emit({
        type: "run.start",
        data: {
          runId,
          model,
          maxIterations: run.config.maxIterations,
          maxOutputTokens: run.config.maxOutputTokens,
          maxInputTokens: run.config.maxInputTokens,
          toolCount: tools.length,
          toolNames: tools.map((t) => t.name),
          systemPromptLength: system.length,
          systemPrompt: system,
          messageCount: messages.length,
          messageRoles: messages.map((m) => m.role),
          estimatedMessageTokens: Math.ceil(JSON.stringify(messages).length / 4),
        },
      });
      const meta = run.config.runMetadata;
      if (meta?.skillsLoaded) {
        events.emit({ type: "skills.loaded", data: { runId, ...meta.skillsLoaded } });
      }
      if (meta?.contextAssembled) {
        events.emit({ type: "context.assembled", data: { runId, ...meta.contextAssembled } });
      }
    },

    update(update) {
      switch (update.sessionUpdate) {
        case "agent_message_chunk":
          if (update.content.type === "text") {
            handleMessageChunk(update.content.text, update.messageId);
          }
          return;
        case "agent_thought_chunk":
          if (update.content.type === "text") {
            handleThoughtChunk(update.content.text, update._meta, update.messageId);
          }
          return;
        case "tool_call":
        case "tool_call_update":
          if (update.sessionUpdate === "tool_call") finalText.messageEnded();
          // The projection records every call that reached a NimbleBrain tool.
          // A call it never saw ran inside the agent, outside the platform.
          log.debug("execution", `[acp] agent ${update.sessionUpdate} ${update.toolCallId}`, {
            runId,
            status: update.status ?? undefined,
          });
          return;
        default:
          return;
      }
    },

    callStarting(call, messageId) {
      finalText.messageEnded();
      const part: ResponseContent = {
        type: "tool-call",
        toolCallId: call.id,
        toolName: call.name,
        input: JSON.stringify(call.input),
      };
      // Stay in the open segment while this message's calls (and any late
      // same-id chunks) arrive; chunks for closed ids were ignored, and
      // anything else already closed `open`.
      if (open && messageId !== undefined && open.messageId === messageId) {
        open.content.push(part);
        return;
      }
      closeMessage();
      const { content: prior, carriedThought } = takeContent(messageId);
      const content = [...prior, part];
      if (messageId === undefined) emitTranscript(content, "tool-calls");
      else
        open = {
          messageId,
          content,
          ...(carriedThought !== undefined ? { thought: carriedThought } : {}),
        };
    },

    events: {
      emit(event) {
        if (event.type === "connector.skill.injected") closeMessage();
        events.emit(event);
      },
    },

    finish(response, outcome, toolCalls) {
      closeMessage();
      const stopReason = outcome.stopReason ?? stopReasonOf(response.stopReason);
      const finishReason = finishReasonOf(response.stopReason);
      const { usage, iterations } = recordUsage(
        usageOf(response),
        outcome,
        takeContent().content,
        finishReason,
      );
      done(stopReason, iterations);
      return {
        output,
        finalText: finalText.latest(),
        toolCalls,
        iterations,
        usage,
        llmMs: performance.now() - started,
        stopReason,
        finishReason,
        finishReasonRaw: response.stopReason,
      };
    },

    stopped(stop, outcome, toolCalls) {
      closeMessage();
      // A stop mid-turn replays as cut short, as a cancelled turn does.
      const { usage, iterations } = recordUsage(
        emptyUsage(),
        outcome,
        takeContent().content,
        "other",
      );
      done(stop.stopReason, iterations);
      return {
        output,
        finalText: finalText.latest(),
        toolCalls,
        iterations,
        usage,
        llmMs: performance.now() - started,
        stopReason: stop.stopReason,
        ...(stop.spendAccountId !== undefined ? { spendAccountId: stop.spendAccountId } : {}),
      };
    },

    cancelled(response, outcome = {}) {
      closeMessage();
      const loopCalls = recordUnansweredUsage(response ? usageOf(response) : emptyUsage(), outcome);
      const { content } = takeContent();
      if (content.length > 0) emitTranscript(content, "other");
      io.stoppedWith?.(finalText.latest());
      done("cancelled", loopCalls > 0 ? loopCalls : segments);
    },

    ended: () => ended,

    failed(err, modelFailed) {
      closeMessage();
      ended = true;
      if (modelFailed) {
        recordUnansweredUsage(emptyUsage(), modelFailed.outcome);
        events.emit({ type: "llm.error", data: { runId, model } });
      }
      events.emit({
        type: "run.error",
        data: {
          runId,
          error: err instanceof Error ? err.message : String(err),
          type: err instanceof Error ? err.constructor.name : typeof err,
          ...agentFailureCode(err),
        },
      });
    },
  };
}

/**
 * The text of the turn's last model message that wrote any, apart from the
 * segments: a segment is cut only by a call that reached the projection, and a
 * message also ends at a call that never does (one the agent refused, or ran
 * itself).
 *
 * A chunk that names its message belongs to that message, wherever it arrives.
 * A chunk that names none continues the current message until a tool call ends
 * it. A blank message is passed over, so a turn stopped on a tool call, or
 * closed with nothing to add, keeps the last thing the agent wrote.
 */
function createFinalTextTracker() {
  let written = "";
  let current: { id?: string; text: string; ended: boolean; blockEnded: boolean } = {
    text: "",
    ended: false,
    blockEnded: false,
  };
  const latest = () => (current.text.trim() ? current.text : written);
  return {
    text(text: string, messageId: string | undefined): void {
      if (!text) return;
      const continues = messageId === undefined ? !current.ended : messageId === current.id;
      if (!continues) {
        written = latest();
        current = { id: messageId, text: "", ended: false, blockEnded: false };
      }
      // Text blocks of one message are joined as `output` joins them.
      if (current.blockEnded && current.text && !current.text.endsWith("\n")) {
        current.text += "\n\n";
      }
      current.blockEnded = false;
      current.text += text;
    },
    /** Reasoning closed: text after it is another block of the same message. */
    blockEnded(): void {
      current.blockEnded = true;
    },
    /** A tool call started, which ends a message whose chunks name none. */
    messageEnded(): void {
      current.ended = true;
    },
    latest,
  };
}

/**
 * The code of a failure the agent runtime itself caused, for `run.error`'s
 * `code`: what an operator alerts on (`nb_agent_runtime_failures_total`).
 */
function agentFailureCode(err: unknown): { code?: string } {
  if (err instanceof AgentRuntimeError || err instanceof AgentConnectionLostError) {
    return { code: err.code };
  }
  return {};
}

/** ACP's stop reason in the engine's terms, for an agent that reports none of its own. */
function stopReasonOf(stop: acp.StopReason): StopReason {
  switch (stop) {
    case "end_turn":
      return "complete";
    case "max_tokens":
      return "length";
    case "max_turn_requests":
      return "max_iterations";
    case "refusal":
      return "content_filter";
    case "cancelled":
      return "cancelled";
    default:
      return "other";
  }
}

function finishReasonOf(stop: acp.StopReason): FinishReason {
  switch (stop) {
    case "end_turn":
      return "stop";
    case "max_tokens":
      return "length";
    case "refusal":
      return "content-filter";
    default:
      return "other";
  }
}

/**
 * The wall time an agent reported for a call, whole milliseconds. A value that
 * is not a positive finite number is untimed (0): the agent's report is input,
 * and a latency consumer reads 0 as unknown.
 */
function callMs(call: ReportedModelCall): number {
  const ms = call.llmMs;
  return typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0;
}

function sumUsage(calls: { usage: TokenUsage }[]): TokenUsage {
  const total = emptyUsage();
  for (const call of calls) addUsage(total, call.usage);
  return total;
}

/** The turn's usage, when the agent reports it (an unstable ACP field). */
function usageOf(response: acp.PromptResponse): TokenUsage {
  const u = response.usage;
  if (!u) return emptyUsage();
  return {
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    cacheReadTokens: u.cachedReadTokens ?? 0,
    cacheWriteTokens: u.cachedWriteTokens ?? 0,
    reasoningTokens: u.thoughtTokens ?? 0,
  };
}

/**
 * A reasoning block's provider metadata, if it is one: a plain JSON object of
 * provider key to JSON object, nested at most `MAX_PROVIDER_METADATA_DEPTH`
 * below the key and at most `MAX_PROVIDER_METADATA_BYTES` serialized. The
 * value is kept as the agent sent it; nothing in it is read.
 */
function providerMetadataOf(value: unknown): { metadata: ProviderMetadata } | { rejected: string } {
  if (!isPlainObject(value) || Object.keys(value).length === 0) {
    return { rejected: "not an object of provider keys" };
  }
  for (const entry of Object.values(value)) {
    if (!isPlainObject(entry)) return { rejected: "a provider's entry is not an object" };
    if (!isJson(entry, MAX_PROVIDER_METADATA_DEPTH)) {
      return { rejected: "not plain JSON, or nested too deep" };
    }
  }
  const bytes = Buffer.byteLength(JSON.stringify(value));
  if (bytes > MAX_PROVIDER_METADATA_BYTES) return { rejected: `${bytes} bytes, over the cap` };
  return { metadata: value as ProviderMetadata };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Whether `value` is JSON with containers nested no more than `depth` deep. */
function isJson(value: unknown, depth: number): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (depth <= 0) return false;
  if (Array.isArray(value)) return value.every((v) => isJson(v, depth - 1));
  if (!isPlainObject(value)) return false;
  return Object.values(value).every((v) => isJson(v, depth - 1));
}
