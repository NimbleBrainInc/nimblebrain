/**
 * The one rule for a call's view (`src/engine/call-view.ts`, ADR-0087): which layouts a
 * `_meta` names under the A2UI MCP extension, which of a layout and an MCP App a call
 * has, and what of a layout's result draws again from a stored call.
 */

import { describe, expect, test } from "bun:test";
import {
  callView,
  contentForAgent,
  declaredLayouts,
  drawsFromStructuredContent,
  isReservedA2uiTool,
  startViewUri,
  viewUri,
  withResolvedLayouts,
} from "../../../src/engine/call-view.ts";

const KEY = "org.a2ui/ui";
const LAYOUT = "a2ui://charts/result";
const APP = "ui://charts/main";

/** A tool result's parts the view rule reads. */
type Result = { content?: unknown[]; isError?: boolean; _meta?: Record<string, unknown> };

type Case = [string, Record<string, unknown> | undefined, string[] | undefined];

describe("the layouts a _meta names", () => {
  test.each<Case>([
    ["none", {}, undefined],
    ["no _meta", undefined, undefined],
    ["one URI", { [KEY]: { resourceUri: LAYOUT } }, [LAYOUT]],
    [
      "a list, in order, each once",
      { [KEY]: { resourceUri: ["a2ui://b", "a2ui://a", "a2ui://b"] } },
      ["a2ui://b", "a2ui://a"],
    ],
    ["the empty list, which is an answer", { [KEY]: { resourceUri: [] } }, []],
    [
      "only a2ui:// entries",
      { [KEY]: { resourceUri: ["", "ui://x/y", "https://x", 7, LAYOUT] } },
      [LAYOUT],
    ],
    ["a value that is no URI at all", { [KEY]: { resourceUri: 7 } }, []],
    [
      "the extension's own media type, any case, with parameters",
      { [KEY]: { resourceUri: LAYOUT, mimeType: "Application/A2UI+JSON; charset=utf-8" } },
      [LAYOUT],
    ],
    [
      "another media type rejects the URI",
      { [KEY]: { resourceUri: LAYOUT, mimeType: "text/html" } },
      [],
    ],
    [
      "and blocks the older key too",
      { [KEY]: { mimeType: "text/html" }, ui: { resourceUri: LAYOUT } },
      undefined,
    ],
    ["the older key's a2ui:// entries", { ui: { resourceUri: LAYOUT } }, [LAYOUT]],
    ["never the older key's app", { ui: { resourceUri: APP } }, undefined],
    [
      "its own key before the older one",
      { [KEY]: { resourceUri: [] }, ui: { resourceUri: LAYOUT } },
      [],
    ],
    ["visibility alone names nothing", { [KEY]: { visibility: ["app"] } }, undefined],
  ])("%s", (_label, meta, layouts) => {
    expect(declaredLayouts(meta)).toEqual(layouts);
  });
});

describe("the view a call has", () => {
  const layoutTool = { [KEY]: { resourceUri: LAYOUT } };
  const appTool = { ui: { resourceUri: APP } };
  const both = { ...layoutTool, ...appTool };

  test("a tool with neither has none", () => {
    expect(callView(undefined)).toBeUndefined();
    expect(callView({}, { _meta: {} })).toBeUndefined();
  });

  test("an app, as its tool declares it", () => {
    expect(callView(appTool)).toEqual({ kind: "app", uri: APP });
    expect(callView(appTool, { isError: true })).toEqual({ kind: "app", uri: APP });
  });

  test("a layout, from its tool", () => {
    expect(callView(layoutTool, {})).toEqual({ kind: "layout", uris: [LAYOUT] });
  });

  test("the surface its data binds to: the result's, else the tool's", () => {
    const tool = { [KEY]: { resourceUri: LAYOUT, structuredContentSurfaceId: "main" } };
    expect(callView(tool, {})).toEqual({ kind: "layout", uris: [LAYOUT], surfaceId: "main" });
    const result: Result = { _meta: { [KEY]: { structuredContentSurfaceId: "detail" } } };
    const view = callView(tool, result);
    expect(view).toEqual({ kind: "layout", uris: [LAYOUT], surfaceId: "detail" });
    expect(withResolvedLayouts({ content: [], ...result }, view)._meta).toEqual({
      [KEY]: { resourceUri: [LAYOUT], structuredContentSurfaceId: "detail" },
    });
  });

  test("a tool with both draws the layout", () => {
    expect(callView(both, {})).toEqual({ kind: "layout", uris: [LAYOUT] });
  });

  test("what the result names replaces what the tool names", () => {
    const other = { _meta: { [KEY]: { resourceUri: "a2ui://charts/other" } } };
    expect(callView(layoutTool, other)).toEqual({ kind: "layout", uris: ["a2ui://charts/other"] });
    expect(callView(appTool, other)).toEqual({ kind: "layout", uris: ["a2ui://charts/other"] });
  });

  test("a result's empty list draws no layout, and the tool's app if it has one", () => {
    const none = { _meta: { [KEY]: { resourceUri: [] } } };
    expect(callView(layoutTool, none)).toBeUndefined();
    expect(callView(both, none)).toEqual({ kind: "app", uri: APP });
  });

  test("a failed call draws no layout", () => {
    expect(callView(layoutTool, { isError: true })).toBeUndefined();
    expect(callView(both, { isError: true })).toEqual({ kind: "app", uri: APP });
  });

  test("an a2ui:// URI under the app's key is a layout, never an app", () => {
    expect(callView({ ui: { resourceUri: LAYOUT } })).toEqual({ kind: "layout", uris: [LAYOUT] });
    expect(callView({ ui: { resourceUri: LAYOUT } }, { isError: true })).toBeUndefined();
  });

  test("tool.start names an app, and never a layout its result may replace", () => {
    expect(startViewUri(appTool)).toBe(APP);
    expect(startViewUri(layoutTool)).toBeUndefined();
    expect(startViewUri(both)).toBeUndefined();
    expect(startViewUri(undefined)).toBeUndefined();
  });

  test("an event names a view by one URI", () => {
    expect(viewUri(undefined)).toBeUndefined();
    expect(viewUri({ kind: "app", uri: APP })).toBe(APP);
    expect(viewUri({ kind: "layout", uris: [LAYOUT, "a2ui://b"] })).toBe(LAYOUT);
  });
});

