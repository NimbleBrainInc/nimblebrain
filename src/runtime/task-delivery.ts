/**
 * A task's deliveries (`contracts/tasks/CONTRACT.md` §5.9), the parts that do not depend on the
 * run worker's state: what one delivery is, how its input is rendered, and how one attempt's
 * answer is read.
 *
 * After a run ends `complete` and its `end_run` is acknowledged, the worker enqueues one work
 * queue item per target of the work spec's `deliver` (kind {@link DELIVERY_ITEM_KIND}), with
 * the input already rendered. The queue is the retry state: an item failed with a `retryAt` is
 * claimed again as the next attempt, and a claim lost mid-call is claimed again too, so a
 * delivery is made at least once. Each attempt goes through the unattended dispatch door as the
 * run's owner, which checks membership, the unattended policy, the wall, the timeout and writes
 * the audit line; the worker first holds the tool to the run consent and the work's
 * `allowedTools`, the same two lists the run itself was held to. The kernel never knows what
 * the tool does.
 */

import type {
  UnattendedDispatchClassification,
  UnattendedDispatchResult,
} from "../orchestrator/unattended-dispatch.ts";
import { MAX_DELIVERY_ATTEMPTS } from "../util/delivery-attempts.ts";
import { renderPlaceholders } from "../util/placeholders.ts";

/** The work queue item kind of one delivery: its payload is a {@link DeliveryItem}. */
export const DELIVERY_ITEM_KIND = "tasks.deliver";

/** The longest `{{headline}}`, in characters, before it is cut with an ellipsis. */
export const HEADLINE_MAX_CHARS = 200;

/** One target as the work spec carries it: `{{task}}` already the task's name. */
export interface DeliverTarget {
  tool: string;
  input?: Record<string, unknown>;
}

/** One delivery, as the queue holds it: everything an attempt needs, the input rendered. */
export interface DeliveryItem {
  workspaceId: string;
  runId: string;
  /** The run consent's subject: an attempt looks it up again, so a narrowed consent holds. */
  taskId: string;
  /** Whom the call acts as: the run's owner. */
  ownerId: string;
  /** The target's position in the work spec's `deliver`. */
  index: number;
  tool: string;
  input: Record<string, unknown>;
  /** The work's `allowedTools`, which the tool must match as the run's tools did. */
  allowedTools: string[];
}

export type DeliveryStatus = "delivered" | "failed" | "denied" | "skipped";

/** Where one attempt left a delivery: a status to record, or another attempt owed. */
export type AttemptSettlement =
  | { status: DeliveryStatus; error?: string }
  | { status: "retry"; error: string };

/**
 * The output's headline: its first non-blank line, a Markdown heading's `#` marks dropped,
 * at most {@link HEADLINE_MAX_CHARS} characters. Cut from the text, never written by a model.
 */
export function headlineOf(output: string): string {
  const line =
    output
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l !== "") ?? "";
  const text = line.replace(/^#{1,6}\s+/, "");
  return text.length > HEADLINE_MAX_CHARS ? `${text.slice(0, HEADLINE_MAX_CHARS - 1)}…` : text;
}

/**
 * A target's input with the run's placeholders filled in: `{{headline}}`, `{{output}}` and
 * `{{link}}`. `{{task}}` came filled in from the implementation; any other name renders
 * empty and counts as a miss.
 */
export function renderDelivery(
  target: DeliverTarget,
  run: { output: string; link: string },
): { input: Record<string, unknown>; misses: number } {
  const state = { misses: 0 };
  const values = { headline: headlineOf(run.output), output: run.output, link: run.link };
  const input = renderPlaceholders(target.input ?? {}, values, state) as Record<string, unknown>;
  return { input, misses: state.misses };
}

/** A queue payload read back as a delivery, or null when it is not one. */
export function deliveryItemOf(payload: unknown): DeliveryItem | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  const strings = ["workspaceId", "runId", "taskId", "ownerId", "tool"] as const;
  if (strings.some((k) => typeof p[k] !== "string" || p[k] === "")) return null;
  if (typeof p.index !== "number" || !Number.isInteger(p.index) || p.index < 0) return null;
  if (!p.input || typeof p.input !== "object" || Array.isArray(p.input)) return null;
  if (!Array.isArray(p.allowedTools) || p.allowedTools.some((t) => typeof t !== "string")) {
    return null;
  }
  // biome-ignore lint/plugin/double-cast: a queue payload is untyped JSON, each field checked above
  return p as unknown as DeliveryItem;
}

/**
 * Read one dispatch's answer as attempt `attempt` of a delivery: a gate's refusal is `denied`
 * and a non-member owner `skipped` (the door's own classification, never retried); a call that
 * did not complete is tried again until {@link MAX_DELIVERY_ATTEMPTS}, then `failed`.
 */
export function settleAttempt(
  result: UnattendedDispatchResult,
  attempt: number,
): AttemptSettlement {
  const error: UnattendedDispatchClassification | undefined = result.classification;
  switch (result.outcome) {
    case "ok":
      return { status: "delivered" };
    case "denied":
      return { status: "denied", error: error ?? "denied" };
    case "skipped":
      return { status: "skipped", error: error ?? "skipped" };
    default:
      return attempt >= MAX_DELIVERY_ATTEMPTS
        ? { status: "failed", error: error ?? "tool_error" }
        : { status: "retry", error: error ?? "tool_error" };
  }
}
