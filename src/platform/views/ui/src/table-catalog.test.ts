import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serializeTableCatalog, TABLE_CATALOG_DOCUMENT } from "./table-catalog.ts";

/**
 * Drift guard: `schemas/a2ui/catalogs/table/v1/catalog.json` is the published
 * catalog document, so it must say what the renderer validates against. The
 * comparison is made against the committed bytes, so it catches a file that
 * was never regenerated or was edited by hand.
 */
const SERVED_PATH = "a2ui/catalogs/table/v1/catalog.json";
const COMMITTED = join(import.meta.dir, "../../../../../schemas", SERVED_PATH);

describe("the Table catalog document", () => {
  test("the committed file is what the renderer's source generates", () => {
    if (readFileSync(COMMITTED, "utf8") !== serializeTableCatalog()) {
      throw new Error(
        `schemas/${SERVED_PATH} differs from src/table-catalog.ts. ` +
          "Run `bun run gen:views-table-catalog` and commit the result.",
      );
    }
  });

  test("its $id and catalogId are the URL it is served at", () => {
    const served = `https://schemas.nimblebrain.ai/${SERVED_PATH}`;
    expect(TABLE_CATALOG_DOCUMENT.$id).toBe(served);
    expect(TABLE_CATALOG_DOCUMENT.catalogId).toBe(served);
  });
});
