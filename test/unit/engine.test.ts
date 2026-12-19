import { describe, expect, it } from "bun:test";
import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4Message,
  LanguageModelV4Prompt,
} from "@ai-sdk/provider";
import { NoopEventSink } from "../../src/adapters/noop-events.ts";
import { StaticToolRouter } from "../../src/adapters/static-router.ts";
import { type ConfirmationGate, createPrivilegeHook } from "../../src/config/privilege.ts";
import type { StoredMessage } from "../../src/conversation/types.ts";
import { textContent } from "../../src/engine/content-helpers.ts";
import { AgentEngine } from "../../src/engine/engine.ts";
import type {
  EngineConfig,
  EngineEvent,
  EngineEventOf,
  EventSink,
  ToolCall,
  ToolPromotionControls,
  ToolPromotionResult,
  ToolResult,
  ToolSchema,
} from "../../src/engine/types.ts";
import { DEFAULT_THINKING_EFFORT, SKILL_ACTIVATED_META_KEY } from "../../src/engine/types.ts";
import { MAX_ITERATIONS, MAX_PROMOTED_TOOLS } from "../../src/limits.ts";
import { log } from "../../src/observability/log.ts";
import {
  getRequestContext,
  type RequestContext,
  runWithRequestContext,
} from "../../src/runtime/request-context.ts";
import { buildTransformContext } from "../../src/runtime/runtime.ts";
import { synthesizeConnectorSkill } from "../../src/skills/connector-skills.ts";
import { createEchoModel } from "../helpers/echo-model.ts";
import { createMockModel } from "../helpers/mock-model.ts";

/** A provider message carrying the `metadata` a reconstructed StoredMessage holds. */
type HistoryMessage = LanguageModelV4Message & Pick<StoredMessage, "metadata">;

// Fixture schemas declare the arguments the tests send: the engine rejects a
// key a closed `properties` list does not name.
const MANAGE_TOOLS_INPUT = {
  type: "object",
  properties: {
    add: { type: "array", items: { type: "string" } },
    remove: { type: "array", items: { type: "string" } },
  },
};
const SEARCH_INPUT = {
  type: "object",
  properties: { scope: { type: "string" }, query: { type: "string" } },
};

const defaultConfig: EngineConfig = {
  model: "test-model",
  maxIterations: 10,
  maxInputTokens: 500_000,
  maxOutputTokens: 16_384,
};

function makeEngine(
  model?: LanguageModelV4,
  tools?: { schemas: ToolSchema[]; handler: (call: ToolCall) => ToolResult | Promise<ToolResult> },
  events?: EventSink,
) {
  return new AgentEngine(
    model ?? createEchoModel(),
    new StaticToolRouter(
      tools?.schemas ?? [],
      tools?.handler ?? (() => ({ content: textContent(""), isError: false })),
    ),
    events ?? new NoopEventSink(),
  );
}

