/**
 * What the tasks plugin (`packages/tasks/`) reads as a run's JSON answer: an introduction may stand
 * before the JSON; anything after it, or a second value, is not one answer.
 */

import { describe, expect, test } from "bun:test";
import { parseJsonDeliverable } from "../../../packages/tasks/src/json-schema.ts";

const VALUE = { saved: 3, items: [{ id: "a" }, { id: "b" }] };
const JSON_TEXT = JSON.stringify(VALUE, null, 2);
const FENCED = `\`\`\`json\n${JSON_TEXT}\n\`\`\``;
const WORDS = "Three drafts are saved.\n\nHere is the summary:";

describe("a JSON answer", () => {
  test.each([
    ["alone", JSON_TEXT],
    ["in a code fence", FENCED],
    ["after an introduction", `${WORDS}\n\n${JSON_TEXT}`],
    ["on the line after an introduction", `${WORDS}\n${JSON_TEXT}`],
    ["in a code fence after an introduction", `${WORDS}\n\n${FENCED}\n`],
    ["after an introduction that holds brackets", `Saved [3] of {3}.\n\n${JSON_TEXT}`],
  ])("is read %s", (_where, output) => {
    expect(parseJsonDeliverable(output)).toEqual({ value: VALUE });
  });

  test("that is a list is read whole after an introduction", () => {
    expect(parseJsonDeliverable(`${WORDS}\n\n[1, 2]`)).toEqual({ value: [1, 2] });
  });

  test.each([
    ["alone", "true"],
    ["in a code fence after an introduction", `${WORDS}\n\n\`\`\`json\ntrue\n\`\`\``],
  ])("that is no object or list is read %s", (_where, output) => {
    expect(parseJsonDeliverable(output)).toEqual({ value: true });
  });

  test.each([
    ["prose", WORDS],
    ["a bare value after an introduction", `${WORDS}\n\ntrue`],
    ["a bare value and then an object", `true\n\n${JSON_TEXT}`],
    ["words after the JSON", `${JSON_TEXT}\n\nAll done.`],
    ["words after a code fence", `${FENCED}\n\nAll done.`],
    ["JSON inside a sentence", `The answer is ${JSON.stringify(VALUE)}`],
    ["two objects", `${JSON_TEXT}\n\n${JSON_TEXT}`],
    ["two code fences", `${FENCED}\n\nThen:\n\n${FENCED}`],
    ["a code fence that never closes", `${WORDS}\n\n${FENCED.slice(0, -3)}`],
    ["JSON that is cut off", `${WORDS}\n\n${JSON_TEXT.slice(0, -2)}`],
  ])("is not read from %s", (_what, output) => {
    expect(parseJsonDeliverable(output)).toBeNull();
  });
});
