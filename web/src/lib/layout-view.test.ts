// ---------------------------------------------------------------------------
// layout-view: what the shell reads for a call's layout view, and the result
// the host's renderer receives. The renderer reads nothing itself, so the
// order here is the order it applies: each layout's messages, then the
// result's own.
// ---------------------------------------------------------------------------

import { describe, expect, test } from "bun:test";
import { isLayoutUri, layoutMessages, layoutUris, resultForRenderer } from "./layout-view";

const KEY = "org.a2ui/ui";
const LAYOUT = "a2ui://charts/result";
const create = { version: "1.0", createSurface: { surfaceId: "main", catalogId: "c" } };
const fill = { version: "1.0", updateComponents: { surfaceId: "main", components: [] } };

describe("isLayoutUri", () => {
  test("an a2ui:// URI is a layout; an app's ui:// is not", () => {
    expect(isLayoutUri(LAYOUT)).toBe(true);
    expect(isLayoutUri("ui://charts/main")).toBe(false);
    expect(isLayoutUri(undefined)).toBe(false);
  });
});

describe("layoutUris", () => {
  test("the layouts the runtime resolved for the call, in order", () => {
    const result = {
      content: [],
      isError: false,
      _meta: { [KEY]: { resourceUri: ["a2ui://charts/b", LAYOUT, "ui://charts/main", 7] } },
    };
    expect(layoutUris(LAYOUT, result)).toEqual(["a2ui://charts/b", LAYOUT]);
  });

  test("a stored call, which keeps no _meta, reads the one it names", () => {
    expect(layoutUris(LAYOUT, { content: [], isError: false })).toEqual([LAYOUT]);
    expect(layoutUris(LAYOUT, undefined)).toEqual([LAYOUT]);
  });
});

describe("layoutMessages", () => {
  test("a list of messages, or one message", () => {
    expect(layoutMessages(JSON.stringify([create, fill]))).toEqual([create, fill]);
    expect(layoutMessages(JSON.stringify(create))).toEqual([create]);
  });

  test("drops what is not a message, and the envelopes only an agent's stream carries", () => {
    const text = JSON.stringify([
      create,
      "text",
      null,
      [fill],
      { version: "1.0", callRendererFunction: { name: "openUrl" } },
      { version: "1.0", agentFunctionResponse: {} },
    ]);
    expect(layoutMessages(text)).toEqual([create]);
  });

  test("text that is not JSON throws, so the layout draws nothing", () => {
    expect(() => layoutMessages("<html>")).toThrow();
  });
});

describe("resultForRenderer", () => {
  test("puts the layouts' messages ahead of the result's own, and keeps the rest", () => {
    const own = { version: "1.0", updateDataModel: { surfaceId: "main", value: { a: 1 } } };
    const result = {
      content: [{ type: "text", text: "1 row." }],
      structuredContent: { rows: [] },
      isError: false,
      _meta: { other: 1, [KEY]: { resourceUri: [LAYOUT], messages: [own] } },
    };
    expect(resultForRenderer(result, [create, fill])).toEqual({
      ...result,
      _meta: { other: 1, [KEY]: { resourceUri: [LAYOUT], messages: [create, fill, own] } },
    });
    expect(result._meta[KEY].messages).toEqual([own]);
  });

  test("a stored call's result gains the layout's messages", () => {
    const result = { content: [], structuredContent: { rows: [] }, isError: false };
    expect(resultForRenderer(result, [create])._meta).toEqual({ [KEY]: { messages: [create] } });
    expect(resultForRenderer(undefined, [create])).toEqual({
      content: [],
      isError: false,
      _meta: { [KEY]: { messages: [create] } },
    });
  });
});