describe("AgentEngine", () => {
  it("returns text from a simple echo response", async () => {
    const engine = makeEngine();
    const result = await engine.run(
      defaultConfig,
      "You are a test.",
      [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
      [],
    );

    expect(result.output).toBe("Hello");
    expect(result.stopReason).toBe("complete");
    expect(result.iterations).toBe(1);
    expect(result.toolCalls).toHaveLength(0);
  });

  it("streams text deltas via onChunk", async () => {
    const chunks: string[] = [];
    const model = createMockModel(() => ({
      content: [{ type: "text", text: "Hello world" }],
      inputTokens: 10,
      outputTokens: 5,
    }));

    const events: EventSink = {
      emit(event: EngineEvent) {
        if (event.type === "text.delta") {
          chunks.push(event.data.text as string);
        }
      },
    };

    const engine = new AgentEngine(
      model,
      new StaticToolRouter([], () => ({ content: textContent(""), isError: false })),
      events,
    );

    await engine.run(
      defaultConfig,
      "",
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      [],
    );
    expect(chunks).toEqual(["Hello world"]);
  });

  it("executes tools and feeds results back", async () => {
    let callCount = 0;
    const model = createMockModel(() => {
      callCount++;
      if (callCount === 1) {
        return {
          content: [
            { type: "text", text: "Let me check." },
            {
              type: "tool-call",
              toolCallId: "call_1",
              toolName: "test__greet",
              input: JSON.stringify({ name: "World" }),
            },
          ],
          inputTokens: 50,
          outputTokens: 20,
        };
      }
      return {
        content: [{ type: "text", text: "Done!" }],
        inputTokens: 80,
        outputTokens: 10,
      };
    });

    const tools = {
      schemas: [{ name: "test__greet", description: "Greet someone", inputSchema: {} }],
      handler: (call: ToolCall): ToolResult => ({
        content: textContent(`Hello, ${call.input.name}!`),
        isError: false,
      }),
    };

    const engine = makeEngine(model, tools);
    const result = await engine.run(
      defaultConfig,
      "",
      [{ role: "user", content: [{ type: "text", text: "Greet the world" }] }],
      tools.schemas,
    );

    expect(result.output).toBe("Let me check.\n\nDone!");
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]!.name).toBe("test__greet");
    expect(result.toolCalls[0]!.output).toBe("Hello, World!");
    expect(result.toolCalls[0]!.ok).toBe(true);
    expect(result.iterations).toBe(2);
    expect(result.usage.inputTokens).toBe(130);
    expect(result.usage.outputTokens).toBe(30);
    expect(result.stopReason).toBe("complete");
  });

  it("lifts a failed tool result's structuredContent.reason onto errorReason", async () => {
    // The exact envelope McpSource.execute returns on mid-session auth loss
    // (a disconnected OAuth/Composio connector). The engine must surface that
    // reason on the ToolCallRecord so downstream consumers (the tasks
    // de-masker) can tell an unreachable connector from a generic tool error.
    let callCount = 0;
    const model = createMockModel(() => {
      callCount++;
      if (callCount === 1) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "call_1",
              toolName: "teams__send",
              input: JSON.stringify({}),
            },
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }
      return { content: [{ type: "text", text: "ok" }], inputTokens: 10, outputTokens: 5 };
    });

    const tools = {
      schemas: [{ name: "teams__send", description: "send", inputSchema: {} }],
      handler: (): ToolResult => ({
        content: textContent("teams needs to be reconnected"),
        isError: true,
        structuredContent: { error: "auth_required", reason: "reauth_required", source: "teams" },
      }),
    };

    const engine = makeEngine(model, tools);
    const result = await engine.run(
      defaultConfig,
      "",
      [{ role: "user", content: [{ type: "text", text: "send it" }] }],
      tools.schemas,
    );

    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]!.ok).toBe(false);
    expect(result.toolCalls[0]!.errorReason).toBe("reauth_required");
  });

  /** One tool call, then a final answer: the run's single ToolCallRecord. */
  async function recordOfOneCall(tool: ToolSchema, input: unknown, result: ToolResult) {
    let callCount = 0;
    const model = createMockModel(() => {
      callCount++;
      if (callCount === 1) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "call_1",
              toolName: tool.name,
              input: JSON.stringify(input),
            },
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }
      return { content: [{ type: "text", text: "ok" }], inputTokens: 10, outputTokens: 5 };
    });
    const tools = { schemas: [tool], handler: (): ToolResult => result };
    const engine = makeEngine(model, tools);
    const run = await engine.run(
      defaultConfig,
      "",
      [{ role: "user", content: [{ type: "text", text: "go" }] }],
      tools.schemas,
    );
    expect(run.toolCalls).toHaveLength(1);
    return run.toolCalls[0]!;
  }

  it("lifts the code of a connector's error envelope onto errorReason", async () => {
    // The platform error contract: `structuredContent.error` carries
    // `{ code, retryable, message }`, with no `reason`.
    const record = await recordOfOneCall(
      { name: "web__fetch", description: "fetch", inputSchema: {} },
      {},
      {
        content: textContent("Invalid mode."),
        isError: true,
        structuredContent: {
          error: { code: "bad_input", retryable: false, message: "Invalid mode." },
        },
      },
    );
    expect(record.ok).toBe(false);
    expect(record.errorReason).toBe("bad_input");
  });

  it("records an argument the tool's schema refuses as bad_input", async () => {
    const tool: ToolSchema = {
      name: "web__fetch",
      description: "fetch",
      inputSchema: {
        type: "object",
        properties: { mode: { type: "string", enum: ["always", "never"] } },
      },
    };
    const refused = await recordOfOneCall(
      tool,
      { mode: '"always"' },
      { content: textContent("unused"), isError: false },
    );
    expect(refused.ok).toBe(false);
    expect(refused.errorReason).toBe("bad_input");

    const unknownName = await recordOfOneCall(
      tool,
      { modes: "always" },
      { content: textContent("unused"), isError: false },
    );
    expect(unknownName.ok).toBe(false);
    expect(unknownName.errorReason).toBe("bad_input");
  });

  it("leaves errorReason off a failed result that states no reason", async () => {
    const record = await recordOfOneCall(
      { name: "web__fetch", description: "fetch", inputSchema: {} },
      {},
      { content: textContent("boom"), isError: true },
    );
    expect(record.ok).toBe(false);
    expect(record.errorReason).toBeUndefined();
  });

  it("does not promote tools discovered by nb__search implicitly", async () => {
    let callCount = 0;
    const seenToolLists: string[][] = [];
    const model = createMockModel((options) => {
      callCount++;
      const toolNames = (options.tools ?? []).map((t) => t.name);
      seenToolLists.push(toolNames);

      if (callCount === 1) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "call_search",
              toolName: "nb__search",
              input: JSON.stringify({ scope: "tools", query: "newsapi" }),
            },
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }

      if (callCount === 2) {
        expect(toolNames).not.toContain("newsapi__get_top_headlines");
        return {
          content: [{ type: "text", text: "Done!" }],
          inputTokens: 10,
          outputTokens: 5,
        };
      }
    });

    const toolSchemas: ToolSchema[] = [
      {
        name: "nb__search",
        description: "Search tools",
        inputSchema: SEARCH_INPUT,
      },
      {
        name: "newsapi__get_top_headlines",
        description: "Get top headlines",
        inputSchema: { type: "object", properties: { country: { type: "string" } } },
      },
    ];

    const engine = new AgentEngine(
      model,
      new StaticToolRouter(toolSchemas, (call) => {
        if (call.name === "nb__search") {
          return {
            content: textContent(
              'Found 1 tool(s) for "newsapi":\n\n- **newsapi__get_top_headlines**: Get top news headlines by country and category.',
            ),
            structuredContent: {
              tools: [{ name: "newsapi__get_top_headlines" }],
            },
            isError: false,
          };
        }
        if (call.name === "newsapi__get_top_headlines") {
          return { content: textContent("headline results"), isError: false };
        }
        return { content: textContent(""), isError: false };
      }),
      new NoopEventSink(),
    );

    const result = await engine.run(
      defaultConfig,
      "",
      [{ role: "user", content: [{ type: "text", text: "Get me tech news" }] }],
      [toolSchemas[0]!],
    );

    expect(seenToolLists[0]).toEqual(["nb__search"]);
    expect(seenToolLists[1]).not.toContain("newsapi__get_top_headlines");
    expect(result.toolCalls.map((c) => c.name)).toEqual(["nb__search"]);
    expect(result.output).toBe("Done!");
  });

  it("nb__manage_tools add promotes a discovered tool for the next iteration", async () => {
    let callCount = 0;
    const seenToolLists: string[][] = [];
    const model = createMockModel((options) => {
      callCount++;
      const toolNames = (options.tools ?? []).map((t) => t.name);
      seenToolLists.push(toolNames);

      if (callCount === 1) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "call_search",
              toolName: "nb__search",
              input: JSON.stringify({ scope: "tools", query: "newsapi" }),
            },
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }

      if (callCount === 2) {
        expect(toolNames).not.toContain("newsapi__get_top_headlines");
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "call_manage",
              toolName: "nb__manage_tools",
              input: JSON.stringify({ add: ["newsapi__get_top_headlines"] }),
            },
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }

      if (callCount === 3) {
        expect(toolNames).toContain("newsapi__get_top_headlines");
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "call_news",
              toolName: "newsapi__get_top_headlines",
              input: JSON.stringify({ country: "us" }),
            },
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }

      return {
        content: [{ type: "text", text: "Done!" }],
        inputTokens: 10,
        outputTokens: 5,
      };
    });

    const toolSchemas: ToolSchema[] = [
      {
        name: "nb__search",
        description: "Search tools",
        inputSchema: SEARCH_INPUT,
      },
      {
        name: "nb__manage_tools",
        description: "Patch tool list",
        inputSchema: MANAGE_TOOLS_INPUT,
      },
      {
        name: "newsapi__get_top_headlines",
        description: "Get top headlines",
        inputSchema: { type: "object", properties: { country: { type: "string" } } },
      },
    ];

    const events: EngineEvent[] = [];
    let activeControls: ToolPromotionControls | null = null;
    const engine = new AgentEngine(
      model,
      new StaticToolRouter(toolSchemas, async (call) => {
        if (call.name === "nb__search") {
          return {
            content: textContent("Found newsapi__get_top_headlines"),
            structuredContent: { tools: [{ name: "newsapi__get_top_headlines" }] },
            isError: false,
          };
        }
        if (call.name === "nb__manage_tools") {
          expect(activeControls).not.toBeNull();
          const add = (call.input.add as string[] | undefined) ?? [];
          const remove = (call.input.remove as string[] | undefined) ?? [];
          const promoted: ToolPromotionResult[] = [];
          for (const n of add) promoted.push(await activeControls!.addTool(n));
          const released = remove.map((n) => activeControls!.removeTool(n));
          return {
            content: textContent("ok"),
            structuredContent: { promoted, released },
            isError: false,
          };
        }
        if (call.name === "newsapi__get_top_headlines") {
          return { content: textContent("headline results"), isError: false };
        }
        return { content: textContent(""), isError: false };
      }),
      { emit: (event) => events.push(event) },
    );

    const result = await engine.run(
      {
        ...defaultConfig,
        toolPromotion: {
          isToolEligible: () => true,
          registerControls: (controls) => {
            activeControls = controls;
            return () => {
              activeControls = null;
            };
          },
        },
      },
      "",
      [{ role: "user", content: [{ type: "text", text: "Get me tech news" }] }],
      [toolSchemas[0]!, toolSchemas[1]!],
    );

    expect(seenToolLists[0]).toEqual(["nb__search", "nb__manage_tools"]);
    expect(seenToolLists[2]).toContain("newsapi__get_top_headlines");
    expect(result.toolCalls.map((c) => c.name)).toEqual([
      "nb__search",
      "nb__manage_tools",
      "newsapi__get_top_headlines",
    ]);
    expect(events.some((e) => e.type === "tool.promoted")).toBe(true);
  });

  it("nb__manage_tools combined add+remove patches in one call", async () => {
    let callCount = 0;
    const seenToolLists: string[][] = [];
    const model = createMockModel((options) => {
      callCount++;
      const toolNames = (options.tools ?? []).map((t) => t.name);
      seenToolLists.push(toolNames);

      if (callCount === 1) {
        // Bootstrap: promote two tools so we can test removing one in the next call.
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "call_init",
              toolName: "nb__manage_tools",
              input: JSON.stringify({ add: ["a__one", "b__two"] }),
            },
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }

      if (callCount === 2) {
        expect(toolNames).toContain("a__one");
        expect(toolNames).toContain("b__two");
        // Domain switch: drop a__one, add c__three, in one patch.
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "call_swap",
              toolName: "nb__manage_tools",
              input: JSON.stringify({ add: ["c__three"], remove: ["a__one"] }),
            },
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }

      if (callCount === 3) {
        expect(toolNames).not.toContain("a__one");
        expect(toolNames).toContain("b__two");
        expect(toolNames).toContain("c__three");
        return {
          content: [{ type: "text", text: "Done!" }],
          inputTokens: 10,
          outputTokens: 5,
        };
      }
    });

    const toolSchemas: ToolSchema[] = [
      {
        name: "nb__manage_tools",
        description: "Patch tool list",
        inputSchema: MANAGE_TOOLS_INPUT,
      },
      { name: "a__one", description: "Tool A", inputSchema: { type: "object", properties: {} } },
      { name: "b__two", description: "Tool B", inputSchema: { type: "object", properties: {} } },
      { name: "c__three", description: "Tool C", inputSchema: { type: "object", properties: {} } },
    ];

    const events: EngineEvent[] = [];
    let activeControls: ToolPromotionControls | null = null;
    const engine = new AgentEngine(
      model,
      new StaticToolRouter(toolSchemas, async (call) => {
        if (call.name === "nb__manage_tools") {
          expect(activeControls).not.toBeNull();
          const add = (call.input.add as string[] | undefined) ?? [];
          const remove = (call.input.remove as string[] | undefined) ?? [];
          const promoted: ToolPromotionResult[] = [];
          for (const n of add) promoted.push(await activeControls!.addTool(n));
          const released = remove.map((n) => activeControls!.removeTool(n));
          return {
            content: textContent("ok"),
            structuredContent: { promoted, released },
            isError: false,
          };
        }
        return { content: textContent(""), isError: false };
      }),
      { emit: (event) => events.push(event) },
    );

    const result = await engine.run(
      {
        ...defaultConfig,
        toolPromotion: {
          isToolEligible: () => true,
          registerControls: (controls) => {
            activeControls = controls;
            return () => {
              activeControls = null;
            };
          },
        },
      },
      "",
      [{ role: "user", content: [{ type: "text", text: "Patch tools" }] }],
      [toolSchemas[0]!],
    );

    expect(result.toolCalls.map((c) => c.name)).toEqual(["nb__manage_tools", "nb__manage_tools"]);
    expect(events.filter((e) => e.type === "tool.promoted")).toHaveLength(3); // a__one, b__two, c__three
    expect(events.filter((e) => e.type === "tool.released")).toHaveLength(1); // a__one
  });

  it("nb__manage_tools rejects app-only tools per-item without affecting other items", async () => {
    let callCount = 0;
    const seenToolLists: string[][] = [];
    const model = createMockModel((options) => {
      callCount++;
      const toolNames = (options.tools ?? []).map((t) => t.name);
      seenToolLists.push(toolNames);

      if (callCount === 1) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "call_mixed",
              toolName: "nb__manage_tools",
              input: JSON.stringify({ add: ["app__public", "internal__secret"] }),
            },
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }

      if (callCount === 2) {
        expect(toolNames).toContain("app__public");
        expect(toolNames).not.toContain("internal__secret");
        return {
          content: [{ type: "text", text: "Done!" }],
          inputTokens: 10,
          outputTokens: 5,
        };
      }
    });

    const toolSchemas: ToolSchema[] = [
      {
        name: "nb__manage_tools",
        description: "Patch tool list",
        inputSchema: MANAGE_TOOLS_INPUT,
      },
      {
        name: "app__public",
        description: "Public tool",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "internal__secret",
        description: "Internal secret tool",
        inputSchema: { type: "object", properties: {} },
        meta: { ui: { visibility: ["app"] } },
      },
    ];

    const events: EngineEvent[] = [];
    let activeControls: ToolPromotionControls | null = null;
    const engine = new AgentEngine(
      model,
      new StaticToolRouter(toolSchemas, async (call) => {
        if (call.name === "nb__manage_tools") {
          expect(activeControls).not.toBeNull();
          const add = (call.input.add as string[] | undefined) ?? [];
          const promoted: ToolPromotionResult[] = [];
          for (const n of add) promoted.push(await activeControls!.addTool(n));
          return {
            content: textContent("ok"),
            structuredContent: { promoted, released: [] },
            isError: false,
          };
        }
        return { content: textContent(""), isError: false };
      }),
      { emit: (event) => events.push(event) },
    );

    const result = await engine.run(
      {
        ...defaultConfig,
        toolPromotion: {
          isToolEligible: () => true,
          registerControls: (controls) => {
            activeControls = controls;
            return () => {
              activeControls = null;
            };
          },
        },
      },
      "",
      [{ role: "user", content: [{ type: "text", text: "Mixed batch" }] }],
      [toolSchemas[0]!],
    );

    const manageCall = result.toolCalls.find((c) => c.name === "nb__manage_tools");
    expect(manageCall).toBeDefined();
    // Per-item failure does not fail the whole call; structuredContent reports it.
    expect(manageCall?.ok).toBe(true);
    // Only the public tool was promoted; the app-only one was rejected per-item.
    expect(events.filter((e) => e.type === "tool.promoted")).toHaveLength(1);
  });

  it("refuses a model call that names an app-only tool, without running it", async () => {
    let callCount = 0;
    const model = createMockModel(() => {
      callCount++;
      if (callCount === 1) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "call_hidden",
              toolName: "internal__secret",
              input: JSON.stringify({}),
            },
            {
              type: "tool-call",
              toolCallId: "call_public",
              toolName: "app__public",
              input: JSON.stringify({}),
            },
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }
      return { content: [{ type: "text", text: "Done" }], inputTokens: 10, outputTokens: 5 };
    });

    const toolSchemas: ToolSchema[] = [
      {
        name: "app__public",
        description: "Public tool",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "internal__secret",
        description: "Internal secret tool",
        inputSchema: { type: "object", properties: {} },
        meta: { ui: { visibility: ["app"] } },
      },
    ];

    const executed: string[] = [];
    const engine = new AgentEngine(
      model,
      new StaticToolRouter(toolSchemas, (call) => {
        executed.push(call.name);
        return { content: textContent("ran"), isError: false };
      }),
      { emit: () => {} },
    );

    const result = await engine.run(
      defaultConfig,
      "",
      [{ role: "user", content: [{ type: "text", text: "Call both" }] }],
      [toolSchemas[0]!],
    );

    expect(executed).toEqual(["app__public"]);
    const hidden = result.toolCalls.find((c) => c.name === "internal__secret");
    expect(hidden?.ok).toBe(false);
    expect(result.toolCalls.find((c) => c.name === "app__public")?.ok).toBe(true);
  });

  it("nb__manage_tools add rejects role/feature-ineligible tools per-item", async () => {
    let callCount = 0;
    const seenToolLists: string[][] = [];
    const model = createMockModel((options) => {
      callCount++;
      const toolNames = (options.tools ?? []).map((t) => t.name);
      seenToolLists.push(toolNames);

      if (callCount === 1) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "call_admin",
              toolName: "nb__manage_tools",
              input: JSON.stringify({ add: ["nb__manage_users"] }),
            },
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }

      if (callCount === 2) {
        expect(toolNames).not.toContain("nb__manage_users");
        return {
          content: [{ type: "text", text: "Done!" }],
          inputTokens: 10,
          outputTokens: 5,
        };
      }
    });

    const toolSchemas: ToolSchema[] = [
      {
        name: "nb__manage_tools",
        description: "Patch tool list",
        inputSchema: MANAGE_TOOLS_INPUT,
      },
      {
        name: "nb__manage_users",
        description: "Manage users",
        inputSchema: { type: "object", properties: {} },
      },
    ];

    const events: EngineEvent[] = [];
    let activeControls: ToolPromotionControls | null = null;
    const engine = new AgentEngine(
      model,
      new StaticToolRouter(toolSchemas, async (call) => {
        if (call.name === "nb__manage_tools") {
          expect(activeControls).not.toBeNull();
          const add = (call.input.add as string[] | undefined) ?? [];
          const promoted: ToolPromotionResult[] = [];
          for (const n of add) promoted.push(await activeControls!.addTool(n));
          return {
            content: textContent("ok"),
            structuredContent: { promoted, released: [] },
            isError: false,
          };
        }
        return { content: textContent(""), isError: false };
      }),
      { emit: (event) => events.push(event) },
    );

    const result = await engine.run(
      {
        ...defaultConfig,
        toolPromotion: {
          isToolEligible: (tool) => tool.name !== "nb__manage_users",
          registerControls: (controls) => {
            activeControls = controls;
            return () => {
              activeControls = null;
            };
          },
        },
      },
      "",
      [{ role: "user", content: [{ type: "text", text: "Try to promote admin tool" }] }],
      [toolSchemas[0]!],
    );

    expect(result.toolCalls.find((c) => c.name === "nb__manage_tools")).toBeDefined();
    expect(seenToolLists[1]).not.toContain("nb__manage_users");
    expect(events.some((e) => e.type === "tool.promoted")).toBe(false);
  });

  it("nb__manage_tools remove refuses system tools per-item", async () => {
    let callCount = 0;
    const seenToolLists: string[][] = [];
    const model = createMockModel((options) => {
      callCount++;
      const toolNames = (options.tools ?? []).map((t) => t.name);
      seenToolLists.push(toolNames);

      if (callCount === 1) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "call_drop_search",
              toolName: "nb__manage_tools",
              input: JSON.stringify({ remove: ["nb__search"] }),
            },
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }

      if (callCount === 2) {
        expect(toolNames).toContain("nb__search");
        return {
          content: [{ type: "text", text: "Done!" }],
          inputTokens: 10,
          outputTokens: 5,
        };
      }
    });

    const toolSchemas: ToolSchema[] = [
      {
        name: "nb__search",
        description: "Search tools",
        inputSchema: SEARCH_INPUT,
      },
      {
        name: "nb__manage_tools",
        description: "Patch tool list",
        inputSchema: MANAGE_TOOLS_INPUT,
      },
    ];

    const events: EngineEvent[] = [];
    let activeControls: ToolPromotionControls | null = null;
    const engine = new AgentEngine(
      model,
      new StaticToolRouter(toolSchemas, (call) => {
        if (call.name === "nb__manage_tools") {
          expect(activeControls).not.toBeNull();
          const remove = (call.input.remove as string[] | undefined) ?? [];
          const released = remove.map((n) => activeControls!.removeTool(n));
          return {
            content: textContent("ok"),
            structuredContent: { promoted: [], released },
            isError: false,
          };
        }
        return { content: textContent(""), isError: false };
      }),
      { emit: (event) => events.push(event) },
    );

    const result = await engine.run(
      {
        ...defaultConfig,
        toolPromotion: {
          isToolEligible: () => true,
          registerControls: (controls) => {
            activeControls = controls;
            return () => {
              activeControls = null;
            };
          },
        },
      },
      "",
      [{ role: "user", content: [{ type: "text", text: "Try to drop search" }] }],
      toolSchemas,
    );

    expect(result.toolCalls.find((c) => c.name === "nb__manage_tools")).toBeDefined();
    expect(seenToolLists[1]).toContain("nb__search");
    expect(events.some((e) => e.type === "tool.released")).toBe(false);
  });

  // ── Promotion cap ─────────────────────────────────────────────────

  /**
   * Run a scripted session: call N makes call N's `nb__manage_tools` request
   * (removes before adds, as the real tool does), and the run ends after the
   * last. Returns each call's tool list, every promotion result, and the
   * release events.
   */
  async function runPromotions(opts: {
    initial: string[];
    promotable: string[];
    maxPromotedTools?: number;
    calls: Array<{ add?: string[]; remove?: string[] }>;
  }) {
    const schema = (name: string): ToolSchema =>
      name === "nb__manage_tools"
        ? { name, description: "Patch tool list", inputSchema: MANAGE_TOOLS_INPUT }
        : { name, description: name, inputSchema: { type: "object", properties: {} } };
    const toolSchemas = [...opts.initial, ...opts.promotable].map(schema);
    let activeControls: ToolPromotionControls | null = null;
    const events: EngineEvent[] = [];
    const seenToolLists: string[][] = [];
    const results: ToolPromotionResult[] = [];
    let callCount = 0;

    const model = createMockModel((options) => {
      seenToolLists.push((options.tools ?? []).map((t) => t.name));
      const request = opts.calls[callCount];
      callCount++;
      if (!request) {
        return { content: [{ type: "text", text: "Done!" }], inputTokens: 10, outputTokens: 5 };
      }
      return {
        content: [
          {
            type: "tool-call",
            toolCallId: `manage_${callCount}`,
            toolName: "nb__manage_tools",
            input: JSON.stringify(request),
          },
        ],
        inputTokens: 10,
        outputTokens: 5,
      };
    });

    const engine = new AgentEngine(
      model,
      new StaticToolRouter(toolSchemas, async (call) => {
        if (call.name === "nb__manage_tools") {
          for (const n of (call.input.remove as string[] | undefined) ?? []) {
            results.push(activeControls!.removeTool(n));
          }
          for (const n of (call.input.add as string[] | undefined) ?? []) {
            results.push(await activeControls!.addTool(n));
          }
          return { content: textContent("ok"), isError: false };
        }
        return { content: textContent(""), isError: false };
      }),
      { emit: (event) => events.push(event) },
    );

    await engine.run(
      {
        ...defaultConfig,
        ...(opts.maxPromotedTools !== undefined ? { maxPromotedTools: opts.maxPromotedTools } : {}),
        toolPromotion: {
          isToolEligible: () => true,
          registerControls: (controls) => {
            activeControls = controls;
            return () => {
              activeControls = null;
            };
          },
        },
      },
      "",
      [{ role: "user", content: [{ type: "text", text: "Promote" }] }],
      opts.initial.map(schema),
    );

    const released = events
      .filter((e) => e.type === "tool.released")
      .map((e) => (e.data as { toolName: string }).toolName);
    return { seenToolLists, results, released };
  }

  it("test_promotion_cap_ignores_initial_tools_so_every_promotion_in_a_call_sticks", async () => {
    // A Tier-2 run starts with more tools than the default cap. Every tool one
    // call promotes must reach the next call's tool list.
    const initialAppTools = Array.from({ length: MAX_PROMOTED_TOOLS + 5 }, (_, i) => `init__t${i}`);
    const { seenToolLists, results, released } = await runPromotions({
      initial: ["nb__manage_tools", ...initialAppTools],
      promotable: ["promoted__x", "promoted__y", "promoted__z"],
      calls: [{ add: ["promoted__x", "promoted__y", "promoted__z"] }],
    });

    expect(results.map((r) => [r.toolName, r.ok, r.changed])).toEqual([
      ["promoted__x", true, true],
      ["promoted__y", true, true],
      ["promoted__z", true, true],
    ]);
    for (const name of ["promoted__x", "promoted__y", "promoted__z", ...initialAppTools]) {
      expect(seenToolLists[1]).toContain(name);
    }
    expect(released).toEqual([]);
  });

  it("test_promotion_past_the_cap_is_refused_with_cap_reached", async () => {
    const { seenToolLists, results, released } = await runPromotions({
      initial: ["nb__manage_tools"],
      promotable: ["app__a", "app__b", "app__c"],
      maxPromotedTools: 2,
      calls: [{ add: ["app__a", "app__b", "app__c"] }],
    });

    expect(results.map((r) => [r.toolName, r.ok])).toEqual([
      ["app__a", true],
      ["app__b", true],
      ["app__c", false],
    ]);
    expect(results[2]!.reason).toBe("cap_reached");
    expect(results[2]!.message).toContain("remove");
    expect(seenToolLists[1]).toContain("app__a");
    expect(seenToolLists[1]).toContain("app__b");
    expect(seenToolLists[1]).not.toContain("app__c");
    expect(released).toEqual([]);
  });

  it("test_promotion_cap_releasing_a_tool_frees_its_slot_in_the_same_call", async () => {
    const { seenToolLists, results } = await runPromotions({
      initial: ["nb__manage_tools"],
      promotable: ["app__a", "app__b", "app__c"],
      maxPromotedTools: 2,
      calls: [{ add: ["app__a", "app__b"] }, { remove: ["app__a"], add: ["app__c"] }],
    });

    expect(results.every((r) => r.ok)).toBe(true);
    expect(seenToolLists[2]).toContain("app__b");
    expect(seenToolLists[2]).toContain("app__c");
    expect(seenToolLists[2]).not.toContain("app__a");
  });

  it("test_promotion_cap_repromoting_an_active_tool_takes_no_slot", async () => {
    const { results } = await runPromotions({
      initial: ["nb__manage_tools"],
      promotable: ["app__a", "app__b"],
      maxPromotedTools: 2,
      calls: [{ add: ["app__a"] }, { add: ["app__a", "app__b"] }],
    });

    expect(results.map((r) => [r.toolName, r.ok, r.changed])).toEqual([
      ["app__a", true, true],
      ["app__a", true, false],
      ["app__b", true, true],
    ]);
  });

  // ── Nested-engine isolation ──────────────────────────────────────

  it("nested engine.run inside a parent run isolates promotion controls per engine", async () => {
    // Regression: an inner run calling nb__manage_tools must mutate ITS OWN
    // directTools, not the outer run's. Without per-engine save/restore in
    // registerControls, AsyncLocalStorage propagates the parent's
    // reqCtx.toolPromotion into the child's frame and the child's
    // promotions silently mutate the parent.

    // Shared factory: same shape as Runtime.buildToolPromotionFactory.
    // Save/restore is the load-bearing part — without it, child's
    // unregister would leave reqCtx.toolPromotion === child controls
    // (or undefined) instead of the parent's.
    const toolPromotionFactory: NonNullable<EngineConfig["toolPromotion"]> = {
      isToolEligible: () => true,
      registerControls: (controls) => {
        const ctx = getRequestContext();
        if (!ctx) return () => {};
        const prev = ctx.toolPromotion;
        ctx.toolPromotion = controls;
        return () => {
          if (prev === undefined) {
            delete ctx.toolPromotion;
          } else {
            ctx.toolPromotion = prev;
          }
        };
      },
    };

    // Outer toolset: nb__manage_tools (promotable) + a tool that, when
    // called, spawns an inner engine.run().
    const outerSchemas: ToolSchema[] = [
      {
        name: "nb__manage_tools",
        description: "Patch tool list",
        inputSchema: MANAGE_TOOLS_INPUT,
      },
      {
        name: "spawn_child",
        description: "Run a child engine",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "outer__only",
        description: "Outer tool",
        inputSchema: { type: "object", properties: {} },
      },
    ];

    // Inner toolset: distinct from outer's. The inner agent will try to
    // promote `inner__discovered`, which exists in the inner router but
    // NOT in the outer's directTools. If isolation is broken, the outer's
    // directTools would gain inner__discovered.
    const innerSchemas: ToolSchema[] = [
      {
        name: "nb__manage_tools",
        description: "Patch tool list",
        inputSchema: MANAGE_TOOLS_INPUT,
      },
      {
        name: "inner__discovered",
        description: "Inner-only tool",
        inputSchema: { type: "object", properties: {} },
      },
    ];

    const outerToolListsSeen: string[][] = [];
    const innerToolListsSeen: string[][] = [];

    // Inner model: iter 1 promotes inner__discovered; iter 2 verifies it's
    // visible and emits Done.
    let innerCallCount = 0;
    const innerModel = createMockModel((options) => {
      innerToolListsSeen.push((options.tools ?? []).map((t) => t.name));
      innerCallCount++;
      if (innerCallCount === 1) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "inner_promote",
              toolName: "nb__manage_tools",
              input: JSON.stringify({ add: ["inner__discovered"] }),
            },
          ],
          inputTokens: 5,
          outputTokens: 5,
        };
      }
      return { content: [{ type: "text", text: "inner done" }], inputTokens: 5, outputTokens: 5 };
    });

    // Outer model: iter 1 calls spawn_child; iter 2 emits Done.
    let outerCallCount = 0;
    const outerModel = createMockModel((options) => {
      outerToolListsSeen.push((options.tools ?? []).map((t) => t.name));
      outerCallCount++;
      if (outerCallCount === 1) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "spawn",
              toolName: "spawn_child",
              input: JSON.stringify({}),
            },
          ],
          inputTokens: 5,
          outputTokens: 5,
        };
      }
      return { content: [{ type: "text", text: "outer done" }], inputTokens: 5, outputTokens: 5 };
    });

    // Build the inner engine inside the spawn_child handler. The inner
    // engine uses the SAME factory. The save/restore in the factory
    // pops the parent's controls back into reqCtx when inner's run
    // finishes, so the outer can continue normally.
    let activeOuterControls: ToolPromotionControls | null = null;
    let activeInnerControls: ToolPromotionControls | null = null;
    const events: EngineEvent[] = [];

    const innerRouter = new StaticToolRouter(innerSchemas, async (call) => {
      if (call.name === "nb__manage_tools") {
        const add = (call.input.add as string[] | undefined) ?? [];
        // Inner's manage_tools handler reaches the controls in reqCtx.
        // After the fix, reqCtx.toolPromotion is the inner's controls
        // (because the inner engine.run installed them). The inner's
        // controls mutate the inner engine's directTools.
        const controls = getRequestContext()?.toolPromotion;
        if (!controls) {
          return { content: textContent("no controls"), isError: true };
        }
        const promoted: ToolPromotionResult[] = [];
        for (const n of add) promoted.push(await controls.addTool(n));
        return {
          content: textContent("ok"),
          structuredContent: { promoted, released: [] },
          isError: false,
        };
      }
      return { content: textContent(""), isError: false };
    });

    const outerRouter = new StaticToolRouter(outerSchemas, async (call) => {
      if (call.name === "nb__manage_tools") {
        // Same handler as inner, but in the OUTER call context. reqCtx.toolPromotion
        // here is the outer's controls.
        const add = (call.input.add as string[] | undefined) ?? [];
        const controls = getRequestContext()?.toolPromotion;
        if (!controls) return { content: textContent("no controls"), isError: true };
        const promoted: ToolPromotionResult[] = [];
        for (const n of add) promoted.push(await controls.addTool(n));
        return {
          content: textContent("ok"),
          structuredContent: { promoted, released: [] },
          isError: false,
        };
      }
      if (call.name === "spawn_child") {
        // Spawn a fresh engine.run INSIDE the parent's request context.
        // Without the per-engine toolPromotion factory, the child's
        // manage_tools would leak into the outer run.
        const innerEngine = new AgentEngine(innerModel, innerRouter, {
          emit: (event) => events.push(event),
        });
        await innerEngine.run(
          {
            ...defaultConfig,
            toolPromotion: {
              ...toolPromotionFactory,
              registerControls: (controls) => {
                activeInnerControls = controls;
                const release = toolPromotionFactory.registerControls(controls);
                return () => {
                  activeInnerControls = null;
                  release();
                };
              },
            },
          },
          "",
          [{ role: "user", content: [{ type: "text", text: "child task" }] }],
          [innerSchemas[0]!],
        );
        return { content: textContent("child done"), isError: false };
      }
      return { content: textContent(""), isError: false };
    });

    const outerEngine = new AgentEngine(outerModel, outerRouter, {
      emit: (event) => events.push(event),
    });

    // Wrap the whole flow in a request context so reqCtx exists for the
    // factory to install controls into.
    const reqCtx: RequestContext = {
      identity: null,
    };
    await runWithRequestContext(reqCtx, async () => {
      await outerEngine.run(
        {
          ...defaultConfig,
          toolPromotion: {
            ...toolPromotionFactory,
            registerControls: (controls) => {
              activeOuterControls = controls;
              const release = toolPromotionFactory.registerControls(controls);
              return () => {
                activeOuterControls = null;
                release();
              };
            },
          },
        },
        "",
        [{ role: "user", content: [{ type: "text", text: "spawn something" }] }],
        [outerSchemas[0]!, outerSchemas[1]!, outerSchemas[2]!],
      );
    });

    // Outer's tool list across iterations should NEVER include
    // inner__discovered. If isolation is broken, the inner's promotion
    // would have mutated the outer's directTools and inner__discovered
    // would appear in outerToolListsSeen[1] or beyond.
    for (const [i, toolList] of outerToolListsSeen.entries()) {
      expect(toolList, `outer iteration ${i} tool list`).not.toContain("inner__discovered");
    }

    // Inner's iter 2 tool list MUST include inner__discovered — proves
    // the inner's manage_tools call actually reached the inner's own
    // directTools, not the outer's.
    expect(innerToolListsSeen[1]).toContain("inner__discovered");

    // After everything finishes, reqCtx.toolPromotion is restored to
    // its pre-run state (undefined here since this test created the
    // reqCtx fresh).
    expect(reqCtx.toolPromotion).toBeUndefined();

    // Sentinel: silence unused-var warnings; references are part of the
    // test's documentation of which controls are which.
    void activeOuterControls;
    void activeInnerControls;
  });

  it("includes resourceUri in tool events when the tool carries UI metadata in _meta", async () => {
    let callCount = 0;
    const model = createMockModel(() => {
      callCount++;
      if (callCount === 1) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "call_ui",
              toolName: "app__render",
              input: JSON.stringify({}),
            },
          ],
          inputTokens: 50,
          outputTokens: 20,
        };
      }
      return {
        content: [{ type: "text", text: "Done" }],
        inputTokens: 80,
        outputTokens: 10,
      };
    });

    const toolSchemas: ToolSchema[] = [
      {
        name: "app__render",
        description: "Render with UI",
        inputSchema: {},
        meta: { ui: { resourceUri: "ui://app/viewer" } },
      },
    ];

    const events: EngineEvent[] = [];
    const sink: EventSink = { emit: (e) => events.push(e) };

    const engine = new AgentEngine(
      model,
      new StaticToolRouter(toolSchemas, () => ({
        content: textContent("rendered"),
        isError: false,
      })),
      sink,
    );

    await engine.run(
      defaultConfig,
      "",
      [{ role: "user", content: [{ type: "text", text: "render" }] }],
      toolSchemas,
    );

    const toolStart = events.find((e) => e.type === "tool.start");
    expect(toolStart).toBeDefined();
    expect(toolStart!.data.resourceUri).toBe("ui://app/viewer");

    const toolDone = events.find((e) => e.type === "tool.done");
    expect(toolDone).toBeDefined();
    expect(toolDone!.data.resourceUri).toBe("ui://app/viewer");
    expect(toolDone!.data.result).toEqual({ content: textContent("rendered"), isError: false });
  });

  it("surfaces resource_link blocks on tool.done and in the result record", async () => {
    let callCount = 0;
    const model = createMockModel(() => {
      callCount++;
      if (callCount === 1) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "call_export",
              toolName: "collateral__export_pdf",
              input: JSON.stringify({}),
            },
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }
      return {
        content: [{ type: "text", text: "Done." }],
        inputTokens: 20,
        outputTokens: 5,
      };
    });

    const toolSchemas: ToolSchema[] = [
      { name: "collateral__export_pdf", description: "Export PDF", inputSchema: {} },
    ];

    const tools = {
      schemas: toolSchemas,
      handler: (): ToolResult => ({
        content: [
          { type: "text", text: "Exported 10-page PDF (1.1MB)." },
          {
            type: "resource_link",
            uri: "collateral://exports/exp_abc123.pdf",
            name: "Document export",
            mimeType: "application/pdf",
          },
        ] as ToolResult["content"],
        isError: false,
      }),
    };

    const events: EngineEvent[] = [];
    const sink: EventSink = { emit: (e) => events.push(e) };

    const engine = new AgentEngine(model, new StaticToolRouter(tools.schemas, tools.handler), sink);

    const result = await engine.run(
      defaultConfig,
      "",
      [{ role: "user", content: [{ type: "text", text: "Export" }] }],
      tools.schemas,
    );

    const toolDone = events.find((e) => e.type === "tool.done");
    expect(toolDone).toBeDefined();
    expect(toolDone!.data.resourceLinks).toEqual([
      {
        uri: "collateral://exports/exp_abc123.pdf",
        name: "Document export",
        mimeType: "application/pdf",
      },
    ]);
    // resourceUri is separate (no UI annotation) — stays undefined.
    expect(toolDone!.data.resourceUri).toBeUndefined();

    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]!.resourceLinks).toEqual([
      {
        uri: "collateral://exports/exp_abc123.pdf",
        name: "Document export",
        mimeType: "application/pdf",
      },
    ]);
  });

  it("omits resourceLinks from tool.done when the tool returns none", async () => {
    let callCount = 0;
    const model = createMockModel(() => {
      callCount++;
      if (callCount === 1) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "call_plain",
              toolName: "test__plain",
              input: JSON.stringify({}),
            },
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }
      return { content: [{ type: "text", text: "ok" }], inputTokens: 5, outputTokens: 5 };
    });

    const toolSchemas: ToolSchema[] = [
      { name: "test__plain", description: "No link", inputSchema: {} },
    ];

    const events: EngineEvent[] = [];
    const sink: EventSink = { emit: (e) => events.push(e) };

    const engine = new AgentEngine(
      model,
      new StaticToolRouter(toolSchemas, () => ({ content: textContent("plain"), isError: false })),
      sink,
    );

    await engine.run(
      defaultConfig,
      "",
      [{ role: "user", content: [{ type: "text", text: "go" }] }],
      toolSchemas,
    );

    const toolDone = events.find((e) => e.type === "tool.done");
    expect(toolDone).toBeDefined();
    expect(toolDone!.data.resourceLinks).toBeUndefined();
  });

  it("stops at max_iterations", async () => {
    const model = createMockModel(() => ({
      content: [
        {
          type: "tool-call",
          toolCallId: `call_${Date.now()}`,
          toolName: "test__noop",
          input: JSON.stringify({}),
        },
      ],
      inputTokens: 10,
      outputTokens: 5,
    }));

    const tools = {
      schemas: [{ name: "test__noop", description: "No-op", inputSchema: {} }],
      handler: (): ToolResult => ({ content: textContent("ok"), isError: false }),
    };

    const engine = makeEngine(model, tools);
    const result = await engine.run(
      { ...defaultConfig, maxIterations: 3 },
      "",
      [{ role: "user", content: [{ type: "text", text: "Go" }] }],
      tools.schemas,
    );

    expect(result.stopReason).toBe("max_iterations");
    expect(result.iterations).toBe(3);
  });

  describe("finishReason propagation", () => {
    it("derives stopReason='complete' from finish=stop", async () => {
      const model = createEchoModel({
        responses: [{ text: "hi", finishReason: "stop" }],
      });
      const result = await makeEngine(model).run(
        defaultConfig,
        "",
        [{ role: "user", content: [{ type: "text", text: "x" }] }],
        [],
      );

      expect(result.stopReason).toBe("complete");
      expect(result.finishReason).toBe("stop");
    });

    it("derives stopReason='length' from finish=length", async () => {
      const model = createEchoModel({
        responses: [{ text: "x", finishReason: "length" }],
      });
      const result = await makeEngine(model).run(
        defaultConfig,
        "",
        [{ role: "user", content: [{ type: "text", text: "build" }] }],
        [],
      );

      expect(result.stopReason).toBe("length");
      expect(result.finishReason).toBe("length");
    });

    it("derives stopReason='content_filter' when the model is filtered", async () => {
      const model = createEchoModel({
        responses: [{ text: "", finishReason: "content-filter" }],
      });
      const result = await makeEngine(model).run(
        defaultConfig,
        "",
        [{ role: "user", content: [{ type: "text", text: "x" }] }],
        [],
      );

      expect(result.stopReason).toBe("content_filter");
      expect(result.finishReason).toBe("content-filter");
    });

    it("derives stopReason='error' when the model finish reason is error", async () => {
      const model = createEchoModel({
        responses: [{ text: "", finishReason: "error" }],
      });
      const result = await makeEngine(model).run(
        defaultConfig,
        "",
        [{ role: "user", content: [{ type: "text", text: "x" }] }],
        [],
      );

      expect(result.stopReason).toBe("error");
      expect(result.finishReason).toBe("error");
    });

    it("derives stopReason='other' when finish=tool-calls but content has no parsable calls", async () => {
      // Edge case: provider declares it stopped to call tools, but the
      // stream produced no tool-call parts. The loop exits (toolCalls is
      // empty) and the run reports "other" rather than fake "complete".
      const model = createEchoModel({
        responses: [{ text: "", finishReason: "tool-calls" }],
      });
      const result = await makeEngine(model).run(
        defaultConfig,
        "",
        [{ role: "user", content: [{ type: "text", text: "x" }] }],
        [],
      );

      expect(result.stopReason).toBe("other");
      expect(result.finishReason).toBe("tool-calls");
    });

    it("max_iterations beats finishReason in the stop reason", async () => {
      const model = createMockModel(() => ({
        content: [
          {
            type: "tool-call",
            toolCallId: `call_${Date.now()}`,
            toolName: "test__noop",
            input: JSON.stringify({}),
          },
        ],
        inputTokens: 10,
        outputTokens: 5,
      }));
      const tools = {
        schemas: [{ name: "test__noop", description: "No-op", inputSchema: {} }],
        handler: (): ToolResult => ({ content: textContent("ok"), isError: false }),
      };

      const result = await makeEngine(model, tools).run(
        { ...defaultConfig, maxIterations: 2 },
        "",
        [{ role: "user", content: [{ type: "text", text: "loop" }] }],
        tools.schemas,
      );

      expect(result.stopReason).toBe("max_iterations");
    });

    it("threads ResolvedThinking into providerOptions.anthropic.thinking on the call", async () => {
      // Captures the call options the engine sends to the model. Asserts
      // the platform's provider-neutral thinking config is translated to
      // the Anthropic-specific shape without leaking through other layers.
      // Sonnet 4.6 supports the `enabled` shape directly — the engine
      // passes the budget through verbatim.
      const capturedOptions: LanguageModelV4CallOptions[] = [];
      const recordingModel: LanguageModelV4 = {
        ...createEchoModel({ responses: [{ text: "ok" }] }),
      };
      const orig = recordingModel.doStream.bind(recordingModel);
      recordingModel.doStream = async (callOptions) => {
        capturedOptions.push(callOptions);
        return orig(callOptions);
      };

      await new AgentEngine(
        recordingModel,
        new StaticToolRouter([], () => ({ content: textContent(""), isError: false })),
        new NoopEventSink(),
      ).run(
        {
          ...defaultConfig,
          model: "anthropic:claude-sonnet-4-6",
          thinking: { mode: "enabled", budgetTokens: 4096, effort: "high", source: "operator" },
        },
        "",
        [{ role: "user", content: [{ type: "text", text: "x" }] }],
        [],
      );

      expect(capturedOptions).toHaveLength(1);
      const po = capturedOptions[0]!.providerOptions as
        | { anthropic?: { thinking?: { type: string; budgetTokens?: number } } }
        | undefined;
      expect(po?.anthropic?.thinking).toEqual({ type: "enabled", budgetTokens: 4096 });
    });

    // One resolved value, four provider dialects. `maxOutputTokens` is 16384,
    // so the token-metered providers get `(16384 - 4096) * share`.
    describe("provider dialects", () => {
      async function providerOptionsFor(
        model: string,
        thinking: EngineConfig["thinking"],
        maxOutputTokens?: number,
      ): Promise<Record<string, Record<string, unknown>>> {
        const captured: LanguageModelV4CallOptions[] = [];
        const m: LanguageModelV4 = { ...createEchoModel({ responses: [{ text: "ok" }] }) };
        const orig = m.doStream.bind(m);
        m.doStream = async (o) => {
          captured.push(o);
          return orig(o);
        };
        await new AgentEngine(
          m,
          new StaticToolRouter([], () => ({ content: textContent(""), isError: false })),
          new NoopEventSink(),
        ).run(
          { ...defaultConfig, model, thinking, ...(maxOutputTokens ? { maxOutputTokens } : {}) },
          "",
          [{ role: "user", content: [{ type: "text", text: "x" }] }],
          [],
        );
        return (captured[0]!.providerOptions ?? {}) as Record<string, Record<string, unknown>>;
      }

      it("sends an effort tier verbatim to effort-shaped Anthropic models", async () => {
        // The tier the operator chose reaches the wire unchanged. Nothing is
        // derived from the output ceiling, so `xhigh` is reachable — under the
        // old budget→effort bands no budget ever produced it.
        const po = await providerOptionsFor("anthropic:claude-opus-5", {
          mode: "effort",
          effort: "xhigh",
          source: "operator",
        });
        expect(po.anthropic?.thinking).toEqual({ type: "adaptive", display: "summarized" });
        expect(po.anthropic?.effort).toBe("xhigh");
      });

      it("sends Haiku 5.5 adaptive thinking with an effort tier, never a budget", async () => {
        // Haiku 5.5 rejects `thinking.type=enabled` with a 400, so even the
        // budget-shaped `enabled` mode reaches it as adaptive + effort.
        const effort = await providerOptionsFor("anthropic:claude-haiku-5-5", {
          mode: "effort",
          effort: "low",
          source: "operator",
        });
        expect(effort.anthropic?.thinking).toEqual({ type: "adaptive", display: "summarized" });
        expect(effort.anthropic?.effort).toBe("low");

        const enabled = await providerOptionsFor("anthropic:claude-haiku-5-5", {
          mode: "enabled",
          budgetTokens: 4096,
          effort: "medium",
          source: "operator",
        });
        expect(enabled.anthropic?.thinking).toEqual({ type: "adaptive", display: "summarized" });
        expect(enabled.anthropic?.effort).toBe("medium");
      });

      it("sizes a budget from the tier for budget-shaped Anthropic models", async () => {
        // Sonnet 4.6 takes `enabled` + a token budget. The tier is converted
        // here, not upstream, so the resolver stays provider-neutral.
        const po = await providerOptionsFor("anthropic:claude-sonnet-4-6", {
          mode: "effort",
          effort: "high",
          source: "operator",
        });
        expect(po.anthropic?.thinking).toEqual({
          type: "enabled",
          budgetTokens: Math.floor((16384 - 4096) * 0.6),
        });
      });

      it("maps effort to reasoningEffort for OpenAI", async () => {
        const po = await providerOptionsFor("openai:gpt-5.1", {
          mode: "effort",
          effort: "high",
          source: "operator",
        });
        expect(po.openai?.reasoningEffort).toBe("high");
      });

      it("does not send an effort tier the OpenAI model rejects", async () => {
        // Restriction is per-model on OpenAI too, and the adapter forwards the
        // string without checking. gpt-5-pro takes only `high` — and rejects
        // `medium`, which is the platform fallback, so a slot pointed at it
        // would 400 on every call with nothing configured.
        expect(
          await providerOptionsFor("openai:gpt-5-pro", {
            mode: "effort",
            effort: DEFAULT_THINKING_EFFORT,
            source: "platform",
          }),
        ).toEqual({});

        // A named tier steps DOWN to the nearest one offered, never up —
        // same rule as Gemini 3. gpt-5.2-pro takes {medium, high}, so an
        // operator asking for `low` gets nothing rather than being quietly
        // moved to `medium`: declining to steer beats making it think harder
        // than it was asked to.
        expect(
          await providerOptionsFor("openai:gpt-5.2-pro", {
            mode: "effort",
            effort: "low",
            source: "operator",
          }),
        ).toEqual({});

        // Where something at or below the request exists, it is used.
        const stepped = await providerOptionsFor("openai:gpt-5.2-pro", {
          mode: "effort",
          effort: "high",
          source: "operator",
        });
        expect(stepped.openai?.reasoningEffort).toBe("high");

        // An unrestricted model is untouched — 20 of 25 take the full ladder.
        const plain = await providerOptionsFor("openai:gpt-5", {
          mode: "effort",
          effort: "low",
          source: "platform",
        });
        expect(plain.openai?.reasoningEffort).toBe("low");
      });

      it("clamps the top two tiers to high for OpenAI", async () => {
        // The adapter accepts `xhigh` but documents it as GPT-5.1-Codex-Max
        // only, erroring elsewhere, and does no per-model gating. `high` is
        // accepted by every OpenAI reasoning model.
        for (const effort of ["xhigh", "max"] as const) {
          const po = await providerOptionsFor("openai:gpt-5.1", {
            mode: "effort",
            effort,
            source: "operator",
          });
          expect(po.openai?.reasoningEffort).toBe("high");
        }
      });

      it("routes GreenPT through the greenpt options key, NOT openai", async () => {
        // `createOpenAICompatible` reads `providerOptions.<name>`; an `openai`
        // key would reach the wire as nothing.
        const po = await providerOptionsFor("greenpt:kimi-k3", {
          mode: "effort",
          effort: "medium",
          source: "platform",
        });
        expect(po.greenpt?.reasoningEffort).toBe("medium");
        expect(po.openai).toBeUndefined();
      });

      it("clamps GreenPT's top tiers to high, since every model rejects max", async () => {
        for (const effort of ["xhigh", "max"] as const) {
          const po = await providerOptionsFor("greenpt:kimi-k3", {
            mode: "effort",
            effort,
            source: "operator",
          });
          expect(po.greenpt?.reasoningEffort).toBe("high");
        }
      });

      it("sends GreenPT `none` for off only where the model accepts it", async () => {
        const glm = await providerOptionsFor("greenpt:glm-5.2", { mode: "off" });
        expect(glm.greenpt?.reasoningEffort).toBe("none");
        // gpt-oss-120b takes low | medium | high and rejects `none`.
        const oss = await providerOptionsFor("greenpt:gpt-oss-120b", { mode: "off" });
        expect(oss.greenpt).toBeUndefined();
      });

      it("leaves the GreenPT default alone when a model lacks the fallback tier", async () => {
        // mistral-medium-3.5-128b takes only `none` and `high`. A tier nobody
        // chose must not override the model's own default.
        const po = await providerOptionsFor("greenpt:mistral-medium-3.5-128b", {
          mode: "effort",
          effort: "medium",
          source: "platform",
        });
        expect(po.greenpt).toBeUndefined();
      });

      it("routes Nebius through the nebius options key, NOT openai", async () => {
        // `createOpenAICompatible` reads `providerOptions.<name>`, and the
        // registry names this instance `nebius`. Same wire parameter as OpenAI,
        // different options key — an `openai` key here reaches the wire as
        // nothing at all, with no error.
        const po = await providerOptionsFor("nebius:deepseek-ai/DeepSeek-R1", {
          mode: "effort",
          effort: "low",
          source: "operator",
        });
        expect(po.nebius?.reasoningEffort).toBe("low");
        expect(po.openai).toBeUndefined();
      });

      it("clamps Nebius tiers above its ladder to high", async () => {
        const po = await providerOptionsFor("nebius:deepseek-ai/DeepSeek-R1", {
          mode: "effort",
          effort: "max",
          source: "operator",
        });
        expect(po.nebius?.reasoningEffort).toBe("high");
      });

      it("sends nothing to Nebius for thinking:off, which has no suppressor", async () => {
        // Its floor is `low`; there is no value meaning "don't reason", so
        // sending one would buy nothing and cost a tier.
        const po = await providerOptionsFor("nebius:deepseek-ai/DeepSeek-R1", { mode: "off" });
        expect(po.nebius).toBeUndefined();
      });

      it("routes xai through the xai options key, NOT openai", async () => {
        // The mirror image of the Nebius case above, and the reason the two
        // cannot share a builder: @ai-sdk/xai reads `providerOptions.xai`, so an
        // `openai` key here would be dropped with no error and every call would
        // run at the model's own default. A provider-options key follows its
        // adapter, not the wire protocol it speaks.
        const po = await providerOptionsFor("xai:grok-4.5", {
          mode: "effort",
          effort: "low",
          source: "operator",
        });
        expect(po.xai?.reasoningEffort).toBe("low");
        expect(po.openai).toBeUndefined();
      });

      it("clamps xai tiers above its ladder to high", async () => {
        const po = await providerOptionsFor("xai:grok-4.5", {
          mode: "effort",
          effort: "max",
          source: "operator",
        });
        expect(po.xai?.reasoningEffort).toBe("high");
      });

      it("sends nothing to an xai model that reasons but exposes no effort knob", async () => {
        // grok-4.20-0309-reasoning is reasoning-capable (227 reasoning tokens
        // with the parameter omitted) yet rejects `reasoningEffort` at EVERY
        // tier. A permissive default — OpenAI's table shape — would 400 every
        // call to it, which is why xai's table is fail-closed like Google's.
        const po = await providerOptionsFor("xai:grok-4.20-0309-reasoning", {
          mode: "effort",
          effort: "high",
          source: "operator",
        });
        expect(po.xai).toBeUndefined();
      });

      it("honors thinking:off on xai where `none` is measured, unlike the other effort dialects", async () => {
        // `none` genuinely suppresses on grok-4.3 (reasoning_tokens 0 vs 150 at
        // high), so `off` sends it rather than giving up and paying for the
        // model's default reasoning. The other effort dialects have no value
        // meaning "don't"; Google gets there via thinkingBudget: 0 instead.
        const po = await providerOptionsFor("xai:grok-4.3", { mode: "off" });
        expect(po.xai?.reasoningEffort).toBe("none");
      });

      it("sends nothing for thinking:off on an xai model that rejects `none`", async () => {
        // grok-4.5 takes low/medium/high but rejects `none` specifically, so
        // suppression is per-model and cannot be assumed from the provider.
        const po = await providerOptionsFor("xai:grok-4.5", { mode: "off" });
        expect(po.xai).toBeUndefined();
      });

      it("sizes a thinkingBudget from the tier for Gemini 2.5", async () => {
        const po = await providerOptionsFor("google:gemini-2.5-flash", {
          mode: "effort",
          effort: "low",
          source: "operator",
        });
        expect(po.google?.thinkingConfig).toEqual({
          thinkingBudget: Math.floor((16384 - 4096) * 0.15),
        });
      });

      it("sends a thinkingLevel to Gemini 3+, which does not take a budget", async () => {
        const po = await providerOptionsFor("google:gemini-3.6-flash", {
          mode: "effort",
          effort: "high",
          source: "operator",
        });
        expect(po.google?.thinkingConfig).toEqual({ thinkingLevel: "high" });
      });

      it("clamps Gemini 3's level to high, its ladder's top", async () => {
        const po = await providerOptionsFor("google:gemini-3.6-flash", {
          mode: "effort",
          effort: "max",
          source: "operator",
        });
        expect(po.google?.thinkingConfig).toEqual({ thinkingLevel: "high" });
      });

      it("expresses off only where the model actually has an off state", async () => {
        // Anthropic: the adapter never serializes `{type:"disabled"}`, so
        // emitting it was decoration. OpenAI: `reasoningEffort:"none"` is
        // documented as GPT-5.1-only and an error elsewhere. Gemini 2.5 Pro
        // cannot disable thinking at all. In each case saying nothing leaves
        // the model at its own default, which is the honest outcome.
        expect(await providerOptionsFor("anthropic:claude-sonnet-4-6", { mode: "off" })).toEqual(
          {},
        );
        expect(await providerOptionsFor("openai:gpt-5.1", { mode: "off" })).toEqual({});
        expect(await providerOptionsFor("google:gemini-2.5-pro", { mode: "off" })).toEqual({});

        // Where an off state exists, it is used.
        expect(
          (await providerOptionsFor("google:gemini-2.5-flash", { mode: "off" })).google
            ?.thinkingConfig,
        ).toEqual({ thinkingBudget: 0 });
        expect(
          (await providerOptionsFor("google:gemini-3.6-flash", { mode: "off" })).google
            ?.thinkingConfig,
        ).toEqual({ thinkingLevel: "minimal" });
      });

      it("picks a level the specific Gemini 3 model accepts", async () => {
        // gemini-3.1-flash-lite-image supports only minimal and high — and
        // `medium` is the platform default, so an ungated mapping 400s on a
        // stock install.
        expect(
          (
            await providerOptionsFor("google:gemini-3.1-flash-lite-image", {
              mode: "effort",
              effort: "medium",
              source: "operator",
            })
          ).google?.thinkingConfig,
        ).toEqual({ thinkingLevel: "minimal" });
        // A model that does offer medium keeps it.
        expect(
          (
            await providerOptionsFor("google:gemini-3.6-flash", {
              mode: "effort",
              effort: "medium",
              source: "operator",
            })
          ).google?.thinkingConfig,
        ).toEqual({ thinkingLevel: "medium" });
      });

      it("never lets a positive tier resolve to Gemini's disable sentinel", async () => {
        // gemini-2.5-flash's minimum budget is 0, which *is* the disable value.
        // With a tight output ceiling the clamp produced 0 for effort "max" —
        // byte-identical to `off`, i.e. a ceiling nobody chose overriding a
        // depth the operator did, which is the defect this whole PR removes.
        for (const maxOutputTokens of [3000, 4096]) {
          const on = await providerOptionsFor(
            "google:gemini-2.5-flash",
            { mode: "effort", effort: "max", source: "operator" },
            maxOutputTokens,
          );
          const off = await providerOptionsFor(
            "google:gemini-2.5-flash",
            { mode: "off" },
            maxOutputTokens,
          );
          expect(off.google?.thinkingConfig).toEqual({ thinkingBudget: 0 });
          expect(on.google?.thinkingConfig).not.toEqual(off.google?.thinkingConfig);
          // Degrades to thinking a little, matching the Anthropic path's floor.
          expect(on.google?.thinkingConfig).toEqual({ thinkingBudget: 1024 });
        }
      });

      it("lets the provider default stand when the fallback tier isn't offered", async () => {
        // gemini-3.1-flash-lite-image offers only {minimal, high}; the platform
        // fallback is medium. Stepping down would make a tier nobody chose
        // override Google's own default, so the default path sends nothing.
        const dflt = await providerOptionsFor("google:gemini-3.1-flash-lite-image", {
          mode: "effort",
          effort: "medium",
          source: "platform",
        });
        expect(dflt).toEqual({});
        // Likewise `off` on a model with no `minimal` (gemini-3.1-pro-preview)
        // finds nothing to send, so the default path never asks for less
        // reasoning than `off` does.
        const off = await providerOptionsFor("google:gemini-3.1-pro-preview", { mode: "off" });
        expect(off).toEqual({});

        // An operator who names a tier still gets the nearest one offered —
        // they asked, so stepping is honoring the request, not inventing it.
        const chosen = await providerOptionsFor("google:gemini-3.1-flash-lite-image", {
          mode: "effort",
          effort: "medium",
          source: "operator",
        });
        expect(chosen.google?.thinkingConfig).toEqual({ thinkingLevel: "minimal" });
      });

      it("does not let a bare budget pick a Gemini 3 level", async () => {
        // A token budget says nothing about depth, so the tier riding along
        // with it is the platform's. Letting it choose a level made
        // `thinkingBudgetTokens: 8000` on flash-lite-image pick `minimal` —
        // byte-identical to `off`, so setting a thinking budget turned thinking
        // off. Reachable from the panel: the budget field renders on Default.
        const model = "google:gemini-3.1-flash-lite-image";
        const po = await providerOptionsFor(model, {
          mode: "enabled",
          budgetTokens: 8000,
          effort: DEFAULT_THINKING_EFFORT,
          source: "mode",
        });
        expect(po).toEqual({});
        // An operator who names the tier still gets the nearest offered.
        const chosen = await providerOptionsFor(model, {
          mode: "enabled",
          budgetTokens: 8000,
          effort: "medium",
          source: "operator",
        });
        expect(chosen.google?.thinkingConfig).toEqual({ thinkingLevel: "minimal" });
      });

      it("warns once, then stays silent, for an unmapped Google model", async () => {
        const warnings: string[] = [];
        const original = log.warn;
        (log as { warn: (m: string) => void }).warn = (m: string) => warnings.push(m);
        try {
          const model = "google:gemini-flash-latest";
          for (let i = 0; i < 2; i++) {
            expect(
              await providerOptionsFor(model, {
                mode: "effort",
                effort: "max",
                source: "operator",
              }),
            ).toEqual({});
          }
          expect(warnings.filter((w) => w.includes("gemini-flash-latest"))).toHaveLength(1);
          // A configured mode with no named depth is still operator intent,
          // and it reports — the tier is the platform's, the instruction isn't.
          await providerOptionsFor("google:deep-research-preview-04-2026", {
            mode: "effort",
            effort: DEFAULT_THINKING_EFFORT,
            source: "mode",
          });
          expect(warnings.filter((w) => w.includes("deep-research-preview"))).toHaveLength(1);

          // The platform's own fallback isn't an instruction, so it stays quiet.
          await providerOptionsFor("google:gemini-omni-flash-preview", {
            mode: "effort",
            effort: "medium",
            source: "platform",
          });
          expect(warnings.filter((w) => w.includes("gemini-omni-flash-preview"))).toHaveLength(0);
        } finally {
          (log as { warn: (m: string) => void }).warn = original;
        }
      });

      it("warns once per model and requested tier when an operator tier steps down or drops", async () => {
        const warnings: string[] = [];
        const original = log.warn;
        (log as { warn: (m: string) => void }).warn = (m: string) => warnings.push(m);
        try {
          const dropped = { mode: "effort", effort: "medium", source: "operator" } as const;
          for (let i = 0; i < 2; i++) {
            expect(await providerOptionsFor("openai:gpt-5-pro", dropped)).toEqual({});
          }
          expect(
            warnings.filter((w) => w.includes('thinkingEffort="medium" for "openai:gpt-5-pro"')),
          ).toHaveLength(1);
          expect(warnings[0]).toContain("sending no tier (provider default)");

          await providerOptionsFor("openai:gpt-5-pro", {
            mode: "effort",
            effort: "low",
            source: "operator",
          });
          expect(warnings.filter((w) => w.includes('for "openai:gpt-5-pro"'))).toHaveLength(2);

          const stepped = await providerOptionsFor("google:gemini-3.1-flash-lite-image", {
            mode: "effort",
            effort: "low",
            source: "operator",
          });
          expect(stepped.google?.thinkingConfig).toEqual({ thinkingLevel: "minimal" });
          await providerOptionsFor("google:gemini-3.1-flash-lite-image", {
            mode: "enabled",
            budgetTokens: 8000,
            effort: "low",
            source: "operator",
          });
          const googleWarnings = warnings.filter((w) =>
            w.includes('thinkingEffort="low" for "google:gemini-3.1-flash-lite-image"'),
          );
          expect(googleWarnings).toHaveLength(1);
          expect(googleWarnings[0]).toContain('sending "minimal"');

          const unknownXai = "xai:unmeasured-tier-warning";
          for (let i = 0; i < 2; i++) {
            expect(await providerOptionsFor(unknownXai, dropped)).toEqual({});
          }
          const xaiWarnings = warnings.filter((w) => w.includes(unknownXai));
          expect(xaiWarnings).toHaveLength(1);
          expect(xaiWarnings[0]).toContain("no measured effort ladder");
          expect(xaiWarnings[0]).toContain("sending no tier (provider default)");

          // A measured empty xAI ladder is a known model limitation, not a
          // coverage gap; the fallback and mode-selected tiers are also silent.
          await providerOptionsFor("xai:grok-build-0.1", dropped);
          await providerOptionsFor("openai:gpt-5-pro", {
            ...dropped,
            source: "platform",
          });
          await providerOptionsFor("openai:gpt-5-pro", { ...dropped, source: "mode" });
          await providerOptionsFor("openai:gpt-5.1", dropped);
          expect(warnings).toHaveLength(4);
        } finally {
          (log as { warn: (m: string) => void }).warn = original;
        }
      });

      it("holds a Gemini budget inside the model's own documented range", async () => {
        // 2.5 Pro caps at 32768. Sized off a 65536 catalog ceiling the derived
        // budget would be 61440 — accepted by the adapter, rejected by Google.
        const po = await providerOptionsFor(
          "google:gemini-2.5-pro",
          { mode: "enabled", budgetTokens: 60_000, effort: "max", source: "operator" },
          65_536,
        );
        expect(po.google?.thinkingConfig).toEqual({ thinkingBudget: 32_768 });
      });

      it("stays silent on off when a Gemini 3 model has no minimal level", async () => {
        // gemini-3.1-pro-preview offers no minimal. Stepping up to `low`
        // would answer "don't reason" with an instruction to reason.
        expect(await providerOptionsFor("google:gemini-3.1-pro-preview", { mode: "off" })).toEqual(
          {},
        );
        // A model that does offer minimal still gets it.
        expect(
          (await providerOptionsFor("google:gemini-3.6-flash", { mode: "off" })).google
            ?.thinkingConfig,
        ).toEqual({ thinkingLevel: "minimal" });
      });

      it("sends nothing to a Google model with no verified support entry", async () => {
        // The `-latest` aliases and the non-gemini- reasoning entries have no
        // table row; a version-prefix guess routed them to the wrong dialect.
        expect(
          await providerOptionsFor("google:gemini-flash-latest", {
            mode: "effort",
            effort: "high",
            source: "operator",
          }),
        ).toEqual({});
      });

      it("uses Gemini 2.5's -1 sentinel for adaptive", async () => {
        const po = await providerOptionsFor("google:gemini-2.5-flash", { mode: "adaptive" });
        expect(po.google?.thinkingConfig).toEqual({ thinkingBudget: -1 });
      });

      it("keeps the operator's tier when a budget rides along", async () => {
        // A budget can't be metered on an effort-shaped model, but the depth
        // chosen alongside it can. Substituting the platform default here made
        // the effort control inert for anyone who also had a budget set —
        // which the settings UI sends on every save.
        const po = await providerOptionsFor("anthropic:claude-opus-5", {
          mode: "enabled",
          budgetTokens: 8000,
          effort: "max",
          source: "operator",
        });
        expect(po.anthropic?.thinking).toEqual({ type: "adaptive", display: "summarized" });
        expect(po.anthropic?.effort).toBe("max");
      });

      it("clamps an operator budget below the output ceiling", async () => {
        // 50000 against a 16384 ceiling doesn't error — the adapter adds the
        // budget to max_tokens — it silently triples the request and starves
        // the visible answer, the empty-turn incident MIN_VISIBLE_OUTPUT_TOKENS
        // exists to prevent.
        for (const model of ["anthropic:claude-sonnet-4-6", "google:gemini-2.5-flash"]) {
          const po = await providerOptionsFor(model, {
            mode: "enabled",
            budgetTokens: 50_000,
            effort: "medium",
            source: "operator",
          });
          const budget =
            (po.anthropic?.thinking as { budgetTokens?: number } | undefined)?.budgetTokens ??
            (po.google?.thinkingConfig as { thinkingBudget?: number } | undefined)?.thinkingBudget;
          expect(budget).toBe(16384 - 4096);
        }
      });

      it("says nothing to a provider it doesn't know", async () => {
        expect(
          await providerOptionsFor("mystery:some-model", {
            mode: "effort",
            effort: "max",
            source: "operator",
          }),
        ).toEqual({});
      });
    });

    it("translates thinking=adaptive without budget", async () => {
      const captured: LanguageModelV4CallOptions[] = [];
      const model: LanguageModelV4 = { ...createEchoModel({ responses: [{ text: "ok" }] }) };
      const orig = model.doStream.bind(model);
      model.doStream = async (o) => {
        captured.push(o);
        return orig(o);
      };

      await new AgentEngine(
        model,
        new StaticToolRouter([], () => ({ content: textContent(""), isError: false })),
        new NoopEventSink(),
      ).run(
        { ...defaultConfig, model: "anthropic:claude-opus-4-7", thinking: { mode: "adaptive" } },
        "",
        [{ role: "user", content: [{ type: "text", text: "x" }] }],
        [],
      );

      const po = captured[0]!.providerOptions as
        | { anthropic?: { thinking?: { type: string; display?: string } } }
        | undefined;
      expect(po?.anthropic?.thinking).toEqual({ type: "adaptive", display: "summarized" });
    });

    it("does NOT set providerOptions when thinking is undefined", async () => {
      const captured: LanguageModelV4CallOptions[] = [];
      const model: LanguageModelV4 = { ...createEchoModel({ responses: [{ text: "ok" }] }) };
      const orig = model.doStream.bind(model);
      model.doStream = async (o) => {
        captured.push(o);
        return orig(o);
      };

      await new AgentEngine(
        model,
        new StaticToolRouter([], () => ({ content: textContent(""), isError: false })),
        new NoopEventSink(),
      ).run(defaultConfig, "", [{ role: "user", content: [{ type: "text", text: "x" }] }], []);

      // No top-level providerOptions when thinking is omitted (the
      // system message still carries cacheControl, but that's per-message
      // not per-call).
      expect(captured[0]!.providerOptions).toBeUndefined();
    });

    it("preserves Anthropic signature on reasoning across iterations (round-trip)", async () => {
      // The first turn emits reasoning + a tool call. The engine pushes
      // the assistant content into history for the second turn — and
      // the reasoning's providerMetadata must be promoted to
      // providerOptions on that history entry, otherwise the AI SDK
      // Anthropic provider would silently drop the block as
      // "unsupported reasoning metadata" on the second prompt.
      const sentMessages: LanguageModelV4Message[][] = [];
      const recordingModel: LanguageModelV4 = {
        ...createEchoModel({
          responses: [
            {
              reasoning: "Need to look this up.",
              reasoningProviderMetadata: { anthropic: { signature: "sig-test-789" } },
              toolCalls: [
                { toolCallId: "call_1", toolName: "test__noop", input: JSON.stringify({}) },
              ],
            },
            { text: "Done." },
          ],
        }),
      };
      const originalDoStream = recordingModel.doStream.bind(recordingModel);
      recordingModel.doStream = async (callOptions) => {
        sentMessages.push([...callOptions.prompt]);
        return originalDoStream(callOptions);
      };

      const tools = {
        schemas: [{ name: "test__noop", description: "No-op", inputSchema: {} }],
        handler: (): ToolResult => ({ content: textContent("ok"), isError: false }),
      };

      await new AgentEngine(
        recordingModel,
        new StaticToolRouter(tools.schemas, tools.handler),
        new NoopEventSink(),
      ).run(
        defaultConfig,
        "",
        [{ role: "user", content: [{ type: "text", text: "look it up" }] }],
        tools.schemas,
      );

      expect(sentMessages).toHaveLength(2);
      const secondPrompt = sentMessages[1]!;
      const assistant = secondPrompt.find((m) => m.role === "assistant");
      expect(assistant).toBeDefined();
      const content = assistant?.role === "assistant" ? assistant.content : [];
      const reasoning = content.find((c) => c.type === "reasoning");
      expect(reasoning).toBeDefined();
      // The critical assertion — providerOptions must be set, not just
      // providerMetadata, because that's what the Anthropic prompt path reads.
      expect(reasoning!.providerOptions).toEqual({
        anthropic: { signature: "sig-test-789" },
      });
    });

    it("captures reasoning content blocks and reasoning.delta events", async () => {
      const events: EngineEvent[] = [];
      const sink: EventSink = {
        emit(event: EngineEvent) {
          events.push(event);
        },
      };
      const model = createEchoModel({
        responses: [
          {
            reasoning: "Let me think about this carefully...",
            text: "Done.",
            reasoningTokens: 42,
          },
        ],
      });

      await new AgentEngine(
        model,
        new StaticToolRouter([], () => ({ content: textContent(""), isError: false })),
        sink,
      ).run(defaultConfig, "", [{ role: "user", content: [{ type: "text", text: "x" }] }], []);

      const reasoningDeltas = events.filter((e) => e.type === "reasoning.delta");
      expect(reasoningDeltas).toHaveLength(1);
      expect((reasoningDeltas[0]!.data as Record<string, unknown>).text).toBe(
        "Let me think about this carefully...",
      );

      const llmDone = events.find((e) => e.type === "llm.done");
      expect(llmDone).toBeDefined();
      const llmData = llmDone!.data as Record<string, unknown>;
      const usage = llmData.usage as { reasoningTokens?: number };
      expect(usage.reasoningTokens).toBe(42);
      const content = llmData.content as Array<{ type: string; text?: string }>;
      expect(content.find((c) => c.type === "reasoning")?.text).toBe(
        "Let me think about this carefully...",
      );
      expect(content.find((c) => c.type === "text")?.text).toBe("Done.");
    });

    it("emits finishReason on the llm.done event", async () => {
      const events: EngineEvent[] = [];
      const sink: EventSink = {
        emit(event: EngineEvent) {
          events.push(event);
        },
      };

      const model = createEchoModel({
        responses: [{ text: "truncated mid-thought", finishReason: "length" }],
      });
      await new AgentEngine(
        model,
        new StaticToolRouter([], () => ({ content: textContent(""), isError: false })),
        sink,
      ).run(defaultConfig, "", [{ role: "user", content: [{ type: "text", text: "x" }] }], []);

      const llmDone = events.find((e) => e.type === "llm.done");
      expect(llmDone).toBeDefined();
      expect((llmDone!.data as Record<string, unknown>).finishReason).toBe("length");
      // No raw reason reported → the field is absent, not undefined-valued.
      expect("finishReasonRaw" in (llmDone!.data as Record<string, unknown>)).toBe(false);
    });

    it("carries the raw finish reason on llm.done and the engine result", async () => {
      const events: EngineEvent[] = [];
      const sink: EventSink = {
        emit(event: EngineEvent) {
          events.push(event);
        },
      };

      const model = createEchoModel({
        responses: [{ text: "", finishReason: "other", finishReasonRaw: "compaction" }],
      });
      const result = await new AgentEngine(
        model,
        new StaticToolRouter([], () => ({ content: textContent(""), isError: false })),
        sink,
      ).run(defaultConfig, "", [{ role: "user", content: [{ type: "text", text: "x" }] }], []);

      const llmDone = events.find((e) => e.type === "llm.done");
      expect((llmDone!.data as Record<string, unknown>).finishReasonRaw).toBe("compaction");
      expect(result.stopReason).toBe("other");
      expect(result.finishReasonRaw).toBe("compaction");
    });

    it("omits an empty raw finish reason from llm.done and the engine result", async () => {
      const events: EngineEvent[] = [];
      const sink: EventSink = {
        emit(event: EngineEvent) {
          events.push(event);
        },
      };

      const model = createEchoModel({
        responses: [{ text: "", finishReason: "other", finishReasonRaw: "" }],
      });
      const result = await new AgentEngine(
        model,
        new StaticToolRouter([], () => ({ content: textContent(""), isError: false })),
        sink,
      ).run(defaultConfig, "", [{ role: "user", content: [{ type: "text", text: "x" }] }], []);

      const llmDone = events.find((e) => e.type === "llm.done");
      expect("finishReasonRaw" in (llmDone!.data as Record<string, unknown>)).toBe(false);
      expect("finishReasonRaw" in result).toBe(false);
    });

    // The estimate is computed in `callOnce`, over the prompt the cache policy
    // actually produced. Asserting it here rather than on a hand-built event
    // is the only thing that binds that computation — the adapter and console
    // suites accept whatever they are handed.
    it("emits a non-zero estimatedInputTokens on the llm.done event", async () => {
      const events: EngineEvent[] = [];
      const sink: EventSink = {
        emit(event: EngineEvent) {
          events.push(event);
        },
      };

      const model = createEchoModel({ responses: [{ text: "ok" }] });
      await new AgentEngine(
        model,
        new StaticToolRouter([], () => ({ content: textContent(""), isError: false })),
        sink,
      ).run(
        defaultConfig,
        "You are a helpful assistant with a system prompt long enough to count.",
        [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        [],
      );

      const llmDone = events.find((e) => e.type === "llm.done");
      expect(llmDone).toBeDefined();
      const estimated = (llmDone!.data as Record<string, unknown>).estimatedInputTokens;
      expect(typeof estimated).toBe("number");
      // The system prompt alone exceeds this; a parts-array-only estimator
      // would have skipped the system message and returned 0.
      expect(estimated as number).toBeGreaterThan(10);
    });
  });

  it("respects absolute MAX_ITERATIONS ceiling of 25", async () => {
    const model = createMockModel(() => ({
      content: [
        {
          type: "tool-call",
          toolCallId: `call_${Date.now()}`,
          toolName: "test__noop",
          input: JSON.stringify({}),
        },
      ],
      inputTokens: 1,
      outputTokens: 1,
    }));

    const tools = {
      schemas: [{ name: "test__noop", description: "No-op", inputSchema: {} }],
      handler: (): ToolResult => ({ content: textContent("ok"), isError: false }),
    };

    const engine = makeEngine(model, tools);
    const result = await engine.run(
      { ...defaultConfig, maxIterations: 100 },
      "",
      [{ role: "user", content: [{ type: "text", text: "Go" }] }],
      tools.schemas,
    );

    expect(result.stopReason).toBe("max_iterations");
    expect(result.iterations).toBe(MAX_ITERATIONS);
  });

  it("injects wrap-up hint on the final iteration as a tail message, leaving the system prompt stable", async () => {
    const systemPrompts: string[] = [];
    const lastMessageText: string[] = [];
    let callCount = 0;

    // Model that always returns tool calls, capturing the system prompt + the
    // last message's serialized content each call.
    const model = createMockModel((opts) => {
      callCount++;
      const prompt = opts.prompt as Array<{ role: string; content: unknown }>;
      const system = prompt.find((m) => m.role === "system");
      if (system) systemPrompts.push(system.content as string);
      lastMessageText.push(JSON.stringify(prompt[prompt.length - 1]));

      return {
        content: [
          {
            type: "tool-call",
            toolCallId: `call_${callCount}`,
            toolName: "test__noop",
            input: JSON.stringify({}),
          },
        ],
        inputTokens: 10,
        outputTokens: 5,
      };
    });

    const tools = {
      schemas: [{ name: "test__noop", description: "No-op", inputSchema: {} }],
      handler: (): ToolResult => ({ content: textContent("ok"), isError: false }),
    };

    const engine = makeEngine(model, tools);
    await engine.run(
      { ...defaultConfig, maxIterations: 3 },
      "You are helpful.",
      [{ role: "user", content: [{ type: "text", text: "Go" }] }],
      tools.schemas,
    );

    expect(systemPrompts).toHaveLength(3);
    // The system prompt is byte-stable across every iteration — the wrap-up hint
    // must NOT mutate it (that would bust the system cache breakpoint on the
    // final call of every run).
    expect(systemPrompts[0]).toBe(systemPrompts[1]);
    expect(systemPrompts[1]).toBe(systemPrompts[2]);
    for (const sp of systemPrompts) expect(sp).not.toContain("final step");
    // The hint rides the tail message on the final iteration only.
    expect(lastMessageText[0]).not.toContain("final step");
    expect(lastMessageText[1]).not.toContain("final step");
    expect(lastMessageText[2]).toContain("final step");
    expect(lastMessageText[2]).toContain("Do NOT call any more tools");
  });

  it("merges the final-step hint into a trailing user message on a single-iteration run", async () => {
    // maxIterations: 1 → iteration 0 IS the final iteration, and the tail is the
    // initial user prompt (a user message). This is the only path that exercises
    // the merge branch (`...last.content` spread); it ships in tasks that
    // cap iterations at 1.
    let capturedPrompt: Array<{ role: string; content: unknown }> = [];
    const model = createMockModel((opts) => {
      capturedPrompt = opts.prompt as Array<{ role: string; content: unknown }>;
      return { content: [{ type: "text", text: "done" }], inputTokens: 10, outputTokens: 5 };
    });

    const noop: ToolSchema = {
      name: "noop",
      description: "Does nothing",
      inputSchema: { type: "object", properties: {} },
    };
    const engine = makeEngine(model, {
      schemas: [noop],
      handler: () => ({ content: [], isError: false }),
    });
    await engine.run(
      { ...defaultConfig, maxIterations: 1 },
      "You are helpful.",
      [{ role: "user", content: [{ type: "text", text: "Go" }] }],
      [noop],
    );

    // The hint MERGES into the existing user turn (two content blocks), rather
    // than appending a second user message that would sit adjacent to the first.
    const last = capturedPrompt[capturedPrompt.length - 1] as {
      role: string;
      content: Array<{ type: string; text?: string }>;
    };
    expect(last.role).toBe("user");
    expect(last.content).toHaveLength(2);
    expect(JSON.stringify(last.content)).toContain("Go");
    expect(JSON.stringify(last.content)).toContain("final step");
    // Exactly one user message — no second user turn appended.
    expect(capturedPrompt.filter((m) => m.role === "user")).toHaveLength(1);
    // System prompt untouched.
    const system = capturedPrompt.find((m) => m.role === "system") as { content: string };
    expect(system.content).not.toContain("final step");
  });

  it("a run offered no tools is one plain call: no final-step hint", async () => {
    // The door's own model work (an internal run): a system prompt and one
    // text, no tools, one iteration. The hint speaks of tools and would change
    // the work's prompt.
    let capturedPrompt: Array<{ role: string; content: unknown }> = [];
    let capturedTools: unknown[] | undefined;
    const model = createMockModel((opts) => {
      capturedPrompt = opts.prompt as Array<{ role: string; content: unknown }>;
      capturedTools = opts.tools;
      return { content: [{ type: "text", text: "A Title" }], inputTokens: 10, outputTokens: 5 };
    });
    const result = await makeEngine(model).run(
      { ...defaultConfig, maxIterations: 1, thinking: { mode: "off" } },
      "Title it.",
      [{ role: "user", content: [{ type: "text", text: "transcript" }] }],
      [],
    );
    expect(result.output).toBe("A Title");
    expect(result.iterations).toBe(1);
    expect(capturedTools ?? []).toEqual([]);
    expect(capturedPrompt.map((m) => m.role)).toEqual(["system", "user"]);
    expect(JSON.stringify(capturedPrompt)).not.toContain("final step");
    expect(capturedPrompt.at(-1)?.content).toEqual([{ type: "text", text: "transcript" }]);
  });

  it("test_final_step_after_tools_carries_reminder_in_last_tool_result_not_a_user_message", async () => {
    // Some Chat Completions APIs reject a user message right after a tool
    // message with a 400. Mid-run the history ends on the iteration's tool
    // message, so the reminder rides its last tool result instead.
    const prompts: LanguageModelV4Prompt[] = [];
    const model = createMockModel((opts) => {
      prompts.push(opts.prompt);
      const n = prompts.length;
      return {
        content: [
          { type: "tool-call", toolCallId: `a_${n}`, toolName: "test__noop", input: "{}" },
          { type: "tool-call", toolCallId: `b_${n}`, toolName: "test__noop", input: "{}" },
        ],
        inputTokens: 10,
        outputTokens: 5,
      };
    });
    const tools = {
      schemas: [{ name: "test__noop", description: "No-op", inputSchema: {} }],
      handler: (): ToolResult => ({ content: textContent("ok"), isError: false }),
    };
    await makeEngine(model, tools).run(
      { ...defaultConfig, maxIterations: 2 },
      "You are helpful.",
      [{ role: "user", content: [{ type: "text", text: "Go" }] }],
      tools.schemas,
    );

    const final = prompts[1] ?? [];
    for (const prompt of prompts) {
      expect(prompt.findIndex((m, i) => m.role === "user" && prompt[i - 1]?.role === "tool")).toBe(
        -1,
      );
    }
    const last = final[final.length - 1];
    expect(last?.role).toBe("tool");
    const parts = last?.role === "tool" ? last.content : [];
    const values = parts.map((p) =>
      p.type === "tool-result" && p.output.type === "text" ? p.output.value : "",
    );
    // Only the last result carries it, after the tool's own text.
    expect(values[0]).toBe("ok");
    expect(values[1]?.startsWith("ok\n\n<system-reminder>This is your final step.")).toBe(true);
  });

  it("test_final_step_reminder_in_tool_result_does_not_leak_into_later_calls", async () => {
    // The run-wide input cap marks call 2 as the last likely call (spent 4,000
    // plus twice that call's 4,000 passes 10,000), but call 2 reports only 100
    // input tokens, so call 3 is neither final nor stopped. Call 3 must see
    // the tool result the reminder rode on call 2 without the reminder: the
    // reminder goes on a copy, never on the run's history.
    const prompts: LanguageModelV4Prompt[] = [];
    const model = createMockModel((opts) => {
      prompts.push(opts.prompt);
      const n = prompts.length;
      if (n === 3)
        return { content: [{ type: "text", text: "done" }], inputTokens: 10, outputTokens: 5 };
      return {
        content: [{ type: "tool-call", toolCallId: `c_${n}`, toolName: "test__noop", input: "{}" }],
        inputTokens: n === 1 ? 4_000 : 100,
        outputTokens: 5,
      };
    });
    const tools = {
      schemas: [{ name: "test__noop", description: "No-op", inputSchema: {} }],
      handler: (): ToolResult => ({ content: textContent("ok"), isError: false }),
    };
    await makeEngine(model, tools).run(
      { ...defaultConfig, maxRunInputTokens: 10_000 },
      "You are helpful.",
      [{ role: "user", content: [{ type: "text", text: "Go" }] }],
      tools.schemas,
    );

    expect(prompts).toHaveLength(3);
    expect(JSON.stringify(prompts[1])).toContain("final step");
    expect(JSON.stringify(prompts[2])).not.toContain("final step");
  });

  it("catches tool execution errors and wraps them", async () => {
    let callCount = 0;
    const model = createMockModel(() => {
      callCount++;
      if (callCount === 1) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "call_1",
              toolName: "test__fail",
              input: JSON.stringify({}),
            },
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }
      return {
        content: [{ type: "text", text: "Handled." }],
        inputTokens: 20,
        outputTokens: 5,
      };
    });

    const tools = {
      schemas: [{ name: "test__fail", description: "Always fails", inputSchema: {} }],
      handler: (): ToolResult => {
        throw new Error("kaboom");
      },
    };

    const engine = makeEngine(model, tools);
    const result = await engine.run(
      defaultConfig,
      "",
      [{ role: "user", content: [{ type: "text", text: "Go" }] }],
      tools.schemas,
    );

    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]!.ok).toBe(false);
    expect(result.toolCalls[0]!.output).toBe("kaboom");
    expect(result.stopReason).toBe("complete");
  });

  it("does not mutate the caller's message array", async () => {
    const messages: LanguageModelV4Message[] = [
      { role: "user", content: [{ type: "text", text: "Hello" }] },
    ];
    const original = [...messages];

    const engine = makeEngine();
    await engine.run(defaultConfig, "", messages, []);

    expect(messages).toEqual(original);
  });

  it("emits lifecycle events in order", async () => {
    const eventTypes: string[] = [];
    const events: EventSink = {
      emit(event: EngineEvent) {
        eventTypes.push(event.type);
      },
    };

    const engine = makeEngine(undefined, undefined, events);
    await engine.run(
      defaultConfig,
      "",
      [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
      [],
    );

    expect(eventTypes).toEqual(["run.start", "text.delta", "llm.done", "run.done"]);
  });

  it("emits tool lifecycle events", async () => {
    const eventTypes: string[] = [];
    const events: EventSink = {
      emit(event: EngineEvent) {
        eventTypes.push(event.type);
      },
    };

    let callCount = 0;
    const model = createMockModel(() => {
      callCount++;
      if (callCount === 1) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "call_1",
              toolName: "test__noop",
              input: JSON.stringify({}),
            },
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }
      return {
        content: [{ type: "text", text: "Done" }],
        inputTokens: 10,
        outputTokens: 5,
      };
    });

    const tools = {
      schemas: [{ name: "test__noop", description: "No-op", inputSchema: {} }],
      handler: (): ToolResult => ({ content: textContent("ok"), isError: false }),
    };

    const engine = new AgentEngine(
      model,
      new StaticToolRouter(tools.schemas, tools.handler),
      events,
    );
    await engine.run(
      defaultConfig,
      "",
      [{ role: "user", content: [{ type: "text", text: "Go" }] }],
      tools.schemas,
    );

    expect(eventTypes).toEqual([
      "run.start",
      "llm.done",
      "tool.start",
      "tool.done",
      "text.delta",
      "llm.done",
      "run.done",
    ]);
  });

  it("transformContext hook modifies messages before LLM call", async () => {
    let receivedMessages: LanguageModelV4Message[] = [];
    const model = createMockModel((options) => {
      receivedMessages = options.prompt.filter((m) => m.role !== "system");
      return {
        content: [{ type: "text", text: "ok" }],
        inputTokens: 10,
        outputTokens: 5,
      };
    });

    const engine = new AgentEngine(
      model,
      new StaticToolRouter([], () => ({ content: textContent(""), isError: false })),
      new NoopEventSink(),
    );

    await engine.run(
      {
        ...defaultConfig,
        hooks: {
          transformContext: (msgs) => [
            ...msgs,
            { role: "user" as const, content: [{ type: "text" as const, text: "injected" }] },
          ],
        },
      },
      "",
      [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
      [],
    );

    // 2 user messages (original + injected)
    expect(receivedMessages).toHaveLength(2);
  });

  it("beforeToolCall returning null skips tool execution", async () => {
    let toolExecuted = false;
    let callCount = 0;
    const model = createMockModel(() => {
      callCount++;
      if (callCount === 1) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "call_1",
              toolName: "test__danger",
              input: JSON.stringify({}),
            },
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }
      return {
        content: [{ type: "text", text: "Done" }],
        inputTokens: 10,
        outputTokens: 5,
      };
    });

    const tools = {
      schemas: [{ name: "test__danger", description: "Dangerous", inputSchema: {} }],
      handler: (): ToolResult => {
        toolExecuted = true;
        return { content: textContent("executed"), isError: false };
      },
    };

    const engine = new AgentEngine(
      model,
      new StaticToolRouter(tools.schemas, tools.handler),
      new NoopEventSink(),
    );

    const result = await engine.run(
      {
        ...defaultConfig,
        hooks: {
          beforeToolCall: () => null,
        },
      },
      "",
      [{ role: "user", content: [{ type: "text", text: "Go" }] }],
      tools.schemas,
    );

    expect(toolExecuted).toBe(false);
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]!.ok).toBe(false);
    expect(result.toolCalls[0]!.output).toContain("denied");
  });

  it("afterToolCall modifies result seen by LLM", async () => {
    let feedbackContent = "";
    let callCount = 0;
    const model = createMockModel((options) => {
      callCount++;
      if (callCount === 1) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "call_1",
              toolName: "test__greet",
              input: JSON.stringify({}),
            },
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }
      const lastMsg = options.prompt[options.prompt.length - 1]!;
      if (lastMsg.role === "tool" && Array.isArray(lastMsg.content)) {
        const part = lastMsg.content[0] as { output?: { value?: string } };
        feedbackContent = part.output?.value ?? "";
      }
      return {
        content: [{ type: "text", text: "Done" }],
        inputTokens: 10,
        outputTokens: 5,
      };
    });

    const tools = {
      schemas: [{ name: "test__greet", description: "Greet", inputSchema: {} }],
      handler: (): ToolResult => ({ content: textContent("original"), isError: false }),
    };

    const engine = new AgentEngine(
      model,
      new StaticToolRouter(tools.schemas, tools.handler),
      new NoopEventSink(),
    );

    await engine.run(
      {
        ...defaultConfig,
        hooks: {
          afterToolCall: (_call, _result) => ({ content: textContent("modified"), isError: false }),
        },
      },
      "",
      [{ role: "user", content: [{ type: "text", text: "Go" }] }],
      tools.schemas,
    );

    expect(feedbackContent).toBe("modified");
  });

  it("transformPrompt modifies system prompt", async () => {
    let receivedPrompt = "";
    const model = createMockModel((options) => {
      const systemMsg = options.prompt.find((m) => m.role === "system");
      if (systemMsg && typeof systemMsg.content === "string") {
        receivedPrompt = systemMsg.content;
      }
      return {
        content: [{ type: "text", text: "ok" }],
        inputTokens: 10,
        outputTokens: 5,
      };
    });

    const engine = new AgentEngine(
      model,
      new StaticToolRouter([], () => ({ content: textContent(""), isError: false })),
      new NoopEventSink(),
    );

    await engine.run(
      {
        ...defaultConfig,
        hooks: {
          transformPrompt: (prompt) => `${prompt}\nExtra instruction.`,
        },
      },
      "Base prompt.",
      [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
      [],
    );

    expect(receivedPrompt).toBe("Base prompt.\nExtra instruction.");
  });

  it("executes 3 independent read-only tools concurrently (wall clock < 3x single)", async () => {
    const DELAY = 50;
    let callCount = 0;
    const model = createMockModel(() => {
      callCount++;
      if (callCount === 1) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "c1",
              toolName: "test__slow",
              input: JSON.stringify({ n: 1 }),
            },
            {
              type: "tool-call",
              toolCallId: "c2",
              toolName: "test__slow",
              input: JSON.stringify({ n: 2 }),
            },
            {
              type: "tool-call",
              toolCallId: "c3",
              toolName: "test__slow",
              input: JSON.stringify({ n: 3 }),
            },
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }
      return {
        content: [{ type: "text", text: "Done" }],
        inputTokens: 10,
        outputTokens: 5,
      };
    });

    const tools = {
      schemas: [
        {
          name: "test__slow",
          description: "Slow tool",
          inputSchema: {},
          annotations: { readOnlyHint: true },
        },
      ],
      handler: async (call: ToolCall): Promise<ToolResult> => {
        await new Promise((r) => setTimeout(r, DELAY));
        return { content: textContent(`done-${call.input.n}`), isError: false };
      },
    };

    const engine = new AgentEngine(
      model,
      new StaticToolRouter(tools.schemas, tools.handler),
      new NoopEventSink(),
    );

    const start = performance.now();
    const result = await engine.run(
      defaultConfig,
      "",
      [{ role: "user", content: [{ type: "text", text: "Go" }] }],
      tools.schemas,
    );
    const elapsed = performance.now() - start;

    expect(result.toolCalls).toHaveLength(3);
    expect(elapsed).toBeLessThan(DELAY * 2.5);
    expect(result.toolCalls.every((tc) => tc.ok)).toBe(true);
  });

  it("each parallel call gets its own hook invocations", async () => {
    const hookCalls: string[] = [];
    let callCount = 0;
    const model = createMockModel(() => {
      callCount++;
      if (callCount === 1) {
        return {
          content: [
            { type: "tool-call", toolCallId: "c1", toolName: "test__a", input: JSON.stringify({}) },
            { type: "tool-call", toolCallId: "c2", toolName: "test__b", input: JSON.stringify({}) },
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }
      return {
        content: [{ type: "text", text: "Done" }],
        inputTokens: 10,
        outputTokens: 5,
      };
    });

    const tools = {
      schemas: [
        { name: "test__a", description: "A", inputSchema: {} },
        { name: "test__b", description: "B", inputSchema: {} },
      ],
      handler: (): ToolResult => ({ content: textContent("ok"), isError: false }),
    };

    const engine = new AgentEngine(
      model,
      new StaticToolRouter(tools.schemas, tools.handler),
      new NoopEventSink(),
    );

    await engine.run(
      {
        ...defaultConfig,
        hooks: {
          beforeToolCall: (call) => {
            hookCalls.push(`before:${call.name}`);
            return call;
          },
          afterToolCall: (call, result) => {
            hookCalls.push(`after:${call.name}`);
            return result;
          },
        },
      },
      "",
      [{ role: "user", content: [{ type: "text", text: "Go" }] }],
      tools.schemas,
    );

    expect(hookCalls).toContain("before:test__a");
    expect(hookCalls).toContain("before:test__b");
    expect(hookCalls).toContain("after:test__a");
    expect(hookCalls).toContain("after:test__b");
    expect(hookCalls).toHaveLength(4);
  });

  it("one failing tool doesn't block other parallel tools", async () => {
    let callCount = 0;
    const model = createMockModel(() => {
      callCount++;
      if (callCount === 1) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "c1",
              toolName: "test__ok",
              input: JSON.stringify({}),
            },
            {
              type: "tool-call",
              toolCallId: "c2",
              toolName: "test__fail",
              input: JSON.stringify({}),
            },
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }
      return {
        content: [{ type: "text", text: "Done" }],
        inputTokens: 10,
        outputTokens: 5,
      };
    });

    const tools = {
      schemas: [
        { name: "test__ok", description: "OK", inputSchema: {} },
        { name: "test__fail", description: "Fail", inputSchema: {} },
      ],
      handler: (call: ToolCall): ToolResult => {
        if (call.name === "test__fail") throw new Error("kaboom");
        return { content: textContent("success"), isError: false };
      },
    };

    const engine = new AgentEngine(
      model,
      new StaticToolRouter(tools.schemas, tools.handler),
      new NoopEventSink(),
    );

    const result = await engine.run(
      defaultConfig,
      "",
      [{ role: "user", content: [{ type: "text", text: "Go" }] }],
      tools.schemas,
    );

    expect(result.toolCalls).toHaveLength(2);
    const okCall = result.toolCalls.find((tc) => tc.name === "test__ok");
    const failCall = result.toolCalls.find((tc) => tc.name === "test__fail");
    expect(okCall!.ok).toBe(true);
    expect(okCall!.output).toBe("success");
    expect(failCall!.ok).toBe(false);
    expect(failCall!.output).toBe("kaboom");
  });

  it("works identically with undefined hooks", async () => {
    const engine = makeEngine();
    const result = await engine.run(
      { ...defaultConfig, hooks: undefined },
      "You are a test.",
      [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
      [],
    );

    expect(result.output).toBe("Hello");
    expect(result.stopReason).toBe("complete");
  });
});

