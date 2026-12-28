import { dispatchRunEvent, type RunEventHandlers } from "../run/event-dispatch.ts";
import type {
  ConnectorHealthPayload,
  LlmDonePayload,
  RunDonePayload,
  RunErrorPayload,
  ToolDonePayload,
  ToolStartPayload,
} from "../run/events.ts";
import type { EventSink, RunEvent } from "../run/types.ts";

/** Logs the start of a run. */
function logRunStart(): void {
  console.error("[run] run started");
}

/** Logs a tool invocation, noting the UI resource when the tool declares one. */
function logToolStart(data: ToolStartPayload): void {
  console.error(
    `[run] tool.start: ${data.name}${data.resourceUri ? ` (ui: ${data.resourceUri})` : ""}`,
  );
}

/**
 * Logs a tool completion with its ok/error status and duration, then the
 * result's size in characters, and what the model was shown when bounding cut
 * it. The size trails the closing parenthesis so a reader matching
 * `(ok|error, Nms)` keeps matching.
 */
function logToolDone(data: ToolDonePayload): void {
  const toModel = data.modelOutput !== undefined ? `, ${data.modelOutput.length} to model` : "";
  console.error(
    `[run] tool.done: ${data.name} (${data.ok ? "ok" : "error"}, ${Math.round(data.ms)}ms) ${data.output.length} chars${toModel}`,
  );
}

/** Logs an LLM call completion with token usage and latency. */
function logLlmDone(data: LlmDonePayload): void {
  // A transcript segment of an external agent's turn is not a call; the calls
  // it reported arrive as their own `llm.done`.
  if (data.transcriptOnly) return;
  console.error(
    `[run] llm.done: ${data.model} (${data.usage.inputTokens} in, ${data.usage.outputTokens} out, ${Math.round(data.llmMs)}ms)`,
  );
}

/** Logs the run's terminal stop reason. */
function logRunDone(data: RunDonePayload): void {
  console.error(`[run] run done: ${data.stopReason}`);
}

/** Logs a run failure. */
function logRunError(data: RunErrorPayload): void {
  console.error(`[run] error: ${data.error}`);
}

/**
 * Logs a connector source's liveness change. A crash prints on the same
 * `[run] error:` line as a run failure, which is what log queries for a
 * crashed source match; a restart is a recovery and prints as one.
 */
function logConnectorHealth(data: ConnectorHealthPayload): void {
  if (data.event === "source.restarted") {
    console.error(`[run] source restarted: ${data.source}`);
    return;
  }
  console.error(`[run] error: ${data.error ?? data.event}`);
}

/**
 * Per-event-type log handlers. Event types absent from this map are
 * intentionally not logged — e.g. `text.delta`, which is too noisy.
 */
const HANDLERS: RunEventHandlers = {
  "run.start": logRunStart,
  "tool.start": logToolStart,
  "tool.done": logToolDone,
  "llm.done": logLlmDone,
  "run.done": logRunDone,
  "run.error": logRunError,
  "connector.health": logConnectorHealth,
};

/** Logs run events to stderr. Useful for CLI/development. */
export class ConsoleEventSink implements EventSink {
  emit(event: RunEvent): void {
    dispatchRunEvent(HANDLERS, event);
  }
}
