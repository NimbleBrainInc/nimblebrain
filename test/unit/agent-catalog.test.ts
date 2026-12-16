import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const COPY = join(import.meta.dir, "../../src/model/agent-catalog.v1.json");

/** The model catalog the pinned nimblebrain-agent release publishes. */
function pinnedCatalog(): unknown {
  const require = createRequire(import.meta.url);
  const root = dirname(require.resolve("nimblebrain-agent/package.json"));
  return JSON.parse(readFileSync(join(root, "catalog/v1/catalog.json"), "utf8"));
}

describe("nimblebrain-agent's model catalog", () => {
  test("the runtime's copy is the document the pinned agent release publishes", () => {
    // Update the copy with the pin, never by hand: a model or a reasoning fact
    // changes in the agent's catalog, and reaches the runtime as a release.
    expect(JSON.parse(readFileSync(COPY, "utf8"))).toEqual(pinnedCatalog());
  });
});
