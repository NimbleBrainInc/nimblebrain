import { describe, expect, test } from "bun:test";
import {
  ANSWER_INVALID,
  AnswerInvalidError,
  contractSchemas,
} from "../../../src/plugins/contract-answers.ts";

/** A contract document with one tool whose answer is a bounded name, and one with no output. */
const DOCUMENT = {
  $id: "https://schemas.example/contracts/records/v1/contract.json",
  contract: "ai.example.records",
  version: "1.0",
  cardinality: "singleton",
  tools: {
    get: { visibility: "private", output: { $ref: "#/$defs/get_output" } },
    ping: { visibility: "private" },
  },
  $defs: {
    get_output: {
      type: "object",
      additionalProperties: false,
      required: ["name"],
      properties: { name: { type: "string", maxLength: 8 } },
    },
  },
};

describe("contractSchemas", () => {
  const schemas = contractSchemas(DOCUMENT);

  test("an answer inside the tool's output schema passes as it is", () => {
    expect(schemas.answer("get", { name: "a" })).toEqual({ name: "a" });
  });

  test("an answer outside it is answer_invalid, naming the place and rule, never the value", () => {
    const secret = "tenant-secret-value";
    let caught: unknown;
    try {
      schemas.answer("get", { name: secret });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AnswerInvalidError);
    const err = caught as AnswerInvalidError;
    expect(err.code).toBe(ANSWER_INVALID);
    expect(err.contract).toBe("ai.example.records");
    expect(err.tool).toBe("get");
    expect(err.message).toContain("/name must NOT have more than 8 characters");
    expect(err.message).not.toContain(secret);
    expect(err.answer).toEqual({ name: secret });
  });

  test("a missing answer is held to the schema too", () => {
    expect(() => schemas.answer("get", {})).toThrow(AnswerInvalidError);
  });

  test("a tool the document gives no output passes as it is", () => {
    expect(schemas.answer("ping", { anything: 1 })).toEqual({ anything: 1 });
  });

  test("compiles once per document", () => {
    expect(contractSchemas(DOCUMENT)).toBe(schemas);
  });
});
