/**
 * Delivery (CONTRACT.md §5.9): the tool calls a definition names in `deliver`, which the host
 * makes as the task's owner after each run that ends `complete`, and the outcome of each, which
 * the host reports with `record_delivery`.
 *
 * This plugin checks a definition's targets when it is saved, fills in `{{task}}` when it
 * answers the work spec (the name is the definition's fact), and keeps each target's outcome
 * in a write-once blob named by the run and the target's position. The host fills in the run's
 * own placeholders and makes the calls; nothing here calls a tool.
 */

import { privateError } from "./contract.ts";
import { serializedSize } from "./json-schema.ts";
import {
  type DeliverTarget,
  type DeliveryOutcome,
  MAX_DELIVER_TARGETS,
  type Notice,
  type RunAnswer,
  type RunRecord,
} from "./model.ts";
import { blobNames } from "./records.ts";
import type { Tx } from "./store.ts";
import { runUri } from "./uris.ts";

/** The largest serialized `input` of one target (the contract's bound). */
export const MAX_DELIVER_INPUT_BYTES = 16 * 1024;

/** The placeholders a target's input may use; `task` is this plugin's, the rest the host's. */
const PLACEHOLDERS: ReadonlySet<string> = new Set(["task", "headline", "output", "link"]);

/** Every `{{name}}`, however spaced: the grammar the host renders with. */
const PLACEHOLDER_RE = /\{\{\s*([^}]*?)\s*\}\}/g;

/** Each string in a JSON value, keys included. */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      out.push(key);
      strings(item, out);
    }
  }
  return out;
}

/**
 * Why a definition's `deliver` is refused, or null. Each target names one tool, exactly, that
 * one of `allowedTools` matches (a delivery reaches only what the task's runs may), uses only
 * the four placeholders, and is at most {@link MAX_DELIVER_INPUT_BYTES} serialized.
 */
export function deliverProblem(
  deliver: readonly DeliverTarget[] | undefined,
  allowedTools: readonly string[],
  matches: (entry: string, name: string) => boolean,
): string | null {
  for (const [i, target] of (deliver ?? []).entries()) {
    const problem = targetProblem(target, allowedTools, matches) ?? placeholderProblem(target);
    if (problem) return `deliver[${i}]${problem}`;
  }
  return null;
}

/** Why one target's tool or size is refused, or null. */
function targetProblem(
  target: DeliverTarget,
  allowedTools: readonly string[],
  matches: (entry: string, name: string) => boolean,
): string | null {
  if (target.tool.includes("*")) return `.tool names one tool, not a glob: "${target.tool}"`;
  if (!allowedTools.some((entry) => matches(entry, target.tool))) {
    return (
      `.tool "${target.tool}" matches no allowedTools entry: a delivery reaches only a tool ` +
      "the task's runs may call, so add its connector's glob to allowedTools"
    );
  }
  if (target.input !== undefined && serializedSize(target.input) > MAX_DELIVER_INPUT_BYTES) {
    return `.input is over ${MAX_DELIVER_INPUT_BYTES} bytes`;
  }
  return null;
}

/** The first placeholder in a target's input that is not one of the four, as a problem. */
function placeholderProblem(target: DeliverTarget): string | null {
  for (const text of strings(target.input)) {
    for (const [, name] of text.matchAll(PLACEHOLDER_RE)) {
      if (!PLACEHOLDERS.has(name ?? "")) {
        return `.input uses {{${name}}}; the placeholders are {{task}}, {{headline}}, {{output}} and {{link}}`;
      }
    }
  }
  return null;
}

/** `value` with every `{{task}}` in its strings (keys included) replaced by `name`. */
function withTaskName(value: unknown, name: string): unknown {
  const fill = (text: string) =>
    text.replace(PLACEHOLDER_RE, (whole, placeholder: string) =>
      placeholder === "task" ? name : whole,
    );
  if (typeof value === "string") return fill(value);
  if (Array.isArray(value)) return value.map((item) => withTaskName(item, name));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [fill(key), withTaskName(item, name)]),
    );
  }
  return value;
}

