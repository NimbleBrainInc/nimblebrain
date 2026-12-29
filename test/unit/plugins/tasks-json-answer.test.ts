/**
 * What the tasks plugin (`packages/tasks/`) reads as a run's JSON answer: an introduction may stand
 * before the JSON, and a value inside its sentence is passed over. Anything after the JSON, or a
 * value that stands alone or is cut off before it, leaves no one answer.
 */

import { describe, expect, test } from "bun:test";
import { parseJsonDeliverable } from "../../../packages/tasks/src/json-schema.ts";

const VALUE = { saved: 3, items: [{ id: "a" }, { id: "b" }] };
const JSON_TEXT = JSON.stringify(VALUE, null, 2);
const FENCED = `\`\`\`json\n${JSON_TEXT}\n\`\`\``;
const WORDS = "Three drafts are saved.\n\nHere is the summary:";
const indented = (text: string) => text.replace(/^/gm, "  ");

describe("a JSON answer", () => {
  test.each([
    ["alone", JSON_TEXT],
    ["in a code fence", FENCED],
    ["in a code fence with a no-break space after its tag", FENCED.replace("json", "json\u00a0")],
    ["after an introduction", `${WORDS}\n\n${JSON_TEXT}`],
    ["on the line after an introduction", `${WORDS}\n${JSON_TEXT}`],
    ["in a code fence after an introduction", `${WORDS}\n\n${FENCED}\n`],
    ["indented after an introduction", `${WORDS}\n${indented(JSON_TEXT)}`],
    ["in an indented code fence after an introduction", `${WORDS}\n${indented(FENCED)}`],
    ["after an introduction that holds brackets", `Saved [3] of {3}.\n\n${JSON_TEXT}`],
    ["after an introduction that holds a value", `The draft was {"n":1}.\n\n${JSON_TEXT}`],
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
    ["prose that ends in a number", "The drafts I saved number 3"],
    ["a bare value after an introduction", `${WORDS}\n\ntrue`],
    ["a bare value and then an object", `true\n\n${JSON_TEXT}`],
    ["words after the JSON", `${JSON_TEXT}\n\nAll done.`],
    ["words after a code fence", `${FENCED}\n\nAll done.`],
    ["JSON inside a sentence", `The answer is ${JSON.stringify(VALUE)}`],
    ["two objects", `${JSON_TEXT}\n\n${JSON_TEXT}`],
    ["two code fences", `${FENCED}\n\nThen:\n\n${FENCED}`],
    ["a code fence that never closes", `${WORDS}\n\n${FENCED.slice(0, -3)}`],
    ["JSON that is cut off", `${WORDS}\n\n${JSON_TEXT.slice(0, -2)}`],
    ["two objects, the first indented", `${WORDS}\n${indented(JSON_TEXT)}\n${JSON_TEXT}`],
    ["two code fences, the first indented", `${WORDS}\n${indented(FENCED)}\n${FENCED}`],
    ["an indented list that is cut off", `${WORDS}\n  [\n${JSON_TEXT}`],
    ["an indented code fence that never closes", `${WORDS}\n  \`\`\`json\n${JSON_TEXT}`],
    ["a list cut off after it opens on the introduction's line", `${WORDS} [\n  {"id":"a"}`],
    ["a list cut off after an item on that line", `${WORDS} [{"id":"a"},\n  {"id":"b"}`],
  ])("is not read from %s", (_what, output) => {
    expect(parseJsonDeliverable(output)).toBeNull();
  });
});
