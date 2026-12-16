/**
 * A `tool.done` for a call with an inline `ui://` view stores its result's
 * `structuredContent`, so a reopened conversation hands the view what it rendered live. A
 * call without a view stores none, and a payload that holds binary or is over the bound is
 * left out rather than failing the event.
 */

import { describe, expect, test } from "bun:test";
import {
  conversationEventOf,
  MAX_STORED_STRUCTURED_CONTENT_CHARS,
} from "../../../src/conversation/events.ts";
import type { ToolDonePayload } from "../../../src/engine/schemas/events.ts";

function stored(over: Partial<ToolDonePayload>): Record<string, unknown> {
  const data: ToolDonePayload = {
    runId: "r1",
    name: "tasks__create",
    id: "t1",
    ok: true,
    ms: 1,
    output: "Saved.",
    ...over,
  };
  const event = conversationEventOf({ type: "tool.done", data }, false);
  if (!event) throw new Error("tool.done was not stored");
  return Object.fromEntries(Object.entries(event));
}

const result = (structuredContent: unknown, isError = false) =>
  ({
    content: [{ type: "text", text: "Saved." }],
    structuredContent,
    isError,
  }) as ToolDonePayload["result"];

describe("tool.done's stored structuredContent", () => {
  test("a call with a view stores a plain copy, not the rest of the result", () => {
    const payload = { task: { id: "tsk_1" } };
    const event = stored({ resourceUri: "ui://tasks/saved", result: result(payload) });
    expect(event.structuredContent).toEqual(payload);
    expect(event.structuredContent).not.toBe(payload);
    expect("result" in event).toBe(false);
  });

  test("an error result with a view keeps its structured refusal", () => {
    const payload = { error: { code: "not_found" } };
    const event = stored({
      ok: false,
      resourceUri: "ui://tasks/saved",
      result: result(payload, true),
    });
    expect(event.structuredContent).toEqual(payload);
  });

  test("a call without a view stores none", () => {
    expect("structuredContent" in stored({ result: result({ a: 1 }) })).toBe(false);
  });

  test("a payload over the bound is left out, and the event still stored", () => {
    const big = { blob: "x".repeat(MAX_STORED_STRUCTURED_CONTENT_CHARS) };
    const event = stored({ resourceUri: "ui://tasks/saved", result: result(big) });
    expect(event.output).toBe("Saved.");
    expect("structuredContent" in event).toBe(false);
  });

  test("a payload holding binary is left out, not thrown", () => {
    const event = stored({
      resourceUri: "ui://tasks/saved",
      result: result({ bytes: new Uint8Array(4) }),
    });
    expect("structuredContent" in event).toBe(false);
  });
});
