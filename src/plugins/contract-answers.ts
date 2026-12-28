/**
 * What the kernel accepts from a contract's server: the `{ code, error }` a tool
 * fails with, and an answer held to the contract document's schema for it.
 *
 * Anyone can implement a contract, in any language, so the kernel never assumes
 * the server checked its own answers. `BoundServer.call` holds every answer to
 * `tools.<tool>.output` in the document it was bound under, once for every
 * contract: keyed by the document and the tool, never by a plugin. An answer
 * outside it is {@link AnswerInvalidError} (`answer_invalid`), which its caller
 * handles as a failed call. A check the schema cannot state (a `seq` that must
 * advance, a URI that must match the one asked for) is the caller's, and fails
 * the same way through {@link refuseAnswer}.
 */

import Ajv2020, { type ErrorObject, type ValidateFunction } from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { log } from "../observability/log.ts";

/** A contract tool's `{ code, error }` failure, as the server answered it. */
export class ContractToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ContractToolError";
  }
}

/** The code of an answer the kernel refuses: outside its schema, or inconsistent with the request. */
export const ANSWER_INVALID = "answer_invalid";

/**
 * A server's answer the kernel refuses. `answer` is what the server sent, for a
 * caller that must still act on part of it (a run it must end); it is never logged.
 */
export class AnswerInvalidError extends ContractToolError {
  constructor(
    readonly contract: string,
    readonly tool: string,
    why: string,
    readonly answer: unknown,
  ) {
    super(ANSWER_INVALID, `${contract} ${tool} answered outside its contract: ${why}`);
    this.name = "AnswerInvalidError";
  }
}

/**
 * Refuse a server's answer: logs the contract, the tool and why (never the answer,
 * which may hold a tenant's data) and returns the error for the caller to throw.
 */
export function refuseAnswer(
  contract: string,
  tool: string,
  why: string,
  answer?: unknown,
): AnswerInvalidError {
  log.error("[plugins] a contract server answered outside its contract", { contract, tool, why });
  return new AnswerInvalidError(contract, tool, why, answer);
}

/** A contract document's schemas, compiled on first use. */
export interface ContractSchemas {
  /**
   * `structured` as `tool`'s answer, held to `tools.<tool>.output`. Throws
   * {@link AnswerInvalidError} when it falls outside, naming the first schema error.
   * A tool the document gives no output passes as it is: the document decides.
   */
  answer(tool: string, structured: unknown): Record<string, unknown>;
  /** The validator of `$defs.<name>`; throws when the document has none. */
  def<T>(name: string): ValidateFunction<T>;
}

/** One error's place and rule, from the schema alone: no value the answer held. */
function describe(error: ErrorObject | undefined): string {
  if (!error) return "it does not match its schema";
  return `${error.instancePath || "/"} ${error.message ?? error.keyword}`;
}

const compiled = new WeakMap<object, ContractSchemas>();

/**
 * The schemas of one contract document, compiled once per document. Each
 * document gets its own validator instance, so two documents that share an
 * `$id` (a test's, the repository's) never collide.
 */
export function contractSchemas(document: Readonly<Record<string, unknown>>): ContractSchemas {
  const known = compiled.get(document);
  if (known) return known;
  const contract = typeof document.contract === "string" ? document.contract : "contract";
  const id = typeof document.$id === "string" ? document.$id : `urn:contract:${contract}`;
  let ajv: Ajv2020 | null = null;
  const instance = (): Ajv2020 => {
    if (ajv) return ajv;
    ajv = new Ajv2020({ strict: false, allErrors: false });
    addFormats(ajv);
    ajv.addSchema({ ...document, $id: id });
    return ajv;
  };
  const answers = new Map<string, ValidateFunction | null>();
  const answerValidator = (tool: string): ValidateFunction | null => {
    if (answers.has(tool)) return answers.get(tool) ?? null;
    const tools = (document.tools ?? {}) as Record<string, { output?: unknown } | undefined>;
    const output = Object.hasOwn(tools, tool) ? tools[tool]?.output : undefined;
    const fn =
      output && typeof output === "object"
        ? instance().compile({ $ref: `${id}#/tools/${encodeURIComponent(tool)}/output` })
        : null;
    answers.set(tool, fn);
    return fn;
  };
  const schemas: ContractSchemas = {
    answer(tool, structured) {
      const validate = answerValidator(tool);
      if (validate && !validate(structured)) {
        throw refuseAnswer(contract, tool, describe(validate.errors?.[0]), structured);
      }
      return (structured ?? {}) as Record<string, unknown>;
    },
    def<T>(name: string) {
      const fn = instance().getSchema<T>(`${id}#/$defs/${name}`);
      if (!fn) throw new Error(`${contract}: the contract document has no $defs/${name}`);
      return fn;
    },
  };
  compiled.set(document, schemas);
  return schemas;
}