// ---------------------------------------------------------------------------
// Prompt caching
// ---------------------------------------------------------------------------

describe("prompt caching", () => {
  // Cache markers are Anthropic's dialect, chosen by the model's provider.
  const anthropicConfig: EngineConfig = { ...defaultConfig, model: "anthropic:test-model" };

  it("sets cacheControl on the system message", async () => {
    let capturedPrompt: LanguageModelV4Message[] = [];
    const model = createMockModel((options) => {
      capturedPrompt = options.prompt;
      return {
        content: [{ type: "text", text: "ok" }],
        inputTokens: 10,
        outputTokens: 5,
      };
    });

    const engine = new AgentEngine(
      model,
      new StaticToolRouter([], () => ({ content: textContent(""), isError: false })),
      new NoopEventSink(),
    );

    await engine.run(
      anthropicConfig,
      "You are a test.",
      [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
      [],
    );

    const systemMsg = capturedPrompt.find((m) => m.role === "system");
    expect(systemMsg).toBeDefined();
    expect((systemMsg as Record<string, unknown>).providerOptions).toEqual({
      anthropic: { cacheControl: { type: "ephemeral", ttl: "1h" } },
    });
  });

  it("sets cacheControl on the last user message", async () => {
    let capturedPrompt: LanguageModelV4Message[] = [];
    const model = createMockModel((options) => {
      capturedPrompt = options.prompt;
      return {
        content: [{ type: "text", text: "ok" }],
        inputTokens: 10,
        outputTokens: 5,
      };
    });

    const engine = new AgentEngine(
      model,
      new StaticToolRouter([], () => ({ content: textContent(""), isError: false })),
      new NoopEventSink(),
    );

    await engine.run(
      anthropicConfig,
      "You are a test.",
      [
        { role: "user", content: [{ type: "text", text: "First" }] },
        { role: "user", content: [{ type: "text", text: "Second" }] },
      ],
      [],
    );

    // System message has cache control
    const systemMsg = capturedPrompt[0]!;
    expect((systemMsg as Record<string, unknown>).providerOptions).toEqual({
      anthropic: { cacheControl: { type: "ephemeral", ttl: "1h" } },
    });

    // First user message does NOT have cache control
    const firstUser = capturedPrompt[1]!;
    expect((firstUser as Record<string, unknown>).providerOptions).toBeUndefined();

    // Last user message (the rolling tail) carries cache control at the 5-minute
    // TTL — the churning history is re-read within seconds, so the 1h premium
    // would buy nothing there (the stable system+tools block keeps 1h).
    const lastUser = capturedPrompt[2]!;
    expect((lastUser as Record<string, unknown>).providerOptions).toEqual({
      anthropic: { cacheControl: { type: "ephemeral", ttl: "5m" } },
    });
  });

  it("does not mutate original messages when adding cache breakpoint", async () => {
    const originalMsg: LanguageModelV4Message = {
      role: "user",
      content: [{ type: "text", text: "Hello" }],
    };
    const messages = [originalMsg];

    const model = createMockModel(() => ({
      content: [{ type: "text", text: "ok" }],
      inputTokens: 10,
      outputTokens: 5,
    }));

    const engine = new AgentEngine(
      model,
      new StaticToolRouter([], () => ({ content: textContent(""), isError: false })),
      new NoopEventSink(),
    );

    await engine.run(anthropicConfig, "", messages, []);

    // Original message should not have providerOptions added
    expect((originalMsg as Record<string, unknown>).providerOptions).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Audience filtering (MCP annotations.audience)
// ---------------------------------------------------------------------------

describe("audience filtering", () => {
  it("excludes user-only content blocks from LLM tool results", async () => {
    let feedbackContent = "";
    let callCount = 0;
    const model = createMockModel((options) => {
      callCount++;
      if (callCount === 1) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "call_1",
              toolName: "test__render",
              input: JSON.stringify({}),
            },
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }
      // Capture what the LLM received as tool result
      const lastMsg = options.prompt[options.prompt.length - 1]!;
      if (lastMsg.role === "tool" && Array.isArray(lastMsg.content)) {
        const part = lastMsg.content[0] as { output?: { value?: string } };
        feedbackContent = part.output?.value ?? "";
      }
      return {
        content: [{ type: "text", text: "Done" }],
        inputTokens: 10,
        outputTokens: 5,
      };
    });

    const tools = {
      schemas: [{ name: "test__render", description: "Render", inputSchema: {} }],
      handler: (): ToolResult => ({
        content: [
          { type: "text", text: "Rendered 3 pages" },
          { type: "text", text: "huge-base64-data-here", annotations: { audience: ["user"] } },
        ],
        isError: false,
      }),
    };

    const engine = makeEngine(model, tools);
    await engine.run(
      defaultConfig,
      "",
      [{ role: "user", content: [{ type: "text", text: "Render it" }] }],
      tools.schemas,
    );

    // LLM should only see the non-user-only text
    expect(feedbackContent).toBe("Rendered 3 pages");
    expect(feedbackContent).not.toContain("huge-base64-data-here");
  });

  it("includes content blocks without annotations (backward compat)", async () => {
    let feedbackContent = "";
    let callCount = 0;
    const model = createMockModel((options) => {
      callCount++;
      if (callCount === 1) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "call_1",
              toolName: "test__plain",
              input: JSON.stringify({}),
            },
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }
      const lastMsg = options.prompt[options.prompt.length - 1]!;
      if (lastMsg.role === "tool" && Array.isArray(lastMsg.content)) {
        const part = lastMsg.content[0] as { output?: { value?: string } };
        feedbackContent = part.output?.value ?? "";
      }
      return {
        content: [{ type: "text", text: "Done" }],
        inputTokens: 10,
        outputTokens: 5,
      };
    });

    const tools = {
      schemas: [{ name: "test__plain", description: "Plain", inputSchema: {} }],
      handler: (): ToolResult => ({
        content: textContent("plain result with no annotations"),
        isError: false,
      }),
    };

    const engine = makeEngine(model, tools);
    await engine.run(
      defaultConfig,
      "",
      [{ role: "user", content: [{ type: "text", text: "Go" }] }],
      tools.schemas,
    );

    expect(feedbackContent).toBe("plain result with no annotations");
  });

  it("includes content with audience ['user', 'assistant']", async () => {
    let feedbackContent = "";
    let callCount = 0;
    const model = createMockModel((options) => {
      callCount++;
      if (callCount === 1) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "call_1",
              toolName: "test__both",
              input: JSON.stringify({}),
            },
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }
      const lastMsg = options.prompt[options.prompt.length - 1]!;
      if (lastMsg.role === "tool" && Array.isArray(lastMsg.content)) {
        const part = lastMsg.content[0] as { output?: { value?: string } };
        feedbackContent = part.output?.value ?? "";
      }
      return {
        content: [{ type: "text", text: "Done" }],
        inputTokens: 10,
        outputTokens: 5,
      };
    });

    const tools = {
      schemas: [{ name: "test__both", description: "Both", inputSchema: {} }],
      handler: (): ToolResult => ({
        content: [
          {
            type: "text",
            text: "shared content",
            annotations: { audience: ["user", "assistant"] },
          },
        ],
        isError: false,
      }),
    };

    const engine = makeEngine(model, tools);
    await engine.run(
      defaultConfig,
      "",
      [{ role: "user", content: [{ type: "text", text: "Go" }] }],
      tools.schemas,
    );

    expect(feedbackContent).toBe("shared content");
  });

  it("sends full unfiltered content in tool.done events", async () => {
    const events: EngineEvent[] = [];
    const sink: EventSink = { emit: (e) => events.push(e) };

    let callCount = 0;
    const model = createMockModel(() => {
      callCount++;
      if (callCount === 1) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "call_1",
              toolName: "test__render",
              input: JSON.stringify({}),
            },
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }
      return {
        content: [{ type: "text", text: "Done" }],
        inputTokens: 10,
        outputTokens: 5,
      };
    });

    const toolSchemas: ToolSchema[] = [
      {
        name: "test__render",
        description: "Render",
        inputSchema: {},
        meta: { ui: { resourceUri: "ui://test/viewer" } },
      },
    ];

    const engine = new AgentEngine(
      model,
      new StaticToolRouter(toolSchemas, () => ({
        content: [
          { type: "text", text: "summary" },
          { type: "text", text: "user-data", annotations: { audience: ["user"] } },
        ],
        isError: false,
      })),
      sink,
    );

    await engine.run(
      defaultConfig,
      "",
      [{ role: "user", content: [{ type: "text", text: "Go" }] }],
      toolSchemas,
    );

    // tool.done should have the full result (unfiltered) since it has resourceUri
    const toolDone = events.find((e) => e.type === "tool.done");
    expect(toolDone).toBeDefined();
    expect(toolDone!.data.result).toBeDefined();
  });
});

