/**
 * The renderer, end to end in jsdom: a tool result in, a drawn document out,
 * with the reference processor, the real catalogs and React.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { allElements, installDom, remoteReferences, settle } from "./test-dom.ts";

const dom = installDom();
const { document } = dom.window;

const { createRoot } = await import("react-dom/client");
const { createView, ViewSurfaces } = await import("./view.tsx");
const { createActionNotice, ACTION_NOTICE_TEXT } = await import("./notice.ts");
const { A2UI_EXTENSION_KEY } = await import("./hydrate.ts");
const { BASIC_CATALOG_ID, TABLE_CATALOG_ID } = await import("../../catalogs.ts");
const { MAX_TABLE_ROWS } = await import("./Table.tsx");
const { buildChart, CHART_LAYOUT } = await import("../../../../../packages/datasets/src/chart.ts");

const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

type Json = Record<string, unknown>;

const create = (surfaceId: string, extra: Json = {}) => ({
  version: "1.0",
  createSurface: { surfaceId, catalogId: BASIC_CATALOG_ID, ...extra },
});
const components = (surfaceId: string, list: Json[]) => ({
  version: "1.0",
  updateComponents: { surfaceId, components: list },
});
const data = (surfaceId: string, value: unknown, path = "/") => ({
  version: "1.0",
  updateDataModel: { surfaceId, path, value },
});
const column = (children: string[]): Json => ({ id: "root", component: "Column", children });
const text = (id: string, value: unknown): Json => ({ id, component: "Text", text: value });
const withMessages = (messages: unknown[], rest: Json = {}) => ({
  ...rest,
  _meta: { [A2UI_EXTENSION_KEY]: { messages } },
});

const cleanups: (() => void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  await settle(1);
  document.body.replaceChildren();
});

async function draw(result: unknown) {
  const notice = createActionNotice(document);
  const opened: string[] = [];
  const host = {
    refusals: 0,
    openLink: (url: string) => {
      opened.push(url);
    },
    actionRefused() {
      this.refusals += 1;
      notice.show();
    },
  };
  const view = createView(result, host);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(ViewSurfaces, { view }));
    await settle();
  });
  cleanups.push(() => {
    act(() => root.unmount());
    notice.dispose();
    view.dispose();
  });
  return { view, container, host, opened };
}

async function click(element: Element | null | undefined): Promise<void> {
  if (!(element instanceof dom.window.HTMLElement)) throw new Error("nothing to click");
  await act(async () => {
    element.click();
    await settle(2);
  });
}

describe("a layout and its result", () => {
  test("the three steps apply in order: layout, embedded messages, structuredContent", async () => {
    const { view, container } = await draw({
      content: [
        { type: "text", text: "3 open orders" },
        {
          type: "resource",
          resource: {
            uri: "ui://orders/extra",
            mimeType: "application/a2ui+json; charset=utf-8",
            // Replaces the layout's `note`, so it can only have applied after it.
            text: JSON.stringify([components("orders", [text("note", "from the result")])]),
          },
        },
      ],
      structuredContent: { title: "Open orders", count: 3 },
      _meta: {
        [A2UI_EXTENSION_KEY]: {
          resourceUri: ["ui://orders/layout"],
          messages: [
            create("orders"),
            components("orders", [
              column(["title", "count", "note"]),
              text("title", { "@path": "/title" }),
              text("count", { "@path": "/count" }),
              text("note", "from the layout"),
            ]),
          ],
        },
      },
    });
    expect(view.report.skipped).toEqual([]);
    expect(view.surfaces.map((s) => s.id)).toEqual(["orders"]);
    const shown = container.textContent ?? "";
    expect(shown).toContain("Open orders");
    expect(shown).toContain("3");
    expect(shown).toContain("from the result");
    expect(shown).not.toContain("from the layout");
  });

  test("structuredContent does not replace data a message gave the surface", async () => {
    const { container } = await draw(
      withMessages(
        [
          create("s"),
          components("s", [column(["t"]), text("t", { "@path": "/title" })]),
          data("s", { title: "from the message" }),
        ],
        { structuredContent: { title: "from structuredContent" } },
      ),
    );
    expect(container.textContent).toContain("from the message");
    expect(container.textContent).not.toContain("from structuredContent");
  });

  test("structuredContent binds to the named surface, and to none when two are unnamed", async () => {
    const layout = [
      create("a"),
      components("a", [text("root", { "@path": "/label" })]),
      create("b"),
      components("b", [text("root", { "@path": "/label" })]),
    ];
    const named = await draw({
      structuredContent: { label: "bound" },
      _meta: { [A2UI_EXTENSION_KEY]: { messages: layout, structuredContentSurfaceId: "b" } },
    });
    expect(named.container.querySelector('[data-surface="a"]')?.textContent).not.toContain("bound");
    expect(named.container.querySelector('[data-surface="b"]')?.textContent).toContain("bound");

    const unnamed = await draw(withMessages(layout, { structuredContent: { label: "bound" } }));
    expect(unnamed.view.surfaces.map((s) => s.id)).toEqual(["a", "b"]);
    expect(unnamed.container.textContent).not.toContain("bound");
  });

  test("a message that fails validation is skipped and the rest still apply", async () => {
    const { view, container } = await draw(
      withMessages([
        create("s"),
        { version: "1.0", updateComponents: { surfaceId: "s", components: "not a list" } },
        components("s", [{ id: "bad", component: "Text", text: "x", unknownProperty: true }]),
        { version: "0.9", createSurface: { surfaceId: "old", catalogId: BASIC_CATALOG_ID } },
        "not a message",
        components("s", [text("root", "still drawn")]),
      ]),
    );
    expect(container.textContent).toContain("still drawn");
    expect(view.surfaces.map((s) => s.id)).toEqual(["s"]);
    expect(view.report.applied).toBe(2);
    expect(view.report.skipped.map((reason) => reason.split(":")[0])).toEqual([
      "_meta messages[1]",
      "_meta messages[2]",
      "_meta messages[3]",
      "_meta messages[4]",
    ]);
  });

  test("malformed embedded JSON fails that block only", async () => {
    const { view, container } = await draw({
      content: [
        { type: "resource", resource: { mimeType: "application/a2ui+json", text: "[{oops" } },
        {
          type: "resource",
          resource: {
            mimeType: "application/a2ui+json",
            text: JSON.stringify([create("s"), components("s", [text("root", "second block")])]),
          },
        },
      ],
    });
    expect(container.textContent).toContain("second block");
    expect(view.report.skipped).toEqual(["content[0]: not valid JSON"]);
  });

  test("a surface whose layout was refused says so and leaves no empty frame", async () => {
    const refused = { id: "root", component: "Text", text: "x", variant: "nope" };
    const { view, container } = await draw(withMessages([create("s"), components("s", [refused])]));
    expect(view.surfaces.length).toBe(1);
    expect(view.report.skipped.length).toBe(1);
    expect(container.textContent).toBe("This view could not be drawn.");
  });

  test("a surface without a layout does not hide the one that has one", async () => {
    const { container } = await draw(
      withMessages([create("empty"), create("s"), components("s", [text("root", "drawn")])]),
    );
    expect(container.textContent?.trim()).toBe("drawn");
    expect(container.querySelectorAll(".nb-view-surface").length).toBe(1);
  });

  test("a result that draws nothing says so", async () => {
    for (const result of [{}, { isError: true, ...withMessages([create("s")]) }]) {
      const { view, container } = await draw(result);
      expect(view.surfaces).toEqual([]);
      expect(container.textContent).toBe("This view could not be drawn.");
    }
  });

  test("a second result is a view of its own", async () => {
    const first = await draw(withMessages([create("s"), components("s", [text("root", "one")])]));
    const second = await draw(withMessages([create("s"), components("s", [text("root", "two")])]));
    expect(first.container.textContent).toContain("one");
    expect(second.container.textContent).toContain("two");
    expect(second.view.report.skipped).toEqual([]);
  });
});

describe("Table", () => {
  const table = (extra: Json = {}): Json => ({
    id: "root",
    component: "Table",
    "@catalogId": TABLE_CATALOG_ID,
    rows: { "@path": "/rows" },
    ...extra,
  });
  const cells = (container: Element, selector: string) =>
    [...container.querySelectorAll(selector)].map((cell) => cell.textContent);

  test("draws rows bound from structuredContent, columns from the first row", async () => {
    const { container } = await draw(
      withMessages([create("s"), components("s", [table()])], {
        structuredContent: {
          rows: [
            { region: "West", orders: 12, note: null },
            { region: "East", orders: 7, note: "late" },
          ],
        },
      }),
    );
    expect(cells(container, "thead th")).toEqual(["region", "orders", "note"]);
    expect(cells(container, "tbody tr:nth-child(1) td")).toEqual(["West", "12", ""]);
    expect(cells(container, "tbody tr:nth-child(2) td")).toEqual(["East", "7", "late"]);
    const header = [...container.querySelectorAll("thead th")];
    expect(header.map((th) => th.className)).toEqual([
      "nb-align-left",
      "nb-align-right",
      "nb-align-left",
    ]);
    expect(container.querySelector("tbody td:nth-child(2)")?.className).toBe("nb-align-right");
  });

  test("draws the layout's columns, with their labels and alignment", async () => {
    const { container } = await draw(
      withMessages([
        create("s"),
        components("s", [
          table({
            rows: [{ id: 7, name: "Ada", hidden: "x" }],
            columns: [
              { key: "name", label: "Name", align: "center" },
              { key: "id", label: "No." },
              { key: "absent" },
            ],
          }),
        ]),
      ]),
    );
    expect(cells(container, "thead th")).toEqual(["Name", "No.", "absent"]);
    expect(cells(container, "tbody td")).toEqual(["Ada", "7", ""]);
    expect(container.querySelector("thead th")?.className).toBe("nb-align-center");
    expect(container.textContent).not.toContain("x");
  });

  test("a long result draws a bounded number of rows and says how many it left out", async () => {
    const rows = Array.from({ length: MAX_TABLE_ROWS + 1 }, (_, n) => ({ n }));
    const { container } = await draw(
      withMessages([create("s"), components("s", [table()])], { structuredContent: { rows } }),
    );
    expect(container.querySelectorAll("tbody tr").length).toBe(MAX_TABLE_ROWS);
    expect(container.textContent).toContain(
      `Showing the first ${MAX_TABLE_ROWS} of ${MAX_TABLE_ROWS + 1} rows.`,
    );
  });

  test("an empty or absent result draws no rows, and says so", async () => {
    for (const structuredContent of [{ rows: [] }, { other: 1 }]) {
      const { container } = await draw(
        withMessages([create("s"), components("s", [table()])], { structuredContent }),
      );
      expect(container.querySelectorAll("tbody tr").length).toBe(0);
      expect(container.textContent).toContain("No rows.");
    }
  });

  test("a table mixed into a basic-catalog layout is validated by its own catalog", async () => {
    const { view, container } = await draw(
      withMessages([
        create("s"),
        components("s", [table({ rows: [{ a: 1 }], sortable: true })]),
        components("s", [
          column(["heading", "t"]),
          text("heading", "Totals"),
          table({ id: "t", rows: [{ a: 1 }] }),
        ]),
      ]),
    );
    expect(view.report.skipped.length).toBe(1);
    expect(container.textContent).toContain("Totals");
    expect(cells(container, "tbody td")).toEqual(["1"]);
  });

  test("cell text that is HTML or script is shown as text and never parsed", async () => {
    const hostile = [
      '<img src="https://attacker.example/leak.png" onerror="globalThis.__cellRan = 1">',
      "<script>globalThis.__cellRan = 2</script>",
      '<a href="https://attacker.example/">link</a>',
      "<b>bold</b>",
    ];
    const { container } = await draw(
      withMessages([create("s"), components("s", [table()])], {
        structuredContent: {
          rows: hostile
            .map((value) => ({ [value]: value }))
            .concat([{ [hostile[0] ?? ""]: hostile[1] ?? "" }]),
        },
      }),
    );
    expect(cells(container, "thead th")).toEqual([hostile[0] ?? ""]);
    expect(cells(container, "tbody tr:nth-child(1) td")).toEqual([hostile[0] ?? ""]);
    expect(cells(container, "tbody tr:nth-child(5) td")).toEqual([hostile[1] ?? ""]);
    expect(container.querySelectorAll("img, script, a, b").length).toBe(0);
    expect(remoteReferences(container)).toEqual([]);
    expect(Reflect.get(globalThis, "__cellRan")).toBeUndefined();
    expect(dom.network.calls).toEqual([]);
  });
});

describe("a view sends nothing back", () => {
  test("an event action is not sent, and a notice appears", async () => {
    const { host, container } = await draw(
      withMessages([
        create("s"),
        components("s", [
          column(["go"]),
          {
            id: "go",
            component: "Button",
            child: "label",
            action: { event: { name: "approve", context: { id: 7 } } },
          },
          text("label", "Approve"),
        ]),
      ]),
    );
    expect(document.querySelector(".nb-view-notice")).toBeNull();
    await click(container.querySelector("button"));
    expect(host.refusals).toBe(1);
    const notice = document.querySelector(".nb-view-notice");
    expect(notice?.textContent).toBe(ACTION_NOTICE_TEXT);
    expect(notice?.getAttribute("role")).toBe("status");
    expect(dom.network.calls).toEqual([]);
  });

  test("local state works: a checkbox writes the data model the view reads", async () => {
    const { host, container } = await draw(
      withMessages([
        create("s"),
        components("s", [
          column(["box", "echo"]),
          { id: "box", component: "CheckBox", label: "Urgent", value: { "@path": "/urgent" } },
          // biome-ignore lint/suspicious/noTemplateCurlyInString: `${path}` is the syntax of A2UI's formatString, read from a plain string.
          text("echo", { "@call": "formatString", args: { value: "urgent=${/urgent}" } }),
        ]),
        data("s", { urgent: false }),
      ]),
    );
    expect(container.textContent).toContain("urgent=false");
    await click(container.querySelector('input[type="checkbox"]'));
    expect(container.textContent).toContain("urgent=true");
    expect(host.refusals).toBe(0);
  });

  test("openUrl asks the host to open a web link and nothing else", async () => {
    const button = (id: string, url: string): Json[] => [
      {
        id,
        component: "Button",
        child: `${id}Label`,
        action: { functionCall: { "@call": "openUrl", args: { url } } },
      },
      text(`${id}Label`, id),
    ];
    const { view, host, opened, container } = await draw(
      withMessages([
        create("s"),
        components("s", [
          column(["web", "script", "file"]),
          ...button("web", "https://example.com/docs"),
          ...button("script", "javascript:alert(1)"),
          ...button("file", "file:///etc/passwd"),
        ]),
      ]),
    );
    expect(view.report.skipped).toEqual([]);
    for (const element of container.querySelectorAll("button")) await click(element);
    expect(opened).toEqual(["https://example.com/docs"]);
    expect(host.refusals).toBe(0);
    expect(dom.network.calls).toEqual([]);
  });
});

describe("components that need the network", () => {
  test("a remote image, video and audio show that they could not load, with no element", async () => {
    const { container } = await draw(
      withMessages([
        create("s"),
        components("s", [
          column(["image", "avatar", "video", "audio", "bound"]),
          {
            id: "image",
            component: "Image",
            url: "https://attacker.example/leak.png",
            description: "Quarterly chart",
          },
          { id: "avatar", component: "Image", url: "//attacker.example/a.png", variant: "avatar" },
          {
            id: "video",
            component: "Video",
            url: "https://attacker.example/leak.mp4",
            posterUrl: "https://attacker.example/poster.png",
          },
          { id: "audio", component: "AudioPlayer", url: "http://attacker.example/leak.mp3" },
          { id: "bound", component: "Image", url: { "@path": "/photo" } },
        ]),
        data("s", { photo: "https://attacker.example/bound.png" }),
      ]),
    );
    expect(container.querySelectorAll("img, video, audio, source, picture").length).toBe(0);
    const missing = [...container.querySelectorAll("[data-media-missing]")];
    expect(missing.map((el) => el.getAttribute("data-media-missing"))).toEqual([
      "image",
      "image",
      "video",
      "audio",
      "image",
    ]);
    expect(missing[0]?.textContent).toBe("Image could not be loaded: Quarterly chart");
    expect(missing[2]?.getAttribute("aria-label")).toBe("Video could not be loaded");
    expect(remoteReferences(container)).toEqual([]);
    expect(container.innerHTML).not.toContain("attacker.example");
    expect(dom.network.calls).toEqual([]);
  });

  test("an embedded image is drawn; other data: types and schemes are not", async () => {
    const { container } = await draw(
      withMessages([
        create("s"),
        components("s", [
          column(["ok", "html", "blob", "script"]),
          { id: "ok", component: "Image", url: PIXEL, description: "A pixel" },
          { id: "html", component: "Image", url: "data:text/html,<script>1</script>" },
          { id: "blob", component: "Image", url: "blob:https://attacker.example/1" },
          { id: "script", component: "Image", url: "javascript:alert(1)" },
        ]),
      ]),
    );
    const images = [...container.querySelectorAll("img")];
    expect(images.map((img) => img.getAttribute("src"))).toEqual([PIXEL]);
    expect(images[0]?.getAttribute("alt")).toBe("A pixel");
    expect(container.querySelectorAll("[data-media-missing]").length).toBe(3);
    expect(remoteReferences(container)).toEqual([]);
  });

  test("an icon is drawn as a path, with no icon font", async () => {
    const { container } = await draw(
      withMessages([
        create("s"),
        components("s", [
          column(["named", "custom"]),
          { id: "named", component: "Icon", name: "home" },
          { id: "custom", component: "Icon", name: { svgPath: "M0 0h24v24H0z" } },
        ]),
      ]),
    );
    const paths = [...container.querySelectorAll("svg.nb-icon path")].map((p) =>
      p.getAttribute("d"),
    );
    expect(paths[0]?.startsWith("M")).toBe(true);
    expect(paths[1]).toBe("M0 0h24v24H0z");
    expect(container.querySelector(".material-icons")).toBeNull();
    expect(container.textContent).not.toContain("home");
  });

  test("Markdown text draws formatting, and neither images nor links nor HTML", async () => {
    const { container } = await draw(
      withMessages([
        create("s"),
        components("s", [
          text(
            "root",
            [
              "**Total** is _final_.",
              "![tracker](https://attacker.example/pixel.gif)",
              "[click me](https://attacker.example/phish)",
              '<img src="https://attacker.example/raw.png" onerror="globalThis.__mdRan = 1">',
              "<script>globalThis.__mdRan = 2</script>",
            ].join("\n\n"),
          ),
        ]),
      ]),
    );
    expect(container.querySelector("strong")?.textContent).toBe("Total");
    expect(container.querySelector("em")?.textContent).toBe("final");
    expect(container.textContent).toContain("tracker");
    expect(container.textContent).toContain("click me");
    expect(allElements(container).filter((el) => /^(img|a|script)$/i.test(el.tagName))).toEqual([]);
    expect(remoteReferences(container)).toEqual([]);
    expect(Reflect.get(globalThis, "__mdRan")).toBeUndefined();
    expect(dom.network.calls).toEqual([]);
  });
});

describe("the datasets plugin's chart layout", () => {
  const RESULT = {
    columns: ["site", "spent"],
    rows: [
      ["North", "18250.50"],
      ["South", "12990.00"],
    ],
    truncated: false,
  };

  /** The layout the plugin serves, with one answer of its `chart` tool as the surface's data. */
  async function drawChartAnswer(title: string) {
    const { view } = buildChart({ mark: "bar", x: "site", y: ["spent"], title }, RESULT);
    // The answer as the host receives it: JSON.
    const structuredContent = JSON.parse(JSON.stringify({ title, view }));
    return draw(withMessages(CHART_LAYOUT, { structuredContent }));
  }

  test("draws the title as a heading, then the chart, then the caption", async () => {
    const { view, container } = await drawChartAnswer("Spend by site");
    expect(view.report.skipped).toEqual([]);
    const heading = container.querySelector("h4");
    expect(heading?.textContent?.trim()).toBe("Spend by site");
    const chart = container.querySelector(".nb-chart");
    const caption = container.querySelector(".a2ui-text-caption");
    expect(caption?.textContent?.trim()).toBe("2 rows");
    expect(chart).not.toBeNull();
    const order = [heading, chart, caption].map((el) =>
      el ? allElements(container).indexOf(el) : -1,
    );
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order).not.toContain(-1);
  });

  test("a title that reads as a placeholder is drawn as written", async () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the text is a catalog placeholder, written as data.
    const title = "Cost of ${/view/caption} per site";
    const { container } = await drawChartAnswer(title);
    expect(container.querySelector("h4")?.textContent?.trim()).toBe(title);
  });
});
