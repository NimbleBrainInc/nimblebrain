/**
 * The driver for nimblebrain-agent, NimbleBrain's agent loop as a standalone
 * ACP agent. Its workers are dialed like any other (`../http-connection.ts`);
 * this is what nimblebrain-agent takes beyond ACP.
 *
 * NimbleBrain imports nothing of nimblebrain-agent. The driver speaks its
 * documented session options (`nimblebrain-agent/session` on `session/new`:
 * history, model, limits, compaction) and reads its documented response keys.
 * The system prompt and the turn's model access go by ACP's own fields, which
 * the generic runtime sends (`../standard-fields.ts`) and the agent takes.
 *
 * - It takes the turn's model credential per session (`providers/set`), which
 *   the door mints when the run starts.
 * - The agent's tools are the run's projection alone.
 */

import type { Message } from "../../../conversation/message.ts";
import { log } from "../../../observability/log.ts";
import type { ResolvedRun } from "../../types.ts";
import {
  type AcpDriver,
  type AcpModelFailure,
  type AcpOutcome,
  knownStopReason,
  type ReportedModelCall,
} from "../driver.ts";
import { userMessageToPrompt } from "../transcript.ts";
import {
  AGENT_CONTRACT_META_KEY,
  contractError,
  contractRefusal,
  contractValidator,
} from "./nimblebrain-agent-contract.ts";

/** nimblebrain-agent's session options key (its README, "Session options"). */
export const AGENT_SESSION_META_KEY = "nimblebrain-agent/session";

/** nimblebrain-agent's response keys: its own stop reason, and the turn's model calls. */
export const AGENT_STOP_REASON_META_KEY = "nimblebrain-agent/stopReason";
export const AGENT_USAGE_META_KEY = "nimblebrain-agent/usage";

/** nimblebrain-agent's error key: the model call that failed the turn, as `{ status, reason? }`. */
export const AGENT_MODEL_ERROR_KEY = "nimblebrain-agent/modelError";

export function createNimbleBrainAgentDriver(): AcpDriver {
  return {
    capabilities: { modelCredential: "session" },
    toolSurface: "projection",
    admit: (init) => contractRefusal(init._meta?.[AGENT_CONTRACT_META_KEY]),
    describe: (init) => announcedContract(init._meta?.[AGENT_CONTRACT_META_KEY]),
    sessionMeta: (run) => agentSessionMeta(run),
    prompt: agentPrompt,
    outcome: agentOutcome,
    modelFailure: agentModelFailure,
  };
}

/**
 * The contract version the agent announces, for a person to read beside
 * whether it is admitted. Kept short: it is the agent's own text.
 */
export function announcedContract(announced: unknown): { contract?: string } {
  return typeof announced === "string" && announced.trim()
    ? { contract: announced.trim().slice(0, 32) }
    : {};
}

/** The session options for one run, in nimblebrain-agent's documented shape. */
export function agentSessionMeta(run: ResolvedRun): Record<string, unknown> {
  return {
    [AGENT_SESSION_META_KEY]: {
      history: encodeHistory(priorMessages(run)),
      model: run.config.model,
      maxIterations: run.config.maxIterations,
      maxInputTokens: run.config.maxInputTokens,
      maxOutputTokens: run.config.maxOutputTokens,
      // The gateway's grant as the session's token budget, so the agent stops
      // short of it with an answer rather than being refused mid-task. Sent to
      // a 1.0 agent too, which ignores an option its contract does not name.
      ...(run.tokenBudget !== undefined ? { tokenBudget: run.tokenBudget } : {}),
      ...(run.config.thinking ? { thinking: run.config.thinking } : {}),
      compaction: run.compaction ?? false,
    },
  };
}

/** The turn's opening prompt: the latest message, the history having gone in the session options. */
export function agentPrompt(run: ResolvedRun) {
  const latest = run.messages.at(-1);
  return latest?.role === "user" ? userMessageToPrompt(latest) : [];
}

/**
 * What nimblebrain-agent reports beyond ACP: its stop reason, and every model
 * call of the turn. The report is the agent's, so it is read through its
 * contract: what does not match is logged and left out, never trusted, and
 * never fails the turn.
 */
export function agentOutcome(response: { _meta?: Record<string, unknown> | null }): AcpOutcome {
  const meta = response._meta ?? {};
  const report = contractValidator("PromptResponseMeta");
  if (!report(meta)) {
    log.warn("[execution] nimblebrain-agent's turn report does not match its contract", {
      error: contractError(report),
    });
  }
  const stopReason = knownStopReason(meta[AGENT_STOP_REASON_META_KEY]);
  const calls = reportedCalls(meta);
  return { ...(stopReason ? { stopReason } : {}), ...(calls ? { calls } : {}) };
}

/**
 * The model call that failed nimblebrain-agent's turn, from its `session/prompt`
 * error's `data`: the call's status and reason, and the turn's usage before it
 * under the same key as on a response.
 */
export function agentModelFailure(err: unknown): AcpModelFailure | undefined {
  const data = (err as { data?: unknown } | null)?.data;
  if (!data || typeof data !== "object") return undefined;
  const meta = data as Record<string, unknown>;
  const failure = meta[AGENT_MODEL_ERROR_KEY];
  const validFailure = contractValidator("ModelCallFailure");
  if (failure === undefined) return undefined;
  if (!validFailure(failure)) {
    log.warn("[execution] nimblebrain-agent's model error does not match its contract", {
      error: contractError(validFailure),
    });
    return undefined;
  }
  const { status, reason, kind } = failure as { status: number; reason?: string; kind?: string };
  const calls = reportedCalls(meta);
  return {
    status,
    ...(reason !== undefined ? { reason } : {}),
    ...(kind !== undefined ? { kind } : {}),
    outcome: calls ? { calls } : {},
  };
}

/** The model calls a report lists that match the contract; one that does not is logged and left out. */
function reportedCalls(meta: Record<string, unknown>): ReportedModelCall[] | undefined {
  const usage = meta[AGENT_USAGE_META_KEY] as { calls?: unknown } | undefined;
  if (!Array.isArray(usage?.calls)) return undefined;
  const call = contractValidator("ModelCallUsage");
  const valid: ReportedModelCall[] = [];
  for (const value of usage.calls) {
    if (call(value)) valid.push(value as ReportedModelCall);
    else
      log.warn("[execution] nimblebrain-agent reported a model call outside its contract", {
        error: contractError(call),
      });
  }
  return valid;
}

/**
 * History in nimblebrain-agent's documented encoding: JSON, with a file part's bytes as
 * `{ "__nb_agent_bytes": <base64> }`.
 */
export function encodeHistory(messages: Message[]): string {
  return JSON.stringify(messages, (_key, value) =>
    value instanceof Uint8Array
      ? { __nb_agent_bytes: Buffer.from(value).toString("base64") }
      : value,
  );
}

function priorMessages(run: ResolvedRun): Message[] {
  return run.messages.at(-1)?.role === "user" ? run.messages.slice(0, -1) : run.messages;
}