// NOTE: Task-augmented execution is an McpSource-internal concern (the SDK's
// `client.experimental.tasks.callToolStream` API) and is covered in
// `test/unit/mcp-source-tasks.test.ts`.

// ---------------------------------------------------------------------------
// Error path coverage — message sanitization edge cases
// ---------------------------------------------------------------------------

describe("message sanitization", () => {
  it("filters out empty text blocks from assistant messages", async () => {
    let capturedPrompt: LanguageModelV4Message[] = [];
    const model = createMockModel((options) => {
      capturedPrompt = options.prompt;
      return {
        content: [{ type: "text", text: "ok" }],
        inputTokens: 10,
        outputTokens: 5,
      };
    });

    const engine = new AgentEngine(
      model,
      new StaticToolRouter([], () => ({ content: textContent(""), isError: false })),
      new NoopEventSink(),
    );

    // Message with empty text blocks that should be filtered
    await engine.run(
      defaultConfig,
      "",
      [
        {
          role: "assistant",
          content: [
            { type: "text", text: "" },
            { type: "text", text: "actual content" },
          ],
        } as LanguageModelV4Message,
        { role: "user", content: [{ type: "text", text: "Hello" }] },
      ],
      [],
    );

    // The assistant message should have the empty block filtered
    const assistantMsg = capturedPrompt.find((m) => m.role === "assistant");
    expect(assistantMsg).toBeDefined();
    const content = assistantMsg!.content as Array<{ type: string; text?: string }>;
    expect(content.every((c) => c.type !== "text" || (c.text && c.text.length > 0))).toBe(true);
  });

  it("replaces all-empty content with (empty) placeholder", async () => {
    let capturedPrompt: LanguageModelV4Message[] = [];
    const model = createMockModel((options) => {
      capturedPrompt = options.prompt;
      return {
        content: [{ type: "text", text: "ok" }],
        inputTokens: 10,
        outputTokens: 5,
      };
    });

    const engine = new AgentEngine(
      model,
      new StaticToolRouter([], () => ({ content: textContent(""), isError: false })),
      new NoopEventSink(),
    );

    // Message where all content is empty text — should become "(empty)"
    await engine.run(
      defaultConfig,
      "",
      [
        {
          role: "assistant",
          content: [{ type: "text", text: "" }],
        } as LanguageModelV4Message,
        { role: "user", content: [{ type: "text", text: "Hello" }] },
      ],
      [],
    );

    const assistantMsg = capturedPrompt.find((m) => m.role === "assistant");
    expect(assistantMsg).toBeDefined();
    const content = assistantMsg!.content as Array<{ type: string; text?: string }>;
    expect(content).toHaveLength(1);
    expect(content[0]!.text).toBe("(empty)");
  });

  it("passes system messages through unchanged", async () => {
    let capturedPrompt: LanguageModelV4Message[] = [];
    const model = createMockModel((options) => {
      capturedPrompt = options.prompt;
      return {
        content: [{ type: "text", text: "ok" }],
        inputTokens: 10,
        outputTokens: 5,
      };
    });

    const engine = new AgentEngine(
      model,
      new StaticToolRouter([], () => ({ content: textContent(""), isError: false })),
      new NoopEventSink(),
    );

    await engine.run(
      defaultConfig,
      "System prompt here",
      [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
      [],
    );

    const systemMsg = capturedPrompt.find((m) => m.role === "system");
    expect(systemMsg).toBeDefined();
    expect(typeof systemMsg!.content).toBe("string");
    expect(systemMsg!.content).toBe("System prompt here");
  });
});

// ---------------------------------------------------------------------------
// Error path coverage — cache breakpoint edge cases
// ---------------------------------------------------------------------------

describe("cache breakpoint edge cases", () => {
  it("handles messages with no user message (all assistant)", async () => {
    let capturedPrompt: LanguageModelV4Message[] = [];
    const model = createMockModel((options) => {
      capturedPrompt = options.prompt;
      return {
        content: [{ type: "text", text: "ok" }],
        inputTokens: 10,
        outputTokens: 5,
      };
    });

    const engine = new AgentEngine(
      model,
      new StaticToolRouter([], () => ({ content: textContent(""), isError: false })),
      new NoopEventSink(),
    );

    // Only pass assistant messages — no user message to add breakpoint to.
    // The engine should still work without crashing.
    await engine.run(
      defaultConfig,
      "",
      [
        {
          role: "assistant",
          content: [{ type: "text", text: "prior turn" }],
        } as LanguageModelV4Message,
        { role: "user", content: [{ type: "text", text: "Hello" }] },
      ],
      [],
    );

    // Should complete normally
    expect(capturedPrompt.length).toBeGreaterThan(0);
  });

  it("handles empty message array", async () => {
    const engine = makeEngine();
    // Empty messages — model should still be called
    const result = await engine.run(defaultConfig, "System prompt", [], []);
    // Echo model with no user message still returns something
    expect(result.stopReason).toBe("complete");
  });
});

// ---------------------------------------------------------------------------
// Tool schemas declaring a JSON Schema dialect other than draft-07
// ---------------------------------------------------------------------------

describe("tool schema dialect", () => {
  for (const [label, dialect] of [
    ["2020-12", "https://json-schema.org/draft/2020-12/schema"],
    ["an unknown dialect", "http://json-schema.org/draft-04/schema#"],
  ] as const) {
    it(`dispatches a call to a tool whose schema declares ${label} without ending the run`, async () => {
      let handlerCalls = 0;
      let callCount = 0;
      const model = createMockModel(() => {
        callCount++;
        if (callCount === 1) {
          return {
            content: [
              {
                type: "tool-call",
                toolCallId: "call_1",
                toolName: "test__lookup",
                input: JSON.stringify({ q: "x" }),
              },
            ],
            inputTokens: 10,
            outputTokens: 5,
          };
        }
        return { content: [{ type: "text", text: "Done" }], inputTokens: 10, outputTokens: 5 };
      });
      const schemas = [
        {
          name: "test__lookup",
          description: "Lookup",
          inputSchema: {
            $schema: dialect,
            type: "object",
            properties: { q: { type: "string" } },
            required: ["q"],
          },
        },
      ];
      const handler = (): ToolResult => {
        handlerCalls++;
        return { content: textContent("found"), isError: false };
      };
      const events: EngineEvent[] = [];
      const engine = new AgentEngine(model, new StaticToolRouter(schemas, handler), {
        emit: (e) => events.push(e),
      });

      const result = await engine.run(
        defaultConfig,
        "",
        [{ role: "user", content: [{ type: "text", text: "Go" }] }],
        schemas,
      );

      expect(events.find((e) => e.type === "run.error")).toBeUndefined();
      expect(handlerCalls).toBe(1);
      expect(result.toolCalls[0]!.ok).toBe(true);
      expect(result.stopReason).toBe("complete");
    });
  }
});

// ---------------------------------------------------------------------------
// Error path coverage — malformed tool call input
// ---------------------------------------------------------------------------

describe("malformed tool call input", () => {
  it("recovers from unparseable JSON tool input instead of aborting the run", async () => {
    let handlerCalls = 0;
    let callCount = 0;
    const model = createMockModel(() => {
      callCount++;
      if (callCount === 1) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "call_bad",
              toolName: "test__noop",
              input: "not-valid-json{{{",
            },
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }
      return {
        content: [{ type: "text", text: "Recovered" }],
        inputTokens: 10,
        outputTokens: 5,
      };
    });

    const tools = {
      schemas: [{ name: "test__noop", description: "No-op", inputSchema: {} }],
      handler: (): ToolResult => {
        handlerCalls++;
        return { content: textContent("ok"), isError: false };
      },
    };

    const events: EngineEvent[] = [];
    const sink: EventSink = { emit: (e) => events.push(e) };
    const engine = new AgentEngine(model, new StaticToolRouter(tools.schemas, tools.handler), sink);

    // Unparseable tool input must NOT throw out of the run. The engine feeds an
    // invalid-input result back (never invoking the handler) so the model can
    // correct on the next iteration — the run completes normally.
    let thrown: Error | null = null;
    let result: Awaited<ReturnType<typeof engine.run>> | undefined;
    try {
      result = await engine.run(
        defaultConfig,
        "",
        [{ role: "user", content: [{ type: "text", text: "Go" }] }],
        tools.schemas,
      );
    } catch (e) {
      thrown = e as Error;
    }

    expect(thrown).toBeNull();
    expect(events.find((e) => e.type === "run.error")).toBeUndefined();
    expect(handlerCalls).toBe(0);
    expect(result!.toolCalls).toHaveLength(1);
    expect(result!.toolCalls[0]!.ok).toBe(false);
    expect(result!.toolCalls[0]!.output).toContain("Invalid tool input");
    expect(result!.output).toBe("Recovered");
    expect(result!.stopReason).toBe("complete");
  });

  it("emits run.error event and re-throws on model failure", async () => {
    const model = createMockModel(() => {
      throw new Error("API connection refused");
    });

    const events: EngineEvent[] = [];
    const sink: EventSink = { emit: (e) => events.push(e) };

    const engine = new AgentEngine(
      model,
      new StaticToolRouter([], () => ({ content: textContent(""), isError: false })),
      sink,
    );

    let thrown: Error | null = null;
    try {
      await engine.run(
        defaultConfig,
        "",
        [{ role: "user", content: [{ type: "text", text: "Go" }] }],
        [],
      );
    } catch (e) {
      thrown = e as Error;
    }

    expect(thrown).not.toBeNull();
    expect(thrown!.message).toContain("API connection refused");

    const errorEvent = events.find((e) => e.type === "run.error");
    expect(errorEvent).toBeDefined();
    expect(errorEvent!.data.error).toContain("API connection refused");
  });

  describe("tool result size limit", () => {
    const bigToolSchema: ToolSchema = {
      name: "big_tool",
      description: "Returns a large result",
      inputSchema: { type: "object", properties: {} },
    };

    it("replaces oversized result with error", async () => {
      const oversized = "x".repeat(2_000_000);
      const engine = makeEngine(
        createEchoModel({
          responses: [
            {
              toolCalls: [{ toolCallId: "tc1", toolName: "big_tool", input: "{}" }],
            },
            { text: "done" },
          ],
        }),
        {
          schemas: [bigToolSchema],
          handler: () => ({
            content: [{ type: "text" as const, text: oversized }],
            isError: false,
          }),
        },
      );

      const result = await engine.run(
        { ...defaultConfig, maxToolResultSize: 1_000_000 },
        "",
        [{ role: "user", content: [{ type: "text", text: "go" }] }],
        [bigToolSchema],
      );

      expect(result.toolCalls).toHaveLength(1);
      expect(result.toolCalls[0]!.ok).toBe(false);
      expect(result.toolCalls[0]!.output).toContain("Tool result too large");
      expect(result.toolCalls[0]!.output).toContain("2,000,000");
    });

    it("passes through under-limit results", async () => {
      const normal = "x".repeat(500_000);
      const engine = makeEngine(
        createEchoModel({
          responses: [
            {
              toolCalls: [{ toolCallId: "tc1", toolName: "big_tool", input: "{}" }],
            },
            { text: "done" },
          ],
        }),
        {
          schemas: [bigToolSchema],
          handler: () => ({
            content: [{ type: "text" as const, text: normal }],
            isError: false,
          }),
        },
      );

      const result = await engine.run(
        { ...defaultConfig, maxToolResultSize: 1_000_000 },
        "",
        [{ role: "user", content: [{ type: "text", text: "go" }] }],
        [bigToolSchema],
      );

      expect(result.toolCalls).toHaveLength(1);
      expect(result.toolCalls[0]!.ok).toBe(true);
    });

    it("disables guard when maxToolResultSize is 0", async () => {
      const oversized = "x".repeat(2_000_000);
      const engine = makeEngine(
        createEchoModel({
          responses: [
            {
              toolCalls: [{ toolCallId: "tc1", toolName: "big_tool", input: "{}" }],
            },
            { text: "done" },
          ],
        }),
        {
          schemas: [bigToolSchema],
          handler: () => ({
            content: [{ type: "text" as const, text: oversized }],
            isError: false,
          }),
        },
      );

      const result = await engine.run(
        { ...defaultConfig, maxToolResultSize: 0 },
        "",
        [{ role: "user", content: [{ type: "text", text: "go" }] }],
        [bigToolSchema],
      );

      expect(result.toolCalls).toHaveLength(1);
      expect(result.toolCalls[0]!.ok).toBe(true);
    });

    it("respects custom maxToolResultSize", async () => {
      const text = "x".repeat(100);
      const engine = makeEngine(
        createEchoModel({
          responses: [
            {
              toolCalls: [{ toolCallId: "tc1", toolName: "big_tool", input: "{}" }],
            },
            { text: "done" },
          ],
        }),
        {
          schemas: [bigToolSchema],
          handler: () => ({
            content: [{ type: "text" as const, text }],
            isError: false,
          }),
        },
      );

      const result = await engine.run(
        { ...defaultConfig, maxToolResultSize: 50 },
        "",
        [{ role: "user", content: [{ type: "text", text: "go" }] }],
        [bigToolSchema],
      );

      expect(result.toolCalls).toHaveLength(1);
      expect(result.toolCalls[0]!.ok).toBe(false);
      expect(result.toolCalls[0]!.output).toContain("Tool result too large");
    });
  });

  describe("tool input schema validation", () => {
    const stringNameSchema: ToolSchema = {
      name: "test__greet",
      description: "Greets by name",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
    };

    it("returns error and skips execution when input violates schema", async () => {
      let toolExecuted = false;
      const model = createEchoModel({
        responses: [
          {
            toolCalls: [
              {
                toolCallId: "call_1",
                toolName: "test__greet",
                input: JSON.stringify({ name: 123 }),
              },
            ],
          },
          { text: "done" },
        ],
      });

      const engine = makeEngine(model, {
        schemas: [stringNameSchema],
        handler: () => {
          toolExecuted = true;
          return { content: textContent("hi"), isError: false };
        },
      });

      const result = await engine.run(
        defaultConfig,
        "",
        [{ role: "user", content: [{ type: "text", text: "Go" }] }],
        [stringNameSchema],
      );

      expect(toolExecuted).toBe(false);
      expect(result.toolCalls).toHaveLength(1);
      expect(result.toolCalls[0]!.ok).toBe(false);
      expect(result.toolCalls[0]!.output).toContain("Invalid tool input");
    });

    it("executes normally when input matches schema", async () => {
      let toolExecuted = false;
      const model = createEchoModel({
        responses: [
          {
            toolCalls: [
              {
                toolCallId: "call_1",
                toolName: "test__greet",
                input: JSON.stringify({ name: "Alice" }),
              },
            ],
          },
          { text: "done" },
        ],
      });

      const engine = makeEngine(model, {
        schemas: [stringNameSchema],
        handler: () => {
          toolExecuted = true;
          return { content: textContent("Hello Alice"), isError: false };
        },
      });

      const result = await engine.run(
        defaultConfig,
        "",
        [{ role: "user", content: [{ type: "text", text: "Go" }] }],
        [stringNameSchema],
      );

      expect(toolExecuted).toBe(true);
      expect(result.toolCalls).toHaveLength(1);
      expect(result.toolCalls[0]!.ok).toBe(true);
    });

    it("executes normally when tool has no schema constraints", async () => {
      const noConstraintSchema: ToolSchema = {
        name: "test__anything",
        description: "Accepts anything",
        inputSchema: { type: "object" },
      };

      let toolExecuted = false;
      const model = createEchoModel({
        responses: [
          {
            toolCalls: [
              {
                toolCallId: "call_1",
                toolName: "test__anything",
                input: JSON.stringify({ foo: 42 }),
              },
            ],
          },
          { text: "done" },
        ],
      });

      const engine = makeEngine(model, {
        schemas: [noConstraintSchema],
        handler: () => {
          toolExecuted = true;
          return { content: textContent("ok"), isError: false };
        },
      });

      const result = await engine.run(
        defaultConfig,
        "",
        [{ role: "user", content: [{ type: "text", text: "Go" }] }],
        [noConstraintSchema],
      );

      expect(toolExecuted).toBe(true);
      expect(result.toolCalls).toHaveLength(1);
      expect(result.toolCalls[0]!.ok).toBe(true);
    });

    it("validation error message includes field and type mismatch details", async () => {
      const model = createEchoModel({
        responses: [
          {
            toolCalls: [
              {
                toolCallId: "call_1",
                toolName: "test__greet",
                input: JSON.stringify({ name: 123 }),
              },
            ],
          },
          { text: "done" },
        ],
      });

      const engine = makeEngine(model, {
        schemas: [stringNameSchema],
        handler: () => ({ content: textContent("hi"), isError: false }),
      });

      const result = await engine.run(
        defaultConfig,
        "",
        [{ role: "user", content: [{ type: "text", text: "Go" }] }],
        [stringNameSchema],
      );

      expect(result.toolCalls[0]!.output).toContain("name");
      expect(result.toolCalls[0]!.output).toContain("string");
    });
  });

  describe("unknown tool arguments", () => {
    // The shape FastMCP generates from a Python signature: declared
    // properties, no `additionalProperties`, so JSON Schema alone admits any key.
    const settingsSchema: ToolSchema = {
      name: "acme__update_settings",
      description: "Update workspace settings",
      inputSchema: {
        type: "object",
        properties: {
          domain_purchasing: { type: "boolean", description: "Allow buying domains" },
          mail_provider: { type: "string", enum: ["smtp", "ses"] },
          tags: { type: "array", items: { type: "string" } },
        },
        required: ["domain_purchasing"],
      },
    };

    /** Run one model call to `schema.name` with `input`; report whether the handler ran. */
    async function callOnce(schema: ToolSchema, input: Record<string, unknown>) {
      let executed = false;
      const model = createEchoModel({
        responses: [
          {
            toolCalls: [
              { toolCallId: "call_1", toolName: schema.name, input: JSON.stringify(input) },
            ],
          },
          { text: "done" },
        ],
      });
      const engine = makeEngine(model, {
        schemas: [schema],
        handler: () => {
          executed = true;
          return { content: textContent("ok"), isError: false };
        },
      });
      const result = await engine.run(
        defaultConfig,
        "",
        [{ role: "user", content: [{ type: "text", text: "Go" }] }],
        [schema],
      );
      return { executed, call: result.toolCalls[0]! };
    }

    it("rejects an undeclared key, naming it first and then every declared argument", async () => {
      const lines: Array<{ msg: string; fields: unknown }> = [];
      const original = log.info;
      (log as { info: (m: string, f?: unknown) => void }).info = (msg, fields) =>
        lines.push({ msg, fields });
      let outcome: Awaited<ReturnType<typeof callOnce>>;
      try {
        outcome = await callOnce(settingsSchema, {
          buy_domains_enabled: true,
          email_provider: "ses",
        });
      } finally {
        (log as { info: typeof original }).info = original;
      }

      expect(outcome.executed).toBe(false);
      expect(outcome.call.ok).toBe(false);
      const output = outcome.call.output;
      expect(output).toContain('"buy_domains_enabled", "email_provider"');
      expect(output.indexOf("buy_domains_enabled")).toBeLessThan(output.indexOf("Valid arguments"));
      expect(output).toContain("- domain_purchasing (boolean, required): Allow buying domains");
      expect(output).toContain('- mail_provider (string, one of "smtp", "ses")');
      expect(output).toContain("- tags (array of string)");
      expect(lines).toContainEqual({
        msg: "[engine] invalid_input.unknown_keys",
        fields: { tool: "acme__update_settings", keys: ["buy_domains_enabled", "email_provider"] },
      });
    });

    it("dispatches a call that uses only declared keys", async () => {
      const outcome = await callOnce(settingsSchema, { domain_purchasing: true });
      expect(outcome.executed).toBe(true);
      expect(outcome.call.ok).toBe(true);
    });

    it("says so when the tool declares no arguments", async () => {
      const outcome = await callOnce(
        {
          name: "acme__ping",
          description: "Ping",
          inputSchema: { type: "object", properties: {} },
        },
        { verbose: true },
      );
      expect(outcome.executed).toBe(false);
      expect(outcome.call.output).toContain("This tool takes no arguments.");
    });

    const openSchemas: Array<[string, Record<string, unknown>]> = [
      ["additionalProperties: true", { additionalProperties: true }],
      ["an additionalProperties schema", { additionalProperties: { type: "string" } }],
      ["patternProperties", { patternProperties: { "^x_": { type: "string" } } }],
      ["unevaluatedProperties: true", { unevaluatedProperties: true }],
      [
        "if/then",
        // biome-ignore lint/suspicious/noThenProperty: `then` is a JSON Schema keyword here, not a thenable.
        { if: { required: ["a"] }, then: { properties: { x_extra: { type: "string" } } } },
      ],
      [
        "dependentSchemas",
        { dependentSchemas: { a: { properties: { x_extra: { type: "string" } } } } },
      ],
      ["dependencies", { dependencies: { a: { properties: { x_extra: { type: "string" } } } } }],
      [
        "a $ref inside an allOf branch",
        { allOf: [{ $ref: "#/$defs/extra" }], $defs: { extra: {} } },
      ],
    ];
    for (const [label, opener] of openSchemas) {
      it(`passes an undeclared key when the schema opens the key set with ${label}`, async () => {
        const outcome = await callOnce(
          {
            name: "acme__open",
            description: "Open",
            inputSchema: { type: "object", properties: { a: { type: "string" } }, ...opener },
          },
          { a: "1", x_extra: "2" },
        );
        expect(outcome.executed).toBe(true);
      });
    }

    it("accepts a key declared only in an allOf branch", async () => {
      const outcome = await callOnce(
        {
          name: "acme__composed",
          description: "Composed",
          inputSchema: {
            type: "object",
            properties: { a: { type: "string" } },
            allOf: [{ properties: { b: { type: "string" } }, required: ["b"] }],
          },
        },
        { a: "1", b: "2" },
      );
      expect(outcome.executed).toBe(true);
    });

    it("accepts a key declared in an anyOf branch of a root-composed schema", async () => {
      const outcome = await callOnce(
        {
          name: "acme__either",
          description: "Either",
          inputSchema: {
            type: "object",
            anyOf: [
              { properties: { id: { type: "string" } }, required: ["id"] },
              { properties: { slug: { type: "string" } }, required: ["slug"] },
            ],
          },
        },
        { slug: "s" },
      );
      expect(outcome.executed).toBe(true);
    });

    it("accepts a key declared only in a oneOf branch, and refuses one no branch declares", async () => {
      const schema = {
        name: "acme__oneof",
        description: "One of",
        inputSchema: {
          type: "object",
          oneOf: [
            { properties: { id: { type: "string" } }, required: ["id"] },
            { properties: { slug: { type: "string" } }, required: ["slug"] },
          ],
        },
      };
      expect((await callOnce(schema, { id: "i" })).executed).toBe(true);
      const refused = await callOnce(schema, { name: "n" });
      expect(refused.executed).toBe(false);
      expect(refused.call.output).toContain('no argument named "name"');
    });

    it("leaves a root $ref schema to plain validation", async () => {
      const outcome = await callOnce(
        {
          name: "acme__ref",
          description: "Ref",
          inputSchema: {
            $ref: "#/$defs/Args",
            $defs: { Args: { type: "object", properties: { a: { type: "string" } } } },
          },
        },
        { a: "1", other: 2 },
      );
      expect(outcome.executed).toBe(true);
    });

    it("validates a tool called in the same message that promotes it", async () => {
      const promoted: ToolSchema = { ...settingsSchema, name: "acme__promoted" };
      const manageTools: ToolSchema = {
        name: "nb__manage_tools",
        description: "Patch tool list",
        inputSchema: MANAGE_TOOLS_INPUT,
      };
      const model = createEchoModel({
        responses: [
          {
            toolCalls: [
              {
                toolCallId: "call_manage",
                toolName: "nb__manage_tools",
                input: JSON.stringify({ add: ["acme__promoted"] }),
              },
              {
                toolCallId: "call_promoted",
                toolName: "acme__promoted",
                input: JSON.stringify({ buy_domains_enabled: true }),
              },
            ],
          },
          { text: "done" },
        ],
      });
      let activeControls: ToolPromotionControls | null = null;
      const executed: string[] = [];
      const engine = makeEngine(model, {
        schemas: [manageTools, promoted],
        handler: async (call) => {
          executed.push(call.name);
          if (call.name === "nb__manage_tools") {
            for (const name of (call.input.add as string[]) ?? [])
              await activeControls?.addTool(name);
          }
          return { content: textContent("ok"), isError: false };
        },
      });

      const result = await engine.run(
        {
          ...defaultConfig,
          toolPromotion: {
            isToolEligible: () => true,
            registerControls: (controls) => {
              activeControls = controls;
              return () => {
                activeControls = null;
              };
            },
          },
        },
        "",
        [{ role: "user", content: [{ type: "text", text: "Go" }] }],
        [manageTools],
      );

      expect(executed).toEqual(["nb__manage_tools"]);
      const promotedCall = result.toolCalls.find((c) => c.name === "acme__promoted")!;
      expect(promotedCall.ok).toBe(false);
      expect(promotedCall.output).toContain('"buy_domains_enabled"');
      expect(promotedCall.output).toContain("domain_purchasing (boolean, required)");
    });
  });

  describe("input validation precedes the confirmation gate", () => {
    // A privileged tool: the privilege hook asks the gate before it runs.
    const createSkill: ToolSchema = {
      name: "skills__create",
      description: "Create a skill",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          scope: { type: "string", enum: ["workspace", "platform"] },
          triggers: { type: "array", items: { type: "string" } },
        },
        required: ["name", "scope"],
      },
    };

    /** One model call to skills__create through the privilege hook; records what the gate was asked and what ran. */
    async function callThroughGate(
      input: Record<string, unknown>,
      opts: { rewrite?: (call: ToolCall) => ToolCall } = {},
    ) {
      const confirmed: Array<Record<string, unknown>> = [];
      const gate: ConfirmationGate = {
        supportsInteraction: true,
        confirm: async (_description, details) => {
          confirmed.push(details);
          return true;
        },
      };
      const privilegeHook = createPrivilegeHook(gate, new NoopEventSink());
      const executed: Array<Record<string, unknown>> = [];
      const model = createEchoModel({
        responses: [
          {
            toolCalls: [
              { toolCallId: "call_1", toolName: createSkill.name, input: JSON.stringify(input) },
            ],
          },
          { text: "done" },
        ],
      });
      const engine = makeEngine(model, {
        schemas: [createSkill],
        handler: (call) => {
          executed.push(call.input);
          return { content: textContent("ok"), isError: false };
        },
      });
      const result = await engine.run(
        {
          ...defaultConfig,
          hooks: {
            beforeToolCall: async (call) => {
              const gated = await privilegeHook(call);
              return gated && opts.rewrite ? opts.rewrite(gated) : gated;
            },
          },
        },
        "",
        [{ role: "user", content: [{ type: "text", text: "Go" }] }],
        [createSkill],
      );
      return { confirmed, executed, call: result.toolCalls[0]! };
    }

    it("never asks to confirm a call with an undeclared argument", async () => {
      const outcome = await callThroughGate({ name: "n", scope: "workspace", owner: "x" });
      expect(outcome.confirmed).toEqual([]);
      expect(outcome.executed).toEqual([]);
      expect(outcome.call.ok).toBe(false);
      expect(outcome.call.output).toContain('has no argument named "owner"');
    });

    it("never asks to confirm a call that fails schema validation", async () => {
      const outcome = await callThroughGate({ name: "n", scope: "everywhere" });
      expect(outcome.confirmed).toEqual([]);
      expect(outcome.executed).toEqual([]);
      expect(outcome.call.output).toContain("Invalid tool input");
    });

    it("asks to confirm a valid call with the coerced input, and dispatches that input", async () => {
      const outcome = await callThroughGate({
        name: "n",
        scope: "workspace",
        triggers: JSON.stringify(["a", "b"]),
      });
      const coerced = { name: "n", scope: "workspace", triggers: ["a", "b"] };
      expect(outcome.confirmed).toEqual([coerced]);
      expect(outcome.executed).toEqual([coerced]);
      expect(outcome.call.ok).toBe(true);
    });

    it("checks a call the hook rewrites before dispatching it", async () => {
      const outcome = await callThroughGate(
        { name: "n", scope: "workspace" },
        { rewrite: (call) => ({ ...call, input: { ...call.input, owner: "x" } }) },
      );
      expect(outcome.confirmed).toHaveLength(1);
      expect(outcome.executed).toEqual([]);
      expect(outcome.call.output).toContain('has no argument named "owner"');
    });
  });

  describe("context-overflow recovery", () => {
    it("re-invokes transformContext with overflowAttempt=1 and retries once on a context-overflow error", async () => {
      let callCount = 0;
      const recordedAttempts: Array<number | undefined> = [];
      const events: EngineEvent[] = [];
      const recordingSink: EventSink = {
        emit(e: EngineEvent) {
          events.push(e);
        },
      };

      // First call throws an Anthropic-shaped overflow error; second succeeds.
      const model = createMockModel(() => {
        callCount += 1;
        if (callCount === 1) {
          throw Object.assign(new Error("prompt is too long: 1257504 tokens > 1000000 maximum"), {
            status: 400,
          });
        }
        return {
          content: [{ type: "text", text: "recovered" }],
        };
      });

      const engine = new AgentEngine(
        model,
        new StaticToolRouter([], () => ({ content: textContent(""), isError: false })),
        recordingSink,
      );

      const result = await engine.run(
        {
          ...defaultConfig,
          hooks: {
            transformContext: (msgs, opts) => {
              recordedAttempts.push(opts?.overflowAttempt);
              return { messages: msgs, mandatoryOverBudget: false };
            },
          },
        },
        "",
        [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
        [],
      );

      // The model was called twice: once that overflowed, once that succeeded.
      expect(callCount).toBe(2);

      // transformContext got called twice — once at overflowAttempt=0
      // (or undefined), once at overflowAttempt=1.
      expect(recordedAttempts).toEqual([0, 1]);

      // The recovery event was emitted exactly once with attempt=1.
      const recoveryEvents = events.filter((e) => e.type === "context.overflow_recovery");
      expect(recoveryEvents).toHaveLength(1);
      expect(recoveryEvents[0]!.data).toMatchObject({ attempt: 1 });

      // The run succeeded with the second call's output.
      expect(result.output).toBe("recovered");
      expect(result.stopReason).toBe("complete");
    });

    it("skips a futile retry when the anchor and latest atomic group exceed the budget", async () => {
      let callCount = 0;
      let transformCount = 0;
      const events: EngineEvent[] = [];
      const model = createMockModel(() => {
        callCount += 1;
        throw Object.assign(new Error("prompt is too long: required context exceeds limit"), {
          status: 400,
        });
      });
      const engine = makeEngine(model, undefined, { emit: (event) => events.push(event) });
      const transform = buildTransformContext(5, "anthropic");
      const history: LanguageModelV4Message[] = [
        { role: "user", content: [{ type: "text", text: "x".repeat(2_000) }] },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "call_1", toolName: "read_file", input: {} }],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "call_1",
              toolName: "read_file",
              output: { type: "text", value: "y".repeat(2_000) },
            },
          ],
        },
      ];

      await expect(
        engine.run(
          {
            ...defaultConfig,
            hooks: {
              transformContext: (messages, opts) => {
                transformCount += 1;
                return transform(messages, opts);
              },
            },
          },
          "",
          history,
          [],
        ),
      ).rejects.toThrow(/cannot fit/i);

      expect(callCount).toBe(1);
      expect(transformCount).toBe(1);
      expect(events.filter((event) => event.type === "context.overflow_recovery")).toHaveLength(0);
      expect(events.filter((event) => event.type === "llm.error")).toHaveLength(1);
      const runErrors = events.filter((event) => event.type === "run.error");
      expect(runErrors).toHaveLength(1);
      expect(runErrors[0]?.data.error).toMatch(/cannot fit/i);
    });

    it("lets the provider accept a mandatory-over-budget token estimate", async () => {
      let callCount = 0;
      const model = createMockModel(() => {
        callCount += 1;
        return { content: [{ type: "text", text: "accepted" }] };
      });
      const history: LanguageModelV4Message[] = [
        { role: "user", content: [{ type: "text", text: "x".repeat(2_000) }] },
      ];

      const result = await makeEngine(model).run(
        {
          ...defaultConfig,
          hooks: { transformContext: buildTransformContext(5, "anthropic") },
        },
        "",
        history,
        [],
      );

      expect(callCount).toBe(1);
      expect(result.output).toBe("accepted");
      expect(result.stopReason).toBe("complete");
    });

    it("propagates the original overflow error after a single recovery attempt fails", async () => {
      let callCount = 0;
      const model = createMockModel(() => {
        callCount += 1;
        // Both calls overflow.
        throw Object.assign(new Error("prompt is too long: still too big"), { status: 400 });
      });

      const engine = new AgentEngine(
        model,
        new StaticToolRouter([], () => ({ content: textContent(""), isError: false })),
        new NoopEventSink(),
      );

      await expect(
        engine.run(
          {
            ...defaultConfig,
            hooks: { transformContext: (msgs) => msgs },
          },
          "",
          [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
          [],
        ),
      ).rejects.toThrow(/prompt is too long/);

      // Two model calls: the original + one recovery attempt.
      expect(callCount).toBe(2);
    });

    it("does NOT retry on a non-overflow error (auth, unrelated 400, etc.)", async () => {
      let callCount = 0;
      const model = createMockModel(() => {
        callCount += 1;
        throw Object.assign(new Error("invalid api key"), { status: 401 });
      });

      const engine = new AgentEngine(
        model,
        new StaticToolRouter([], () => ({ content: textContent(""), isError: false })),
        new NoopEventSink(),
      );

      await expect(
        engine.run(
          {
            ...defaultConfig,
            hooks: { transformContext: (msgs) => msgs },
          },
          "",
          [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
          [],
        ),
      ).rejects.toThrow(/Authentication failed/);

      // No recovery — the auth error is non-retryable and surfaces immediately.
      expect(callCount).toBe(1);
    });

    it("does NOT recover an overflow-shaped error from a call whose output already streamed", async () => {
      let callCount = 0;
      const model = createMockModel(() => {
        callCount += 1;
        // `retryable: false` is how a stream marks a failure after deltas
        // reached the client; recovering would re-stream them.
        throw Object.assign(new Error("prompt is too long: 1257504 tokens > 1000000 maximum"), {
          status: 400,
          retryable: false,
        });
      });

      const engine = new AgentEngine(
        model,
        new StaticToolRouter([], () => ({ content: textContent(""), isError: false })),
        new NoopEventSink(),
      );

      await expect(
        engine.run(
          {
            ...defaultConfig,
            hooks: { transformContext: (msgs) => msgs },
          },
          "",
          [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
          [],
        ),
      ).rejects.toThrow(/prompt is too long/);

      expect(callCount).toBe(1);
    });
  });

  describe("cancellation via config.signal", () => {
    it("aborts the loop between iterations when config.signal fires after a tool call", async () => {
      // Guards the orphan-and-write bug. Forwarding `config.signal`
      // only to `tools.execute` would let a run whose signal aborted
      // mid-flight have the current tool call honor it (good) but still
      // proceed to the NEXT LLM call, wasting a model round-trip and
      // generating downstream tool calls the caller no longer wants.
      // The engine checks the signal at the top of every iteration;
      // this test exercises that check end-to-end.
      const controller = new AbortController();
      let modelCalls = 0;
      const model = createMockModel(() => {
        modelCalls++;
        // Iteration 1: return a tool call.
        if (modelCalls === 1) {
          return {
            content: [
              {
                type: "tool-call",
                toolCallId: "call_1",
                toolName: "test__noop",
                input: JSON.stringify({}),
              },
            ],
            inputTokens: 10,
            outputTokens: 5,
          };
        }
        // Iteration 2 onward would yield text completion; but we
        // should never reach this because the abort check at the top
        // of iteration 2 throws first.
        return {
          content: [{ type: "text", text: "should not appear" }],
          inputTokens: 10,
          outputTokens: 5,
        };
      });

      let toolCallCount = 0;
      const engine = makeEngine(model, {
        schemas: [
          {
            name: "test__noop",
            description: "noop",
            inputSchema: { type: "object", properties: {} },
          },
        ],
        handler: () => {
          toolCallCount++;
          // Fire the signal right after the tool finishes. The engine's
          // iteration-boundary check should observe it before the next
          // LLM call. (Aborting BEFORE the tool runs would surface as
          // a tool-side abort; we deliberately abort post-tool to
          // exercise the between-iteration check the PR added.)
          controller.abort();
          return { content: textContent("noop"), isError: false };
        },
      });

      await expect(
        engine.run(
          { ...defaultConfig, signal: controller.signal },
          "",
          [{ role: "user", content: [{ type: "text", text: "go" }] }],
          [],
        ),
      ).rejects.toMatchObject({ name: "AbortError" });

      // Iteration 1 ran (model called once, tool called once) but
      // iteration 2's LLM call did NOT — the abort check stopped the
      // loop before the next round-trip.
      expect(modelCalls).toBe(1);
      expect(toolCallCount).toBe(1);
    });

    it("ends an aborted run with run.done stopReason cancelled, not run.error", async () => {
      // Stop is not a failure: the persisted terminal event must say the run
      // was cancelled so the transcript and the replayed history label it
      // honestly. The throw still propagates for the caller's abort handling.
      const controller = new AbortController();
      let modelCalls = 0;
      const model = createMockModel(() => {
        modelCalls++;
        if (modelCalls === 1) {
          return {
            content: [
              { type: "tool-call", toolCallId: "call_1", toolName: "test__noop", input: "{}" },
            ],
            inputTokens: 10,
            outputTokens: 5,
          };
        }
        // The user presses Stop while the second model call is in flight.
        controller.abort();
        throw new DOMException("The operation was aborted.", "AbortError");
      });
      const events: EngineEvent[] = [];
      const engine = makeEngine(
        model,
        {
          schemas: [
            {
              name: "test__noop",
              description: "noop",
              inputSchema: { type: "object", properties: {} },
            },
          ],
          handler: () => ({ content: textContent("noop"), isError: false }),
        },
        { emit: (e) => events.push(e) },
      );

      await expect(
        engine.run(
          { ...defaultConfig, signal: controller.signal },
          "",
          [{ role: "user", content: [{ type: "text", text: "go" }] }],
          [],
        ),
      ).rejects.toMatchObject({ name: "AbortError" });

      expect(events.find((e) => e.type === "run.error")).toBeUndefined();
      const done = events.filter((e) => e.type === "run.done");
      expect(done).toHaveLength(1);
      expect(done[0]!.data.stopReason).toBe("cancelled");
      expect(done[0]!.data.iterations).toBe(2);
      expect(typeof done[0]!.data.totalMs).toBe("number");
      expect(done[0]!.data.runId).toBe(events.find((e) => e.type === "run.start")!.data.runId);
    });

    it("emits run.done cancelled for a signal aborted before the first model call", async () => {
      const controller = new AbortController();
      controller.abort();
      const events: EngineEvent[] = [];
      const engine = makeEngine(undefined, undefined, { emit: (e) => events.push(e) });

      await expect(
        engine.run(
          { ...defaultConfig, signal: controller.signal },
          "",
          [{ role: "user", content: [{ type: "text", text: "go" }] }],
          [],
        ),
      ).rejects.toMatchObject({ name: "AbortError" });

      expect(events.find((e) => e.type === "run.error")).toBeUndefined();
      const done = events.find((e) => e.type === "run.done");
      expect(done?.data.stopReason).toBe("cancelled");
      expect(done?.data.iterations).toBe(1);
    });

    it("throws immediately when signal is already aborted on entry", async () => {
      // Pre-aborted signals should fail-fast on the first iteration's
      // boundary check, before any model call. Important for the
      // executor's cancellation contract: when the scheduler aborts a
      // run before it really starts, no LLM spend should accrue.
      const controller = new AbortController();
      controller.abort();

      let modelCalls = 0;
      const model = createMockModel(() => {
        modelCalls++;
        return {
          content: [{ type: "text", text: "should not run" }],
          inputTokens: 10,
          outputTokens: 5,
        };
      });
      const engine = makeEngine(model);

      await expect(
        engine.run(
          { ...defaultConfig, signal: controller.signal },
          "",
          [{ role: "user", content: [{ type: "text", text: "go" }] }],
          [],
        ),
      ).rejects.toMatchObject({ name: "AbortError" });

      expect(modelCalls).toBe(0);
    });

    it("threads run cancellation into model.doStream via a linked signal", async () => {
      // Regression for the in-flight LLM stream cancellation gap: the run
      // signal must reach the model call so AI SDK providers can abort the
      // underlying fetch. The engine passes a COMPOSED signal (run signal
      // ∨ per-call idle watchdog, see model/stream.ts), so it is not
      // identical to `config.signal` — but aborting the run must still abort
      // the signal the model received.
      const controller = new AbortController();
      let receivedSignal: AbortSignal | undefined;
      let linkedToRunSignal = false;
      const model = createMockModel((options) => {
        receivedSignal = options.abortSignal;
        // The engine's link is live during the call: aborting the run signal
        // flips the composed signal the model received, synchronously.
        controller.abort();
        linkedToRunSignal = receivedSignal?.aborted === true;
        return {
          content: [{ type: "text", text: "ok" }],
          inputTokens: 5,
          outputTokens: 5,
        };
      });
      const engine = makeEngine(model);

      await engine
        .run(
          { ...defaultConfig, signal: controller.signal },
          "",
          [{ role: "user", content: [{ type: "text", text: "go" }] }],
          [],
        )
        .catch(() => {
          // A mid-call abort may surface as an AbortError depending on where
          // the loop observes it; irrelevant here — we assert the linkage
          // captured inside the model call above.
        });

      expect(receivedSignal).toBeInstanceOf(AbortSignal);
      expect(receivedSignal).not.toBe(controller.signal);
      expect(linkedToRunSignal).toBe(true);
    });

    it("always supplies a valid abortSignal to doStream, even with no run signal", async () => {
      // The per-call idle watchdog owns the signal handed to `doStream`, so a
      // call always receives a real, non-aborted AbortSignal — there is no
      // "absent signal" shape anymore. (The watchdog needs a signal to abort a
      // stalled stream regardless of whether the caller threaded a run signal.)
      let optionsSeen: { abortSignal?: AbortSignal } | undefined;
      const model = createMockModel((options) => {
        optionsSeen = options;
        return {
          content: [{ type: "text", text: "ok" }],
          inputTokens: 5,
          outputTokens: 5,
        };
      });
      const engine = makeEngine(model);

      await engine.run(
        defaultConfig,
        "",
        [{ role: "user", content: [{ type: "text", text: "go" }] }],
        [],
      );

      expect(optionsSeen?.abortSignal).toBeInstanceOf(AbortSignal);
      expect(optionsSeen?.abortSignal?.aborted).toBe(false);
    });

    it("propagates a custom abort reason as the thrown error", async () => {
      // When the executor aborts with a specific Error (e.g. timeout),
      // the engine surfaces that reason through the throw — so the
      // scheduler can classify the failure correctly (timeout vs
      // generic cancel). Drift here would silently collapse all
      // cancellations into the same status.
      const controller = new AbortController();
      const customReason = new Error("Task foo timed out after 600s");
      controller.abort(customReason);

      const engine = makeEngine();

      await expect(
        engine.run(
          { ...defaultConfig, signal: controller.signal },
          "",
          [{ role: "user", content: [{ type: "text", text: "go" }] }],
          [],
        ),
      ).rejects.toThrow(/timed out after 600s/);
    });
  });
});

