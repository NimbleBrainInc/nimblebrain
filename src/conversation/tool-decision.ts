import { randomUUID } from "node:crypto";
import { boundToolResultForModel } from "../engine/content-helpers.ts";
import { log as logger } from "../observability/log.ts";
import type {
  ApprovalDecidedEvent,
  ApprovalRequestedEvent,
  ApprovalResultEvent,
  ConversationEvent,
} from "./types.ts";

/**
 * A person's decision on a tool call that waits in a conversation (ADR-0079). The
 * request carries the host's own id and the arguments as checked, because a
 * provider's tool-call id can repeat and its arguments are not what is sent. The
 * decision is appended on the `expectedSeq` it was judged at, so one lands per
 * request and an approval sends the request's call at most once.
 *
 * A decision does not use the store's queued append, which sends a batch again
 * after a `seq_conflict`. Here a conflict means reading and judging again.
 */

export const APPROVAL_REQUESTED = "ai.nimblebrain.tool.approval_requested";
export const APPROVAL_DECIDED = "ai.nimblebrain.tool.approval_decided";
export const APPROVAL_RESULT = "ai.nimblebrain.tool.approval_result";

type Event = ConversationEvent;

/** The call an approval sends: exactly what the card shows. */
export interface HeldCall {
  name: string;
  input: Record<string, unknown>;
}

/** What a decision needs of a conversation, bound to one owner's scope. */
export interface DecisionLog {
  /** Every stored event, all pages of one snapshot, and that snapshot's last `seq`. */
  read(): Promise<{ events: Event[]; lastSeq: number }>;
  /** Append on `expectedSeq`. Throws `SeqConflict`, having written nothing, when it is not the last. */
  append(events: Event[], expectedSeq: number): Promise<void>;
  /** The store's ordinary append. Safe for a result: only the stored decision's sender writes one. */
  record(event: Event): Promise<void>;
}

/** The append was judged against a conversation that has moved, or its answer was lost. */
export class SeqConflict extends Error {}

/** What a send came to. `unknown`: it may have happened. */
export type SendOutcome =
  | { state: "succeeded" | "failed"; output: string }
  | { state: "refused" | "unknown"; output?: string };

export type Decided =
  | { outcome: "not_pending" | "already_decided" | "declined" }
  | { outcome: "sent"; result: SendOutcome };

const MAX_ATTEMPTS = 5;

export function approvalRequest(
  call: HeldCall,
  origin: { runId: string; toolCallId: string },
  connector: ApprovalRequestedEvent["connector"],
): ApprovalRequestedEvent {
  return {
    ts: new Date().toISOString(),
    type: APPROVAL_REQUESTED,
    requestId: randomUUID(),
    ...origin,
    name: call.name,
    connector,
    input: call.input,
  };
}

/** The request with this id, if the conversation holds one. */
export function approvalRequestOf(
  events: readonly Event[],
  requestId: string,
): ApprovalRequestedEvent | undefined {
  return requestOf([...events], requestId);
}

function requestOf(events: Event[], requestId: string) {
  return events.find(
    (e): e is ApprovalRequestedEvent => e.type === APPROVAL_REQUESTED && e.requestId === requestId,
  );
}
function decisionOf(events: Event[], requestId: string) {
  return events.find(
    (e): e is ApprovalDecidedEvent => e.type === APPROVAL_DECIDED && e.requestId === requestId,
  );
}
function resultOf(events: Event[], requestId: string) {
  return events.find(
    (e): e is ApprovalResultEvent => e.type === APPROVAL_RESULT && e.requestId === requestId,
  );
}

/** What the stored events say of this decision: the request to send, a reason not to, or not yet decided. */
function judged(
  events: Event[],
  d: Omit<ApprovalDecidedEvent, "ts" | "type">,
): ApprovalRequestedEvent | "not_pending" | "already_decided" | "undecided" {
  const request = requestOf(events, d.requestId);
  if (!request) return "not_pending";
  const decided = decisionOf(events, d.requestId);
  // An append whose answer was lost may have landed: the id says it is this one.
  if (!decided) return "undecided";
  return decided.decisionId === d.decisionId ? request : "already_decided";
}

/**
 * Store this decision as the request's only one, and answer the request. Each
 * attempt reads and judges again; the read after the last attempt only judges,
 * since that append's answer may be lost though it landed.
 */
