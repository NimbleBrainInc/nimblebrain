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

describe("a layout view's stored call", () => {
  const LAYOUT = "a2ui://charts/result";
  const layoutResult = (
    structuredContent: unknown,
    a2ui: Record<string, unknown> = {},
    content: unknown[] = [{ type: "text", text: "3 rows." }],
  ) =>
    ({
      content,
      structuredContent,
      isError: false,
      _meta: { "org.a2ui/ui": { resourceUri: [LAYOUT], ...a2ui } },
    }) as ToolDonePayload["result"];

  test("names the layout and keeps the data when those two draw it again", () => {
    const rows = { rows: [{ site: "North", total: "12.50" }] };
    const event = stored({ resourceUri: LAYOUT, result: layoutResult(rows) });
    expect(event.resourceUri).toBe(LAYOUT);
    expect(event.structuredContent).toEqual(rows);
  });

  test("a layout with no data is named", () => {
    const event = stored({ resourceUri: LAYOUT, result: layoutResult(undefined) });
    expect(event.resourceUri).toBe(LAYOUT);
    expect("structuredContent" in event).toBe(false);
  });

  test.each([
    ["messages of its own", layoutResult({ a: 1 }, { messages: [{ version: "1.0" }] })],
    ["several layouts", layoutResult({ a: 1 }, { resourceUri: [LAYOUT, "a2ui://charts/legend"] })],
    [
      "a named surface for its data",
      layoutResult({ a: 1 }, { structuredContentSurfaceId: "main" }),
    ],
    [
      "an embedded A2UI resource",
      layoutResult({ a: 1 }, {}, [
        {
          type: "resource",
          resource: { uri: "a2ui://d", mimeType: "application/a2ui+json", text: "[]" },
        },
      ]),
    ],
    [
      "data over the stored bound",
      layoutResult({ big: "x".repeat(MAX_STORED_STRUCTURED_CONTENT_CHARS) }),
    ],
  ])("a result with %s stores no view, so a reopened call shows its text", (_label, result) => {
    const event = stored({ resourceUri: LAYOUT, result });
    expect("resourceUri" in event).toBe(false);
    expect("structuredContent" in event).toBe(false);
    expect(event.output).toBe("Saved.");
  });
});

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
