import { describe, expect, test } from "bun:test";
import { A2UI_EXTENSION_KEY, hydrate, isA2uiMediaType, type MessageSink } from "./hydrate.ts";

/** A sink that records what it is given and tracks surfaces as a processor would. */
function recorder(
  refuse: (message: Record<string, unknown>) => string | undefined = () => undefined,
) {
  const applied: Record<string, unknown>[] = [];
  const surfaces = new Set<string>();
  const sink: MessageSink = {
    apply(message) {
      const m = message as Record<string, unknown>;
      const refused = refuse(m);
      if (refused) return refused;
      applied.push(m);
      const created = m.createSurface as { surfaceId: string } | undefined;
      const deleted = m.deleteSurface as { surfaceId: string } | undefined;
      if (created) surfaces.add(created.surfaceId);
      if (deleted) surfaces.delete(deleted.surfaceId);
      return undefined;
    },
    surfaceIds: () => [...surfaces],
  };
  return { sink, applied };
}

const create = (surfaceId: string, extra: Record<string, unknown> = {}) => ({
  version: "1.0",
  createSurface: { surfaceId, catalogId: "c", ...extra },
});
const components = (surfaceId: string, tag: string) => ({
  version: "1.0",
  updateComponents: { surfaceId, components: [{ id: "root", component: "Text", text: tag }] },
});
const data = (surfaceId: string, value: unknown, path = "/") => ({
  version: "1.0",
  updateDataModel: { surfaceId, path, value },
});
const embedded = (messages: unknown, mimeType = "application/a2ui+json") => ({
  type: "resource",
  resource: {
    uri: "ui://orders/extra",
    mimeType,
    text: typeof messages === "string" ? messages : JSON.stringify(messages),
  },
});
const meta = (extension: Record<string, unknown>) => ({ [A2UI_EXTENSION_KEY]: extension });
const rootUpdate = (surfaceId: string, value: unknown) => data(surfaceId, value);

describe("hydration order", () => {
  test("_meta messages, then embedded resources in content order, then structuredContent", () => {
    const { sink, applied } = recorder();
    const report = hydrate(
      {
        content: [
          { type: "text", text: "summary" },
          embedded([components("s", "from-first-block")]),
          embedded([components("s", "from-second-block")]),
        ],
        structuredContent: { total: 3 },
        _meta: meta({ messages: [create("s"), components("s", "from-meta")] }),
      },
      sink,
    );
    expect(applied).toEqual([
      create("s"),
      components("s", "from-meta"),
      components("s", "from-first-block"),
      components("s", "from-second-block"),
      rootUpdate("s", { total: 3 }),
    ]);
    expect(report).toEqual({ applied: 5, skipped: [] });
  });

  test("a reopened conversation's result, messages and structuredContent only, draws the same", () => {
    const first = recorder();
    const reopened = recorder();
    const messages = [create("s"), components("s", "layout")];
    hydrate(
      {
        content: [{ type: "text", text: "t" }],
        structuredContent: { n: 1 },
        _meta: meta({ resourceUri: ["ui://orders/layout"], messages }),
      },
      first.sink,
    );
    hydrate({ structuredContent: { n: 1 }, _meta: meta({ messages }) }, reopened.sink);
    expect(reopened.applied).toEqual(first.applied);
  });

  test("a failed call draws nothing", () => {
    const { sink, applied } = recorder();
    const report = hydrate(
      {
        isError: true,
        content: [embedded([create("s")])],
        structuredContent: { n: 1 },
        _meta: meta({ messages: [create("s")] }),
      },
      sink,
    );
    expect(applied).toEqual([]);
    expect(report.skipped).toEqual(["the call failed"]);
  });

  test("a result with no view applies nothing and does not throw", () => {
    for (const result of [undefined, null, "text", [], {}, { content: "x", _meta: 3 }]) {
      const { sink, applied } = recorder();
      expect(hydrate(result, sink).applied).toBe(0);
      expect(applied).toEqual([]);
    }
  });
});

describe("embedded resources", () => {
  test("the media type is matched by essence: case-insensitive, parameters ignored", () => {
    expect(isA2uiMediaType("application/a2ui+json")).toBe(true);
    expect(isA2uiMediaType("Application/A2UI+JSON; charset=utf-8")).toBe(true);
    expect(isA2uiMediaType(" application/a2ui+json ;profile=x")).toBe(true);
    expect(isA2uiMediaType("application/json")).toBe(false);
    expect(isA2uiMediaType("application/a2ui+jsonx")).toBe(false);
    expect(isA2uiMediaType(undefined)).toBe(false);
  });

  test("a block of another type is left alone", () => {
    const { sink, applied } = recorder();
    hydrate(
      {
        content: [
          embedded([create("other")], "application/json"),
          { type: "text", text: JSON.stringify([create("text")]) },
          embedded([create("s")], "APPLICATION/A2UI+JSON; charset=utf-8"),
        ],
      },
      sink,
    );
    expect(applied).toEqual([create("s")]);
  });

  test("malformed JSON fails that block only", () => {
    const { sink, applied } = recorder();
    const report = hydrate(
      {
        content: [
          embedded([create("s")]),
          embedded('[{"version":"1.0","updateComponents":'),
          embedded({ version: "1.0", createSurface: { surfaceId: "lone" } }),
          embedded([components("s", "after")]),
        ],
      },
      sink,
    );
    expect(applied).toEqual([create("s"), components("s", "after")]);
    expect(report.skipped).toEqual([
      "content[1]: not valid JSON",
      "content[2]: not an array of messages",
    ]);
  });
});