async function claim(
  log: DecisionLog,
  d: Omit<ApprovalDecidedEvent, "ts" | "type">,
): Promise<ApprovalRequestedEvent | "not_pending" | "already_decided"> {
  for (let attempt = 1; ; attempt++) {
    const { events, lastSeq } = await log.read();
    const answer = judged(events, d);
    if (answer !== "undecided") return answer;
    if (attempt > MAX_ATTEMPTS) throw new SeqConflict("the decision could not be stored");
    try {
      await log.append([{ ts: new Date().toISOString(), type: APPROVAL_DECIDED, ...d }], lastSeq);
      const request = requestOf(events, d.requestId);
      if (request) return request;
    } catch (err) {
      if (!(err instanceof SeqConflict)) throw err;
    }
  }
}

/** A result no larger than any tool result the model reads. */
function bounded(result: SendOutcome): SendOutcome {
  if (result.output === undefined) return result;
  return { ...result, output: boundToolResultForModel(result.output) } as SendOutcome;
}

/**
 * Decide one waiting request. `send` runs only when its approval is the one
 * stored, and only once. Its throw is `unknown`, never a reason to send again.
 */
export async function decideToolCall(
  log: DecisionLog,
  decision: { requestId: string; decision: "approve" | "decline"; userId: string },
  send: (call: HeldCall, request: ApprovalRequestedEvent) => Promise<SendOutcome>,
): Promise<Decided> {
  const request = await claim(log, { ...decision, decisionId: randomUUID() });
  if (typeof request === "string") return { outcome: request };
  if (decision.decision === "decline") return { outcome: "declined" };

  let result: SendOutcome;
  try {
    result = await send({ name: request.name, input: request.input }, request);
  } catch {
    result = { state: "unknown" };
  }
  // Failing to store it is not a reason to send again: no result reads as `unknown`.
  await log
    .record({
      ts: new Date().toISOString(),
      type: APPROVAL_RESULT,
      requestId: decision.requestId,
      runId: request.runId,
      toolCallId: request.toolCallId,
      ...bounded(result),
    })
    .catch((err: unknown) => {
      logger.error("[approval] a result was not stored", {
        requestId: decision.requestId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  return { outcome: "sent", result };
}

/** Where a request stands. `sending` is the caller's to know: it is live only in the process sending it. */
export function approvalState(events: Event[], requestId: string, sending = false): string {
  const decided = decisionOf(events, requestId);
  if (!decided) return requestOf(events, requestId) ? "pending" : "none";
  if (decided.decision === "decline") return "declined";
  const result = resultOf(events, requestId);
  if (result) return String(result.state);
  return sending ? "sending" : "unknown";
}

/** The outcome in host words; null while the request waits or is being sent. */
const OUTCOME: Record<string, string> = {
  declined: "The person declined this call. It did not run.",
  succeeded: "The person approved this call and it ran.",
  failed: "The person approved this call. The connector answered with an error.",
  refused: "The person approved this call, but it was not sent.",
  unknown: "The person approved this call. It may have run. Check before asking again.",
};

/**
 * What each decided call of a run replays as, by tool-call id: the outcome, then the
 * connector's reply. A decision with no result reads as `unknown`, the safe answer
 * while a send is still under way.
 */
export function approvalReplays(
  events: readonly Event[],
  runId: string,
): Map<string, { ok: boolean; output: string }> {
  const out = new Map<string, { ok: boolean; output: string }>();
  const all = [...events];
  for (const e of all) {
    if (e.type !== APPROVAL_REQUESTED || e.runId !== runId) continue;
    const state = approvalState(all, e.requestId);
    const outcome = OUTCOME[state];
    if (!outcome) continue;
    const reply = resultOf(all, e.requestId)?.output;
    out.set(e.toolCallId, {
      ok: state === "succeeded",
      output: reply ? `${outcome}\n\n${reply}` : outcome,
    });
  }
  return out;
}

/**
 * The person's next message, which wakes the agent; null until the call is settled.
 * Host words only, not even the tool's name: compaction keeps a person's message
 * verbatim as their instruction.
 */
export function approvalMessage(
  events: Event[],
  requestId: string,
  sending = false,
): string | null {
  return OUTCOME[approvalState(events, requestId, sending)] ?? null;
}