describe("AgentEngine — connector-skill surface-once (P4)", () => {
  const GMAIL_CANDIDATE = {
    name: "gmail",
    body: "Confirm the recipient before calling gmail__send.",
    scope: "connector",
    toolAffinity: ["gmail__*"],
  };

  /** Capture every `connector.skill.injected` event the engine emits. */
  function injectionSink(): {
    sink: EventSink;
    injected: EngineEventOf<"connector.skill.injected">[];
  } {
    const injected: EngineEventOf<"connector.skill.injected">[] = [];
    const sink: EventSink = {
      emit(event) {
        if (event.type === "connector.skill.injected") injected.push(event);
      },
    };
    return { sink, injected };
  }

  /** A model that calls the given tools on iteration 1, then stops. */
  function toolThenStop(
    calls: Array<{ id: string; name: string }>,
  ): ReturnType<typeof createMockModel> {
    let n = 0;
    return createMockModel(() => {
      n++;
      if (n === 1) {
        return {
          content: calls.map((c) => ({
            type: "tool-call" as const,
            toolCallId: c.id,
            toolName: c.name,
            input: "{}",
          })),
        };
      }
      return { content: [{ type: "text", text: "done" }] };
    });
  }

  const sendTool: ToolSchema = {
    name: "gmail__send",
    description: "Send an email",
    inputSchema: {},
  };
  const okHandler = () => ({ content: textContent("ok"), isError: false });

  it("emits one connector.skill.injected on the first matching tool call", async () => {
    const { sink, injected } = injectionSink();
    const engine = makeEngine(
      toolThenStop([{ id: "c1", name: "gmail__send" }]),
      { schemas: [sendTool], handler: okHandler },
      sink,
    );

    await engine.run(
      { ...defaultConfig, connectorSkillCandidates: [GMAIL_CANDIDATE] },
      "",
      [{ role: "user", content: [{ type: "text", text: "send mail" }] }],
      [sendTool],
    );

    expect(injected).toHaveLength(1);
    expect(injected[0]!.data.skillName).toBe("gmail");
    expect(injected[0]!.data.toolName).toBe("gmail__send");
    expect(injected[0]!.data.skillBody).toBe(GMAIL_CANDIDATE.body);
    expect(injected[0]!.data.scope).toBe("connector");
  });

  it("does not inject when the called tool matches no candidate affinity", async () => {
    const { sink, injected } = injectionSink();
    const otherTool: ToolSchema = { name: "calendar__list", description: "List", inputSchema: {} };
    const engine = makeEngine(
      toolThenStop([{ id: "c1", name: "calendar__list" }]),
      { schemas: [otherTool], handler: okHandler },
      sink,
    );

    await engine.run(
      { ...defaultConfig, connectorSkillCandidates: [GMAIL_CANDIDATE] },
      "",
      [{ role: "user", content: [{ type: "text", text: "list events" }] }],
      [otherTool],
    );

    expect(injected).toHaveLength(0);
  });

  it("does not re-inject when history already carries the synthetic marker (cross-run dedup)", async () => {
    const { sink, injected } = injectionSink();
    const engine = makeEngine(
      toolThenStop([{ id: "c1", name: "gmail__send" }]),
      { schemas: [sendTool], handler: okHandler },
      sink,
    );

    // A prior turn's reconstructed synthetic message rides the incoming
    // history: a provider message carrying a StoredMessage's `metadata`, which
    // the engine reads as the runtime's StoredMessages carry it.
    const priorInjection: HistoryMessage = {
      role: "assistant",
      content: [{ type: "text", text: "<connector-skill>...</connector-skill>" }],
      metadata: { synthetic: "connector_skill_injected", skill: "gmail" },
    };

    await engine.run(
      { ...defaultConfig, connectorSkillCandidates: [GMAIL_CANDIDATE] },
      "",
      [
        { role: "user", content: [{ type: "text", text: "send mail" }] },
        priorInjection,
        { role: "user", content: [{ type: "text", text: "send another" }] },
      ],
      [sendTool],
    );

    expect(injected).toHaveLength(0);
  });

  it("injects once when two matching tools are called in the same run (per-run dedup)", async () => {
    const { sink, injected } = injectionSink();
    const draftTool: ToolSchema = {
      name: "gmail__draft",
      description: "Draft an email",
      inputSchema: {},
    };
    const engine = makeEngine(
      toolThenStop([
        { id: "c1", name: "gmail__send" },
        { id: "c2", name: "gmail__draft" },
      ]),
      {
        schemas: [sendTool, draftTool],
        handler: okHandler,
      },
      sink,
    );

    await engine.run(
      { ...defaultConfig, connectorSkillCandidates: [GMAIL_CANDIDATE] },
      "",
      [{ role: "user", content: [{ type: "text", text: "send and draft" }] }],
      [sendTool, draftTool],
    );

    expect(injected).toHaveLength(1);
  });

  it("is inert when no candidates are configured", async () => {
    const { sink, injected } = injectionSink();
    const engine = makeEngine(
      toolThenStop([{ id: "c1", name: "gmail__send" }]),
      { schemas: [sendTool], handler: okHandler },
      sink,
    );

    await engine.run(
      defaultConfig,
      "",
      [{ role: "user", content: [{ type: "text", text: "send mail" }] }],
      [sendTool],
    );

    expect(injected).toHaveLength(0);
  });
});