describe("messages", () => {
  test("a refused message is skipped and the rest still apply", () => {
    const { sink, applied } = recorder((m) => ("bogus" in m ? "unknown message" : undefined));
    const report = hydrate(
      {
        _meta: meta({
          messages: [create("s"), { version: "1.0", bogus: {} }, components("s", "x")],
        }),
      },
      sink,
    );
    expect(applied).toEqual([create("s"), components("s", "x")]);
    expect(report).toEqual({ applied: 2, skipped: ["_meta messages[1]: unknown message"] });
  });

  test("renderer-function envelopes are ignored, wherever they arrive", () => {
    const { sink, applied } = recorder();
    const call = { version: "1.0", callRendererFunction: { functionCallId: "1", call: {} } };
    const response = { version: "1.0", agentFunctionResponse: { functionCallId: "1", value: 1 } };
    const report = hydrate(
      { content: [embedded([response, create("s")])], _meta: meta({ messages: [call] }) },
      sink,
    );
    expect(applied).toEqual([create("s")]);
    expect(report.skipped).toEqual([]);
  });
});

describe("structuredContent as the root data model", () => {
  const layout = [create("s"), components("s", "layout")];

  test("binds to the single surface the messages create", () => {
    const { sink, applied } = recorder();
    hydrate({ structuredContent: { a: 1 }, _meta: meta({ messages: layout }) }, sink);
    expect(applied.at(-1)).toEqual(rootUpdate("s", { a: 1 }));
  });

  test("binds to the named surface when there are several", () => {
    const { sink, applied } = recorder();
    hydrate(
      {
        structuredContent: { a: 1 },
        _meta: meta({ messages: [...layout, create("t")], structuredContentSurfaceId: "t" }),
      },
      sink,
    );
    expect(applied.at(-1)).toEqual(rootUpdate("t", { a: 1 }));
  });

  test("binds to nothing when there are several surfaces and none is named", () => {
    const { sink, applied } = recorder();
    hydrate(
      { structuredContent: { a: 1 }, _meta: meta({ messages: [...layout, create("t")] }) },
      sink,
    );
    expect(applied).toEqual([...layout, create("t")]);
  });

  test("binds to nothing when the named surface does not exist", () => {
    const { sink, applied } = recorder();
    hydrate(
      {
        structuredContent: { a: 1 },
        _meta: meta({ messages: layout, structuredContentSurfaceId: "missing" }),
      },
      sink,
    );
    expect(applied).toEqual(layout);
  });

  test("does not apply when a message already gave that surface data", () => {
    const cases: unknown[][] = [
      [...layout, data("s", { own: true })],
      [...layout, data("s", 1, "/count")],
      [create("s", { dataModel: { own: true } }), components("s", "layout")],
    ];
    for (const messages of cases) {
      const { sink, applied } = recorder();
      hydrate({ structuredContent: { a: 1 }, _meta: meta({ messages }) }, sink);
      expect(applied).toEqual(messages as Record<string, unknown>[]);
    }
  });

  test("does not apply when an embedded resource gave that surface data", () => {
    const { sink, applied } = recorder();
    hydrate(
      {
        content: [embedded([data("s", { own: true })])],
        structuredContent: { a: 1 },
        _meta: meta({ messages: layout }),
      },
      sink,
    );
    expect(applied).toEqual([...layout, data("s", { own: true })]);
  });

  test("data for another surface does not stop it", () => {
    const { sink, applied } = recorder();
    hydrate(
      {
        structuredContent: { a: 1 },
        _meta: meta({
          messages: [...layout, create("t"), data("t", { other: true })],
          structuredContentSurfaceId: "s",
        }),
      },
      sink,
    );
    expect(applied.at(-1)).toEqual(rootUpdate("s", { a: 1 }));
  });

  test("only an object binds: an array, a string and null do not", () => {
    for (const structuredContent of [[1, 2], "text", null, 7]) {
      const { sink, applied } = recorder();
      hydrate({ structuredContent, _meta: meta({ messages: layout }) }, sink);
      expect(applied).toEqual(layout);
    }
  });
});
