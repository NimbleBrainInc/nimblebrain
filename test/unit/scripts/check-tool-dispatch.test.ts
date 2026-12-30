/**
 * Self-tests for `scripts/check-tool-dispatch.ts`.
 *
 * `findDispatches` is exercised on in-memory text; `scan` on a planted tree and
 * on this repo's own `src/`, which must match the listed places exactly.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DISPATCHERS, findDispatches, scan } from "../../../scripts/check-tool-dispatch.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");

function lines(text: string): number[] {
  return findDispatches("src/x.ts", text).map((site) => site.line);
}

describe("findDispatches", () => {
  test("finds a call handed to a source, a registry or a router, inline or as a task", () => {
    const text = [
      "const a = await source.execute(name, input);",
      "const b = await routed.source.execute(name, input, signal);",
      "const c = await registry.execute({ id, name, input });",
      "const d = await taskAware.startToolAsTask(name, input, {});",
      "const e = await ctx",
      "  .router",
      "  .execute(call);",
    ].join("\n");
    expect(lines(text)).toEqual([1, 2, 3, 4, 7]);
  });

  // Each alone in its text, so nothing else in the file spells `execute(`.
  for (const call of [
    'source.execute?.("t", {});',
    'source?.execute("t", {});',
    'source.execute ("t", {});',
    'source.execute /* call */ ("t", {});',
    'taskAware.startToolAsTask?.("t", {}, {});',
  ]) {
    test(`finds \`${call}\``, () => {
      expect(lines(call)).toEqual([1]);
    });
  }

  // A reference handed on is called somewhere, so it counts where it is taken.
  for (const reference of [
    "const run = source.execute;",
    "const run = source.execute.bind(source);",
    "pool.map(source.execute);",
    "(source.execute as Run)(name, input);",
    "source.execute!(name, input);",
    '(0, source.execute)("t", {});',
    'source["execute"]("t", {});',
    "const { execute } = source;",
    "const { execute: run } = source;",
    "const { startToolAsTask } = taskAware;",
    'const { "execute": run } = source;',
    'const { ["execute"]: run } = source;',
    "({ execute } = source);",
    "({ execute: run } = source);",
    "({ callTool } = client);",
    "({ wire: { callTool } } = clients);",
    "for ({ execute } of sources) {}",
    "[{ execute }] = sources;",
  ]) {
    test(`finds \`${reference}\``, () => {
      expect(lines(reference)).toEqual([1]);
    });
  }

  test("finds a call sent to a server on the wire", () => {
    const text = [
      "const a = await client.callTool({ name, arguments: input });",
      "const b = taskClient.callToolStream({ name, arguments: input });",
    ].join("\n");
    expect(lines(text)).toEqual([1, 2]);
  });

  // Text between tags is not code. Read as plain TypeScript, line 1 would count.
  test("reads a .tsx file as one", () => {
    const text = ["export const Run = () => <p>source.execute()", "  {other.callTool()}</p>;"].join(
      "\n",
    );
    expect(findDispatches("src/x.tsx", text).map((site) => site.line)).toEqual([2]);
  });

  test("ignores a mention in a comment, a method's own definition and another method", () => {
    const text = [
      "// `source.execute(...)` runs the tool.",
      "class S { async execute(name: string) { return name; } }",
      "const tools = await source.tools();",
      "const run = execute(call);",
      "const source = { execute: run, callTool: run };",
      "const { tools: listed } = source;",
    ].join("\n");
    expect(lines(text)).toEqual([]);
  });

  // The name written is a local one, or the key is another's.
  for (const other of [
    "const { ...execute } = source;",
    "({ ...execute } = source);",
    "const { run: execute } = source;",
    "({ run: execute } = source);",
    "const [execute] = sources;",
    "source = { execute: run };",
  ]) {
    test(`ignores \`${other}\``, () => {
      expect(lines(other)).toEqual([]);
    });
  }
});

describe("scan", () => {
  const root = mkdtempSync(join(tmpdir(), "nb-check-tool-dispatch-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  function plant(file: string, text: string): void {
    const path = join(root, file);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
  }

  test("fails on an unlisted file, a listed file whose count moved, and a listed file with none", async () => {
    plant("src/door.ts", "export const a = (s) => s.execute('t', {});\n");
    plant(
      "src/grew.ts",
      "export const a = (s) => s.execute('t', {});\nexport const b = (s) => s.execute('u', {});\n",
    );
    plant("src/new-door.ts", "export const a = (s) => s.startToolAsTask('t', {}, {});\n");
    plant("src/quiet.ts", "export const a = 1;\n");
    plant("src/view.tsx", "export const a = (s) => s.execute('t', {});\n");
    plant("src/wire.mts", "export const a = (c) => c.callTool({ name: 't' });\n");

    const { violations } = await scan(root, {
      "src/door.ts": { calls: 1 },
      "src/grew.ts": { calls: 1 },
      "src/gone.ts": { calls: 2 },
    });
    expect(violations.map((v) => [v.file, v.sites.length, v.expected])).toEqual([
      ["src/gone.ts", 0, 2],
      ["src/grew.ts", 2, 1],
      ["src/new-door.ts", 1, 0],
      ["src/view.tsx", 1, 0],
      ["src/wire.mts", 1, 0],
    ]);
  });

  test("this repo's src/ dispatches a tool call only from the listed places", async () => {
    const { violations } = await scan(REPO_ROOT);
    expect(violations).toEqual([]);
  });

  test("every listed place says what kind of call it makes and why", () => {
    for (const [file, entry] of Object.entries(DISPATCHERS)) {
      expect(entry.calls, file).toBeGreaterThan(0);
      expect(entry.why.length, file).toBeGreaterThan(10);
    }
  });
});
