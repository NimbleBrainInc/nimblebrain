/**
 * Writes `schemas/a2ui/catalogs/table/v1/catalog.json` at the repo root from
 * `src/table-catalog.ts`. Run via `bun run gen:table-catalog`.
 *
 * The output is committed, and `src/table-catalog.test.ts` fails when it
 * differs from what the source builds. Edit the source, never the output.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { serializeTableCatalog } from "../src/table-catalog.ts";

const outPath = join(import.meta.dir, "../../../../../schemas/a2ui/catalogs/table/v1/catalog.json");
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, serializeTableCatalog());
process.stdout.write(`wrote ${outPath}\n`);