describe("a result as its view receives it", () => {
  test("a layout's carries the layouts resolved for the call, and keeps the rest", () => {
    const result: Result = {
      content: [],
      _meta: { other: 1, [KEY]: { messages: [{ version: "1.0" }] } },
    };
    const out = withResolvedLayouts(result, { kind: "layout", uris: [LAYOUT] });
    expect(out._meta).toEqual({
      other: 1,
      [KEY]: { messages: [{ version: "1.0" }], resourceUri: [LAYOUT] },
    });
    expect(result._meta?.[KEY]).toEqual({ messages: [{ version: "1.0" }] });
  });

  test("an app's, and one with no view, are unchanged", () => {
    const result = { content: [] };
    expect(withResolvedLayouts(result, { kind: "app", uri: APP })).toBe(result);
    expect(withResolvedLayouts(result, undefined)).toBe(result);
  });
});

describe("what draws again from a stored call", () => {
  const resolved = (extra: Record<string, unknown> = {}, uris: string[] = [LAYOUT]) => ({
    _meta: { [KEY]: { resourceUri: uris, ...extra } },
  });

  test("one layout and the result's structuredContent", () => {
    expect(
      drawsFromStructuredContent({ content: [{ type: "text", text: "3 rows" }], ...resolved() }),
    ).toBe(true);
    expect(drawsFromStructuredContent(resolved({ messages: [] }))).toBe(true);
  });

  test("not a result whose data binds to a named surface", () => {
    expect(drawsFromStructuredContent(resolved({ structuredContentSurfaceId: "main" }))).toBe(
      false,
    );
  });

  test("not several layouts", () => {
    expect(drawsFromStructuredContent(resolved({}, [LAYOUT, "a2ui://b"]))).toBe(false);
    expect(drawsFromStructuredContent({})).toBe(false);
  });

  test("not a result with messages of its own", () => {
    expect(drawsFromStructuredContent(resolved({ messages: [{ version: "1.0" }] }))).toBe(false);
    const embedded = {
      type: "resource",
      resource: {
        uri: "a2ui://charts/data",
        mimeType: "application/a2ui+json; charset=utf-8",
        text: "[]",
      },
    };
    expect(drawsFromStructuredContent({ content: [embedded], ...resolved() })).toBe(false);
    const other = {
      type: "resource",
      resource: { uri: "file:///a", mimeType: "text/plain", text: "a" },
    };
    expect(drawsFromStructuredContent({ content: [other], ...resolved() })).toBe(true);
  });
});

describe("a result's content as an agent receives it", () => {
  const text = { type: "text", text: "3 rows" };
  const embedded = {
    type: "resource",
    resource: { uri: "a2ui://charts/data", mimeType: "application/a2ui+json", text: "[]" },
  };
  const file = {
    type: "resource",
    resource: { uri: "file:///a", mimeType: "text/csv", text: "a" },
  };

  test("a layout's embedded A2UI resources are left out, and nothing else", () => {
    const view = { kind: "layout", uris: [LAYOUT] } as const;
    expect(contentForAgent([text, embedded, file], view)).toEqual([text, file]);
  });

  test("an app's content, and a call's with no view, are whole", () => {
    const content = [text, embedded];
    expect(contentForAgent(content, { kind: "app", uri: APP })).toBe(content);
    expect(contentForAgent(content, undefined)).toBe(content);
  });
});

describe("the tool names the extension reserves", () => {
  test.each([
    ["a2ui_action", true],
    ["charts__a2ui_error", true],
    ["charts__a2ui_call_function", true],
    ["my_charts__a2ui_function_response", true],
    ["charts__a2ui_actions", false],
    ["a2ui_action__show", false],
    ["charts__show", false],
  ])("%s", (name, reserved) => {
    expect(isReservedA2uiTool(name)).toBe(reserved);
  });
});
