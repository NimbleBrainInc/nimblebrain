import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { STREAMED_RUN_EVENTS } from "../../src/runtime/turn-stream.ts";

/**
 * Every engine event a turn streams to its viewers is one something in `src`
 * emits. A streamed event with no emitter is a public SSE frame no runtime
 * produces, which clients then build state for that never arrives.
 */

const SRC = join(import.meta.dir, "../../src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts"))
    .map((f) => join(dir, f));
}

const source = sourceFiles(SRC)
  .map((f) => readFileSync(f, "utf8"))
  .join("\n");

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

describe("STREAMED_RUN_EVENTS", () => {
  test.each(Object.keys(STREAMED_RUN_EVENTS))("%s has an emitter in src", (type) => {
    const emitted = new RegExp(`\\.emit\\(\\s*\\{\\s*type:\\s*"${escapeRegExp(type)}"`);
    expect(emitted.test(source)).toBe(true);
  });
});
