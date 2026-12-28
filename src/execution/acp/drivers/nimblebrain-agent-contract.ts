/**
 * nimblebrain-agent's contract: what it takes and reports beyond ACP, as the
 * agent publishes it (`contract/v1/contract.json` in its repository). This
 * driver holds a copy, `nimblebrain-agent-contract.v1.json`, and reads the
 * agent's reports through it instead of restating their shapes.
 * `test/unit/execution/nimblebrain-agent-contract.test.ts` fails when the copy
 * differs from the document of the agent release the runtime pins.
 *
 * The agent announces its contract's version on `initialize`. A different
 * major is refused before any session opens: an agent that speaks another
 * contract does not fail, it reports wrongly, and the record would keep it.
 */

import type { ValidateFunction } from "ajv";
import { compileJsonSchema } from "../../../util/json-schema-dialect.ts";
import contract from "./nimblebrain-agent-contract.v1.json";

/** `_meta` key on the agent's `initialize` response that carries its contract version. */
export const AGENT_CONTRACT_META_KEY = "nimblebrain-agent/contract";

/** The contract major this driver speaks. */
export const AGENT_CONTRACT_MAJOR = 1;

type Definition = keyof typeof contract.$defs;

const compiled = new Map<Definition, ValidateFunction>();

/** A validator for one of the contract's definitions, compiled once. */
export function contractValidator(definition: Definition): ValidateFunction {
  let validate = compiled.get(definition);
  if (!validate) {
    validate = compileJsonSchema({
      $schema: contract.$schema,
      $defs: contract.$defs,
      $ref: `#/$defs/${definition}`,
    });
    compiled.set(definition, validate);
  }
  return validate;
}

/** The first thing a value got wrong against a definition, for a log line. */
export function contractError(validate: ValidateFunction): string {
  const first = validate.errors?.[0];
  return first ? `${first.instancePath || "/"} ${first.message ?? "is invalid"}` : "is invalid";
}

/**
 * Why an agent's announced contract cannot be spoken, or `undefined` when it
 * can. An agent that announces none, or a malformed version, is refused too:
 * a release pair always announces one.
 */
export function contractRefusal(announced: unknown): string | undefined {
  if (typeof announced !== "string") {
    return `it announces no contract version (\`_meta["${AGENT_CONTRACT_META_KEY}"]\` on initialize)`;
  }
  const match = /^(\d+)\.(\d+)$/.exec(announced);
  if (!match) return `it announces contract version "${announced}", which is not MAJOR.MINOR`;
  const major = Number(match[1]);
  if (major !== AGENT_CONTRACT_MAJOR) {
    return `it speaks contract ${announced} and this runtime speaks ${AGENT_CONTRACT_MAJOR}.x`;
  }
  return undefined;
}
