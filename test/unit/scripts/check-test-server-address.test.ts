/** Self-tests for `scripts/check-test-server-address.ts`, on parsed snippets. */

import { describe, expect, test } from "bun:test";
import * as ts from "typescript";
import { unboundServers } from "../../../scripts/check-test-server-address.ts";

/** The lines flagged in `snippet`, from 1. */
function flagged(snippet: string): number[] {
  const source = ts.createSourceFile("test.ts", snippet, ts.ScriptTarget.Latest, true);
  return unboundServers(source).map(
    (node) => source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
  );
}

const CALL = "const base = `http://127.0.0.1:${a.port}/mcp`;";

describe("check-test-server-address", () => {
  test("flags each server on any port with no address, called at 127.0.0.1", () => {
    expect(
      flagged(
        [
          "const a = Bun.serve({ port: 0, fetch });",
          "const b = Bun.serve({ fetch, port: 0 });",
          CALL,
        ].join("\n"),
      ),
    ).toEqual([1, 2]);
  });

  test("finds the address in the middle of a template", () => {
    const call = "const u = `${scheme}://127.0.0.1:${a.port}/x`;";
    expect(flagged(`const a = Bun.serve({ port: 0, fetch });\n${call}`)).toEqual([1]);
  });

  test("passes a server that names its address", () => {
    expect(
      flagged(`const a = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });\n${CALL}`),
    ).toEqual([]);
  });

  test("passes a server called at localhost, and a fixed port nobody listens on", () => {
    expect(
      flagged(
        [
          "const a = Bun.serve({ port: 0, fetch });",
          "const base = `http://localhost:${a.port}`;",
          'const closed = "http://127.0.0.1:1/mcp";',
          "const path = `http://127.0.0.1:1/${name}`;",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  test("passes a server on a chosen port", () => {
    expect(flagged(`const a = Bun.serve({ port: PORT, fetch });\n${CALL}`)).toEqual([]);
  });
});
