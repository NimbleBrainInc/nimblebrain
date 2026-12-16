import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as catalog from "../../src/model/catalog.ts";
import { answersFor, helpersFor } from "../helpers/reasoning-lookups.ts";

// What the lookups answered when each model's reasoning facts were TypeScript
// tables, written from those tables before they were deleted. A difference is a
// model gaining or losing an effort, a level or a dialect: if that is the
// intent, the fact changes in nimblebrain-agent's catalog and reaches here with
// the pin: change the rows here in the same change, so the diff shows the
// behaviour that moved.
const FROZEN = JSON.parse(
  readFileSync(join(import.meta.dir, "..", "fixtures", "catalog-reasoning-lookups.json"), "utf8"),
) as { probes: Record<string, unknown>; helpers: unknown };

describe("the reasoning lookups", () => {
  const probes = Object.keys(FROZEN.probes);

  test(`answer as recorded for all ${probes.length} model strings`, () => {
    expect(probes.length).toBeGreaterThan(1000);
    const differ = probes.filter(
      (s) => JSON.stringify(answersFor(catalog, s)) !== JSON.stringify(FROZEN.probes[s]),
    );
    expect(differ).toEqual([]);
  });

  test("list the same models, and the same ladders", () => {
    expect(helpersFor(catalog)).toEqual(FROZEN.helpers as ReturnType<typeof helpersFor>);
  });
});
