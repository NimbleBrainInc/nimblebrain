import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NoopEventSink } from "../../src/adapters/noop-events.ts";
import { createCatalogListings } from "../../src/catalogs/reader.ts";
import { resolveFeatures } from "../../src/config/features.ts";
import type { ConfirmationGate } from "../../src/config/privilege.ts";
import { createPrivilegeHook, NoopConfirmationGate } from "../../src/config/privilege.ts";
import { managedConnectorRegistryOf } from "../../src/connectors/providers/registry.ts";
import { extractText, textContent } from "../../src/engine/content-helpers.ts";
import { NON_ADVANCING_META_KEY, TOOL_SCHEMA_READ_META_KEY } from "../../src/engine/types.ts";
import { MAX_TOOL_RESULT_CHARS } from "../../src/limits.ts";
import { runWithRequestContext } from "../../src/runtime/request-context.ts";
import type { Runtime } from "../../src/runtime/runtime.ts";
import { isToolEligibleForPromotion } from "../../src/runtime/tool-eligibility.ts";
import { createFakeClock } from "../../src/scheduling/fake-clock.ts";
import { createScheduler } from "../../src/scheduling/scheduler.ts";
import type { Skill } from "../../src/skills/types.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";
import type {
  GetSkillsFn,
  ToolEligibilityContext,
  ToolPromotionContext,
} from "../../src/tools/system-tools.ts";
import { createSystemTools } from "../../src/tools/system-tools.ts";
import { listingBytes, listingEntry, pathCatalog } from "../helpers/ai-catalog.ts";
import { connectorListCatalog, connectorListListings } from "../helpers/connector-list-catalog.ts";
import { makeInProcessSource } from "../helpers/in-process-source.ts";
import { stub } from "../helpers/stub.ts";

const noopSink = new NoopEventSink();

async function makeRegistry(): Promise<ToolRegistry> {
  const registry = new ToolRegistry();
  const source = await makeInProcessSource("test", [
    {
      name: "greet",
      description: "Say hello to someone",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string" } },
      },
      handler: async (input) => ({
        content: textContent(`Hello ${input.name}!`),
        isError: false,
      }),
    },
    {
      name: "farewell",
      description: "Say goodbye to someone",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string" } },
      },
      handler: async (input) => ({
        content: textContent(`Goodbye ${input.name}!`),
        isError: false,
      }),
    },
  ]);
  registry.addSource(source);
  return registry;
}

async function makeTodoSearchRegistry(): Promise<ToolRegistry> {
  const registry = new ToolRegistry();
  const todoSource = await makeInProcessSource("synapse-todo-board", [
    {
      name: "create_board_task",
      description: "Create a task on a specific board",
      inputSchema: { type: "object", properties: {} },
      handler: async () => ({ content: textContent("ok"), isError: false }),
    },
    {
      name: "list_boards",
      description: "List available boards",
      inputSchema: { type: "object", properties: {} },
      handler: async () => ({ content: textContent("ok"), isError: false }),
    },
  ]);
  const genericSource = await makeInProcessSource("scratch", [
    {
      name: "create_task_template",
      description: "Create a reusable task template",
      inputSchema: { type: "object", properties: {} },
      handler: async () => ({ content: textContent("ok"), isError: false }),
    },
  ]);
  registry.addSource(todoSource);
  registry.addSource(genericSource);
  return registry;
}

async function makeManyMatchingToolsRegistry(count: number): Promise<ToolRegistry> {
  const registry = new ToolRegistry();
  const source = await makeInProcessSource(
    "many",
    Array.from({ length: count }, (_, i) => ({
      name: `common_tool_${String(i).padStart(2, "0")}`,
      description: "Common searchable helper",
      inputSchema: { type: "object", properties: {} },
      handler: async () => ({ content: textContent("ok"), isError: false }),
    })),
  );
  registry.addSource(source);
  return registry;
}

function getStructured<T>(result: { structuredContent?: unknown }): T | undefined {
  return result.structuredContent as T | undefined;
}