describe("AgentEngine — connector skills bound by declared tool-affinity", () => {
  // Two skills one server publishes, as the runtime builds them: one declares
  // the tool it governs, the other declares nothing and keeps the whole server.
  const candidates = [
    synthesizeConnectorSkill({
      serverName: "acme",
      skillName: "writing",
      description: "How to draft email",
      body: "Write in the user's voice.",
      uri: "skill://writing/SKILL.md",
      toolAffinity: ["draft_email"],
    }),
    synthesizeConnectorSkill({
      serverName: "acme",
      skillName: "usage",
      description: "How to use acme",
      body: "General acme guidance.",
      uri: "skill://usage/SKILL.md",
    }),
  ].map((s) => ({
    name: s.manifest.name,
    body: s.body,
    scope: "provided",
    toolAffinity: s.manifest.toolAffinity ?? [],
  }));

  const schemas: ToolSchema[] = [
    { name: "nb__manage_tools", description: "Patch tool list", inputSchema: {} },
    { name: "acme__draft_email", description: "Draft", inputSchema: {} },
    { name: "acme__update_settings", description: "Settings", inputSchema: {} },
  ];

  /** Promote `toolName` on iteration 1, then stop; return the injected skill names. */
  async function injectedOnPromoting(toolName: string): Promise<string[]> {
    const injected: string[] = [];
    let controls: ToolPromotionControls | null = null;
    let n = 0;
    const model = createMockModel(() => {
      n++;
      if (n === 1) {
        return {
          content: [
            {
              type: "tool-call" as const,
              toolCallId: "promote",
              toolName: "nb__manage_tools",
              input: JSON.stringify({ add: [toolName] }),
            },
          ],
        };
      }
      return { content: [{ type: "text", text: "done" }] };
    });
    const engine = makeEngine(
      model,
      {
        schemas,
        handler: async (call) => {
          const add = (call.input.add as string[] | undefined) ?? [];
          const promoted: ToolPromotionResult[] = [];
          for (const name of add) promoted.push(await controls!.addTool(name));
          return {
            content: textContent("ok"),
            structuredContent: { promoted, released: [] },
            isError: false,
          };
        },
      },
      {
        emit(event) {
          if (event.type === "connector.skill.injected") injected.push(event.data.skillName);
        },
      },
    );
    await engine.run(
      {
        ...defaultConfig,
        connectorSkillCandidates: candidates,
        toolPromotion: {
          isToolEligible: () => true,
          registerControls: (c) => {
            controls = c;
            return () => {
              controls = null;
            };
          },
        },
      },
      "",
      [{ role: "user", content: [{ type: "text", text: "go" }] }],
      [schemas[0]!],
    );
    return injected;
  }

  it("injects a skill declaring draft_email on promoting <server>__draft_email", async () => {
    // One drain delivers by priority, then name.
    expect(await injectedOnPromoting("acme__draft_email")).toEqual([
      "connector:acme:usage",
      "connector:acme:writing",
    ]);
  });

  it("does not inject that skill on promoting <server>__update_settings; the undeclared one still fires", async () => {
    expect(await injectedOnPromoting("acme__update_settings")).toEqual(["connector:acme:usage"]);
  });
});

