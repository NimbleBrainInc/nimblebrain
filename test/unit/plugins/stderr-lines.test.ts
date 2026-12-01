/**
 * A bound server's stderr reaches the logger line by line (`src/plugins/stderr-lines.ts`),
 * each line bounded, with at most one partial line held.
 */

import { describe, expect, spyOn, test } from "bun:test";
import { PassThrough } from "node:stream";
import { log } from "../../../src/observability/log.ts";
import { forEachLine, logStderr, STDERR_TRUNCATED } from "../../../src/plugins/stderr-lines.ts";

function lines(chunks: Array<string | Buffer>, max?: number): string[] {
  const stream = new PassThrough();
  const out: string[] = [];
  forEachLine(stream, (line) => out.push(line), max);
  for (const chunk of chunks) stream.emit("data", chunk);
  stream.emit("end");
  return out;
}

describe("forEachLine", () => {
  test("one call per line, joined across chunks, without line endings or empty lines", () => {
    expect(lines(["nb-tasks: a", "b\nsecond\r\n\n", "third"])).toEqual([
      "nb-tasks: ab",
      "second",
      "third",
    ]);
  });

  test("a multibyte character split across chunks decodes whole", () => {
    const bytes = Buffer.from("é\n");
    expect(lines([bytes.subarray(0, 1), bytes.subarray(1)])).toEqual(["é"]);
  });

  test("a line past the bound is cut once and the rest of it dropped, the next line whole", () => {
    expect(lines(["abcdefgh", "ijkl", "mn\nnext\n"], 5)).toEqual([
      `abcde${STDERR_TRUNCATED}`,
      "next",
    ]);
  });
});

describe("logStderr", () => {
  test("logs each line through log.info with the server's source name", () => {
    const info = spyOn(log, "info").mockImplementation(() => {});
    try {
      const stream = new PassThrough();
      logStderr(stream, "tasks");
      stream.emit("data", "nb-tasks: started\nnb-tasks: due failed: x\n");
      expect(info.mock.calls).toEqual([
        ["nb-tasks: started", { source: "tasks" }],
        ["nb-tasks: due failed: x", { source: "tasks" }],
      ]);
    } finally {
      info.mockRestore();
    }
  });
});
