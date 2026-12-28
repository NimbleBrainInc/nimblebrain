/**
 * The system prompt of a run, which reaches unlisted tools through the call
 * tool: the same with and without an app in focus, the shipped core skills
 * rendered with no template block left, and the per-turn tool names.
 */

import { describe, expect, test } from "bun:test";
import { composeSystemSegments, type FocusedAppInfo } from "../../../src/prompt/compose.ts";
import { loadCoreSkills } from "../../../src/skills/loader.ts";

const focused: FocusedAppInfo = {
  name: "crm",
  tools: [{ name: "crm__list", description: "List contacts." }],
  skillResource: "Use crm__list first.",
};

function segments(focus?: FocusedAppInfo, suggested: string[] = []) {
  return composeSystemSegments(
    loadCoreSkills(),
    null,
    [{ name: "crm", ui: null }],
    focus,
    undefined,
    undefined,
    undefined,
    undefined,
    "chat",
    undefined,
    { suggested },
  );
}

describe("a call-tool run's prompt", () => {
  test("the system prompt is the same with and without a focused app", () => {
    const without = segments(undefined, []);
    const withFocus = segments(focused, ["crm__list"]);
    expect(withFocus.stableSystem).toBe(without.stableSystem);
    expect(withFocus.volatileHead).toContain("crm__list");
  });

  test("the capabilities skill speaks of the call tool, never of promoting", () => {
    const call = segments().stableSystem;
    expect(call).toContain("nb__call_tool");
    expect(call).not.toContain("nb__manage_tools");
    expect(call).not.toContain("{{");
  });

  test("no core skill leaves a template block unrendered", () => {
    for (const skill of loadCoreSkills()) {
      expect(skill.body).not.toContain("{{#");
    }
    const bare = composeSystemSegments(loadCoreSkills()).stableSystem;
    expect(bare).not.toContain("{{#");
    expect(bare).toContain("nb__call_tool");
  });

  test("the per-turn head names at most 40 tools, then points to search", () => {
    const names = Array.from({ length: 45 }, (_, i) => `crm__tool_${i}`);
    const head = segments(undefined, names).volatileHead;
    expect(head).toContain("crm__tool_39");
    expect(head).not.toContain("crm__tool_40");
    expect(head).toContain("There are 5 more");
  });
});
