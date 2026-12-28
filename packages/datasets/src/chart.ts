/**
 * A query's result as a chart: the layout the `chart` tool names, and the data that layout
 * draws (the answer's `view`). The layout is A2UI 1.0 (the MCP extension `org.a2ui/ui`): a host
 * that draws it reads it from this server and binds the answer to it; any other host ignores
 * both and reads the answer's text.
 */

import { ToolCallError } from "../../server-sdk/src/index.ts";
import type { Input } from "./contract.ts";

/** The MCP extension a tool names its layout under, in its `_meta`. */
export const A2UI_EXTENSION = "org.a2ui/ui";
export const A2UI_MIME_TYPE = "application/a2ui+json";
export const CHART_LAYOUT_URI = "a2ui://datasets/chart";

const BASIC_CATALOG = "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json";
const VEGA_CHART_CATALOG = "https://a2ui.org/specification/v1_0/catalogs/vegachart/catalog.json";
const CHART_HEIGHT = 300;

/** The layout: a heading, the chart and a line saying how many rows it drew. */
export const CHART_LAYOUT = [
  { version: "1.0", createSurface: { surfaceId: "chart", catalogId: BASIC_CATALOG } },
  {
    version: "1.0",
    updateComponents: {
      surfaceId: "chart",
      components: [
        { id: "root", component: "Column", children: ["title", "chart", "caption"] },
        {
          id: "title",
          component: "Text",
          // A heading is Markdown in a `Text`: the catalog's variants are body and caption.
          // biome-ignore lint/suspicious/noTemplateCurlyInString: the placeholder is the catalog's, filled by the renderer.
          text: { "@call": "formatString", args: { value: "#### ${/title}" } },
        },
        {
          id: "chart",
          component: "VegaChart",
          "@catalogId": VEGA_CHART_CATALOG,
          spec: { "@path": "/view/chart" },
          height: CHART_HEIGHT,
        },
        {
          id: "caption",
          component: "Text",
          variant: "caption",
          text: { "@path": "/view/caption" },
        },
      ],
    },
  },
];

type Json = Record<string, unknown>;
type Cell = string | null;

/** What `chart` adds to a result: its heading and what the layout draws. */
export interface Chart {
  title: string;
  view: { chart: Json; caption: string };
}

/** A decimal number as a result writes one, and nothing JavaScript alone would read as one. */
const NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;

const quoted = (names: string[]) => names.map((n) => JSON.stringify(n)).join(", ");

/** A named column's place in the result, refusing a name it lacks or has twice. */
function columnAt(columns: string[], name: string, role: string): number {
  const at = columns.indexOf(name);
  if (at < 0) {
    throw new ToolCallError(
      "invalid_input",
      `${role} names no column of the result: ${JSON.stringify(name)}. It has ${quoted(columns)}`,
    );
  }
  if (columns.indexOf(name, at + 1) >= 0) {
    throw new ToolCallError(
      "invalid_input",
      `two columns of the result are named ${JSON.stringify(name)}: name each with AS`,
    );
  }
  return at;
}

/**
 * The number a cell's text writes, read without the spaces around it; undefined when it writes
 * none. `1e309` writes one past what a number holds: it is read as Infinity, which JSON sends as
 * null, so a caller checks the number is finite before a chart holds it.
 */
function numberOf(text: string): number | undefined {
  const trimmed = text.trim();
  return NUMBER.test(trimmed) ? Number(trimmed) : undefined;
}

/** A y cell as a number; null for an empty one. */
function measure(cell: Cell, column: string, row: number): number | null {
  const text = cell?.trim() ?? "";
  if (text === "") return null;
  const value = numberOf(text);
  if (value === undefined || !Number.isFinite(value)) {
    const shown = JSON.stringify(text.length > 40 ? `${text.slice(0, 40)}…` : text);
    throw new ToolCallError(
      "invalid_input",
      value === undefined
        ? `y column ${JSON.stringify(column)} is not a number at row ${row}: ${shown}. Cast it to a number in the SQL`
        : `y column ${JSON.stringify(column)} is too large to draw at row ${row}: ${shown}`,
    );
  }
  return value;
}

const MARKS: Record<Input<"chart">["mark"], Json> = {
  bar: { type: "bar", tooltip: true },
  line: { type: "line", point: true, tooltip: true },
  point: { type: "point", filled: true, tooltip: true },
};

/** Up to this many characters of labels are written level; more are slanted to fit. */
const LEVEL_LABEL_CHARS = 80;

