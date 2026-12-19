import type { ReactA2uiComponentProps, ReactCatalogComponent } from "@a2ui/react";
import { createComponentImplementation } from "@a2ui/react";
import {
  AudioPlayerApi,
  basicCatalog,
  Catalog,
  createFunctionImplementation,
  type FunctionApi,
  IconApi,
  ImageApi,
  OpenUrlApi,
  VideoApi,
} from "@a2ui/web_core/v1_0";
import type { FC } from "react";
import { IconView } from "./Icon.tsx";
import { AudioPlayerView, ImageView, VideoView } from "./Media.tsx";
import { TableView } from "./Table.tsx";
import { TABLE_CATALOG_DOCUMENT } from "./table-catalog.ts";
import { VegaChartView } from "./VegaChart.tsx";
import { VEGA_CHART_CATALOG_DOCUMENT } from "./vega-chart-catalog.ts";

/** What the catalogs need from the frame's host. */
export interface CatalogHost {
  /** Ask the host to open a link. The frame itself opens nothing. */
  openLink(url: string): void;
}

/** A catalog the renderer draws: its entries are reference web components or our React ones. */
export type ViewCatalog = Catalog<ReactCatalogComponent, FunctionApi>;

/** Schemes the basic catalog's `openUrl` may hand to the host. */
const OPENABLE = new Set(["https:", "http:", "mailto:", "tel:"]);

/**
 * The basic catalog as the reference packages implement it, with the entries
 * that assume a network replaced:
 *
 * - `Image`, `Video`, `AudioPlayer`: ours show an embedded (`data:`) URL and say
 *   that anything else could not be loaded.
 * - `Icon`: ours draws a path, where the reference needs an icon font.
 * - `openUrl`: ours asks the host to open the link, where the reference calls
 *   `window.open`, which the frame's sandbox refuses.
 *
 * Each replacement keeps the reference entry's schema, so a layout is
 * validated exactly as the standard's catalog document says.
 */
function buildBasicCatalog(host: CatalogHost): ViewCatalog {
  const ours = new Map<string, ReactCatalogComponent>([
    ["Image", createComponentImplementation(ImageApi, ImageView)],
    ["Video", createComponentImplementation(VideoApi, VideoView)],
    ["AudioPlayer", createComponentImplementation(AudioPlayerApi, AudioPlayerView)],
    ["Icon", createComponentImplementation(IconApi, IconView)],
  ]);
  const openUrl = createFunctionImplementation(OpenUrlApi, (args) => {
    let url: URL;
    try {
      url = new URL(String(args.url));
    } catch {
      return;
    }
    if (OPENABLE.has(url.protocol)) host.openLink(url.href);
  });
  return basicCatalog.withEntries<ReactCatalogComponent>(
    [...basicCatalog.components.values()].map((entry) => ours.get(entry.name) ?? entry),
    [...basicCatalog.functions.values()].map((fn) => (fn.name === "openUrl" ? openUrl : fn)),
  );
}

/**
 * A one-component catalog built from its catalog document: the document gives
 * the id and the schema a layout is validated against, `view` draws it.
 */
function documentCatalog(
  document: Record<string, unknown>,
  component: string,
  // biome-ignore lint/suspicious/noExplicitAny: a component loaded from a JSON document has no static prop type; each view narrows the values it reads.
  view: FC<ReactA2uiComponentProps<any>>,
): ViewCatalog {
  const loaded = Catalog.fromJson(document);
  const api = loaded.components.get(component);
  if (!api) throw new Error(`Catalog ${loaded.id} declares no ${component}.`);
  return loaded.withEntries<ReactCatalogComponent>([createComponentImplementation(api, view)], []);
}

/**
 * Every catalog the renderer draws. The basic catalog is first: it is the one a
 * surface gets when it names none. `src/platform/views/catalogs.ts` lists the
 * same ids for the runtime, and `catalogs.test.ts` holds the two equal.
 */
export function buildCatalogs(host: CatalogHost): ViewCatalog[] {
  return [
    buildBasicCatalog(host),
    documentCatalog(VEGA_CHART_CATALOG_DOCUMENT, "VegaChart", VegaChartView),
    documentCatalog(TABLE_CATALOG_DOCUMENT, "Table", TableView),
  ];
}
