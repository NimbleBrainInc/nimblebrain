import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as conversations from "../../../contracts/conversations/runner/conformance.ts";
import * as files from "../../../contracts/files/runner/conformance.ts";
import * as tasks from "../../../contracts/tasks/runner/conformance.ts";

interface Runner {
  checkAnnotations(tools: { name: string; inputSchema: unknown; annotations?: object }[]): void;
  PUBLIC_TOOLS: readonly string[];
  PRIVATE_TOOLS: readonly string[];
}

const RUNNERS: [string, Runner][] = [
  ["conversations", conversations],
  ["tasks", tasks],
  ["files", files],
];

function stated(name: string): Record<string, Record<string, boolean>> {
  const doc = JSON.parse(
    readFileSync(
      resolve(import.meta.dir, `../../../schemas/contracts/${name}/v1/contract.json`),
      "utf-8",
    ),
  ) as { tools: Record<string, { annotations?: Record<string, boolean> }> };
  return Object.fromEntries(
    Object.entries(doc.tools).map(([tool, t]) => [tool, t.annotations ?? {}]),
  );
}

describe.each(RUNNERS)("the %s runner's annotation check", (name, runner) => {
  const want = stated(name);
  const listed = (extra: Record<string, unknown> = {}) =>
    runner.PUBLIC_TOOLS.map((tool, i) => ({
      name: tool,
      inputSchema: {},
      annotations: i === 0 ? { ...want[tool], ...extra } : { ...want[tool] },
    }));

  test("passes a server that lists exactly the stated annotations", () => {
    expect(() => runner.checkAnnotations(listed())).not.toThrow();
  });

  test("fails a server that lists an annotation the document does not state", () => {
    expect(() => runner.checkAnnotations(listed({ openWorldHint: true }))).toThrow(/annotations/);
  });

  test("fails a server that drops a stated annotation", () => {
    const tools = listed();
    const first = tools[0];
    if (!first) throw new Error("no public tool");
    first.annotations = {};
    expect(() => runner.checkAnnotations(tools)).toThrow(/annotations/);
  });

  test("fails a private tool that carries an annotation", () => {
    const tool = runner.PRIVATE_TOOLS[0];
    if (!tool) return;
    expect(() =>
      runner.checkAnnotations([
        { name: tool, inputSchema: {}, annotations: { readOnlyHint: true } },
      ]),
    ).toThrow(/is annotated/);
  });
});
