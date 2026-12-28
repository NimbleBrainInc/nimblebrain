import type { ReactA2uiComponentProps } from "@a2ui/react";
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { type Chart, DEFAULT_CHART_HEIGHT, drawChart, FALLBACK_CHART_WIDTH } from "./chart.ts";
import { readChartTheme, subscribeTheme, themeVersion } from "./theme.ts";

interface VegaChartProps {
  spec?: unknown;
  height?: number;
}

/**
 * The `VegaChart` component. `chart.ts` holds how a spec is drawn safely; this
 * gives it the container's width, the layout's height and the host's theme,
 * and redraws when any of them changes.
 */
export function VegaChartView({ props }: ReactA2uiComponentProps<VegaChartProps>): ReactNode {
  const canvas = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState<number>();
  const [failed, setFailed] = useState(false);
  const [refused, setRefused] = useState(false);
  const theme = useSyncExternalStore(subscribeTheme, themeVersion);
  const height = Number(props.height) > 0 ? Number(props.height) : DEFAULT_CHART_HEIGHT;

  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const measure = (): void => setWidth(Math.floor(el.clientWidth));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `theme` is the dependency that redraws the chart when the host's colors change; the effect reads them from the document.
  useEffect(() => {
    const el = canvas.current;
    if (!el || width === undefined) return;
    let live = true;
    let chart: Chart | undefined;
    const fail = (): void => {
      if (!live) return;
      el.replaceChildren();
      setFailed(true);
    };
    setFailed(false);
    setRefused(false);
    try {
      chart = drawChart(el, props.spec, {
        width: width > 0 ? width : FALLBACK_CHART_WIDTH,
        height,
        theme: readChartTheme(el.ownerDocument),
        onRefused: () => {
          if (live) setRefused(true);
        },
      });
      chart.ready.catch(fail);
    } catch {
      fail();
    }
    return () => {
      live = false;
      chart?.finalize();
    };
  }, [props.spec, height, width, theme]);

  return (
    <div className="nb-chart">
      <div ref={canvas} className="nb-chart-canvas" />
      {failed ? <p className="nb-view-note">This chart could not be drawn.</p> : null}
      {refused && !failed ? (
        <p className="nb-view-note">Some of this chart's data could not be loaded.</p>
      ) : null}
    </div>
  );
}
