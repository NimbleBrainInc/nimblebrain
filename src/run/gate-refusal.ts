/**
 * A refusal a gate made before the tool ran.
 *
 * A gate (the workspace wall, the tool policy, the access decision) answers a
 * refused call with an error result that carries its own code, and so can a
 * tool: a connector's answer is whatever its server sends. A reader that must
 * tell the two apart, because a gate's refusal ran nothing while a tool's
 * failure did run, cannot go by the code.
 *
 * So a gate marks the result it builds, by identity, and the reader asks about
 * that. A result a tool returned is a different object, whatever it contains,
 * and is never marked.
 *
 * The mark says who built the result, not what to do about it. Whether a call
 * is worth another try is the reader's to decide from the gate's code: the
 * wall's answer for a source it did not find is marked, and that source may be
 * there a moment later.
 */

import type { ToolResult } from "./types.ts";

const GATE_REFUSALS = new WeakSet<object>();

/** Mark `result` as a gate's refusal, and return it. Called where a gate builds one. */
export function gateRefusal<T extends ToolResult>(result: T): T {
  GATE_REFUSALS.add(result);
  return result;
}

/**
 * Whether `result` is the object a gate built. A copy is not: pass a gate's
 * refusal on as it is.
 */
export function isGateRefusal(result: ToolResult): boolean {
  return GATE_REFUSALS.has(result);
}
