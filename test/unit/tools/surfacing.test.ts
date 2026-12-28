import { describe, expect, it } from "bun:test";
import { DEFAULT_MAX_DIRECT_TOOLS } from "../../../src/limits.ts";
import type { PromptAppInfo } from "../../../src/prompt/compose.ts";
import { composeSystemPrompt } from "../../../src/prompt/compose.ts";
import type { ToolSchema } from "../../../src/run/types.ts";
import { runToolSurface } from "../../../src/runtime/runtime.ts";
import type { Skill } from "../../../src/skills/types.ts";
import { callToolSurface, suggestedTools } from "../../../src/tools/surfacing.ts";

// --- Helpers ---

function makeTool(name: string): ToolSchema {
  return { name, description: `${name} tool`, inputSchema: { type: "object", properties: {} } };
}

function makeSystemTools(count = 4): ToolSchema[] {
  const names = ["nb__search", "nb__use_skill", "nb__status", "nb__open_app"];
  return names.slice(0, count).map(makeTool);
}

function makeAppTools(prefix: string, count: number): ToolSchema[] {
  return Array.from({ length: count }, (_, i) => makeTool(`${prefix}__tool_${i}`));
}

function makeSkill(opts: { allowedTools?: string[] } = {}): Skill {
  return {
    manifest: {
      loadingStrategy: "dynamic",
      status: "active",
      name: "test-skill",
      description: "Test",
      version: "1.0.0",
      priority: 50,
      allowedTools: opts.allowedTools,
    },
    body: "You are a test expert.",
    sourcePath: "/test/skill.md",
  };
}

// --- The kernel-direct set ---
//
// The listed set is the named hot set of kernel tools; every other tool, an
// identity source's included, is called through the call tool, so the tools
// block ahead of the messages stays the same for a conversation's life.

describe("callToolSurface — the kernel tools it lists", () => {
  const names = (tools: ToolSchema[]) => tools.map((t) => t.name);

  it("lists nb__open_app, so a turn can show what it is asked to", () => {
    const all = [...makeSystemTools(4), ...makeAppTools("todos", 46)];
    expect(names(callToolSurface(all))).toContain("nb__open_app");
  });

  it("lists no identity tool, no other nb__ tool, and no look-alike source", () => {
    const cold = [
      makeTool("files__read"),
      makeTool("files__create"),
      makeTool("conversations__search"),
      makeTool("tasks__create"),
      makeTool("nb__set_preferences"),
      makeTool("filesystem__list"),
      makeTool("skills__list"),
      makeTool("skills__create"),
    ];
    const listed = names(callToolSurface([...makeSystemTools(4), ...cold]));
    for (const t of cold) expect(listed).not.toContain(t.name);
  });

  it("lists nb__use_skill in a workspace far past the direct-tool budget", () => {
    // The Skill Catalog renders into the stable prefix every turn, so the tool
    // that acts on it is listed every turn too.
    const all = [...makeSystemTools(4), ...makeAppTools("crm", DEFAULT_MAX_DIRECT_TOOLS * 2)];
    expect(names(callToolSurface(all))).toContain("nb__use_skill");
  });

  it('lists no tool whose ui.visibility lacks "model"', () => {
    const appOnly: ToolSchema = {
      ...makeTool("nb__search"),
      meta: { ui: { visibility: ["app"] } },
    };
    const listed = names(callToolSurface([appOnly, makeTool("nb__status")]));
    expect(listed).not.toContain("nb__search");
    expect(listed).toContain("nb__status");
  });
});

// --- composeSystemPrompt apps injection tests ---

