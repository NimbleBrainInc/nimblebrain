/**
 * Writes `src/icons.json`: the SVG path of every icon the basic catalog's
 * `Icon` names, read from the Material icons package. Run via
 * `bun run gen:icons`.
 *
 * The reference `Icon` draws a name as a ligature of an icon font. The view's
 * frame loads no font, so the renderer draws the same glyphs from these paths.
 * The output is committed, and `src/icons.test.ts` fails when it differs from
 * what this builds.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { serializeIcons } from "./icon-paths.ts";

const outPath = join(import.meta.dir, "../src/icons.json");
writeFileSync(outPath, serializeIcons());
process.stdout.write(`wrote ${outPath}\n`);
