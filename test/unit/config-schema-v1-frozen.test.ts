import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * `schemas/config/v1/config.schema.json` is the config schema of every release
 * before v0.88.0, as v0.87.2 shipped it. The runtime validates against
 * `config/v2`, so nothing here would notice an edit to v1, yet the deploy
 * publishes it and configs written for those releases name it. It never
 * changes: a change to the config surface goes in v2 (`schemas/AGENTS.md`).
 */
const V1_SHA256 = "da94b22df0b450240c43b40fd749022a2873b644b2585691e82f8084ab6c2b7f";

test("config/v1 is byte for byte the schema releases before v0.88.0 validate against", () => {
  const bytes = readFileSync(
    resolve(import.meta.dir, "../../schemas/config/v1/config.schema.json"),
  );
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(V1_SHA256);
});
