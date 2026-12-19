import type { Config, Loader, Spec } from "vega";
import { parse, View } from "vega";
import { expressionInterpreter } from "vega-interpreter";
import type { TopLevelSpec } from "vega-lite";
import { compile } from "vega-lite";

/**
 * Draws a Vega or Vega-Lite spec that the server's data may have written, so
 * the spec is treated as hostile:
 *
 * - **No URL is loaded.** The view's loader refuses every load and every URL it
 *   is asked to sanitize: a `data.url`, a lookup's source, an image mark, a
 *   link. A chart draws from the values in its spec and nothing else.
 * - **No URL is written to the page.** What a spec sets as CSS, or as an
 *   element's attributes, reaches the page without passing the loader. A paint
 *   and a cursor are refused where they are encoded, when CSS could read them
 *   as naming a resource (`guardedInterpreter`). A signal's form input and the
 *   `cursor` signal are taken out of the spec (`keepFromPage`).
 * - **No expression is compiled.** The spec is parsed to an AST (`ast: true`)
 *   and evaluated by Vega's interpreter, which calls only Vega's own functions.
 *   Nothing reaches `Function` or `eval`, so the frame needs no `unsafe-eval`.
 */

/** The height of a chart whose layout gives none, in pixels. */
export const DEFAULT_CHART_HEIGHT = 290;

/** The width of a chart whose container has no measured width, in pixels. */
export const FALLBACK_CHART_WIDTH = 400;

/** The colors and font a chart takes from the host's theme. */
export interface ChartTheme {
  text: string;
  muted: string;
  border: string;
  accent: string;
  font: string;
}

export interface ChartOptions {
  width: number;
  height: number;
  theme: ChartTheme;
  /** Called with each thing the chart was refused: a URL it asked to load, or a paint or cursor it set. */
  onRefused?: (uri: string) => void;
}

export interface Chart {
  view: View;
  /** Settles when the chart has drawn. */
  ready: Promise<void>;
  finalize(): void;
}

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A loader that loads nothing: every request and every URL is refused. */
export function refusingLoader(onRefused?: (uri: string) => void): Loader {
  const refuse = async (uri: string): Promise<never> => {
    onRefused?.(String(uri));
    throw new Error("A view loads nothing by URL.");
  };
  return { load: refuse, sanitize: refuse, http: refuse, file: refuse };
}

