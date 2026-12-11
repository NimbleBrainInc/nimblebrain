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
 * Usage: bun scripts/integration-shard-coverage.ts <dir-of-junit-xml>
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const TEST_DIR = "test/integration";

// The file names `bun test` treats as tests.
const TEST_FILE = new Bun.Glob("**/*{.test,_test,.spec,_spec}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}");

const dir = process.argv[2];
if (!dir) {
  console.error("usage: bun scripts/integration-shard-coverage.ts <dir-of-junit-xml>");
  process.exit(2);
}

const expected = new Set<string>();
for (const f of TEST_FILE.scanSync({ cwd: TEST_DIR })) {
  if (f.split("/").includes("node_modules")) continue;
  expected.add(`${TEST_DIR}/${f}`);
}

// Every <testsuite> carries the file it came from, nested describe blocks included.
const FILE_ATTR = /<testsuite\b[^>]*\bfile="([^"]+)"/g;

const reports = readdirSync(dir)
  .filter((f) => f.endsWith(".xml"))
  .sort();
if (reports.length === 0) {
  console.error(`No JUnit reports in ${dir}`);
  process.exit(1);
}

const ranIn = new Map<string, string[]>();
for (const report of reports) {
  const files = new Set<string>();
  for (const m of readFileSync(join(dir, report), "utf8").matchAll(FILE_ATTR)) {
    files.add(m[1] as string);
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
console.log(
  `All ${expected.size} integration test files ran exactly once across ${reports.length} shards.`,
);
