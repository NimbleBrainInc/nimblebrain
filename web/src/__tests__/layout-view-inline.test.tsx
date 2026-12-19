// ---------------------------------------------------------------------------
// A call's layout view (`a2ui://`) in the chat
//
// Pins:
//   1. The layout is read from the server whose tool named it, and the frame
//      holds the host's renderer, never a document that server ships.
//   2. The renderer receives one result: the layout's messages ahead of the
//      result's own, with the result's data.
//   3. The renderer's frame loads no remote image.
//   4. A layout that does not read mounts nothing, so the call shows its text.
// ---------------------------------------------------------------------------

import { afterEach, describe, expect, mock, test } from "bun:test";
import { loadAppFrame } from "../../test/app-frame";
import { realClient } from "../../test/setup";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const LAYOUT = "a2ui://charts/result";
const KEY = "org.a2ui/ui";
const create = { version: "1.0", createSurface: { surfaceId: "main", catalogId: "c" } };

const fetchedDocuments: Array<[string, string]> = [];
const readLayouts: Array<[string, string]> = [];
let layoutText: string | null = JSON.stringify([create]);
mock.module("../api/client", () => ({
  ...realClient,
  getResources: async (appName: string, path: string) => {
    fetchedDocuments.push([appName, path]);
    return { html: "<html><head></head><body></body></html>" };
  },
  readResource: async (server: string, uri: string) => {
    readLayouts.push([server, uri]);
    if (layoutText === null) throw new Error("Resource not found");
    return { contents: [{ uri, mimeType: "application/a2ui+json", text: layoutText }] };
  },
}));

const React = await import("react");
const ReactDOMClient = await import("react-dom/client");
const { act } = await import("react");
const { MemoryRouter } = await import("react-router-dom");
const { NoticeProvider } = await import("../components/notices");
const { ThemeProvider } = await import("../context/ThemeContext");
const { BlockTimeline } = await import("../components/BlockTimeline");
type ContentBlock = import("../hooks/chat-store").ContentBlock;
type ToolResultForUI = import("../hooks/chat-store").ToolResultForUI;
type Message = { id?: string; method?: string; params?: Record<string, unknown> };

let teardown: (() => void) | null = null;

afterEach(() => {
  teardown?.();
  teardown = null;
  fetchedDocuments.length = 0;
  readLayouts.length = 0;
  layoutText = JSON.stringify([create]);
});

function layoutCall(result: ToolResultForUI): ContentBlock {
  return {
    type: "tool",
    toolCalls: [
      {
        id: "t1",
        name: "charts__show",
        status: "done",
        input: {},
        resourceUri: LAYOUT,
        appName: "charts",
        result,
        ms: 5,
      },
    ],
  };
}

async function mountTimeline(blocks: ContentBlock[]): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = ReactDOMClient.createRoot(container);
  await act(async () => {
    root.render(
      React.createElement(
        NoticeProvider,
        null,
        React.createElement(
          ThemeProvider,
          null,
          React.createElement(
            MemoryRouter,
            null,
            React.createElement(BlockTimeline, {
              blocks,
              isCurrentMessage: false,
              streamingState: null,
              preparingTool: null,
              displayDetail: "balanced",
            }),
          ),
        ),
      ),
    );
  });
  // The layout is read, then the renderer's document.
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
  teardown = () => {
    act(() => root.unmount());
    container.remove();
  };
  return container;
}

describe("a call's layout view in the chat", () => {
  test("is read from the tool's server and drawn by the host's renderer", async () => {
    const own = { version: "1.0", updateDataModel: { surfaceId: "main", value: { a: 1 } } };
    const rows = { rows: [{ site: "North", total: "12.50" }] };
    const container = await mountTimeline([
      layoutCall({
        content: [{ type: "text", text: "1 row." }],
        structuredContent: rows,
        isError: false,
        _meta: { [KEY]: { resourceUri: [LAYOUT], messages: [own] } },
      }),
    ]);
    expect(readLayouts).toEqual([["charts", LAYOUT]]);
    expect(fetchedDocuments).toEqual([["views", "views/layout"]]);

    const iframe = container.querySelector("iframe");
    if (!iframe) throw new Error("no iframe mounted");
    const inbox: Message[] = [];
    const frame = loadAppFrame(iframe, {
      postMessage(data: unknown) {
        inbox.push(data as Message);
      },
    } as Window);
    // No remote image: an image URL built from the data would carry it out.
    const policy = frame.app.srcdoc.match(/img-src[^;]*/)?.[0];
    expect(policy).toBe("img-src 'self' data: blob:");

    frame.post({
      jsonrpc: "2.0",
      id: "init",
      method: "ui/initialize",
      params: {
        protocolVersion: "2026-01-26",
        appInfo: { name: "iframe", version: "1.0.0" },
        appCapabilities: {},
      },
    });
    await act(async () => {
      frame.post({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
      await new Promise((r) => setTimeout(r, 0));
    });

    const delivered = inbox.find((m) => m.method === "ui/notifications/tool-result")?.params;
    expect(delivered?.structuredContent).toEqual(rows);
    expect(delivered?._meta).toEqual({
      [KEY]: { resourceUri: [LAYOUT], messages: [create, own] },
    });
  });

  test("a stored call, which keeps no _meta, reads the layout it names", async () => {
    const container = await mountTimeline([
      layoutCall({ content: [], structuredContent: { rows: [] }, isError: false }),
    ]);
    expect(readLayouts).toEqual([["charts", LAYOUT]]);
    expect(container.querySelectorAll("iframe").length).toBe(1);
  });

  test.each([
    ["is gone", null],
    ["is not JSON", "<html></html>"],
  ])("a layout that %s mounts nothing", async (_label, text) => {
    layoutText = text;
    const container = await mountTimeline([
      layoutCall({ content: [{ type: "text", text: "1 row." }], isError: false }),
    ]);
    expect(readLayouts).toEqual([["charts", LAYOUT]]);
    expect(fetchedDocuments).toEqual([]);
    expect(container.querySelectorAll("iframe").length).toBe(0);
  });
});