/** How CSS names a resource: `url(`, a quoted string, or the escape that can spell either. */
const CSS_RESOURCE = /url\(|["'\\]/i;

/** The channels the renderer writes to the page as CSS: two paints, and the cursor. */
const CSS_CHANNELS = ["fill", "stroke", "cursor"];

/**
 * Whether the renderer may write `value` to the page for `channel`. Text may be
 * written when it names no resource; no color and no cursor keyword does. A
 * paint may be a gradient, which is drawn from its own stops and referenced by
 * an id in this document. Any other object is written as its string form,
 * which for a list is its elements, so it is not written.
 */
function isWritable(channel: string, value: unknown): boolean {
  if (typeof value === "string") return !CSS_RESOURCE.test(value);
  if (typeof value !== "object" || value === null) return true;
  return channel !== "cursor" && isRecord(value) && Boolean(value.gradient);
}

/**
 * Vega's interpreter, with every encoder checked. An encoder is the one place a
 * value becomes a mark's paint or cursor, whether the spec gave it as a value,
 * a field or an expression, so a value the page must not be handed is removed
 * there, before the renderer sees the mark.
 */
function guardedInterpreter(onRefused?: (uri: string) => void): typeof expressionInterpreter {
  return {
    ...expressionInterpreter,
    encode(ctx, encode) {
      const run: (item: Json, params: unknown) => unknown = expressionInterpreter.encode(
        ctx,
        encode,
      );
      return (item: Json, params: unknown) => {
        const changed = run(item, params);
        for (const channel of CSS_CHANNELS) {
          const value = item[channel];
          if (isWritable(channel, value)) continue;
          item[channel] = undefined;
          onRefused?.(typeof value === "string" ? value : channel);
        }
        return changed;
      };
    },
  };
}

/**
 * Take out of a Vega spec the two things it writes to the page that no encoder
 * sets. A signal binding draws a form input with whatever attributes the spec
 * gives it, so bindings are off, in the spec's own config because that
 * outranks the config a view is parsed with. The `cursor` signal's value
 * becomes the container's cursor, so the signal is removed; a mark's `cursor`
 * channel still sets one.
 */
function keepFromPage(spec: Json): void {
  const config = isRecord(spec.config) ? spec.config : {};
  const events = isRecord(config.events) ? config.events : {};
  spec.config = { ...config, events: { ...events, bind: "none" } };
  if (Array.isArray(spec.signals)) {
    spec.signals = spec.signals.filter((signal) => !isRecord(signal) || signal.name !== "cursor");
  }
}

/** Whether a spec is Vega's own grammar. Anything else is read as Vega-Lite. */
export function isVegaSpec(spec: Json): boolean {
  return typeof spec.$schema === "string" && /\/schema\/vega\/v/.test(spec.$schema);
}

/** Channels whose discrete field decides an order a person reads: axes, legends, facets. */
const ORDERED_CHANNELS = [
  "x",
  "y",
  "xOffset",
  "yOffset",
  "color",
  "fill",
  "stroke",
  "opacity",
  "shape",
  "size",
  "strokeDash",
  "row",
  "column",
  "facet",
];

function keepFieldOrder(def: unknown): void {
  if (!isRecord(def) || typeof def.field !== "string") return;
  if (def.type !== "nominal" && def.type !== "ordinal") return;
  if ("sort" in def || "timeUnit" in def || "bin" in def || "aggregate" in def) return;
  def.sort = null;
}

/**
 * Give every category field the order its data has. Vega-Lite sorts a discrete
 * field's values unless told otherwise, which reorders months, stages and
 * ranked lists that a result returned in the order it means. A field with its
 * own `sort` keeps it.
 */
export function keepDataOrder(spec: Json): void {
  if (isRecord(spec.encoding)) {
    for (const channel of ORDERED_CHANNELS) keepFieldOrder(spec.encoding[channel]);
  }
  if (isRecord(spec.facet)) {
    keepFieldOrder(spec.facet);
    keepFieldOrder(spec.facet.row);
    keepFieldOrder(spec.facet.column);
  }
  for (const key of ["layer", "concat", "hconcat", "vconcat"]) {
    const parts = spec[key];
    if (Array.isArray(parts)) for (const part of parts) if (isRecord(part)) keepDataOrder(part);
  }
  if (isRecord(spec.spec)) keepDataOrder(spec.spec);
}

/** Whether a Vega-Lite spec lays out several views, which size themselves. */
function isComposed(spec: Json): boolean {
  if (["facet", "repeat", "concat", "hconcat", "vconcat"].some((key) => key in spec)) return true;
  const encoding = isRecord(spec.encoding) ? spec.encoding : {};
  return ["row", "column", "facet"].some((key) => key in encoding);
}

/** The theme as Vega config: what both grammars read. */
function vegaConfig(theme: ChartTheme): Json {
  const axis = {
    labelColor: theme.muted,
    titleColor: theme.text,
    gridColor: theme.border,
    domainColor: theme.border,
    tickColor: theme.border,
    labelFont: theme.font,
    titleFont: theme.font,
  };
  return {
    background: "transparent",
    axis,
    legend: {
      labelColor: theme.muted,
      titleColor: theme.text,
      labelFont: theme.font,
      titleFont: theme.font,
    },
    title: { color: theme.text, subtitleColor: theme.muted, font: theme.font },
  };
}

/** The theme as Vega-Lite config, under whatever config the spec carries. */
function liteConfig(theme: ChartTheme, own: unknown): Json {
  const base: Json = {
    ...vegaConfig(theme),
    font: theme.font,
    view: { stroke: "transparent" },
    mark: { color: theme.accent },
    header: { labelColor: theme.muted, titleColor: theme.text },
  };
  if (!isRecord(own)) return base;
  const merged: Json = { ...base, ...own };
  for (const [key, value] of Object.entries(base)) {
    const override = own[key];
    if (isRecord(value) && isRecord(override)) merged[key] = { ...value, ...override };
  }
  return merged;
}

/** The Vega spec and config to draw `spec` at the given size, in the host's theme. */
export function toVegaSpec(spec: Json, options: ChartOptions): { spec: Spec; config?: Config } {
  const sized = structuredClone(spec);
  if (isVegaSpec(sized)) {
    sized.width = options.width;
    sized.height = options.height;
    sized.autosize = { type: "fit", contains: "padding" };
    keepFromPage(sized);
    // biome-ignore lint/plugin/double-cast: a spec arrives as JSON of no known shape, and Vega's parser is what checks it.
    return { spec: sized as unknown as Spec, config: vegaConfig(options.theme) };
  }
  keepDataOrder(sized);
  sized.config = liteConfig(options.theme, sized.config);
  if (isComposed(sized)) {
    sized.autosize = { type: "pad" };
  } else {
    sized.width = options.width;
    sized.height = options.height;
    sized.autosize = { type: "fit", contains: "padding" };
  }
  // biome-ignore lint/plugin/double-cast: a spec arrives as JSON of no known shape, and Vega-Lite's compiler is what checks it.
  const compiled = compile(sized as unknown as TopLevelSpec).spec;
  keepFromPage(compiled as Json);
  return { spec: compiled };
}

/**
 * Draw `spec` into `container` as SVG. Throws when the spec cannot be parsed;
 * `ready` rejects when it cannot be drawn.
 */
export function drawChart(container: Element, spec: unknown, options: ChartOptions): Chart {
  if (!isRecord(spec)) throw new Error("A chart's spec is an object.");
  const vega = toVegaSpec(spec, options);
  const view = new View(parse(vega.spec, vega.config, { ast: true }), {
    expr: guardedInterpreter(options.onRefused),
    loader: refusingLoader(options.onRefused),
    renderer: "svg",
    container,
    hover: true,
  });
  return {
    view,
    ready: view.runAsync().then(() => undefined),
    finalize: () => {
      view.finalize();
    },
  };
}
