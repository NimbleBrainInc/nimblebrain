/**
 * The A2UI catalogs the view renderer draws, by catalog id. Plain constants
 * with no imports, so the runtime can name them (to say which catalogs this
 * host renders) without loading the renderer's browser code.
 *
 * `ui/src/catalogs.test.ts` holds this list equal to the catalogs the renderer
 * registers, so a catalog cannot be claimed here and not drawn, or drawn and
 * not claimed.
 */

/** The A2UI basic catalog, v1. */
export const BASIC_CATALOG_ID = "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json";

/** The A2UI `VegaChart` catalog, v1. */
export const VEGA_CHART_CATALOG_ID =
  "https://a2ui.org/specification/v1_0/catalogs/vegachart/catalog.json";

/** The `Table` catalog, published at `schemas/a2ui/catalogs/table/v1/catalog.json`. */
export const TABLE_CATALOG_ID =
  "https://schemas.nimblebrain.ai/a2ui/catalogs/table/v1/catalog.json";

/** Every catalog the renderer draws. The first is the default for a surface that names none. */
export const VIEW_CATALOG_IDS: readonly string[] = [
  BASIC_CATALOG_ID,
  VEGA_CHART_CATALOG_ID,
  TABLE_CATALOG_ID,
];