describe("System Tools", () => {
  it("search with scope=tools returns matching tools by substring", async () => {
    const registry = await makeRegistry();
    const systemTools = await createSystemTools(() => registry);
    const result = await systemTools.execute("search", {
      scope: "tools",
      query: "hello",
    });
    expect(result.isError).toBe(false);
    expect(extractText(result.content)).toContain("test__greet");
    expect(getStructured<{ tools?: Array<{ name: string }> }>(result)?.tools).toEqual([
      { name: "test__greet" },
    ]);
  });

  it("search returns matches as data without promoting (append-only)", async () => {
    const registry = await makeRegistry();
    const added: string[] = [];
    const toolPromotionCtx: ToolPromotionContext = {
      addTool: async (name) => {
        added.push(name);
        return { ok: true, toolName: name, changed: true, message: "active" };
      },
      removeTool: (name) => ({ ok: true, toolName: name, changed: false, message: "" }),
    };
    // toolPromotionCtx is the 17th positional arg (15 reserved slots after getRegistry).
    const systemTools = await createSystemTools(() => registry, { toolPromotionCtx });
    // Inside a native run, whose engine installs its promotion controls.
    const result = await runWithRequestContext(
      { identity: null, toolPromotion: toolPromotionCtx },
      () => systemTools.execute("search", { scope: "tools", query: "greet" }),
    );

    expect(result.isError).toBe(false);
    // Search returns matches as data and never mutates the active set —
    // adding a tool is wire position 0 and would bust the whole cached
    // prefix. The model activates a committed tool via nb__manage_tools.
    expect(added).toEqual([]);
    expect(extractText(result.content)).not.toContain("now active");
    expect(extractText(result.content)).toContain("nb__manage_tools");
    expect(getStructured<{ tools?: Array<{ name: string }> }>(result)?.tools).toContainEqual({
      name: "test__greet",
    });
    expect(getStructured<{ promoted?: string[] }>(result)?.promoted).toBeUndefined();
  });

  it("an exact-name search in a call-tool run answers with that tool's instructions", async () => {
    const registry = await makeRegistry();
    const systemTools = await createSystemTools(() => registry);
    const result = await runWithRequestContext(
      { identity: null, workspaceId: "ws_a", callsUnlistedTools: true },
      () => systemTools.execute("search", { scope: "tools", query: "test__greet" }),
    );
    expect(extractText(result.content)).toContain("Input schema:");
    expect(result._meta?.[TOOL_SCHEMA_READ_META_KEY]).toMatchObject({ name: "test__greet" });
    // Any other run gets the plain list, with no read marker.
    const plain = await runWithRequestContext({ identity: null, workspaceId: "ws_a" }, () =>
      systemTools.execute("search", { scope: "tools", query: "test__greet" }),
    );
    expect(plain._meta?.[TOOL_SCHEMA_READ_META_KEY]).toBeUndefined();
  });

  it("the nb source never lists the call tool, so /mcp and native runs never see it", async () => {
    const registry = await makeRegistry();
    const systemTools = await createSystemTools(() => registry);
    registry.addSource(systemTools);
    const names = (await registry.availableTools()).map((t) => t.name);
    expect(names).not.toContain("nb__call_tool");
  });

  it("search tells a caller with no promotion controls to call matches directly", async () => {
    const registry = await makeRegistry();
    const systemTools = await createSystemTools(() => registry);
    // An external runtime's run: the projection offers every tool, and no
    // engine installs promotion controls on the request context.
    const result = await runWithRequestContext({ identity: null, workspaceId: "ws_a" }, () =>
      systemTools.execute("search", { scope: "tools", query: "greet" }),
    );
    const text = extractText(result.content);
    expect(text).toContain("test__greet");
    expect(text).toContain("Call a match directly");
    expect(text).not.toContain("nb__manage_tools");
  });

  it("search with scope=tools preserves single-word prefix substring matches", async () => {
    const registry = new ToolRegistry();
    const source = await makeInProcessSource("test", [
      {
        name: "greeting",
        description: "Friendly salutation helper",
        inputSchema: { type: "object", properties: {} },
        handler: async () => ({ content: textContent("ok"), isError: false }),
      },
    ]);
    registry.addSource(source);
    const systemTools = await createSystemTools(() => registry);
    const result = await systemTools.execute("search", {
      scope: "tools",
      query: "greet",
    });

    expect(result.isError).toBe(false);
    expect(getStructured<{ tools?: Array<{ name: string }> }>(result)?.tools).toEqual([
      { name: "test__greeting" },
    ]);
  });

  it("search with scope=tools matches natural-language terms across source, name, and description", async () => {
    const registry = await makeTodoSearchRegistry();
    const systemTools = await createSystemTools(() => registry);
    const result = await systemTools.execute("search", {
      scope: "tools",
      query: "todo task create",
    });

    expect(result.isError).toBe(false);
    expect(getStructured<{ tools?: Array<{ name: string }> }>(result)?.tools?.[0]).toEqual({
      name: "synapse-todo-board__create_board_task",
    });
    expect(extractText(result.content)).toContain("synapse-todo-board__create_board_task");
  });

  it("search with scope=tools tokenizes hyphenated source names", async () => {
    const registry = await makeTodoSearchRegistry();
    const systemTools = await createSystemTools(() => registry);
    const result = await systemTools.execute("search", {
      scope: "tools",
      query: "todo board",
    });

    expect(result.isError).toBe(false);
    const names = getStructured<{ tools?: Array<{ name: string }> }>(result)?.tools?.map(
      (t) => t.name,
    );
    expect(names).toContain("synapse-todo-board__create_board_task");
    expect(names).toContain("synapse-todo-board__list_boards");
  });

  it("search with scope=tools matches description terms", async () => {
    const registry = await makeTodoSearchRegistry();
    const systemTools = await createSystemTools(() => registry);
    const result = await systemTools.execute("search", {
      scope: "tools",
      query: "specific board",
    });

    expect(result.isError).toBe(false);
    expect(getStructured<{ tools?: Array<{ name: string }> }>(result)?.tools?.[0]).toEqual({
      name: "synapse-todo-board__create_board_task",
    });
  });

  it("search with scope=tools caps broad matches at the top 10 results", async () => {
    const registry = await makeManyMatchingToolsRegistry(30);
    const systemTools = await createSystemTools(() => registry);
    const result = await systemTools.execute("search", {
      scope: "tools",
      query: "common",
    });

    expect(result.isError).toBe(false);
    expect(extractText(result.content)).toContain(
      'Found 30 tool(s) for "common" (showing top 10):',
    );
    expect(getStructured<{ tools?: Array<{ name: string }> }>(result)?.tools).toHaveLength(10);
    // exactly 10 result bullets — none beyond the cap
    expect(extractText(result.content).match(/- \*\*/g)?.length).toBe(10);
  });

  it("search with scope=tools and empty query returns all tools grouped", async () => {
    const registry = await makeRegistry();
    const systemTools = await createSystemTools(() => registry);
    const result = await systemTools.execute("search", { scope: "tools", query: "" });
    expect(result.isError).toBe(false);
    expect(extractText(result.content)).toContain("test");
    expect(extractText(result.content)).toContain("2 tools");
    // Browse path returns machine-readable tool names so the agent can pass
    // them directly to nb__manage_tools when it wants to make discovered tools callable.
    expect(getStructured<{ tools?: Array<{ name: string }> }>(result)?.tools).toEqual([
      { name: "test__greet" },
      { name: "test__farewell" },
    ]);
  });

  it("search with scope=tools returns no-match message", async () => {
    const registry = await makeRegistry();
    const systemTools = await createSystemTools(() => registry);
    const result = await systemTools.execute("search", {
      scope: "tools",
      query: "nonexistent",
    });
    expect(result.isError).toBe(false);
    expect(extractText(result.content)).toContain('No tools matched "nonexistent"');
    // Flagged non-advancing (via `_meta`) so repeated empty searches trip
    // the loop supervisor even as the model varies the query each call.
    expect(result._meta?.[NON_ADVANCING_META_KEY]).toBe(true);
  });

  it("search with scope=tools excludes app-only tools from results", async () => {
    const registry = new ToolRegistry();
    const source = await makeInProcessSource("test", [
      {
        name: "visible",
        description: "Visible tool",
        inputSchema: { type: "object", properties: {} },
        handler: async () => ({ content: textContent("ok"), isError: false }),
      },
      {
        name: "hidden",
        description: "Hidden app-only tool",
        inputSchema: { type: "object", properties: {} },
        handler: async () => ({ content: textContent("ok"), isError: false }),
        meta: { ui: { visibility: ["app"] } },
      },
    ]);
    registry.addSource(source);
    const systemTools = await createSystemTools(() => registry);
    const result = await systemTools.execute("search", {
      scope: "tools",
      query: "tool",
    });
    expect(result.isError).toBe(false);
    const text = extractText(result.content);
    expect(text).toContain("test__visible");
    expect(text).not.toContain("test__hidden");
    expect(getStructured<{ tools?: Array<{ name: string }> }>(result)?.tools).toEqual([
      { name: "test__visible" },
    ]);
    // A search that matched is advancing — must not be flagged.
    expect(result._meta?.[NON_ADVANCING_META_KEY]).toBeUndefined();
  });

  it("search with scope=tools excludes tools that are not eligible", async () => {
    const registry = new ToolRegistry();
    const source = await makeInProcessSource("nb", [
      {
        name: "visible",
        description: "Visible tool",
        inputSchema: { type: "object", properties: {} },
        handler: async () => ({ content: textContent("ok"), isError: false }),
      },
      {
        name: "manage_users",
        description: "Manage users",
        inputSchema: { type: "object", properties: {} },
        handler: async () => ({ content: textContent("ok"), isError: false }),
      },
    ]);
    registry.addSource(source);
    const features = resolveFeatures();
    const toolEligibilityCtx: ToolEligibilityContext = {
      isToolEligible: (tool) => isToolEligibleForPromotion(tool, "member", features),
    };
    const systemTools = await createSystemTools(() => registry, { toolEligibilityCtx });

    const result = await systemTools.execute("search", {
      scope: "tools",
      query: "tool",
    });
    expect(result.isError).toBe(false);
    const text = extractText(result.content);
    expect(text).toContain("nb__visible");
    expect(text).not.toContain("nb__manage_users");
    expect(getStructured<{ tools?: Array<{ name: string }> }>(result)?.tools).toEqual([
      { name: "nb__visible" },
    ]);
  });

  it("search with scope=tools excludes feature-disabled tools", async () => {
    const registry = new ToolRegistry();
    const source = await makeInProcessSource("nb", [
      {
        name: "visible",
        description: "Visible tool",
        inputSchema: { type: "object", properties: {} },
        handler: async () => ({ content: textContent("ok"), isError: false }),
      },
      {
        name: "manage_users",
        description: "Manage users tool",
        inputSchema: { type: "object", properties: {} },
        handler: async () => ({ content: textContent("ok"), isError: false }),
      },
    ]);
    registry.addSource(source);
    const features = resolveFeatures({ userManagement: false });
    const toolEligibilityCtx: ToolEligibilityContext = {
      isToolEligible: (tool) => isToolEligibleForPromotion(tool, "admin", features),
    };
    const systemTools = await createSystemTools(() => registry, { toolEligibilityCtx });

    const result = await systemTools.execute("search", {
      scope: "tools",
      query: "tool",
    });
    expect(result.isError).toBe(false);
    const text = extractText(result.content);
    expect(text).toContain("nb__visible");
    expect(text).not.toContain("nb__manage_users");
    expect(getStructured<{ tools?: Array<{ name: string }> }>(result)?.tools).toEqual([
      { name: "nb__visible" },
    ]);
  });

  // `search with scope=registry` is not exercised here: it hits the live
  // registry over the network, so it can't run in the deterministic unit gate.

  it("tools() returns prefixed tool names", async () => {
    const registry = await makeRegistry();
    const systemTools = await createSystemTools(() => registry);
    const tools = await systemTools.tools();
    const names = tools.map((t) => t.name);
    expect(names).toContain("nb__search");
    expect(names).toContain("nb__manage_tools");
    expect(names).not.toContain("nb__manage_app");
  });

  // Catalog activation is kernel-direct because it registers HERE, under the
  // `nb` prefix — the Skill Catalog reaches the model on every turn, so the
  // tool that acts on it has to as well, or using the catalog costs an
  // `nb__manage_tools` promote (a tools-block rewrite) first. `surfaceTools`
  // pins the rule that an `nb__*` name is direct; this pins the wiring that
  // puts the tool behind that name. Both are needed — the rule holds for any
  // `nb__*` schema, including one this factory never registers.
  it("registers nb__use_skill when a runtime is present", async () => {
    const registry = await makeRegistry();
    // runtime is the 11th positional arg (9 reserved/unused slots after
    // getRegistry). The handler resolves its workspace per call, so a bare
    // stand-in is enough to assert registration.
    const systemTools = await createSystemTools(() => registry, {
      runtime: stub<Runtime>({}),
    });
    const names = (await systemTools.tools()).map((t) => t.name);
    expect(names).toContain("nb__use_skill");
  });

  it("manage_tools requires at least one of add or remove to be non-empty", async () => {
    const registry = await makeRegistry();
    const systemTools = await createSystemTools(() => registry);
    const empty = await systemTools.execute("manage_tools", {});
    expect(empty.isError).toBe(true);
    expect(extractText(empty.content)).toContain("at least one");

    const bothEmpty = await systemTools.execute("manage_tools", { add: [], remove: [] });
    expect(bothEmpty.isError).toBe(true);
    expect(extractText(bothEmpty.content)).toContain("at least one");
  });

  it("manage_tools requires an active agent run", async () => {
    const registry = await makeRegistry();
    const systemTools = await createSystemTools(() => registry);
    const result = await systemTools.execute("manage_tools", { add: ["test__greet"] });
    expect(result.isError).toBe(true);
    expect(extractText(result.content)).toContain("active agent run");
  });

  it("manage_tools delegates add and remove to active run tool controls", async () => {
    const registry = await makeRegistry();
    const calls: string[] = [];
    const toolPromotionCtx: ToolPromotionContext = {
      async addTool(toolName) {
        calls.push(`add:${toolName}`);
        return { ok: true, toolName, changed: true, message: `${toolName} added` };
      },
      removeTool(toolName) {
        calls.push(`remove:${toolName}`);
        return { ok: true, toolName, changed: true, message: `${toolName} removed` };
      },
    };
    const systemTools = await createSystemTools(() => registry, { toolPromotionCtx });

    const result = await systemTools.execute("manage_tools", {
      add: ["test__greet", "test__farewell"],
      remove: ["test__stale"],
    });
    expect(result.isError).toBe(false);
    // Removes run before adds so atomic domain-switch frees slots first.
    expect(calls).toEqual(["remove:test__stale", "add:test__greet", "add:test__farewell"]);

    const text = extractText(result.content);
    expect(text).toContain("Promoted 2/2");
    expect(text).toContain("Released 1/1");

    const structured = getStructured<{
      promoted: Array<{ ok: boolean; toolName: string }>;
      released: Array<{ ok: boolean; toolName: string }>;
    }>(result);
    expect(structured?.promoted).toHaveLength(2);
    expect(structured?.released).toHaveLength(1);
  });

  it("manage_tools surfaces per-item failures in structuredContent without failing the call", async () => {
    const registry = await makeRegistry();
    const toolPromotionCtx: ToolPromotionContext = {
      async addTool(toolName) {
        if (toolName === "internal__secret") {
          return {
            ok: false,
            toolName,
            changed: false,
            reason: "not_model_visible",
            message: `${toolName} is not visible to the model and cannot be added.`,
          };
        }
        return { ok: true, toolName, changed: true, message: `${toolName} added` };
      },
      removeTool(toolName) {
        return { ok: true, toolName, changed: true, message: `${toolName} removed` };
      },
    };
    const systemTools = await createSystemTools(() => registry, { toolPromotionCtx });

    const result = await systemTools.execute("manage_tools", {
      add: ["app__public", "internal__secret"],
    });
    // Per-item failure does not flip the call-level isError flag — the structured
    // content is the source of truth so the agent can act on partial success.
    expect(result.isError).toBe(false);
    const text = extractText(result.content);
    expect(text).toContain("Promoted 1/2");
    expect(text).toContain("internal__secret");

    const structured = getStructured<{
      promoted: Array<{ ok: boolean; toolName: string; reason?: string }>;
    }>(result);
    expect(structured?.promoted[0]?.ok).toBe(true);
    expect(structured?.promoted[1]?.ok).toBe(false);
    expect(structured?.promoted[1]?.reason).toBe("not_model_visible");
  });

  it("manage_tools accepts exact tool names returned by search", async () => {
    const registry = new ToolRegistry();
    const source = await makeInProcessSource("test", [
      {
        name: "tool.with.dot",
        description: "Dotted tool name",
        inputSchema: { type: "object", properties: {} },
        handler: async () => ({ content: textContent("ok"), isError: false }),
      },
    ]);
    registry.addSource(source);
    const calls: string[] = [];
    const toolPromotionCtx: ToolPromotionContext = {
      async addTool(toolName) {
        calls.push(`add:${toolName}`);
        return { ok: true, toolName, changed: true, message: `${toolName} added` };
      },
      removeTool(toolName) {
        calls.push(`remove:${toolName}`);
        return { ok: true, toolName, changed: true, message: `${toolName} removed` };
      },
    };
    const systemTools = await createSystemTools(() => registry, { toolPromotionCtx });

    const searchResult = await systemTools.execute("search", {
      scope: "tools",
      query: "dotted",
    });
    expect(searchResult.isError).toBe(false);
    expect(getStructured<{ tools?: Array<{ name: string }> }>(searchResult)?.tools).toEqual([
      { name: "test__tool.with.dot" },
    ]);

    // search does not mutate the active set (append-only — promoting a tool
    // would bust the cached prefix), so it added nothing; the manage_tools
    // call below is the only promotion (intent: it accepts the searched name).
    expect(calls).toEqual([]);

    const result = await systemTools.execute("manage_tools", {
      add: ["test__tool.with.dot"],
    });
    expect(result.isError).toBe(false);
    expect(calls).toEqual(["add:test__tool.with.dot"]);
  });
});

