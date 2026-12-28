import { describe, expect, it } from "bun:test";
import { CALL_TOOL_NAME } from "../../src/execution/call-tool.ts";
import type { ToolSchema } from "../../src/run/types.ts";
import { callToolSurface } from "../../src/tools/surfacing.ts";

// --- Helpers ---

function makeTool(name: string): ToolSchema {
  return { name, description: `${name} tool`, inputSchema: { type: "object", properties: {} } };
}

function makeSystemTools(): ToolSchema[] {
  return ["nb__search", "nb__use_skill", "nb__status"].map(makeTool);
}

const names = (tools: ToolSchema[]) => tools.map((t) => t.name);

// --- callToolSurface with requestAllowedTools ---

describe("callToolSurface — requestAllowedTools", () => {
  it("lists the kernel tools, the call tool and the matching tools", () => {
    const system = makeSystemTools();
    const files = Array.from({ length: 5 }, (_, i) => makeTool(`files__tool_${i}`));
    const reports = Array.from({ length: 5 }, (_, i) => makeTool(`reports__tool_${i}`));

    const listed = names(
      callToolSurface([...system, ...files, ...reports], { requestAllowedTools: ["files__*"] }),
    );

    expect(listed).toHaveLength(system.length + files.length + 1);
    for (const t of [...system, ...files]) expect(listed).toContain(t.name);
    expect(listed).toContain(CALL_TOOL_NAME);
    for (const t of reports) expect(listed).not.toContain(t.name);
  });

  it("an empty allowedTools lists only the kernel tools and the call tool", () => {
    const system = makeSystemTools();
    const files = Array.from({ length: 5 }, (_, i) => makeTool(`files__tool_${i}`));

    const listed = names(callToolSurface([...system, ...files], { requestAllowedTools: [] }));

    expect(listed.sort()).toEqual([...names(system), CALL_TOOL_NAME].sort());
  });

  it("matches several patterns, globs and exact names", () => {
    const all = [
      ...makeSystemTools(),
      makeTool("reports__list"),
      makeTool("reports__create"),
      makeTool("typst__render"),
      makeTool("typst__compile"),
      makeTool("todo__create"),
    ];

    const listed = names(
      callToolSurface(all, { requestAllowedTools: ["reports__*", "typst__render"] }),
    );

    expect(listed).toContain("reports__list");
    expect(listed).toContain("reports__create");
    expect(listed).toContain("typst__render");
    expect(listed).not.toContain("typst__compile");
    expect(listed).not.toContain("todo__create");
  });

  it("without requestAllowedTools, lists no app tool", () => {
    const all = [
      ...makeSystemTools(),
      ...Array.from({ length: 6 }, (_, i) => makeTool(`tasks__tool_${i}`)),
    ];
    const listed = names(callToolSurface(all));
    expect(listed.some((n) => n.startsWith("tasks__"))).toBe(false);
    expect(names(callToolSurface(all, {}))).toEqual(listed);
  });
});
