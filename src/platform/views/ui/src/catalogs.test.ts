import { describe, expect, test } from "bun:test";
import { installDom } from "./test-dom.ts";

installDom();

const { Catalog } = await import("@a2ui/web_core/v1_0");
const { createView } = await import("./view.tsx");
const { TABLE_CATALOG_DOCUMENT, TABLE_CATALOG_ID } = await import("./table-catalog.ts");
const { VEGA_CHART_CATALOG_DOCUMENT, VEGA_CHART_CATALOG_ID } = await import(
  "./vega-chart-catalog.ts"
);
const claimed = await import("../../catalogs.ts");

const host = { openLink: () => {}, actionRefused: () => {} };

describe("the catalogs the renderer draws", () => {
  test("are exactly the ones the runtime's list names, in the same order", () => {
    const view = createView({}, host);
    expect(view.catalogIds).toEqual([...claimed.VIEW_CATALOG_IDS]);
    view.dispose();
  });

  test("the runtime's ids are the ids the catalog documents carry", () => {
    expect(claimed.TABLE_CATALOG_ID).toBe(TABLE_CATALOG_ID);
    expect(claimed.VEGA_CHART_CATALOG_ID).toBe(VEGA_CHART_CATALOG_ID);
    expect(claimed.VIEW_CATALOG_IDS[0]).toBe(claimed.BASIC_CATALOG_ID);
  });

  test("each catalog document is one the reference loader reads back unchanged", () => {
    for (const document of [TABLE_CATALOG_DOCUMENT, VEGA_CHART_CATALOG_DOCUMENT]) {
      const catalog = Catalog.fromJson(document);
      expect(catalog.id).toBe(document.catalogId);
      expect(catalog.protocolVersion).toBe("1.0");
      expect(catalog.toJson()).toEqual(document);
    }
  });

  test("a surface may name any of them as its own catalog", () => {
    for (const catalogId of claimed.VIEW_CATALOG_IDS) {
      const view = createView(
        {
          _meta: {
            "org.a2ui/ui": {
              messages: [{ version: "1.0", createSurface: { surfaceId: "s", catalogId } }],
            },
          },
        },
        host,
      );
      expect(view.report.skipped).toEqual([]);
      expect(view.surfaces.length).toBe(1);
      view.dispose();
    }
  });

  test("a surface naming a catalog the renderer does not draw is refused", () => {
    const view = createView(
      {
        _meta: {
          "org.a2ui/ui": {
            messages: [
              {
                version: "1.0",
                createSurface: {
                  surfaceId: "s",
                  catalogId: "https://a2ui.org/specification/v1_0/catalogs/mcp/catalog.json",
                },
              },
            ],
          },
        },
      },
      host,
    );
    expect(view.surfaces).toEqual([]);
    expect(view.report.skipped.length).toBe(1);
    view.dispose();
  });
});
