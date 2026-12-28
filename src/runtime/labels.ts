/**
 * Run labels: what a run is about, named by the source that starts it and
 * stamped by the kernel on every usage ledger line the run produces (ADR-0084).
 *
 * The bounds are asserted at the run-start door (`Runtime.startRun`), so every
 * source that starts runs inherits them, and a description out of bounds is
 * refused before the run starts. The door never interprets a label: it reads
 * no key and parses no value, and derives none of its own. Whether a key names
 * a task, a batch, or a record is the source's knowledge, as with spend
 * accounts.
 */

import { RunLabelsInvalidError } from "./errors.ts";

/** Most labels one run may carry. */
export const MAX_RUN_LABELS = 8;
/** Longest label key, in characters. */
export const MAX_LABEL_KEY_LENGTH = 64;
/** Longest label value, in characters. */
export const MAX_LABEL_VALUE_LENGTH = 256;
/**
 * What a label key is made of: lowercase letters, digits, `.`, `_` and `-`, starting with a
 * letter. The leading letter keeps out `__proto__`, which an ordinary object cannot hold as an
 * own key, so every holder of labels can be a plain object.
 */
export const LABEL_KEY_PATTERN = /^[a-z][a-z0-9._-]*$/;

/** A run's labels: key to value, both opaque to the kernel. */
export type RunLabels = Record<string, string>;

/**
 * Why `labels` is out of bounds, or null when it is within them. `undefined`
 * (no labels) is within them. The reason names the offending key, so a source
 * can tell which of its labels to fix.
 */
export function checkRunLabels(labels: unknown): string | null {
  if (labels === undefined) return null;
  if (labels === null || typeof labels !== "object" || Array.isArray(labels)) {
    return "labels must be an object of string values";
  }
  const entries = Object.entries(labels);
  if (entries.length > MAX_RUN_LABELS) {
    return `a run carries at most ${MAX_RUN_LABELS} labels; this one has ${entries.length}`;
  }
  for (const [key, value] of entries) {
    if (key.length === 0 || key.length > MAX_LABEL_KEY_LENGTH) {
      return `label key "${key}" must be 1 to ${MAX_LABEL_KEY_LENGTH} characters`;
    }
    if (!LABEL_KEY_PATTERN.test(key)) {
      return `label key "${key}" must start with a lowercase letter and hold only lowercase letters, digits, ".", "_" and "-"`;
    }
    if (typeof value !== "string") {
      return `label "${key}" must have a string value`;
    }
    if (value.length === 0 || value.length > MAX_LABEL_VALUE_LENGTH) {
      return `label "${key}" must have a value of 1 to ${MAX_LABEL_VALUE_LENGTH} characters`;
    }
  }
  return null;
}

/** Throw `RunLabelsInvalidError` when `labels` is out of bounds; see {@link checkRunLabels}. */
export function assertRunLabels(labels: unknown): void {
  const reason = checkRunLabels(labels);
  if (reason) throw new RunLabelsInvalidError(reason);
}
