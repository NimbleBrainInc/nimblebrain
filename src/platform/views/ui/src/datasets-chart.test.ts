/**
 * The charts the datasets plugin writes, drawn here: its specification is this renderer's
 * input, and nothing else checks that what one writes the other draws. Each is drawn with
 * column names a chart cannot look a value up by, since a result's names are any text.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { buildChart } from "../../../../../packages/datasets/src/chart.ts";
import { installDom, remoteReferences, settle } from "./test-dom.ts";

const dom = installDom();
const { document } = dom.window;
const { drawChart } = await import("./chart.ts");

const THEME = {
  text: "#111111",
  muted: "#555555",
  border: "#dddddd",
  accent: "#0055aa",
  font: "Inter, sans-serif",
};

const SITE = "Site.Name [x]";
const SPENT = 'sum("Amount")';
const BUDGET = "it's 100%";
const RESULT = {
  columns: [SITE, SPENT, BUDGET, "region"],
  rows: [
    ["North", "18250.50", "17000.00", "West"],
    ["South", "12990.00", null, "East"],
    ["East", "5", "6", "East"],
  ],
  truncated: false,
};

const charts: { finalize(): void }[] = [];
afterEach(() => {
  for (const chart of charts.splice(0)) chart.finalize();
  document.body.replaceChildren();
});

/** Draw what the plugin builds; answer the drawing's accessible labels and what it was refused. */
async function draw(asked: Parameters<typeof buildChart>[0], result = RESULT) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const refused: string[] = [];
  // The specification as the host receives it: JSON, which holds no number that is not finite.
  const spec = JSON.parse(JSON.stringify(buildChart(asked, result).view.chart));
  const chart = drawChart(container, spec, {
    width: 600,
    height: 300,
    theme: THEME,
    onRefused: (uri) => refused.push(uri),
  });
  charts.push(chart);
  await chart.ready;
  await settle(3);
  const labels = [...container.querySelectorAll("[aria-label]")].map(
    (el) => el.getAttribute("aria-label") ?? "",
  );
  return { container, labels, refused };
}

const marks = (container: Element, kind: string) =>
  container.querySelectorAll(`[aria-roledescription="${kind}"]`).length;

describe("the datasets plugin's charts", () => {
  test("a bar per row, titled by the columns' names", async () => {
    const { container, labels, refused } = await draw({ mark: "bar", x: SITE, y: [SPENT] });
    expect(marks(container, "bar")).toBe(3);
    expect(labels).toContain(
      `X-axis titled '${SITE}' for a discrete scale with 3 values: North, South, East`,
    );
    expect(labels).toContain(`${SITE}: North; ${SPENT}: 18250.5`);
    expect(refused).toEqual([]);
    expect(remoteReferences(container)).toEqual([]);
  });

  test("several y draw a bar each, with a legend of their names and a gap for an empty one", async () => {
    const { container, labels, refused } = await draw({ mark: "bar", x: SITE, y: [SPENT, BUDGET] });
    expect(marks(container, "bar")).toBe(5);
    expect(labels).toContain(`${SITE}: North; ${BUDGET}: 17000`);
    expect(labels.some((l) => l.includes("legend") && l.includes(BUDGET))).toBe(true);
    expect(refused).toEqual([]);
  });

  test("a series column draws a line per value", async () => {
    const { container, labels, refused } = await draw({
      mark: "line",
      x: SITE,
      y: [SPENT],
      series: "region",
    });
    expect(marks(container, "line mark")).toBe(2);
    expect(labels.some((l) => l.includes("legend titled 'region'"))).toBe(true);
    expect(refused).toEqual([]);
  });

  test("points against a numeric x sit on a linear scale", async () => {
    const { container, labels } = await draw(
      { mark: "point", x: "a", y: ["b"] },
      {
        columns: ["a", "b"],
        rows: [
          ["1.5", "10"],
          ["2", "30"],
        ],
        truncated: false,
      },
    );
    expect(marks(container, "point")).toBe(2);
    expect(labels.some((l) => l.startsWith("X-axis titled 'a' for a linear scale"))).toBe(true);
  });

  test("x values that differ only by spaces are a bar each, never one stacked", async () => {
    const { container, labels } = await draw(
      { mark: "bar", x: "a", y: ["b"] },
      {
        columns: ["a", "b"],
        rows: [
          ["A", "1"],
          [" A ", "2"],
        ],
        truncated: false,
      },
    );
    expect(marks(container, "bar")).toBe(2);
    expect(labels).toContain("X-axis titled 'a' for a discrete scale with 2 values: A,  A ");
    // Stacked under one label, the axis would reach their sum.
    expect(labels).toContain("Y-axis titled 'b' for a linear scale with values from 0.0 to 2.0");
  });

  test("an x past what a number holds is drawn as a label, a point per row", async () => {
    const { container, labels } = await draw(
      { mark: "point", x: "a", y: ["b"] },
      {
        columns: ["a", "b"],
        rows: [
          ["1e309", "10"],
          ["2", "30"],
        ],
        truncated: false,
      },
    );
    expect(marks(container, "point")).toBe(2);
    expect(labels).toContain("X-axis titled 'a' for a discrete scale with 2 values: 1e309, 2");
  });

  test("a result of no rows draws its axes and nothing else", async () => {
    const { container, refused } = await draw(
      { mark: "bar", x: "a", y: ["b"] },
      { columns: ["a", "b"], rows: [], truncated: false },
    );
    expect(marks(container, "bar")).toBe(0);
    expect(marks(container, "axis")).toBe(2);
    expect(refused).toEqual([]);
  });

  test("a value that looks like markup or a URL is drawn as a label", async () => {
    const hostile = '<img src="https://leak.example/x.png">';
    const { container, refused } = await draw(
      { mark: "bar", x: "a", y: ["b"], series: "c" },
      {
        columns: ["a", "b", "c"],
        rows: [[hostile, "1", "url(https://leak.example/p.svg#p)"]],
        truncated: false,
      },
    );
    expect(marks(container, "bar")).toBe(1);
    expect(container.querySelector("img")).toBeNull();
    expect(refused).toEqual([]);
    expect(remoteReferences(container)).toEqual([]);
  });
});
