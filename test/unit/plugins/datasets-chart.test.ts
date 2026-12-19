/**
 * The datasets plugin's chart of a result: which columns it draws, what it refuses, and that
 * a column's name is only ever a title. Drawing the specifications is the views renderer's
 * test (`src/platform/views/ui/src/datasets-chart.test.ts`).
 */

import { describe, expect, test } from "bun:test";
import {
  A2UI_MIME_TYPE,
  buildChart,
  CHART_LAYOUT,
  CHART_LAYOUT_URI,
} from "../../../packages/datasets/src/chart.ts";
import { ToolCallError } from "../../../packages/server-sdk/src/index.ts";

type Json = Record<string, unknown>;

const SPEND = {
  columns: ["site", "spent", "budget", "region"],
  rows: [
    ["North", "18250.50", "17000.00", "West"],
    ["South", "12990.00", null, "East"],
  ],
  truncated: false,
};

const valuesOf = (chart: Json) => (chart.data as { values: Json[] }).values;
const encodingOf = (chart: Json) => chart.encoding as Record<string, Json>;

/** The refusal `build` throws, as `{ code, message }`. */
function refusal(build: () => unknown): { code: string; message: string } {
  try {
    build();
  } catch (err) {
    if (err instanceof ToolCallError) return { code: err.code, message: err.message };
    throw err;
  }
  throw new Error("nothing was refused");
}

describe("the chart of a result", () => {
  test("one y is one mark per row, under keys of the chart's own", () => {
    const { title, view } = buildChart({ mark: "bar", x: "site", y: ["spent"] }, SPEND);
    expect(title).toBe("spent by site");
    expect(view.caption).toBe("2 rows");
    expect(valuesOf(view.chart)).toEqual([
      { x: "North", y0: 18250.5 },
      { x: "South", y0: 12990 },
    ]);
    const { x, y } = encodingOf(view.chart);
    expect(x).toMatchObject({ field: "x", type: "ordinal", sort: null, title: "site" });
    expect(y).toEqual({ field: "y0", type: "quantitative", title: "spent" });
    expect(view.chart.mark).toMatchObject({ type: "bar" });
  });

  test("several y are a layer each, named by a constant, with bars side by side", () => {
    const { title, view } = buildChart({ mark: "bar", x: "site", y: ["spent", "budget"] }, SPEND);
    expect(title).toBe("spent, budget by site");
    expect(valuesOf(view.chart)).toEqual([
      { x: "North", y0: 18250.5, y1: 17000 },
      { x: "South", y0: 12990, y1: null },
    ]);
    const layers = view.chart.layer as { encoding: Record<string, Json> }[];
    expect(layers.map((l) => [l.encoding.y?.field, l.encoding.color?.datum])).toEqual([
      ["y0", "spent"],
      ["y1", "budget"],
    ]);
    expect(layers.map((l) => l.encoding.xOffset?.datum)).toEqual(["spent", "budget"]);
  });

  test("a series column splits one y by its values, in the result's order", () => {
    const { title, view } = buildChart(
      { mark: "line", x: "site", y: ["spent"], series: "region" },
      SPEND,
    );
    expect(title).toBe("spent by site and region");
    expect(valuesOf(view.chart).map((v) => v.s)).toEqual(["West", "East"]);
    const { color, xOffset } = encodingOf(view.chart);
    expect(color).toEqual({ field: "s", type: "nominal", sort: null, title: "region" });
    // Only bars are set side by side.
    expect(xOffset).toBeUndefined();
  });

  test("a column's name reaches the chart as a title, never as a field", () => {
    const names = ['sum("Amount")', "Acct. No. [x]", "it's 100%"];
    const { view } = buildChart(
      { mark: "bar", x: "Acct. No. [x]", y: ['sum("Amount")', "it's 100%"] },
      { columns: names, rows: [["3", "A1", "9"]], truncated: false },
    );
    const fields: string[] = [];
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
      } else if (node !== null && typeof node === "object") {
        for (const [key, value] of Object.entries(node)) {
          if (key === "field" && typeof value === "string") fields.push(value);
          else if (key !== "values") walk(value);
        }
      }
    };
    walk(view.chart);
    expect(fields.sort()).toEqual(["x", "y0", "y1"]);
    expect(Object.keys(valuesOf(view.chart)[0] ?? {})).toEqual(["x", "y0", "y1"]);
  });

  test("a point is placed against a number when every x is one", () => {
    const numbers = {
      columns: ["a", "b"],
      rows: [
        ["1.5", "10"],
        ["2", "30"],
      ],
      truncated: false,
    };
    const point = buildChart({ mark: "point", x: "a", y: ["b"] }, numbers);
    expect(encodingOf(point.view.chart).x).toEqual({
      field: "x",
      type: "quantitative",
      title: "a",
    });
    expect(valuesOf(point.view.chart).map((v) => v.x)).toEqual([1.5, 2]);
    // A year along a line is a label, not a quantity.
    const line = buildChart({ mark: "line", x: "a", y: ["b"] }, numbers);
    expect(encodingOf(line.view.chart).x?.type).toBe("ordinal");
    const mixed = {
      ...numbers,
      rows: [
        ["1.5", "10"],
        ["Feb", "30"],
      ],
    };
    const labels = buildChart({ mark: "point", x: "a", y: ["b"] }, mixed);
    expect(encodingOf(labels.view.chart).x?.type).toBe("ordinal");
  });

  test("an x is the result's own text: values that differ only by spaces stay apart", () => {
    const result = {
      columns: ["a", "b"],
      rows: [
        ["A", "1"],
        [" A ", "2"],
      ],
      truncated: false,
    };
    const { view } = buildChart({ mark: "bar", x: "a", y: ["b"] }, result);
    expect(valuesOf(view.chart).map((v) => v.x)).toEqual(["A", " A "]);
    // A number is read without the spaces around it, as a y is.
    const padded = { ...result, rows: [[" 1.5 ", "1"]] };
    const point = buildChart({ mark: "point", x: "a", y: ["b"] }, padded);
    expect(valuesOf(point.view.chart).map((v) => v.x)).toEqual([1.5]);
  });

  test("an x past what a number holds is a label, and survives the wire", () => {
    const result = {
      columns: ["a", "b"],
      rows: [
        ["1e309", "10"],
        ["2", "30"],
      ],
      truncated: false,
    };
    const { view } = buildChart({ mark: "point", x: "a", y: ["b"] }, result);
    expect(encodingOf(view.chart).x?.type).toBe("ordinal");
    const sent = JSON.parse(JSON.stringify(view.chart)) as Json;
    expect(valuesOf(sent)).toEqual([
      { x: "1e309", y0: 10 },
      { x: "2", y0: 30 },
    ]);
  });

  test("an empty y is a gap, and the caller's title and a cut result are said", () => {
    const { title, view } = buildChart(
      { mark: "line", x: "site", y: ["budget"], title: "Budget" },
      { ...SPEND, truncated: true },
    );
    expect(title).toBe("Budget");
    expect(valuesOf(view.chart).map((v) => v.y0)).toEqual([17000, null]);
    expect(view.caption).toBe("The first 2 rows of a larger result");
    const one = buildChart(
      { mark: "bar", x: "site", y: ["spent"] },
      { ...SPEND, rows: SPEND.rows.slice(0, 1) },
    );
    expect(one.view.caption).toBe("1 row");
  });

  test("many long labels are slanted to fit", () => {
    const rows = Array.from({ length: 30 }, (_, i) => [`A long site name ${i}`, "1", "1", "r"]);
    const { view } = buildChart({ mark: "bar", x: "site", y: ["spent"] }, { ...SPEND, rows });
    expect(encodingOf(view.chart).x?.axis).toEqual({ labelAngle: -40, labelOverlap: true });
    const short = buildChart({ mark: "bar", x: "site", y: ["spent"] }, SPEND);
    expect(encodingOf(short.view.chart).x?.axis).toEqual({ labelAngle: 0, labelOverlap: true });
  });
});

