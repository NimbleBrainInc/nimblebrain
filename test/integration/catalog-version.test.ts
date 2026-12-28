import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const CATALOG = join(import.meta.dir, "../../src/model/catalog.ts");

/**
 * Loads `catalog.ts` in a fresh process with the copy's `version` replaced, so
 * the module-level read runs against it. A subprocess keeps the substitution
 * out of every other test's module graph.
 */
function loadWithVersion(version: string): { exitCode: number; stderr: string } {
  const script = `
    const { readFileSync } = await import("node:fs");
    Bun.plugin({
      name: "catalog-version",
      setup(build) {
        build.onLoad({ filter: /agent-catalog\\.v1\\.json$/ }, ({ path }) => {
          const doc = JSON.parse(readFileSync(path, "utf8"));
          doc.version = ${JSON.stringify(version)};
          return { contents: "export default " + JSON.stringify(doc), loader: "js" };
        });
      },
    });
    await import(${JSON.stringify(CATALOG)});
  `;
  const proc = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], {
    stderr: "pipe",
    stdout: "pipe",
  });
  return { exitCode: proc.exitCode, stderr: proc.stderr.toString() };
}

describe("the catalog copy's major version", () => {
  test("a copy of the major catalog.ts reads loads", () => {
    const { exitCode, stderr } = loadWithVersion("1.99.0");
    expect(stderr).not.toContain("[catalog]");
    expect(exitCode).toBe(0);
  });

  test("a copy of another major is refused at load", () => {
    const { exitCode, stderr } = loadWithVersion("2.0.0");
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("agent-catalog.v1.json has version 2.0.0; this runtime reads 1.x");
  });
});