/** A definition's targets as the work spec carries them: `{{task}}` filled in. */
export function workDeliver(
  deliver: readonly DeliverTarget[],
  taskName: string,
): Array<Record<string, unknown>> {
  return deliver.map((target) => ({
    tool: target.tool,
    ...(target.input !== undefined ? { input: withTaskName(target.input, taskName) } : {}),
  }));
}

/** The notice a target that did not deliver raises: about the run, naming nothing of the task. */
function deliveryNotice(run: Pick<RunRecord, "id" | "ownerId">, index: number): Notice {
  return {
    id: `delivery-failed:${run.id}:${index}`,
    title: "A scheduled task's result was not delivered",
    body: "The run finished and its result is saved, but sending it did not work. The person who set it up can open the run to read the result and see what went wrong.",
    level: "attention",
    resource: runUri(run.id),
    ownerId: run.ownerId,
  };
}

function noticesOf(run: Pick<RunRecord, "id" | "ownerId">, outcome: DeliveryOutcome): Notice[] {
  return outcome.status === "failed" || outcome.status === "denied"
    ? [deliveryNotice(run, outcome.index)]
    : [];
}

/**
 * `record_delivery`: keep how one target of an ended run ended, once. A repeat for the same
 * run and position records nothing and answers the first's notices.
 */
export function recordDelivery(
  tx: Tx,
  args: DeliveryOutcome & { runId: string },
): { notices: Notice[] } {
  const { runId, ...outcome } = args;
  const { ws } = tx;
  const open = Object.hasOwn(ws.state.open, runId) ? ws.state.open[runId] : undefined;
  const run = open ?? ws.ended.get(runId);
  if (!run || run.token === undefined) {
    throw privateError("run_not_found", `begin_run never answered run ${runId} with a work spec`);
  }
  if (open) throw privateError("invalid_input", `run ${runId} has not ended`);
  const given = tx.readBlob<RunAnswer>(blobNames.answer(runId));
  const targets = given?.work.deliver;
  if (!Array.isArray(targets) || outcome.index >= targets.length) {
    throw privateError("invalid_input", `run ${runId}'s work delivered no target ${outcome.index}`);
  }
  const name = blobNames.delivery(runId, outcome.index);
  const recorded = tx.readBlob<DeliveryOutcome>(name);
  if (recorded) return { notices: noticesOf(run, recorded) };
  tx.putBlob(name, outcome);
  return { notices: noticesOf(run, outcome) };
}

/** What a skip's `completed` carries: an ended run's handoff to the host's deliveries. */
export interface OwedDelivery {
  runId: string;
  taskId: string;
  ownerId: string;
  work: Record<string, unknown>;
  output: string;
}

/**
 * The deliveries an ended run still owes, or undefined: it ended `complete`, and a target of
 * its work has no record. A later claim of its ref carries them (`completed`), so a host whose
 * `end_run` acknowledgement was lost, or that stopped before enqueueing, still makes them.
 */
export function owedDelivery(tx: Tx, runId: string): OwedDelivery | undefined {
  const run = tx.ws.ended.get(runId);
  if (run?.stopReason !== "complete") return undefined;
  const given = tx.readBlob<RunAnswer>(blobNames.answer(runId));
  const targets = given?.work.deliver;
  if (!given || !Array.isArray(targets) || targets.length === 0) return undefined;
  if (targets.every((_, i) => tx.readBlob(blobNames.delivery(runId, i)))) return undefined;
  const result = tx.readBlob<{ output?: string }>(blobNames.result(runId));
  return {
    runId,
    taskId: given.taskId,
    ownerId: given.ownerId,
    work: given.work,
    output: result?.output ?? "",
  };
}

/** An ended run's recorded deliveries, in the definition's order, as `run_result` carries them. */
export function deliveriesOf(tx: Tx, runId: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (let index = 0; index < MAX_DELIVER_TARGETS; index++) {
    const recorded = tx.readBlob<DeliveryOutcome>(blobNames.delivery(runId, index));
    if (!recorded) continue;
    out.push({
      tool: recorded.tool,
      status: recorded.status,
      attempts: recorded.attempts,
      ...(recorded.error !== undefined ? { error: recorded.error } : {}),
    });
  }
  return out;
}