describe("a chart that cannot be drawn is invalid_input, saying how to correct it", () => {
  test.each([
    ["a column the result lacks", { x: "nope", y: ["spent"] }, SPEND, 'It has "site", "spent"'],
    ["a column named twice", { x: "site", y: ["site"] }, SPEND, "named twice"],
    [
      "series beside several y",
      { x: "site", y: ["spent", "budget"], series: "region" },
      SPEND,
      "one y",
    ],
    [
      "two result columns of one name",
      { x: "site", y: ["spent"] },
      { ...SPEND, columns: ["site", "spent", "spent", "region"] },
      "name each with AS",
    ],
    [
      "a y that is not a number",
      { x: "site", y: ["spent"] },
      { ...SPEND, rows: [["North", "$10.00", "1", "West"]] },
      'not a number at row 1: "$10.00"',
    ],
    [
      "a y past what a number holds",
      { x: "site", y: ["spent"] },
      { ...SPEND, rows: [["North", "1e309", "1", "West"]] },
      'too large to draw at row 1: "1e309"',
    ],
    [
      "a y below what a number holds",
      { x: "site", y: ["spent"] },
      {
        ...SPEND,
        rows: [
          ["North", "1", "1", "West"],
          ["South", "-1e309", "1", "East"],
        ],
      },
      'too large to draw at row 2: "-1e309"',
    ],
  ])("%s", (_name, asked, result, says) => {
    const { code, message } = refusal(() => buildChart({ mark: "bar", ...asked }, result));
    expect(code).toBe("invalid_input");
    expect(message).toContain(says);
  });

  test.each(["0x10", "Infinity", "1,234", "12abc", "NaN", "1e"])(
    "%s is not a number, whatever JavaScript would make of it",
    (cell) => {
      const result = { columns: ["a", "b"], rows: [["x", cell]], truncated: false };
      expect(refusal(() => buildChart({ mark: "bar", x: "a", y: ["b"] }, result)).code).toBe(
        "invalid_input",
      );
    },
  );

  test.each([
    ["12", 12],
    ["-0.50", -0.5],
    [" 3.25 ", 3.25],
    ["1e3", 1000],
    [".5", 0.5],
  ])("%s is %p", (cell, value) => {
    const result = { columns: ["a", "b"], rows: [["x", cell]], truncated: false };
    const { view } = buildChart({ mark: "bar", x: "a", y: ["b"] }, result);
    expect(valuesOf(view.chart)[0]?.y0).toBe(value);
  });
});

describe("the layout", () => {
  test("is one surface that binds the answer's title and view", () => {
    expect(CHART_LAYOUT_URI).toBe("a2ui://datasets/chart");
    expect(A2UI_MIME_TYPE).toBe("application/a2ui+json");
    const [create, update] = CHART_LAYOUT;
    expect(create?.createSurface?.surfaceId).toBe(update?.updateComponents?.surfaceId);
    const bound = JSON.stringify(update).match(/"@path":"[^"]+"|\$\{[^}]+\}/g);
    expect(bound).toEqual(["${/title}", '"@path":"/view/chart"', '"@path":"/view/caption"']);
  });
});