describe("ConfirmationGate", () => {
  it("NoopConfirmationGate always approves", async () => {
    // Typed through the interface so the call matches what `createPrivilegeHook`
    // actually makes — the concrete class narrows `confirm()` to zero parameters.
    const gate: ConfirmationGate = new NoopConfirmationGate();
    expect(await gate.confirm("test?", {})).toBe(true);
    expect(gate.supportsInteraction).toBe(false);
  });

  it("privilege hook passes through non-privileged tools", async () => {
    const gate = new NoopConfirmationGate();
    const hook = createPrivilegeHook(gate, noopSink);
    const call = { id: "1", name: "test__greet", input: {} };
    const result = await hook(call);
    expect(result).toEqual(call);
  });

  it("privilege hook gates privileged tools — deny", async () => {
    const gate: ConfirmationGate = {
      supportsInteraction: true,
      confirm: async () => false,
    };
    const hook = createPrivilegeHook(gate, noopSink);
    const call = {
      id: "1",
      name: "skills__create",
      input: { scope: "workspace", name: "test-skill" },
    };
    const result = await hook(call);
    expect(result).toBeNull();
  });

  it("privilege hook allows approved privileged tools", async () => {
    const gate: ConfirmationGate = {
      supportsInteraction: true,
      confirm: async () => true,
    };
    const hook = createPrivilegeHook(gate, noopSink);
    const call = {
      id: "1",
      name: "skills__create",
      input: { scope: "workspace", name: "test-skill" },
    };
    const result = await hook(call);
    expect(result).toEqual(call);
  });
});