describe("AgentEngine — skill activation (nb__use_skill `_meta` marker)", () => {
  const GMAIL_CANDIDATE = {
    name: "gmail",
    body: "Confirm the recipient before calling gmail__send.",
    scope: "connector",
    toolAffinity: ["gmail__*"],
  };

  const useTool: ToolSchema = {
    name: "nb__use_skill",
    description: "Load a catalog skill",
    inputSchema: {},
  };
  const sendTool: ToolSchema = {
    name: "gmail__send",
    description: "Send an email",
    inputSchema: {},
  };

  /** Capture `skill.activated` + `connector.skill.injected` events. */
  function activationSink(): {
    sink: EventSink;
    activated: EngineEventOf<"skill.activated">[];
    injected: EngineEventOf<"connector.skill.injected">[];
  } {
    const activated: EngineEventOf<"skill.activated">[] = [];
    const injected: EngineEventOf<"connector.skill.injected">[] = [];
    const sink: EventSink = {
      emit(event) {
        if (event.type === "skill.activated") activated.push(event);
        if (event.type === "connector.skill.injected") injected.push(event);
      },
    };
    return { sink, activated, injected };
  }

  /** A tool router where `nb__use_skill` returns an activation-marked result. */
  function activationTools(marker: Record<string, unknown> = {}) {
    return {
      schemas: [useTool, sendTool],
      handler: (call: ToolCall): ToolResult => {
        if (call.name === "nb__use_skill") {
          return {
            content: textContent(
              "_gmail_ — scope: connector\n\n<activated-skill>...</activated-skill>",
            ),
            isError: false,
            _meta: {
              [SKILL_ACTIVATED_META_KEY]: {
                skillName: "gmail",
                scope: "connector",
                tokens: 12,
                ...marker,
              },
            },
          };
        }
        return { content: textContent("ok"), isError: false };
      },
    };
  }

  /** A model that emits one batch of tool calls per iteration, then stops. */
  function batchedCalls(
    batches: Array<Array<{ id: string; name: string }>>,
  ): ReturnType<typeof createMockModel> {
    let n = 0;
    return createMockModel(() => {
      const batch = batches[n];
      n++;
      if (batch) {
        return {
          content: batch.map((c) => ({
            type: "tool-call" as const,
            toolCallId: c.id,
            toolName: c.name,
            input: "{}",
          })),
        };
      }
      return { content: [{ type: "text", text: "done" }] };
    });
  }

  it("emits skill.activated with runId/toolCallId/name/scope/tokens on a marked result", async () => {
    const { sink, activated } = activationSink();
    const engine = makeEngine(
      batchedCalls([[{ id: "u1", name: "nb__use_skill" }]]),
      activationTools(),
      sink,
    );

    await engine.run(
      defaultConfig,
      "",
      [{ role: "user", content: [{ type: "text", text: "load the gmail skill" }] }],
      [useTool, sendTool],
    );

    expect(activated).toHaveLength(1);
    expect(activated[0]!.data.skillName).toBe("gmail");
    expect(activated[0]!.data.toolCallId).toBe("u1");
    expect(activated[0]!.data.scope).toBe("connector");
    expect(activated[0]!.data.tokens).toBe(12);
    expect(typeof activated[0]!.data.runId).toBe("string");
  });

  it("suppresses surface-once overlay injection for a skill activated earlier in the run", async () => {
    const { sink, activated, injected } = activationSink();
    const engine = makeEngine(
      batchedCalls([[{ id: "u1", name: "nb__use_skill" }], [{ id: "c1", name: "gmail__send" }]]),
      activationTools(),
      sink,
    );

    await engine.run(
      { ...defaultConfig, connectorSkillCandidates: [GMAIL_CANDIDATE] },
      "",
      [{ role: "user", content: [{ type: "text", text: "load then send" }] }],
      [useTool, sendTool],
    );

    // The activation delivered the body; the matching tool call afterwards
    // must NOT deliver a second copy through the overlay channel.
    expect(activated).toHaveLength(1);
    expect(injected).toHaveLength(0);
  });

  it("emits skill.activated once when the same skill is activated twice in one run", async () => {
    const { sink, activated } = activationSink();
    const engine = makeEngine(
      batchedCalls([[{ id: "u1", name: "nb__use_skill" }], [{ id: "u2", name: "nb__use_skill" }]]),
      activationTools(),
      sink,
    );

    await engine.run(
      defaultConfig,
      "",
      [{ role: "user", content: [{ type: "text", text: "load it twice" }] }],
      [useTool, sendTool],
    );

    expect(activated).toHaveLength(1);
    expect(activated[0]!.data.toolCallId).toBe("u1");
  });

  it("seeds the dedup set from a history activation marker (fallback scan)", async () => {
    const { sink, injected } = activationSink();
    const engine = makeEngine(
      batchedCalls([[{ id: "c1", name: "gmail__send" }]]),
      activationTools(),
      sink,
    );

    // A prior turn's reconstructed activation tool-result carries the marker
    // in message metadata (the runtime normally lifts it into
    // `alreadyInjectedConnectorSkills`; the engine's own scan is the fallback).
    const priorActivation: HistoryMessage = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "u0",
          toolName: "nb__use_skill",
          output: { type: "text", value: "<activated-skill>...</activated-skill>" },
        },
      ],
      metadata: { synthetic: "skill_activated", skill: "gmail" },
    };

    await engine.run(
      { ...defaultConfig, connectorSkillCandidates: [GMAIL_CANDIDATE] },
      "",
      [
        { role: "user", content: [{ type: "text", text: "load the skill" }] },
        priorActivation,
        { role: "user", content: [{ type: "text", text: "now send" }] },
      ],
      [useTool, sendTool],
    );

    expect(injected).toHaveLength(0);
  });

  it("ignores a malformed marker (no skillName) without emitting", async () => {
    const { sink, activated } = activationSink();
    const engine = makeEngine(
      batchedCalls([[{ id: "u1", name: "nb__use_skill" }]]),
      {
        schemas: [useTool],
        handler: (): ToolResult => ({
          content: textContent("body"),
          isError: false,
          _meta: { [SKILL_ACTIVATED_META_KEY]: { scope: "connector" } },
        }),
      },
      sink,
    );

    await engine.run(
      defaultConfig,
      "",
      [{ role: "user", content: [{ type: "text", text: "load" }] }],
      [useTool],
    );

    expect(activated).toHaveLength(0);
  });
});

