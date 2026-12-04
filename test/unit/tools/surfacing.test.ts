import { describe, expect, it } from "bun:test";
import type { ToolSchema } from "../../../src/engine/types.ts";
import { DEFAULT_MAX_DIRECT_TOOLS } from "../../../src/limits.ts";
import type { PromptAppInfo } from "../../../src/prompt/compose.ts";
import { composeSystemPrompt } from "../../../src/prompt/compose.ts";
import { runToolSurface } from "../../../src/runtime/runtime.ts";
import type { Skill } from "../../../src/skills/types.ts";
import { callToolSurface, suggestedTools, surfaceTools } from "../../../src/tools/surfacing.ts";

// --- Helpers ---

function makeTool(name: string): ToolSchema {
  return { name, description: `${name} tool`, inputSchema: { type: "object", properties: {} } };
}

function makeSystemTools(count = 4): ToolSchema[] {
  const names = ["nb__search", "nb__use_skill", "nb__status", "nb__manage_tools"];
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

// --- surfaceTools tests ---

describe("surfaceTools", () => {
  it("Tier 1: 10 total tools — all surfaced directly, nothing proxied", () => {
    const system = makeSystemTools();
    const app = makeAppTools("todos", 6);
    const all = [...system, ...app];

    const result = surfaceTools(all, null);

    expect(result.direct).toHaveLength(10);
    expect(result.proxied).toHaveLength(0);
  });

  it("Tier 1: exactly maxDirectTools — all surfaced directly", () => {
    const system = makeSystemTools();
    const app = makeAppTools("todos", 26);
    const all = [...system, ...app];

    const result = surfaceTools(all, null, { maxDirectTools: DEFAULT_MAX_DIRECT_TOOLS });

    expect(result.direct).toHaveLength(DEFAULT_MAX_DIRECT_TOOLS);
    expect(result.proxied).toHaveLength(0);
  });

  it("Tier 2: 50 total tools, no skill — only nb__* direct, rest proxied", () => {
    const system = makeSystemTools(4);
    const appA = makeAppTools("todos", 23);
    const appB = makeAppTools("weather", 23);
    const all = [...system, ...appA, ...appB];

    expect(all).toHaveLength(50);

    const result = surfaceTools(all, null);

    expect(result.direct).toHaveLength(4);
    expect(result.proxied).toHaveLength(46);
    for (const t of result.direct) {
      expect(t.name.startsWith("nb__")).toBe(true);
    }
    for (const t of result.proxied) {
      expect(t.name.startsWith("nb__")).toBe(false);
    }
  });

  it("Tier 2: skill matched but has no allowedTools — falls through to Tier 2", () => {
    const system = makeSystemTools(4);
    const app = makeAppTools("todos", 30);
    const all = [...system, ...app];
    const skill = makeSkill(); // no allowedTools

    const result = surfaceTools(all, skill);

    expect(result.direct).toHaveLength(4);
    expect(result.proxied).toHaveLength(30);
  });

  it("Tier 3: skill with allowed-tools glob — matching + system direct", () => {
    const system = makeSystemTools(4);
    const tasks = makeAppTools("todos", 10);
    const weather = makeAppTools("weather", 10);
    const crm = makeAppTools("crm", 10);
    const all = [...system, ...tasks, ...weather, ...crm];
    const skill = makeSkill({ allowedTools: ["todos__*"] });

    const result = surfaceTools(all, skill);

    // 4 system + 10 tasks = 14 direct
    expect(result.direct).toHaveLength(14);
    // 10 weather + 10 crm = 20 proxied
    expect(result.proxied).toHaveLength(20);

    const directNames = result.direct.map((t) => t.name);
    for (const t of tasks) {
      expect(directNames).toContain(t.name);
    }
    for (const t of system) {
      expect(directNames).toContain(t.name);
    }
  });

  it("Tier 3: skill with multiple allowed-tools globs", () => {
    const system = makeSystemTools(4);
    const tasks = makeAppTools("todos", 5);
    const weather = makeAppTools("weather", 5);
    const crm = makeAppTools("crm", 5);
    const all = [...system, ...tasks, ...weather, ...crm];
    const skill = makeSkill({ allowedTools: ["todos__*", "crm__*"] });

    const result = surfaceTools(all, skill);

    // 4 system + 5 tasks + 5 crm = 14 direct
    expect(result.direct).toHaveLength(14);
    expect(result.proxied).toHaveLength(5); // only weather
  });

  it("Tier 3: skill with exact tool name in allowedTools", () => {
    const system = makeSystemTools(4);
    const tasks = makeAppTools("todos", 5);
    const all = [...system, ...tasks];
    const skill = makeSkill({ allowedTools: ["todos__tool_0"] });

    const result = surfaceTools(all, skill);

    // 4 system + 1 exact match = 5 direct
    expect(result.direct).toHaveLength(5);
    expect(result.proxied).toHaveLength(4);
  });

  it("custom maxDirectTools threshold", () => {
    const system = makeSystemTools(4);
    const app = makeAppTools("todos", 7);
    const all = [...system, ...app];

    // 11 total tools, max 10 → Tier 2
    const result = surfaceTools(all, null, { maxDirectTools: 10 });

    expect(result.direct).toHaveLength(4);
    expect(result.proxied).toHaveLength(7);
  });

  it("direct and proxied are mutually exclusive and cover all tools", () => {
    const system = makeSystemTools(4);
    const app = makeAppTools("todos", 40);
    const all = [...system, ...app];

    const result = surfaceTools(all, null);

    const combined = [...result.direct, ...result.proxied];
    expect(combined).toHaveLength(all.length);

    const directSet = new Set(result.direct.map((t) => t.name));
    for (const t of result.proxied) {
      expect(directSet.has(t.name)).toBe(false);
    }
  });
});

// --- focusedServerName promotion tests ---

describe("surfaceTools — focusedServerName", () => {
  it("Tier 2: focused app's tools promoted to direct, others remain proxied", () => {
    const system = makeSystemTools(4);
    const tasks = makeAppTools("todos", 20);
    const weather = makeAppTools("weather", 20);
    const all = [...system, ...tasks, ...weather];

    expect(all).toHaveLength(44);

    const result = surfaceTools(all, null, { focusedServerName: "todos" });

    // 4 system + 20 tasks promoted = 24 direct
    expect(result.direct).toHaveLength(24);
    // 20 weather remain proxied
    expect(result.proxied).toHaveLength(20);

    const directNames = new Set(result.direct.map((t) => t.name));
    for (const t of tasks) {
      expect(directNames.has(t.name)).toBe(true);
    }
    for (const t of system) {
      expect(directNames.has(t.name)).toBe(true);
    }
    for (const t of weather) {
      expect(directNames.has(t.name)).toBe(false);
    }
  });

  it("Tier 3: focused app's tools in direct even if not in skill globs", () => {
    const system = makeSystemTools(4);
    const tasks = makeAppTools("todos", 10);
    const weather = makeAppTools("weather", 10);
    const crm = makeAppTools("crm", 10);
    const all = [...system, ...tasks, ...weather, ...crm];
    const skill = makeSkill({ allowedTools: ["todos__*"] });

    const result = surfaceTools(all, skill, { focusedServerName: "crm" });

    // 4 system + 10 tasks (skill) + 10 crm (focused) = 24 direct
    expect(result.direct).toHaveLength(24);
    // 10 weather proxied
    expect(result.proxied).toHaveLength(10);

    const directNames = new Set(result.direct.map((t) => t.name));
    for (const t of crm) {
      expect(directNames.has(t.name)).toBe(true);
    }
    for (const t of tasks) {
      expect(directNames.has(t.name)).toBe(true);
    }
    for (const t of weather) {
      expect(directNames.has(t.name)).toBe(false);
    }
  });

  it("Tier 1: no change when all tools already direct", () => {
    const system = makeSystemTools(4);
    const app = makeAppTools("todos", 6);
    const all = [...system, ...app];

    const result = surfaceTools(all, null, { focusedServerName: "todos" });

    expect(result.direct).toHaveLength(10);
    expect(result.proxied).toHaveLength(0);
  });

  it("without focusedServerName: existing tier behavior unchanged", () => {
    const system = makeSystemTools(4);
    const tasks = makeAppTools("todos", 20);
    const weather = makeAppTools("weather", 20);
    const all = [...system, ...tasks, ...weather];

    const result = surfaceTools(all, null);

    // Tier 2: only system tools direct
    expect(result.direct).toHaveLength(4);
    expect(result.proxied).toHaveLength(40);
  });

  it("nb__* tools always in direct regardless of focused app", () => {
    const system = makeSystemTools(4);
    const tasks = makeAppTools("todos", 20);
    const weather = makeAppTools("weather", 20);
    const all = [...system, ...tasks, ...weather];

    const result = surfaceTools(all, null, { focusedServerName: "weather" });

    const directNames = new Set(result.direct.map((t) => t.name));
    for (const t of system) {
      expect(directNames.has(t.name)).toBe(true);
    }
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

// --- Kernel identity sources are always-direct (§4.2) ---
//
// The always-direct set is KERNEL tools = nb__ system core ∪ identity sources
// (files / conversations / tasks). Identity tools are hot substrate the
// model reaches for unprompted; proxying them forces a promote on first use,
// and every promote mutates the tools block ahead of the messages — busting
// the conversation's cached prefix. Keeping them direct keeps the prefix stable.

describe("surfaceTools — direct kernel tools are the named hot set", () => {
  it("Tier 2: nb__open_app is direct, so a turn can show what it is asked to", () => {
    const all = [...makeSystemTools(4), makeTool("nb__open_app"), ...makeAppTools("todos", 46)];
    const result = surfaceTools(all, null);
    expect(result.direct.map((t) => t.name)).toContain("nb__open_app");
  });

  it("Tier 2: identity tools are proxied with the connectors, the files tools included", () => {
    const system = makeSystemTools(4); // all four are in the direct set
    const cold = [
      makeTool("files__read"),
      makeTool("files__create"),
      makeTool("files__list"),
      makeTool("files__search"),
      makeTool("conversations__search"),
      makeTool("tasks__create"),
      makeTool("nb__set_preferences"),
    ];
    const app = makeAppTools("todos", 40);
    const all = [...system, ...cold, ...app];

    const result = surfaceTools(all, null);

    const directNames = new Set(result.direct.map((t) => t.name));
    expect(result.direct).toHaveLength(system.length);
    for (const t of system) expect(directNames.has(t.name)).toBe(true);
    for (const t of [...cold, ...app]) expect(directNames.has(t.name)).toBe(false);
  });

  it("Tier 2: a source that only resembles an identity source is still proxied", () => {
    const system = makeSystemTools(4);
    const lookalikes = [makeTool("filesystem__list"), makeTool("fileshare__get")];
    const app = makeAppTools("todos", 40);
    const all = [...system, ...lookalikes, ...app];

    const result = surfaceTools(all, null);

    const directNames = new Set(result.direct.map((t) => t.name));
    for (const t of lookalikes) expect(directNames.has(t.name)).toBe(false);
    expect(result.direct).toHaveLength(4);
  });

  it("Tier 3: a skill's allowed-tools brings cold kernel tools in; hot ones stay", () => {
    const system = makeSystemTools(4);
    const tasks = [makeTool("tasks__create"), makeTool("tasks__list"), makeTool("tasks__delete")];
    const app = makeAppTools("weather", 40);
    const all = [...system, ...tasks, ...app];
    const skill = makeSkill({ allowedTools: ["tasks__create", "tasks__list"] });

    const result = surfaceTools(all, skill);

    const directNames = new Set(result.direct.map((t) => t.name));
    expect(result.direct).toHaveLength(4 + 2);
    expect(directNames.has("tasks__create")).toBe(true);
    expect(directNames.has("tasks__delete")).toBe(false);
  });
});

describe("surfaceTools — carried tools", () => {
  it("a tool the conversation already called stays direct, after the turn's own set", () => {
    const system = makeSystemTools(4);
    const app = makeAppTools("todos", 40);
    const all = [...system, ...app];

    const first = surfaceTools(all, null);
    const later = surfaceTools(all, null, { carriedTools: ["todos__tool_7"] });

    expect(later.direct.map((t) => t.name)).toEqual([
      ...first.direct.map((t) => t.name),
      "todos__tool_7",
    ]);
    expect(later.proxied.some((t) => t.name === "todos__tool_7")).toBe(false);
  });

  it("a carried tool that is already direct, or not visible, adds nothing", () => {
    const system = makeSystemTools(4);
    const app = makeAppTools("todos", 40);
    const all = [...system, ...app];

    const result = surfaceTools(all, null, { carriedTools: ["nb__search", "gone__tool"] });

    expect(result.direct).toHaveLength(4);
  });
});

describe("surfaceTools — the skills authoring surface", () => {
  it("the skills authoring surface stays proxied", () => {
    // Nine tools for a surface reached deliberately, not reflexively — it is
    // named in the bootstrap briefing instead of spent from the direct tier.
    const system = makeSystemTools(4);
    const skills = makeAppTools("skills", 10);
    const app = makeAppTools("todos", 40);

    const result = surfaceTools([...system, ...skills, ...app], null);

    const directNames = new Set(result.direct.map((t) => t.name));
    for (const t of skills) {
      expect(directNames.has(t.name)).toBe(false);
    }
  });
});

describe("surfaceTools — catalog activation is reachable without a promote", () => {
  // The Skill Catalog renders into the STABLE system prefix, so it reaches the
  // model on every turn. The tool that acts on it has to be reachable on every
  // turn too, or using the catalog costs an `nb__manage_tools` promote first —
  // a tools-block rewrite, which is the most expensive cache bust in the
  // request and precisely what a stable catalog exists to avoid.
  // `nb__use_skill` carries the kernel prefix to make this structural.
  it("Tier 2: nb__use_skill is direct in a workspace far past the direct-tool budget", () => {
    const system = [...makeSystemTools(4), makeTool("nb__use_skill")];
    const app = makeAppTools("crm", DEFAULT_MAX_DIRECT_TOOLS * 2);
    const all = [...system, ...app];

    const result = surfaceTools(all, null);

    const directNames = new Set(result.direct.map((t) => t.name));
    expect(directNames.has("nb__use_skill")).toBe(true);
    expect(result.proxied.some((t) => t.name === "nb__use_skill")).toBe(false);
  });

  it("Tier 3: nb__use_skill stays direct when a skill glob doesn't name it", () => {
    const system = [...makeSystemTools(4), makeTool("nb__use_skill")];
    const all = [...system, ...makeAppTools("crm", 40)];
    const skill = makeSkill({ allowedTools: ["crm__*"] });

    const result = surfaceTools(all, skill);

    expect(new Set(result.direct.map((t) => t.name)).has("nb__use_skill")).toBe(true);
  });

  it("the authoring siblings on the skills source stay proxied", () => {
    // The split is deliberate: `skills__*` are authoring tools, reached for
    // while EDITING skills (occasional, a promote is fine). Pulling the whole
    // source kernel-direct to fix the activation tool would put six more tool
    // schemas in every cached prefix to solve a one-tool problem.
    const system = [...makeSystemTools(4), makeTool("nb__use_skill")];
    const authoring = [
      makeTool("skills__list"),
      makeTool("skills__read"),
      makeTool("skills__create"),
    ];
    const all = [...system, ...authoring, ...makeAppTools("crm", 40)];

    const result = surfaceTools(all, null);

    const directNames = new Set(result.direct.map((t) => t.name));
    for (const t of authoring) {
      expect(directNames.has(t.name)).toBe(false);
    }
  });
});

describe("surfaceTools — ui.visibility filtering", () => {
  it('excludes tools whose ui.visibility lacks "model" from direct tools', () => {
    const internalTool: ToolSchema = {
      name: "nb__app_only",
      description: "App-only tool",
      inputSchema: { type: "object", properties: {} },
      meta: { ui: { visibility: ["app"] } },
    };
    const visibleTool = makeTool("nb__search");
    const all = [internalTool, visibleTool];

    const result = surfaceTools(all, null);

    const directNames = result.direct.map((t) => t.name);
    expect(directNames).not.toContain("nb__app_only");
    expect(directNames).toContain("nb__search");
  });

  it("excludes app-only tools even when total is under maxDirectTools", () => {
    const internalTool: ToolSchema = {
      name: "nb__get_config",
      description: "Internal config",
      inputSchema: { type: "object", properties: {} },
      meta: { ui: { visibility: ["app"] } },
    };
    const tools = [...makeSystemTools(4), internalTool];

    const result = surfaceTools(tools, null);

    expect(result.direct).toHaveLength(4); // app-only excluded
    expect(result.proxied).toHaveLength(0); // app-only not proxied either
  });
});

describe("callToolSurface", () => {
  const all = [...makeSystemTools(), ...makeAppTools("crm", 50), ...makeAppTools("mail", 5)];

  it("is the kernel tools and the call tool, never nb__manage_tools or an app tool", () => {
    const names = callToolSurface(all).map((t) => t.name);
    expect(names).toContain("nb__call_tool");
    expect(names).not.toContain("nb__manage_tools");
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

  it("a promoting run never gets the call tool", () => {
    const { direct, proxied } = surfaceTools(all, null);
    expect([...direct, ...proxied].map((t) => t.name)).not.toContain("nb__call_tool");
  });
});

describe("files tools are reached on demand", () => {
  const filesTools = ["files__read", "files__create", "files__list", "files__search"].map(makeTool);
  const all = [...makeSystemTools(), ...filesTools, ...makeAppTools("crm", 50)];
  const surface = (promotesTools: boolean, hasFiles: boolean, carriedTools: string[] = []) =>
    runToolSurface(all, null, {
      focusedServerName: undefined,
      requestAllowedTools: undefined,
      carriedTools,
      hasFiles,
      promotesTools,
    });
  const names = (tools: ToolSchema[]) => tools.map((t) => t.name);

  it("a conversation without an attachment sends no files tool on either runtime", () => {
    expect(names(surface(true, false).tools).some((n) => n.startsWith("files__"))).toBe(false);
    const worker = surface(false, false);
    expect(names(worker.tools).some((n) => n.startsWith("files__"))).toBe(false);
    expect(worker.callTool?.suggested).toEqual([]);
  });

  it("native: an attachment keeps files__read direct, after the turn's own set", () => {
    const before = names(surface(true, false).tools);
    const after = names(surface(true, true).tools);
    expect(after).toEqual([...before, "files__read"]);
    // Later turns carry other calls too; files__read stays.
    expect(names(surface(true, true, ["crm__tool_3"]).tools)).toContain("files__read");
  });

  it("workers: an attachment names files__read in the per-turn head, and the list stays the same", () => {
    const without = surface(false, false);
    const withFiles = surface(false, true);
    expect(JSON.stringify(withFiles.tools)).toBe(JSON.stringify(without.tools));
    expect(withFiles.callTool?.suggested).toEqual(["files__read"]);
  });

  it("a native task that names the files tools gets them direct", () => {
    // Every nb__ tool the kernel ships, so the count is a real one.
    const nb = [
      "nb__search",
      "nb__use_skill",
      "nb__status",
      "nb__manage_tools",
      "nb__request_plugin",
      "nb__open_app",
      "nb__set_preferences",
      "nb__read_resource",
      "nb__list_artifacts",
      "nb__read_artifact",
    ].map(makeTool);
    const files = [
      "files__read",
      "files__create",
      "files__list",
      "files__search",
      "files__info",
      "files__move",
      "files__tag",
      "files__delete",
      "files__create_folder",
      "files__update_folder",
      "files__delete_folder",
      "files__read_pdf_pages",
    ].map(makeTool);
    const tools = [...nb, ...files, ...makeAppTools("crm", 50)];
    const { direct } = surfaceTools(tools, null, { requestAllowedTools: ["files__*"] });
    for (const t of files) expect(names(direct)).toContain(t.name);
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
