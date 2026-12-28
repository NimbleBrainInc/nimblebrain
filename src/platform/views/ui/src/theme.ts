import type { ChartTheme } from "./chart.ts";

/**
 * The host's theme, as the renderer reads it. The bridge writes the host's
 * tokens onto the document root as CSS variables; the stylesheet reads them
 * directly, and a chart, which is drawn with literal colors, reads them here
 * and is redrawn when they change.
 */

const listeners = new Set<() => void>();
let version = 0;

/** Say that the host's theme changed. */
export function themeChanged(): void {
  version += 1;
  for (const listener of listeners) listener();
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** A number that moves each time the theme does. */
export function themeVersion(): number {
  return version;
}

/** The chart colors and font, from the host's variables on the document root. */
export function readChartTheme(doc: Document): ChartTheme {
  const style = doc.defaultView?.getComputedStyle(doc.documentElement);
  const read = (name: string, fallback: string): string =>
    style?.getPropertyValue(name).trim() || fallback;
  return {
    text: read("--color-text-primary", "currentColor"),
    muted: read("--color-text-secondary", "currentColor"),
    border: read("--color-border-primary", "currentColor"),
    accent: read("--color-text-accent", "currentColor"),
    font: read("--font-sans", "sans-serif"),
  };
}