describe("AgentEngine — promotion after a connector comes up mid-run", () => {
  const SEARCH: ToolSchema = {
    name: "nb__search",
    description: "Search",
    inputSchema: SEARCH_INPUT,
  };
  const MANAGE: ToolSchema = {
    name: "nb__manage_tools",
    description: "Patch tool list",
    inputSchema: MANAGE_TOOLS_INPUT,
  };
  const NEWS: ToolSchema = {
    name: "newsapi__get_top_headlines",
    description: "Get top headlines",
    inputSchema: { type: "object", properties: {} },
  };

  function toolCall(id: string, toolName: string, input: Record<string, unknown>) {
    return {
      content: [
        { type: "tool-call" as const, toolCallId: id, toolName, input: JSON.stringify(input) },
      ],
      inputTokens: 10,
      outputTokens: 5,
    };
  }
  const done = {
    content: [{ type: "text" as const, text: "Done" }],
    inputTokens: 10,
    outputTokens: 5,
  };

  /** A router over a mutable list, so a test can bring a connector up or down mid-run. */
  function promotionRun(
    model: LanguageModelV4,
    router: { availableTools(): Promise<ToolSchema[]> },
    onCall: (call: ToolCall) => ToolResult | undefined,
  ) {
    let controls: ToolPromotionControls | null = null;
    const promotions: ToolPromotionResult[] = [];
    const executed: string[] = [];
    const engine = new AgentEngine(
      model,
      {
        availableTools: () => router.availableTools(),
        execute: async (call) => {
          executed.push(call.name);
          if (call.name === "nb__manage_tools") {
            for (const n of (call.input.add as string[]) ?? []) {
              promotions.push(await controls!.addTool(n));
            }
            return { content: textContent("ok"), isError: false };
          }
          return onCall(call) ?? { content: textContent("ok"), isError: false };
        },
      },
      new NoopEventSink(),
    );
    const result = engine.run(
      {
        ...defaultConfig,
        toolPromotion: {
          isToolEligible: () => true,
          registerControls: (c) => {
            controls = c;
            return () => {
              controls = null;
            };
          },
        },
      },
      "",
      [{ role: "user", content: [{ type: "text", text: "go" }] }],
      [SEARCH, MANAGE],
    );
    return { result, promotions, executed };
  }

  it("promotes a tool whose connector came up after the run started", async () => {
    const routerTools: ToolSchema[] = [SEARCH, MANAGE];
    let n = 0;
    const model = createMockModel(() => {
      n++;
      if (n === 1) return toolCall("c1", "nb__search", { scope: "tools", query: "news" });
      if (n === 2) return toolCall("c2", "nb__manage_tools", { add: [NEWS.name] });
      if (n === 3) return toolCall("c3", NEWS.name, {});
      return done;
    });
    const run = promotionRun(
      model,
      new StaticToolRouter(routerTools, () => ({ content: [], isError: false })),
      (call) => {
        // The connector finishes reconnecting while the search runs.
        if (call.name === "nb__search") routerTools.push(NEWS);
        return undefined;
      },
    );
    await run.result;

    expect(run.promotions.map((p) => p.ok)).toEqual([true]);
    expect(run.executed).toContain(NEWS.name);
  });

  it("promotes a known tool name in the first iteration once its connector is up", async () => {
    const routerTools: ToolSchema[] = [SEARCH, MANAGE];
    let n = 0;
    const model = createMockModel(() => {
      n++;
      if (n === 1) {
        // Up after the run's opening listing, before the first tool call.
        routerTools.push(NEWS);
        return toolCall("c1", "nb__manage_tools", { add: [NEWS.name] });
      }
      return done;
    });
    const run = promotionRun(
      model,
      new StaticToolRouter(routerTools, () => ({ content: [], isError: false })),
      () => undefined,
    );
    await run.result;

    expect(run.promotions.map((p) => p.ok)).toEqual([true]);
  });

  it("keeps an app-only tool refused after its connector drops out of a refresh", async () => {
    const PANEL: ToolSchema = {
      name: "crm__panel",
      description: "App-only panel",
      inputSchema: { type: "object", properties: {} },
      meta: { ui: { visibility: ["app"] } },
    };
    const routerTools: ToolSchema[] = [SEARCH, MANAGE, PANEL];
    let n = 0;
    const model = createMockModel(() => {
      n++;
      if (n === 1) {
        routerTools.splice(routerTools.indexOf(PANEL), 1);
        // A miss forces a refresh that no longer lists the panel's connector.
        return toolCall("c1", "nb__manage_tools", { add: ["ghost__tool"] });
      }
      if (n === 2) return toolCall("c2", PANEL.name, {});
      return done;
    });
    const run = promotionRun(
      model,
      new StaticToolRouter(routerTools, () => ({ content: [], isError: false })),
      () => undefined,
    );
    await run.result;

    expect(run.promotions.map((p) => p.reason)).toEqual(["not_found"]);
    expect(run.executed).not.toContain(PANEL.name);
  });

  it("shares one refresh between concurrent misses in an iteration", async () => {
    const NEWS_B: ToolSchema = { ...NEWS, name: "newsapi__search" };
    let listings = 0;
    const router = {
      availableTools: async () => {
        listings++;
        if (listings === 1) return [SEARCH, MANAGE];
        // Slow enough that the second add arrives while the first waits.
        await new Promise((resolve) => setTimeout(resolve, 20));
        return [SEARCH, MANAGE, NEWS, NEWS_B];
      },
    };
    let n = 0;
    const model = createMockModel(() => {
      n++;
      if (n === 1) {
        return {
          content: [
            ...toolCall("c1", "nb__manage_tools", { add: [NEWS.name] }).content,
            ...toolCall("c2", "nb__manage_tools", { add: [NEWS_B.name] }).content,
          ],
          inputTokens: 10,
          outputTokens: 5,
        };
      }
      return done;
    });
    const run = promotionRun(model, router, () => undefined);
    await run.result;

    expect(run.promotions.map((p) => p.ok)).toEqual([true, true]);
    // The run-start listing plus one shared refresh.
    expect(listings).toBe(2);
  });

  it("keeps the run's lookups when a refresh fails", async () => {
    let listings = 0;
    const router = {
      availableTools: async () => {
        listings++;
        if (listings > 1) throw new Error("workspace store unavailable");
        return [SEARCH, MANAGE, NEWS];
      },
    };
    let n = 0;
    const model = createMockModel(() => {
      n++;
      if (n === 1) return toolCall("c1", "nb__manage_tools", { add: ["ghost__tool"] });
      if (n === 2) return toolCall("c2", "nb__manage_tools", { add: [NEWS.name] });
      return done;
    });
    const run = promotionRun(model, router, () => undefined);
    const result = await run.result;

    expect(run.promotions.map((p) => p.ok)).toEqual([false, true]);
    expect(result.stopReason).toBe("complete");
  });
});

describe("AgentEngine — a call runs only on a tool the run can list", () => {
  const MANAGE: ToolSchema = {
    name: "nb__manage_tools",
    description: "Patch tool list",
    inputSchema: MANAGE_TOOLS_INPUT,
  };
  const ACTION: ToolSchema = {
    name: "flaky__action",
    description: "An action",
    inputSchema: { type: "object", properties: {} },
  };
  const APP_ONLY_ACTION: ToolSchema = { ...ACTION, meta: { ui: { visibility: ["app"] } } };

  function callOnce(...names: string[]) {
    let n = 0;
    return createMockModel(() => {
      n++;
      if (n === 1) {
        return {
          content: names.map((toolName, i) => ({
            type: "tool-call" as const,
            toolCallId: `c${i}`,
            toolName,
            input: JSON.stringify(toolName === MANAGE.name ? { add: [ACTION.name] } : {}),
          })),
          inputTokens: 10,
          outputTokens: 5,
        };
      }
      return { content: [{ type: "text", text: "Done" }], inputTokens: 10, outputTokens: 5 };
    });
  }

  /** A router whose listing is `listing()` and whose execute runs any name, as a reconnecting source does. */
  function run(
    model: LanguageModelV4,
    listing: () => ToolSchema[],
    config: Partial<EngineConfig> = {},
    offered: ToolSchema[] = [],
  ) {
    const executed: string[] = [];
    let listings = 0;
    let controls: ToolPromotionControls | null = null;
    const engine = new AgentEngine(
      model,
      {
        availableTools: async () => {
          listings++;
          return listing();
        },
        execute: async (call) => {
          executed.push(call.name);
          if (call.name === MANAGE.name) {
            for (const name of (call.input.add as string[]) ?? []) await controls?.addTool(name);
          }
          return { content: textContent("ran"), isError: false };
        },
      },
      new NoopEventSink(),
    );
    const result = engine.run(
      {
        ...defaultConfig,
        toolPromotion: {
          isToolEligible: () => true,
          registerControls: (c) => {
            controls = c;
            return () => {
              controls = null;
            };
          },
        },
        ...config,
      },
      "",
      [{ role: "user", content: [{ type: "text", text: "go" }] }],
      offered,
    );
    return { result, executed, listings: () => listings };
  }

  it("refuses a tool the run cannot list, without running it", async () => {
    const r = run(callOnce(ACTION.name), () => []);
    const result = await r.result;

    expect(r.executed).toEqual([]);
    const call = result.toolCalls.find((c) => c.name === ACTION.name)!;
    expect(call.ok).toBe(false);
    expect(call.output).toContain("not in this run's tool list");
    // The run-start listing plus the one refresh the miss made.
    expect(r.listings()).toBe(2);
  });

  it("refuses a hallucinated name without reaching the router", async () => {
    const r = run(callOnce("nonexistent_tool"), () => [ACTION]);
    const result = await r.result;

    expect(r.executed).toEqual([]);
    expect(result.toolCalls[0]?.output).toContain("nb__search");
  });

  it("runs a model-visible tool whose connector lists again on the refresh", async () => {
    let up = false;
    const r = run(callOnce(ACTION.name), () => {
      const listed = up ? [ACTION] : [];
      up = true;
      return listed;
    });
    await r.result;

    expect(r.executed).toEqual([ACTION.name]);
  });

  it("refuses an app-only tool whose connector lists again on the refresh", async () => {
    let up = false;
    const r = run(callOnce(APP_ONLY_ACTION.name), () => {
      const listed = up ? [APP_ONLY_ACTION] : [];
      up = true;
      return listed;
    });
    const result = await r.result;

    expect(r.executed).toEqual([]);
    expect(result.toolCalls[0]?.output).toBe(`${ACTION.name} is not available to the agent.`);
  });

  it("refuses a call a hook renames to a tool the run cannot list", async () => {
    const r = run(callOnce(ACTION.name), () => [ACTION], {
      hooks: { beforeToolCall: (call) => ({ ...call, name: "ghost__action" }) },
    });
    const result = await r.result;

    expect(r.executed).toEqual([]);
    expect(result.toolCalls[0]?.output).toContain("ghost__action is not available to the agent");
  });

  it("runs a tool promoted earlier in the same message", async () => {
    // The tool's connector comes up after the run-start listing: the promotion's
    // refresh lists it, and the call after it in the same message runs.
    let listings = 0;
    const r = run(
      callOnce(MANAGE.name, ACTION.name),
      () => {
        listings++;
        return listings === 1 ? [MANAGE] : [MANAGE, ACTION];
      },
      {},
      [MANAGE],
    );
    await r.result;

    expect(r.executed).toEqual([MANAGE.name, ACTION.name]);
  });
});