describe("composeSystemPrompt — apps injection", () => {
  const apps: PromptAppInfo[] = [
    { name: "Tasks", ui: { name: "Tasks" } },
    { name: "Weather", ui: null },
  ];

  it("injects Installed Apps section with correct names, UI status, and trust scores", () => {
    const result = composeSystemPrompt([], null, apps);

    expect(result).toContain("## Installed Apps");
    expect(result).toContain("- Tasks (has UI: Tasks)");
    expect(result).toContain("- Weather (no UI)");
  });

  it("includes sidebar instruction when apps have UI", () => {
    const result = composeSystemPrompt([], null, apps);

    expect(result).toContain(
      "When you create or modify data in apps that have a UI, mention that the user can view the result in the sidebar.",
    );
  });

  it("no apps section injected when apps list is empty", () => {
    const result = composeSystemPrompt([], null, []);

    expect(result).not.toContain("## Installed Apps");
    expect(result).not.toContain("Installed Apps");
  });

  it("no apps section injected when apps parameter is undefined", () => {
    const result = composeSystemPrompt([]);

    expect(result).not.toContain("## Installed Apps");
  });

  it("apps section placed between context skills and matched skill", () => {
    const ctx: Skill = {
      manifest: {
        loadingStrategy: "always",
        status: "active",
        name: "soul",
        description: "",
        version: "1.0.0",
        priority: 0,
      },
      body: "I am the identity layer.",
      sourcePath: "/test/soul.md",
    };
    const skill: Skill = {
      manifest: {
        loadingStrategy: "dynamic",
        status: "active",
        name: "test",
        description: "",
        version: "1.0.0",
        priority: 50,
      },
      body: "Skill instructions here.",
      sourcePath: "/test/skill.md",
    };

    const result = composeSystemPrompt([ctx], skill, apps);

    const identityIdx = result.indexOf("I am the identity layer.");
    const appsIdx = result.indexOf("## Installed Apps");
    const skillIdx = result.indexOf("Skill instructions here.");

    expect(identityIdx).toBeGreaterThanOrEqual(0);
    expect(appsIdx).toBeGreaterThan(identityIdx);
    expect(skillIdx).toBeGreaterThan(appsIdx);
  });

  it("names the UI by its ui.name, not the app name", () => {
    const appWithUi: PromptAppInfo[] = [{ name: "CRM", ui: { name: "Contact Manager" } }];

    const result = composeSystemPrompt([], null, appWithUi);

    expect(result).toContain("- CRM (has UI: Contact Manager)");
  });
});

describe("callToolSurface", () => {
  const all = [...makeSystemTools(), ...makeAppTools("crm", 50), ...makeAppTools("mail", 5)];

  it("is the kernel tools and the call tool, never an app tool", () => {
    const names = callToolSurface(all).map((t) => t.name);
    expect(names).toContain("nb__call_tool");
    expect(names.some((n) => n.startsWith("crm__"))).toBe(false);
  });

  it("is the same list whatever the focus, the matched skill or the earlier calls", () => {
    // It takes none of them, so they cannot change it; the per-turn names do.
    const served = callToolSurface(all);
    const skill = makeSkill({ allowedTools: ["mail__*"] });
    expect(suggestedTools(all, skill, "crm", served)).toContain("mail__tool_0");
    expect(suggestedTools(all, null, "crm", served)).toContain("crm__tool_0");
    expect(callToolSurface(all)).toEqual(served);
  });
});

describe("files tools are reached on demand", () => {
  const filesTools = ["files__read", "files__create", "files__list", "files__search"].map(makeTool);
  const all = [...makeSystemTools(), ...filesTools, ...makeAppTools("crm", 50)];
  const surface = (hasFiles: boolean) =>
    runToolSurface(all, null, {
      focusedServerName: undefined,
      requestAllowedTools: undefined,
      hasFiles,
    });
  const names = (tools: ToolSchema[]) => tools.map((t) => t.name);

  it("a conversation without an attachment sends no files tool", () => {
    const run = surface(false);
    expect(names(run.tools).some((n) => n.startsWith("files__"))).toBe(false);
    expect(run.callTool.suggested).toEqual([]);
  });

  it("an attachment names files__read in the per-turn head, and the list stays the same", () => {
    const without = surface(false);
    const withFiles = surface(true);
    expect(JSON.stringify(withFiles.tools)).toBe(JSON.stringify(without.tools));
    expect(withFiles.callTool.suggested).toEqual(["files__read"]);
  });
});

describe("callToolSurface — a task's own allowedTools", () => {
  const all = [
    ...makeSystemTools(),
    makeTool("files__read"),
    makeTool("files__create"),
    ...makeAppTools("crm", 50),
  ];

  it("keeps the tools the task names in its fixed list", () => {
    const listed = callToolSurface(all, { requestAllowedTools: ["files__*"] }).map((t) => t.name);
    expect(listed).toContain("files__read");
    expect(listed).toContain("files__create");
    expect(listed.some((n) => n.startsWith("crm__"))).toBe(false);
    expect(listed).toContain("nb__call_tool");
  });

  it("lists none of them when they would pass the direct-tool budget", () => {
    const listed = callToolSurface(all, { requestAllowedTools: ["crm__*"] }).map((t) => t.name);
    expect(listed.some((n) => n.startsWith("crm__"))).toBe(false);
  });

  it("a chat with no allowedTools lists no app or files tool", () => {
    const listed = callToolSurface(all).map((t) => t.name);
    expect(listed.some((n) => n.startsWith("files__") || n.startsWith("crm__"))).toBe(false);
  });
});
