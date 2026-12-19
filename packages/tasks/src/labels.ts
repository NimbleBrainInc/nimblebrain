/**
 * Run labels (CONTRACT.md §4, §7): a definition maps label keys to top-level input properties,
 * and each run's work spec carries `task`, `batch` when the run belongs to one, and each mapped
 * key the run's input gives.
 *
 * The bounds are the contract's (`$defs/run_labels`, the bounds the host's door holds every run
 * to), read from the document, never restated here. A definition is checked against them when it
 * is saved, so no input its `inputSchema` accepts produces a run the host refuses.
 */

import type { ContractDocument } from "../../server-sdk/src/index.ts";
import { CONTRACT } from "./contract.ts";
import type { TaskDef } from "./model.ts";

/** The labels the implementation sets on every run itself; a definition may not map them. */
export const AUTOMATIC_LABELS = ["task", "batch"] as const;

interface Bounds {
  maxLabels: number;
  keyMin: number;
  keyMax: number;
  keyPattern: RegExp;
  valueMax: number;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);

/** The bounds `$defs/run_labels` states. Throws when the document states none: a defect here. */
function boundsOf(doc: Pick<ContractDocument, "$defs">): Bounds {
  const labels = doc.$defs.run_labels;
  const names = isObj(labels) ? labels.propertyNames : undefined;
  const values = isObj(labels) ? labels.additionalProperties : undefined;
  if (!isObj(labels) || !isObj(names) || !isObj(values)) {
    throw new Error("the tasks contract states no run_labels bounds");
  }
  return {
    maxLabels: Number(labels.maxProperties),
    keyMin: Number(names.minLength),
    keyMax: Number(names.maxLength),
    keyPattern: new RegExp(String(names.pattern)),
    valueMax: Number(values.maxLength),
  };
}

const BOUNDS = boundsOf(CONTRACT);

/**
 * Why a definition's label mapping is refused, or null when every input its `inputSchema`
 * accepts gives labels within the bounds: each key within the key bounds and not automatic,
 * each mapped property a top-level `inputSchema` property bounded to a non-empty string within
 * the value bound, and the mapped keys with the automatic ones within the count.
 */
export function labelsProblem(task: Pick<TaskDef, "labels" | "inputSchema">): string | null {
  const mapping = task.labels;
  if (mapping === undefined) return null;
  const keys = Object.keys(mapping);
  if (keys.length + AUTOMATIC_LABELS.length > BOUNDS.maxLabels) {
    return `labels maps ${keys.length} keys; a run carries at most ${BOUNDS.maxLabels} labels, ${AUTOMATIC_LABELS.length} of them set automatically (${AUTOMATIC_LABELS.join(", ")}), so map at most ${BOUNDS.maxLabels - AUTOMATIC_LABELS.length}`;
  }
  const properties = isObj(task.inputSchema?.properties) ? task.inputSchema.properties : {};
  for (const key of keys) {
    const problem = keyProblem(key) ?? propertyProblem(key, String(mapping[key]), properties);
    if (problem) return problem;
  }
  return null;
}

/** Why `key` may not be mapped, or null. */
function keyProblem(key: string): string | null {
  if (key.length < BOUNDS.keyMin || key.length > BOUNDS.keyMax || !BOUNDS.keyPattern.test(key)) {
    return `label key "${key}" must be ${BOUNDS.keyMin} to ${BOUNDS.keyMax} characters of lowercase letters, digits, ".", "_" and "-", starting with a letter`;
  }
  if ((AUTOMATIC_LABELS as readonly string[]).includes(key)) {
    return `label key "${key}" is set on every run automatically; map another key`;
  }
  return null;
}

/** Why `property` cannot give label `key` a value within the bounds for every valid input, or null. */
function propertyProblem(key: string, property: string, properties: Obj): string | null {
  const schema = Object.hasOwn(properties, property) ? properties[property] : undefined;
  if (!isObj(schema)) {
    return `label "${key}" maps "${property}", which is not a top-level property of inputSchema`;
  }
  const { type, minLength, maxLength } = schema;
  const bounded =
    type === "string" &&
    typeof minLength === "number" &&
    minLength >= 1 &&
    typeof maxLength === "number" &&
    maxLength <= BOUNDS.valueMax;
  return bounded
    ? null
    : `label "${key}" maps "${property}", whose schema must be {"type": "string", "minLength": 1 or more, "maxLength": ${BOUNDS.valueMax} or less}`;
}

/**
 * A run's labels: `task`, `batch` when it belongs to one, and each mapped key whose property
 * the input gives as a string within the bounds. Never an input value that was not mapped.
 */
export function runLabels(
  task: Pick<TaskDef, "id" | "labels">,
  batchId: string | undefined,
  input: unknown,
): Record<string, string> {
  const labels: Record<string, string> = { task: task.id };
  if (batchId !== undefined) labels.batch = batchId;
  if (!task.labels || !isObj(input)) return labels;
  for (const [key, property] of Object.entries(task.labels)) {
    const value = Object.hasOwn(input, property) ? input[property] : undefined;
    // The definition was checked when saved; a run queued under an earlier inputSchema is
    // held to the bounds here too, so it never carries a label the host refuses.
    if (typeof value === "string" && value.length >= 1 && value.length <= BOUNDS.valueMax) {
      labels[key] = value;
    }
  }
  return labels;
}
