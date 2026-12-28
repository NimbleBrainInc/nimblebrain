#!/usr/bin/env bun
/**
 * Proves the CI shards of `test:integration` ran every integration test file exactly once.
 *
 * CI splits `bun run test:integration` across jobs with `bun test --shard=K/N`, each shard
 * writing a JUnit report. This reads every report in the given directory and compares the
 * files they name against the files `bun test test/integration/` discovers. It fails on a
 * file no shard ran (a shard dropped it, or it registers no tests) and on a file two shards
 * ran.
 *
 * With a second path, it also writes each file's measured duration there in the form
 * `bun test --timings` reads, so `test/integration/shard-timings.json` can be refreshed from
 * a CI run (CI uploads it as the `integration-shard-timings` artifact). The shards balance
 * on that file; a file missing from it still runs, in whichever shard bun picks.
 *
 * Usage: bun scripts/integration-shard-coverage.ts <dir-of-junit-xml> [timings-out.json]
 */

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const TEST_DIR = "test/integration";

// The file names `bun test` treats as tests.
const TEST_FILE = new Bun.Glob("**/*{.test,_test,.spec,_spec}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}");

const [dir, timingsOut] = process.argv.slice(2);
if (!dir) {
  console.error(
    "usage: bun scripts/integration-shard-coverage.ts <dir-of-junit-xml> [timings-out.json]",
  );
  process.exit(2);
}

const expected = new Set<string>();
for (const f of TEST_FILE.scanSync({ cwd: TEST_DIR })) {
  if (f.split("/").includes("node_modules")) continue;
  expected.add(`${TEST_DIR}/${f}`);
}

// Every <testsuite> carries the file it came from, nested describe blocks included.
const FILE_ATTR = /<testsuite\b[^>]*\bfile="([^"]+)"/g;
// A file's own suite is the one named for the file; its `time` is the file's seconds.
const FILE_SUITE = /<testsuite name="([^"]+)" file="\1"[^>]*\btime="([0-9.]+)"/g;

const reports = readdirSync(dir)
  .filter((f) => f.endsWith(".xml"))
  .sort();
if (reports.length === 0) {
  console.error(`No JUnit reports in ${dir}`);
  process.exit(1);
}

const ranIn = new Map<string, string[]>();
const millis = new Map<string, number>();
for (const report of reports) {
  const xml = readFileSync(join(dir, report), "utf8");
  const files = new Set<string>();
  for (const m of xml.matchAll(FILE_ATTR)) files.add(m[1] as string);
  for (const m of xml.matchAll(FILE_SUITE)) {
    millis.set(m[1] as string, Math.round(Number(m[2]) * 1000));
  }
  console.log(`${report}: ${files.size} files`);
  for (const f of files) ranIn.set(f, [...(ranIn.get(f) ?? []), report]);
}

const missing = [...expected].filter((f) => !ranIn.has(f)).sort();
const twice = [...ranIn].filter(([, r]) => r.length > 1).sort();
const unknown = [...ranIn.keys()].filter((f) => !expected.has(f)).sort();

for (const f of missing) console.error(`::error::${f} ran in no shard`);
for (const [f, r] of twice)
  console.error(`::error::${f} ran in ${r.length} shards: ${r.join(", ")}`);
for (const f of unknown)
  console.error(`::error::${f} ran in a shard but is not an integration test file`);

if (missing.length + twice.length + unknown.length > 0) process.exit(1);

if (timingsOut) {
  const files = Object.fromEntries([...millis].sort(([a], [b]) => (a < b ? -1 : 1)));
  writeFileSync(timingsOut, `${JSON.stringify({ version: 1, files }, null, 2)}\n`);
}
console.log(
  `All ${expected.size} integration test files ran exactly once across ${reports.length} shards.`,
);