describe("status tool — scope: skills", () => {
  const coreSkill: Skill = {
    manifest: {
      name: "soul",
      description: "Identity",
      loadingStrategy: "always",
      priority: 0,
      status: "active",
    },
    body: "You are helpful.",
    sourcePath: "/src/skills/core/soul.md",
  };
  const userContextSkill: Skill = {
    manifest: {
      name: "spanish",
      description: "Respond in Spanish",
      loadingStrategy: "always",
      priority: 20,
      status: "active",
    },
    body: "Always respond in Spanish.",
    sourcePath: "/home/.nimblebrain/skills/spanish.md",
  };
  const matchableSkill: Skill = {
    manifest: {
      name: "compliance",
      description: "Compliance reviewer",
      loadingStrategy: "dynamic",
      priority: 50,
      status: "active",
      triggers: ["check compliance"],
    },
    body: "Check policy docs first.",
    sourcePath: "/home/.nimblebrain/skills/compliance.md",
  };

  async function makeStatusSource(
    skills: { context: Skill[]; matchable: Skill[] },
    bound?: Skill[],
  ) {
    const registry = await makeRegistry();
    const getSkills = () => skills;
    // Status reads workspace/user-tier skills through `describeRequestSkills`
    // (the same per-request path `chat` composes with); `context` carries the
    // boot context skills, `bound` the skills held for their tool's first call.
    const runtimeMock = stub<Runtime>({
      requireWorkspaceId: () => "ws_0076759dbbe19fcc",
      describeRequestSkills: async () => ({ context: skills.context, bound: bound ?? [] }),
    });
    return await createSystemTools(() => registry, { getSkills, runtime: runtimeMock });
  }

  it("shows core skills as immutable", async () => {
    const source = await makeStatusSource({ context: [coreSkill], matchable: [] });
    const result = await source.execute("status", { scope: "skills" });
    expect(result.isError).toBe(false);
    expect(extractText(result.content)).toContain("Core Skills");
    expect(extractText(result.content)).toContain("soul");
    expect(extractText(result.content)).toContain("immutable");
  });

  it("shows user context skills with priority", async () => {
    const source = await makeStatusSource({
      context: [coreSkill, userContextSkill],
      matchable: [],
    });
    const result = await source.execute("status", { scope: "skills" });
    expect(result.isError).toBe(false);
    expect(extractText(result.content)).toContain("User Context");
    expect(extractText(result.content)).toContain("spanish");
    expect(extractText(result.content)).toContain("priority 20");
  });

  it("shows workspace/user context skills (regression: status read a boot cache)", async () => {
    // A workspace-tier `always` skill composes into the context channel and is
    // surfaced via describeRequestSkills().context — not the Layer-3 set.
    const workspaceSkill: Skill = {
      manifest: {
        name: "team-voice",
        description: "Team voice rules",
        loadingStrategy: "always",
        priority: 30,
        status: "active",
        scope: "workspace",
      },
      body: "Match the team voice.",
      sourcePath: "/home/.nimblebrain/workspaces/ws_0076759dbbe19fcc/skills/team-voice.md",
    };
    const source = await makeStatusSource({ context: [coreSkill, workspaceSkill], matchable: [] });
    const result = await source.execute("status", { scope: "skills" });
    expect(result.isError).toBe(false);
    const text = extractText(result.content);
    expect(text).toContain("User Context Skills (always active)");
    expect(text).toContain("team-voice");
  });

  it("shows a core skill that is also bound once, under Core", async () => {
    // A core skill that names tools appears in both the boot context (Core)
    // and the bound set. Core is authoritative: it must render once, under
    // "Core Skills", never also in the bound section. Guards the name-based
    // coreNames dedup.
    const source = await makeStatusSource({ context: [coreSkill], matchable: [] }, [coreSkill]);
    const result = await source.execute("status", { scope: "skills" });
    expect(result.isError).toBe(false);
    const text = extractText(result.content);
    expect(text.split("soul").length - 1).toBe(1);
    expect(text).toContain("Core Skills");
    expect(text).not.toContain("Bound Skills");
  });

  // A server skill's body is fetched only when it is needed: the overview
  // lists names, and the detail view fetches the one body it prints.
  describe("a bound server skill", () => {
    function serverSkill(loadBody: Skill["loadBody"]) {
      const skill: Skill = {
        manifest: {
          name: "connector:crm:lookup",
          description: "CRM lookup guidance",
          loadingStrategy: "dynamic",
          priority: 50,
          status: "active",
          toolAffinity: ["crm__search"],
        },
        body: "",
        sourcePath: "skill://lookup/SKILL.md",
        loadBody,
      };
      return [skill];
    }

    it("is listed by the overview without fetching its body", async () => {
      let fetched = 0;
      const bound = serverSkill(async () => {
        fetched++;
        return { ok: true, body: "LOOKUP_BODY" };
      });
      const source = await makeStatusSource({ context: [], matchable: [] }, bound);
      const result = await source.execute("status", { scope: "skills" });
      const text = extractText(result.content);
      expect(text).toContain("Bound Skills (delivered before their tool's first call)");
      expect(text).toContain("connector:crm:lookup");
      expect(text).toContain("Bound to: crm__search");
      expect(fetched).toBe(0);
    });

    it("has its body fetched and printed by the detail view", async () => {
      const bound = serverSkill(async () => ({ ok: true, body: "LOOKUP_BODY" }));
      const source = await makeStatusSource({ context: [], matchable: [] }, bound);
      const result = await source.execute("status", {
        scope: "skills",
        name: "connector:crm:lookup",
      });
      expect(result.isError).toBe(false);
      expect(extractText(result.content)).toContain("LOOKUP_BODY");
    });

    it("is reported as unfetchable when its body cannot be loaded", async () => {
      const bound = serverSkill(async () => ({ ok: false, reason: "unreachable" }));
      const source = await makeStatusSource({ context: [], matchable: [] }, bound);
      const result = await source.execute("status", {
        scope: "skills",
        name: "connector:crm:lookup",
      });
      expect(result.isError).toBe(true);
      expect(extractText(result.content)).toContain("could not be fetched");
    });
  });

  it("shows matchable skills with triggers", async () => {
    const source = await makeStatusSource({ context: [], matchable: [matchableSkill] });
    const result = await source.execute("status", { scope: "skills" });
    expect(result.isError).toBe(false);
    expect(extractText(result.content)).toContain("Matchable");
    expect(extractText(result.content)).toContain("compliance");
    expect(extractText(result.content)).toContain("check compliance");
  });

  it("returns detailed info for specific skill", async () => {
    const source = await makeStatusSource({ context: [coreSkill], matchable: [matchableSkill] });
    const result = await source.execute("status", { scope: "skills", name: "compliance" });
    expect(result.isError).toBe(false);
    expect(extractText(result.content)).toContain("compliance");
    expect(extractText(result.content)).toContain("Check policy docs first");
  });

  it("returns error for non-existent skill", async () => {
    const source = await makeStatusSource({ context: [coreSkill], matchable: [] });
    const result = await source.execute("status", { scope: "skills", name: "nonexistent" });
    expect(result.isError).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// search — feature flag runtime gating
// ---------------------------------------------------------------------------

describe("search — feature flag gating", () => {
  it("scope=tools returns error when toolDiscovery is disabled", async () => {
    const registry = await makeRegistry();
    const features = resolveFeatures({ toolDiscovery: false });
    const systemTools = await createSystemTools(() => registry, { features });
    const result = await systemTools.execute("search", { scope: "tools", query: "test" });
    expect(result.isError).toBe(true);
    expect(extractText(result.content)).toContain("disabled");
  });

  it("scope=tools works when toolDiscovery is enabled", async () => {
    const registry = await makeRegistry();
    const features = resolveFeatures({ skillManagement: false });
    const systemTools = await createSystemTools(() => registry, { features });
    const result = await systemTools.execute("search", { scope: "tools", query: "hello" });
    expect(result.isError).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// search — scope: registry (publisher scoping through ConnectorCatalog)
// ---------------------------------------------------------------------------

describe("search — scope: catalog", () => {
  let workDir: string | undefined;

  afterEach(() => {
    if (workDir) rmSync(workDir, { recursive: true, force: true });
    workDir = undefined;
  });

  // One in-scope (ai.nimblebrain) + one out-of-scope (dev.acme) server.
  const TWO_SERVERS = [
    {
      name: "ai.nimblebrain/ipinfo",
      description: "IP geolocation",
      version: "1.0.0",
      remotes: [{ type: "streamable-http", url: "https://ipinfo.example.com/mcp" }],
    },
    {
      name: "dev.acme/asana",
      description: "MCP server for the Asana API",
      version: "0.3.0",
      remotes: [{ type: "streamable-http", url: "https://asana.example.com/mcp" }],
    },
  ];

  /** Build a runtime whose ConnectorCatalog reads a directory holding `servers`. */
  // `servers` is written to catalog.json verbatim, so it takes any raw record,
  // including shapes the catalog refuses on load.
  function runtimeWithCatalog(servers: Record<string, unknown>[] = TWO_SERVERS): Runtime {
    workDir = mkdtempSync(join(tmpdir(), "nb-search-catalog-"));
    const catalogDir = join(workDir, "catalog");
    mkdirSync(catalogDir);
    writeFileSync(join(catalogDir, "catalog.json"), JSON.stringify({ servers }));
    // Browse reads listings: the servers as the path catalog an operator mounts.
    const listings = connectorListListings(catalogDir, workDir);
    return stub<Runtime>({
      getConnectorCatalog: () => connectorListCatalog(catalogDir),
      getCatalogListings: () => listings,
      getManagedConnectorRegistry: () => managedConnectorRegistryOf([]),
    });
  }

  async function search(runtime: Runtime, query: string) {
    const registry = await makeRegistry();
    const systemTools = await createSystemTools(() => registry, { runtime });
    return systemTools.execute("search", { scope: "catalog", query });
  }

  it("renders a matching server as **<id>** (<name>)", async () => {
    const result = await search(runtimeWithCatalog(), "ipinfo");
    expect(result.isError).toBe(false);
    const text = extractText(result.content);
    expect(text).toContain("ai.nimblebrain/ipinfo");
    expect(text).toContain("IP geolocation");
  });

  it("does not surface a packages-only entry — Browse drops it as not installable", async () => {
    // The agent's catalog view is the projected catalog, so it can never
    // find (and try to install) a server the catalog already refused. Matching
    // pre-projection also matched on `packages[].identifier`, naming code this
    // runtime does not download.
    const result = await search(
      runtimeWithCatalog([
        {
          name: "com.acme/cli",
          description: "A downloadable CLI",
          version: "1.0.0",
          packages: [
            { registryType: "npm", identifier: "@acme/cli", transport: { type: "stdio" } },
          ],
        },
      ]),
      "acme",
    );
    expect(extractText(result.content)).toContain("No servers found");
  });

  it("matches a query found only in the entry's category", async () => {
    const result = await search(
      runtimeWithCatalog([
        TWO_SERVERS[0]!,
        {
          ...TWO_SERVERS[1],
          _meta: { "ai.nimblebrain/connector": { category: "Project Management" } },
        },
      ]),
      "project management",
    );
    const text = extractText(result.content);
    expect(text).toContain("dev.acme/asana");
    expect(text).not.toContain("ai.nimblebrain/ipinfo");
  });

  it("surfaces every publisher the catalog carries", async () => {
    const result = await search(runtimeWithCatalog(), "asana");
    expect(extractText(result.content)).toContain("dev.acme/asana");
  });

  it("searches the whole catalog, not one file", async () => {
    // The agent's catalog view is the same set Browse shows.
    const result = await search(runtimeWithCatalog(), "");
    const text = extractText(result.content);
    expect(text).toContain("ai.nimblebrain/ipinfo");
    expect(text).toContain("dev.acme/asana");
  });

  it.each([
    ["first", ["sky", "books"]],
    ["second", ["books", "sky"]],
  ])(
    "finds a server two catalogs describe differently by the %s catalog's text",
    async (_, order) => {
      workDir = mkdtempSync(join(tmpdir(), "nb-search-catalog-"));
      const catalogDir = join(workDir, "catalog");
      mkdirSync(catalogDir);
      writeFileSync(join(catalogDir, "catalog.json"), JSON.stringify({ servers: TWO_SERVERS }));
      const text = { sky: "astronomy", books: "accounting" } as Record<string, string>;
      const catalogs = (order as string[]).map((name) => {
        const file = join(workDir as string, `${name}.json`);
        const entry = listingEntry({
          name: "ipinfo",
          description: `${text[name]} tools`,
          servers: { ipinfo: { name: "ai.nimblebrain/ipinfo", auth: "none" } },
        });
        writeFileSync(file, listingBytes([entry]));
        return pathCatalog(name, file);
      });
      const listings = createCatalogListings({ catalogs, cacheDir: join(workDir, "cache") });
      const runtime = stub<Runtime>({
        getConnectorCatalog: () => connectorListCatalog(catalogDir),
        getCatalogListings: () => listings,
        getManagedConnectorRegistry: () => managedConnectorRegistryOf([]),
      });
      for (const query of ["astronomy", "accounting"]) {
        const result = await search(runtime, query);
        expect(extractText(result.content)).toContain("Found 1 result(s)");
        expect(extractText(result.content)).toContain(query);
      }
    },
  );

  it("returns no results when there is no runtime (no catalog to query)", async () => {
    const registry = await makeRegistry();
    const systemTools = await createSystemTools(() => registry);
    const result = await systemTools.execute("search", { scope: "catalog", query: "ipinfo" });
    expect(result.isError).toBe(false);
    expect(extractText(result.content)).toContain("No servers found");
  });

  it("reports failure (not 'No servers found') when the catalog cannot be read", async () => {
    // The read collects a listing that cannot be read into errors instead of
    // throwing; the handler must not mistake that for an empty result and tell
    // the agent the server doesn't exist.
    workDir = mkdtempSync(join(tmpdir(), "nb-search-catalog-"));
    const unreadable = join(workDir, "unreadable");
    mkdirSync(unreadable);
    chmodSync(unreadable, 0o000);
    const listings = createCatalogListings({
      catalogs: [pathCatalog("local", unreadable)],
      cacheDir: join(workDir, "cache"),
    });
    const runtime = stub<Runtime>({
      getConnectorCatalog: () => connectorListCatalog(unreadable),
      getCatalogListings: () => listings,
      getManagedConnectorRegistry: () => managedConnectorRegistryOf([]),
    });
    try {
      const result = await search(runtime, "asana");
      expect(result.isError).toBe(true);
      expect(extractText(result.content)).toContain("Failed to search the connector catalog");
    } finally {
      chmodSync(unreadable, 0o700);
    }
  });
});

// ---------------------------------------------------------------------------
// status — overview and config scopes
// ---------------------------------------------------------------------------

describe("status tool — scope: overview", () => {
  it("returns model, apps, and skills info", async () => {
    const registry = await makeRegistry();
    const getSkills: GetSkillsFn = () => ({
      context: [
        {
          manifest: {
            loadingStrategy: "always",
            status: "active",
            name: "soul",
            description: "Identity",
            version: "1.0.0",
            priority: 0,
          },
          body: "You are helpful.",
          sourcePath: "/src/skills/core/soul.md",
        },
      ],
      matchable: [],
    });
    const systemTools = await createSystemTools(() => registry, { getSkills });
    const result = await systemTools.execute("status", {});
    expect(result.isError).toBe(false);
    const text = extractText(result.content);
    expect(text).toContain("Platform Status");
    expect(text).toContain("Skills:");
  });
});

describe("status tool — scope: config", () => {
  it("returns error-free response without runtime", async () => {
    const registry = await makeRegistry();
    const systemTools = await createSystemTools(() => registry);
    const result = await systemTools.execute("status", { scope: "config" });
    expect(result.isError).toBe(false);
    // Without runtime, returns "not available"
    expect(extractText(result.content)).toContain("not available");
  });
});

describe("status tool — scope: jobs", () => {
  async function jobsAs(orgRole: "admin" | "member" | null) {
    const registry = await makeRegistry();
    const clock = createFakeClock();
    const scheduler = createScheduler({ clock });
    scheduler.register({
      name: "test.jobs",
      every: 60_000,
      deadlineMs: 1_000,
      exclusive: true,
      keys: async () => ["ws-a"],
      run: async () => {},
    });
    scheduler.start();
    await clock.advance(120_000);
    const runtime = stub<Runtime>({
      getCurrentIdentity: () =>
        orgRole ? ({ id: "u1", orgRole } as ReturnType<Runtime["getCurrentIdentity"]>) : null,
      getScheduler: () => scheduler,
    });
    const systemTools = await createSystemTools(() => registry, { runtime });
    const result = await systemTools.execute("status", { scope: "jobs" });
    await scheduler.stop(0);
    return result;
  }

  it("lists every job slot to an org admin, with its key, exclusivity and last outcome", async () => {
    const result = await jobsAs("admin");
    expect(result.isError).toBe(false);
    const jobs = getStructured<{ jobs: Array<Record<string, unknown>> }>(result)?.jobs;
    expect(jobs).toEqual([
      expect.objectContaining({ name: "test.jobs", key: "ws-a", exclusive: true, outcome: "ok" }),
    ]);
    expect(extractText(result.content)).toContain("test.jobs [ws-a]");
  });

  it("refuses a member and a call with no identity, naming no job", async () => {
    for (const role of ["member", null] as const) {
      const result = await jobsAs(role);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      expect(extractText(result.content)).not.toContain("test.jobs");
    }
  });
});

// ---------------------------------------------------------------------------
// Input validation — system tools error paths
// ---------------------------------------------------------------------------

describe("System Tools — input validation", () => {
  it("search with missing query defaults gracefully", async () => {
    const registry = await makeRegistry();
    const systemTools = await createSystemTools(() => registry);
    // Omit query entirely but provide scope
    const result = await systemTools.execute("search", { scope: "tools" });
    expect(result.isError).toBe(false);
    // Should return all tools (empty query matches everything)
    expect(extractText(result.content)).toContain("test");
  });
});

// ---------------------------------------------------------------------------
// nb__read_resource (#3)
// ---------------------------------------------------------------------------

describe("nb__read_resource system tool", () => {
  /**
   * Build a real in-process MCP source publishing the given URI→resource map.
   * Replaces the pre-#90 mock that returned ad-hoc shapes — every reader is now
   * a real `McpSource` so the test exercises the same code path production does.
   */
  async function buildSource(
    name: string,
    resources: Record<string, string | { text?: string; blob?: Uint8Array; mimeType?: string }>,
  ): Promise<import("../../src/tools/mcp-source.ts").McpSource> {
    const map = new Map<string, string | { text?: string; blob?: Uint8Array; mimeType?: string }>(
      Object.entries(resources),
    );
    const { defineInProcessApp } = await import("../../src/tools/in-process-app.ts");
    const source = defineInProcessApp(
      { name, version: "1.0.0", tools: [], resources: map },
      noopSink,
    );
    await source.start();
    return source;
  }

  it("returns the resource text from the first source that resolves the URI", async () => {
    const registry = new ToolRegistry();
    registry.addSource(
      await buildSource("app-one", {
        "skill://app-one/usage": "Step 1: call the thing. Step 2: win.",
      }),
    );
    registry.addSource(await buildSource("app-two", { "skill://app-two/usage": "other content" }));

    const systemTools = await createSystemTools(() => registry);
    const result = await systemTools.execute("read_resource", {
      uri: "skill://app-one/usage",
    });

    expect(result.isError).toBe(false);
    expect(extractText(result.content)).toContain("Step 1: call the thing");
  });

  it("falls through to a later source when earlier sources do not have the URI", async () => {
    const registry = new ToolRegistry();
    registry.addSource(await buildSource("first", { "skill://other/thing": "unrelated" }));
    registry.addSource(
      await buildSource("second", { "skill://target/usage": "found in second source" }),
    );

    const systemTools = await createSystemTools(() => registry);
    const result = await systemTools.execute("read_resource", {
      uri: "skill://target/usage",
    });

    expect(result.isError).toBe(false);
    expect(extractText(result.content)).toContain("found in second source");
  });

  it("returns a binary marker when a source resolves the URI as a blob", async () => {
    const registry = new ToolRegistry();
    registry.addSource(
      await buildSource("bin", {
        "ui://bin/icon": { blob: new Uint8Array([1, 2, 3, 4]), mimeType: "image/png" },
      }),
    );

    const systemTools = await createSystemTools(() => registry);
    const result = await systemTools.execute("read_resource", {
      uri: "ui://bin/icon",
    });

    expect(result.isError).toBe(false);
    const text = extractText(result.content);
    expect(text).toContain("[binary resource");
    expect(text).toContain("4 bytes");
    expect(text).toContain("image/png");
  });

  it("returns isError when the URI is not found in any source", async () => {
    const registry = new ToolRegistry();
    registry.addSource(await buildSource("app-one", { "skill://app-one/usage": "content" }));
    const systemTools = await createSystemTools(() => registry);

    const result = await systemTools.execute("read_resource", {
      uri: "skill://nowhere/missing",
    });

    expect(result.isError).toBe(true);
    expect(extractText(result.content)).toContain("not found");
  });

  it("returns isError when uri is missing or empty", async () => {
    const registry = new ToolRegistry();
    const systemTools = await createSystemTools(() => registry);

    const missing = await systemTools.execute("read_resource", {});
    expect(missing.isError).toBe(true);

    // Whitespace-only passes schema validation but is rejected by the handler.
    const empty = await systemTools.execute("read_resource", { uri: "   " });
    expect(empty.isError).toBe(true);
    expect(extractText(empty.content)).toContain("uri is required");
  });

  it("truncates resource content larger than the budget", async () => {
    const registry = new ToolRegistry();
    const huge = "x".repeat(20_000);
    registry.addSource(await buildSource("big", { "skill://big/huge": { text: huge } }));

    const systemTools = await createSystemTools(() => registry);
    const result = await systemTools.execute("read_resource", {
      uri: "skill://big/huge",
    });

    expect(result.isError).toBe(false);
    const text = extractText(result.content);
    expect(text).toContain("[truncated");
    expect(text.length).toBeLessThan(huge.length);
  });

  it("reads a connector record whole past the skill budget", async () => {
    const registry = new ToolRegistry();
    const record = JSON.stringify({ id: "c1", dossier: "d".repeat(30_000) });
    registry.addSource(await buildSource("acme-crm", { "crm://contacts/c1": { text: record } }));

    const systemTools = await createSystemTools(() => registry);
    const result = await systemTools.execute("read_resource", { uri: "crm://contacts/c1" });

    expect(result.isError).toBe(false);
    expect(extractText(result.content)).toBe(record);
  });

  it("cuts a record past the tool-result limit with a note the engine will not cut again", async () => {
    const registry = new ToolRegistry();
    const huge = "r".repeat(MAX_TOOL_RESULT_CHARS * 2);
    registry.addSource(await buildSource("acme-crm", { "crm://contacts/big": { text: huge } }));

    const systemTools = await createSystemTools(() => registry);
    const result = await systemTools.execute("read_resource", { uri: "crm://contacts/big" });

    const text = extractText(result.content);
    expect(result.isError).toBe(false);
    expect(text.length).toBeLessThanOrEqual(MAX_TOOL_RESULT_CHARS);
    expect(text).toContain(`of ${huge.length} chars`);
    expect(text).toContain("held only by the app that published it");
    expect(text).not.toContain("on the user's screen");
  });

  it("keeps the skill budget for skill:// reads", async () => {
    const registry = new ToolRegistry();
    registry.addSource(
      await buildSource("big", { "skill://big/huge": { text: "s".repeat(20_000) } }),
    );

    const systemTools = await createSystemTools(() => registry);
    const result = await systemTools.execute("read_resource", { uri: "skill://big/huge" });

    expect(extractText(result.content)).toContain("showing the first 12000 of 20000 chars");
  });

  // Regression: issue #90. Pre-fix, `nb__read_resource` could not resolve
  // `ui://` URIs published by an InlineSource because the structural type
  // guard accepted both `string` and `ResourceData` shapes and the read
  // loop assumed the latter. After unification on in-process MCP, every
  // source publishes via the protocol and `data.text` is reliable.
  it("resolves ui:// resources published by an in-process platform-style source (#90)", async () => {
    const registry = new ToolRegistry();
    registry.addSource(
      await buildSource("settings", { "ui://settings/panel": "<html>panel</html>" }),
    );

    const systemTools = await createSystemTools(() => registry);
    const result = await systemTools.execute("read_resource", {
      uri: "ui://settings/panel",
    });

    expect(result.isError).toBe(false);
    expect(extractText(result.content)).toContain("<html>panel</html>");
  });

  // Description signals the supported URI schemes so the agent can discover
  // connector-published `<connector>://...` resources without having to be
  // told about each one.
  it("description references connector-scheme URIs alongside skill:// / ui://", async () => {
    const registry = new ToolRegistry();
    const systemTools = await createSystemTools(() => registry);
    const tools = await systemTools.tools();
    const readResource = tools.find((t) => t.name === "nb__read_resource");
    expect(readResource).toBeDefined();
    expect(readResource?.description).toContain("skill://");
    expect(readResource?.description).toContain("ui://");
    expect(readResource?.description).toContain("app-resource-templates");
  });
});