type Asked = Pick<Input<"chart">, "mark" | "x" | "y" | "series" | "title">;

/** Where the result holds each column the chart names, refusing a call that names one badly. */
function places(asked: Asked, columns: string[]): { x: number; y: number[]; series: number } {
  const { x, y, series } = asked;
  if (series !== undefined && y.length > 1) {
    throw new ToolCallError("invalid_input", "series splits one y: pass one y, or leave it out");
  }
  const named = [x, ...y, ...(series === undefined ? [] : [series])];
  const repeated = named.find((name, i) => named.indexOf(name) < i);
  if (repeated !== undefined) {
    throw new ToolCallError(
      "invalid_input",
      `${JSON.stringify(repeated)} is named twice among x, y and series`,
    );
  }
  return {
    x: columnAt(columns, x, "x"),
    y: y.map((name) => columnAt(columns, name, "y")),
    series: series === undefined ? -1 : columnAt(columns, series, "series"),
  };
}

/** The x channel: a number's place for points that all have one, else a label in row order. */
function xChannel(title: string, labels: string[], numeric: boolean): Json {
  if (numeric) return { field: "x", type: "quantitative", title };
  const chars = [...new Set(labels)].join("").length;
  return {
    field: "x",
    type: "ordinal",
    sort: null,
    title,
    axis: { labelAngle: chars <= LEVEL_LABEL_CHARS ? 0 : -40, labelOverlap: true },
  };
}

const yChannel = (i: number, title: string | null): Json => ({
  field: `y${i}`,
  type: "quantitative",
  title,
});

/**
 * The Vega-Lite specification. `grouped` sets bars of several series side by side: stacked,
 * they would add up measures that are not parts of one whole (spent and budget).
 */
function specOf(asked: Asked, values: Json[], x: Json, split: boolean, grouped: boolean): Json {
  const { mark, y, series } = asked;
  if (y.length > 1) {
    // One layer per measure: its name is a constant of the layer, so the legend reads it.
    return {
      data: { values },
      encoding: { x },
      layer: y.map((name, i) => ({
        mark: MARKS[mark],
        encoding: {
          // The name stays the field's title, for the tooltip; the shared axis carries none.
          y: { ...yChannel(i, name), axis: { title: null } },
          color: { datum: name, type: "nominal", title: null },
          ...(grouped ? { xOffset: { datum: name, type: "nominal" } } : {}),
        },
      })),
    };
  }
  const by: Json = { field: "s", type: "nominal", sort: null };
  return {
    data: { values },
    mark: MARKS[mark],
    encoding: {
      x,
      y: yChannel(0, y[0] ?? null),
      ...(split ? { color: { ...by, title: series } } : {}),
      ...(split && grouped ? { xOffset: by } : {}),
    },
  };
}

/**
 * The chart of a result. Every row is one record under keys of the chart's own (`x`, `y0`…,
 * `s`), never the result's column names: a name such as `sum("Amount")` or `Acct. No.` is not
 * one a chart can look a value up by. The names are the axis and legend titles.
 */
export function buildChart(
  asked: Asked,
  result: { columns: string[]; rows: Cell[][]; truncated: boolean },
): Chart {
  const { mark, x, y, series } = asked;
  const { rows } = result;
  const at = places(asked, result.columns);

  // A label is the result's own text: two values SQL keeps apart are two places on the axis.
  const labels = rows.map((row) => row[at.x] ?? "");
  const numbers = mark === "point" ? labels.map(numberOf) : [];
  const numericX = numbers.length > 0 && numbers.every((n) => Number.isFinite(n));
  const values = rows.map((row, r) => {
    const record: Json = { x: numericX ? numbers[r] : labels[r] };
    for (const [i, column] of at.y.entries()) {
      record[`y${i}`] = measure(row[column] ?? null, y[i] ?? "", r + 1);
    }
    if (at.series >= 0) record.s = row[at.series] ?? "";
    return record;
  });

  const count = `${rows.length} ${rows.length === 1 ? "row" : "rows"}`;
  return {
    title: asked.title ?? `${y.join(", ")} by ${series === undefined ? x : `${x} and ${series}`}`,
    view: {
      chart: specOf(
        asked,
        values,
        xChannel(x, labels, numericX),
        at.series >= 0,
        mark === "bar" && !numericX,
      ),
      caption: result.truncated ? `The first ${count} of a larger result` : count,
    },
  };
}
