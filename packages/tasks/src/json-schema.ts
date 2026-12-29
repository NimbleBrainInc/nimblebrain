/**
 * JSON Schemas an author supplies (`inputSchema`, `outputSchema`): that one
 * compiles, that a run's input matches it, and that a deliverable parses and
 * matches it. Each schema compiles under the dialect its `$schema` names
 * (draft-07 when it names none), so an author's draft-07 schema keeps working.
 */

import Ajv, { type ValidateFunction } from "ajv";
import Ajv2019 from "ajv/dist/2019.js";
import Ajv2020 from "ajv/dist/2020.js";

const OPTIONS = { allErrors: true, strict: false, addUsedSchema: false } as const;
const DIALECTS: Record<string, () => Ajv> = {
  "https://json-schema.org/draft/2020-12/schema": () => new Ajv2020(OPTIONS),
  "https://json-schema.org/draft/2019-09/schema": () => new Ajv2019(OPTIONS),
};
const instances = new Map<string, Ajv>();

function ajvFor(schema: Record<string, unknown>): Ajv {
  const uri = typeof schema.$schema === "string" ? schema.$schema.replace(/#$/, "") : "";
  const key = DIALECTS[uri] ? uri : "draft-07";
  let ajv = instances.get(key);
  if (!ajv) {
    ajv = DIALECTS[uri]?.() ?? new Ajv(OPTIONS);
    instances.set(key, ajv);
  }
  return ajv;
}

/** Compiled validators by schema text; past the cap the oldest is dropped. */
const compiled = new Map<string, ValidateFunction>();
const MAX_COMPILED = 256;

function validatorFor(schema: Record<string, unknown>): ValidateFunction {
  const key = JSON.stringify(schema);
  const hit = compiled.get(key);
  if (hit) return hit;
  const validate = ajvFor(schema).compile(schema);
  if (compiled.size >= MAX_COMPILED) {
    const oldest = compiled.keys().next().value;
    if (oldest !== undefined) compiled.delete(oldest);
  }
  compiled.set(key, validate);
  return validate;
}

/** Why `schema` is not a JSON Schema that compiles, or null. */
export function schemaProblem(schema: Record<string, unknown>, field: string): string | null {
  try {
    validatorFor(schema);
    return null;
  } catch (err) {
    return `${field} is not a valid JSON Schema: ${err instanceof Error ? err.message : err}`;
  }
}

export function checkAgainstSchema(
  schema: Record<string, unknown>,
  value: unknown,
): { valid: true } | { valid: false; errors: string[] } {
  const validate = validatorFor(schema);
  if (validate(value)) return { valid: true };
  const errors = (validate.errors ?? []).map(
    (e) => `${e.instancePath || "(root)"}: ${e.message ?? "does not match"}`,
  );
  return { valid: false, errors: errors.length > 0 ? errors : ["(root): does not match"] };
}

/**
 * A final answer parsed as JSON: the whole text, or what follows an introduction, from the first
 * line that starts, indented or not, with a code fence, `{` or `[`. Nothing may follow the JSON. An
 * introduction is words: one that is itself a JSON value, or leaves a bracket open, is refused, and
 * a value inside its sentence is passed over. A number, a string, `true`, `false` or `null` cannot
 * be told from words, so after an introduction it is read only in a code fence.
 */
export function parseJsonDeliverable(output: string): { value: unknown } | null {
  const text = output.trim();
  const whole = parseJson(text);
  if (whole) return whole;
  const at = text.search(/^[ \t]*(?:```|[[{])/m);
  if (at < 0) return null;
  const introduction = text.slice(0, at);
  // A value ahead of the answer is not an introduction: it makes two values.
  if (parseJson(introduction)) return null;
  // A bracket left open there is a value that was cut off, and what follows is a part of it.
  if (introduction.split(/[[{]/).length > introduction.split(/[\]}]/).length) return null;
  const answer = text.slice(at).trimStart();
  const fence = /^```(?:json)?\s*\n/i.exec(answer)?.[0];
  return parseJson(fence && answer.endsWith("```") ? answer.slice(fence.length, -3) : answer);
}

function parseJson(text: string): { value: unknown } | null {
  try {
    return { value: JSON.parse(text) };
  } catch {
    return null;
  }
}

/**
 * A JSON value's serialized size (the contract's measure, CONTRACT.md §4): the UTF-8 byte
 * length of its JSON text with no insignificant whitespace and no escapes beyond those JSON
 * requires, which is what `JSON.stringify` with no indent writes.
 */
export function serializedSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
}

/** The most a run's input may be, serialized (the work spec's bound). */
export const MAX_RUN_INPUT_BYTES = 64 * 1024;

/** The most a definition's `outputSchema` may be, serialized (the contract's bound, and the work spec's). */
export const MAX_OUTPUT_SCHEMA_BYTES = 64 * 1024;

/** Why `schema` is larger than an `outputSchema` may be, serialized, or null. */
export function outputSchemaSizeProblem(schema: Record<string, unknown>): string | null {
  const size = serializedSize(schema);
  return size > MAX_OUTPUT_SCHEMA_BYTES
    ? `outputSchema is ${size} bytes serialized; it may be at most ${MAX_OUTPUT_SCHEMA_BYTES}`
    : null;
}

/** Why `input` cannot be a run's input for a definition with `inputSchema`, or null. */
export function runInputProblem(
  inputSchema: Record<string, unknown> | undefined,
  input: unknown,
): string | null {
  if (input === undefined) {
    if (inputSchema && !checkAgainstSchema(inputSchema, null).valid) {
      return "the task takes an input matching its inputSchema; none was given";
    }
    return null;
  }
  const size = serializedSize(input);
  if (size > MAX_RUN_INPUT_BYTES) {
    return `input is ${size} bytes serialized; a run's input may be at most ${MAX_RUN_INPUT_BYTES}`;
  }
  if (!inputSchema) return null;
  const verdict = checkAgainstSchema(inputSchema, input);
  return verdict.valid
    ? null
    : `input does not match the task's inputSchema: ${verdict.errors.join("; ")}`;
}
