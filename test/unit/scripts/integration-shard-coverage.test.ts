/**
 * Self-tests for `scripts/integration-shard-coverage.ts`, run as CI runs it: a subprocess
 * over a directory of JUnit reports. The reports are fixtures in the shape `bun test
 * --reporter=junit` writes, naming the real integration test files, since the checker
 * compares them against what `bun test test/integration/` discovers.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../../..");
const SCRIPT = "scripts/integration-shard-coverage.ts";

const FILES = [
  ...new Bun.Glob("**/*{.test,_test,.spec,_spec}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}").scanSync({
    cwd: join(ROOT, "test/integration"),
  }),
]
  .filter((f) => !f.split("/").includes("node_modules"))
  .map((f) => `test/integration/${f}`)
  .sort();

/** A shard report: each file's own suite with its time, holding one nested describe suite. */
function report(files: string[], seconds = 1.5): string {
  const suites = files.map(
    (f) =>
      `  <testsuite name="${f}" file="${f}" time="${seconds}" tests="1" assertions="1" failures="0" skipped="0">\n` +
      `    <testsuite name="block" file="${f}" line="3" time="${seconds}" tests="1" assertions="1" failures="0" skipped="0">\n` +
      `      <testcase name="works" classname="block" time="${seconds}" file="${f}" line="4" assertions="1" />\n` +
      "    </testsuite>\n  </testsuite>",
  );
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="bun test">\n${suites.join("\n")}\n</testsuites>\n`;
}

let dir: string;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function reports(shards: string[][]): string {
  dir = mkdtempSync(join(tmpdir(), "shard-coverage-"));
  for (const [i, files] of shards.entries()) {
    writeFileSync(join(dir, `shard-${i + 1}.xml`), report(files));
  }
  return dir;
}

async function run(...args: string[]) {
  const proc = Bun.spawn({
    cmd: ["bun", "run", "--no-env-file", SCRIPT, ...args],
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

/** Every integration file, split round-robin across `n` shards. */
function split(n: number): string[][] {
  return Array.from({ length: n }, (_, k) => FILES.filter((_, i) => i % n === k));
}

describe("integration-shard-coverage", async () => {
  test("passes when every file ran in exactly one shard, counting nested suites once", async () => {
    expect(FILES.length).toBeGreaterThan(4);
    const shards = split(4);
    const r = await run(reports(shards));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`shard-1.xml: ${shards[0]?.length} files`);
    expect(r.stdout).toContain(`All ${FILES.length} integration test files ran exactly once`);
  });

  test("fails on a file no shard ran", async () => {
    const [dropped, ...rest] = FILES;
    const r = await run(reports([rest]));
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`::error::${dropped} ran in no shard`);
  });

  test("fails on a file two shards ran", async () => {
    const [twice] = FILES;
    const r = await run(reports([FILES, [twice as string]]));
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`::error::${twice} ran in 2 shards: shard-1.xml, shard-2.xml`);
  });

  test("fails on a file that is not an integration test file", async () => {
    const stray = "test/unit/not-integration.test.ts";
    const r = await run(reports([[...FILES, stray]]));
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`::error::${stray} ran in a shard but is not an integration`);
  });

  test("fails when the directory holds no reports", async () => {
    const r = await run(reports([]));
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("No JUnit reports in");
  });

  test("fails on an empty report", async () => {
    const r = await run(reports([[]]));
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("shard-1.xml: 0 files");
  });

  test("writes each file's duration in milliseconds as bun --timings reads it", async () => {
    const out = join(reports(split(2)), "timings.json");
    const r = await run(dir, out);
    expect(r.code).toBe(0);
    const timings = JSON.parse(readFileSync(out, "utf8"));
    expect(timings.version).toBe(1);
    expect(Object.keys(timings.files)).toEqual(FILES);
    expect(timings.files[FILES[0] as string]).toBe(1500);
  });

  test("writes no timings when coverage fails", async () => {
    const out = join(reports([FILES.slice(1)]), "timings.json");
    expect((await run(dir, out)).code).toBe(1);
    expect(() => readFileSync(out)).toThrow();
  });
});
