/**
 * The native engine accepts `nb__call_tool` at dispatch, so a conversation a
 * runtime that does not promote began can continue on it: a listed tool's call
 * runs at once, an unread one is held for its instructions first.
 */

import { describe, expect, it } from "bun:test";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { StaticToolRouter } from "../../src/adapters/static-router.ts";
import { CALL_TOOL_NAME } from "../../src/engine/call-tool.ts";
import { textContent } from "../../src/engine/content-helpers.ts";
import { AgentEngine } from "../../src/engine/engine.ts";
import {
  type EngineConfig,
  type EngineEvent,
  TOOL_SCHEMA_PENDING,
  type ToolCall,
  type ToolSchema,
} from "../../src/engine/types.ts";
import { createMockModel } from "../helpers/mock-model.ts";

const config: EngineConfig = {
  model: "mock",
  maxIterations: 10,
  maxInputTokens: 500_000,
  maxOutputTokens: 4096,
};
const listTool: ToolSchema = { name: "crm__list", description: "List", inputSchema: {} };
const draftTool: ToolSchema = { name: "crm__draft", description: "Draft", inputSchema: {} };

function run(turns: Array<Record<string, unknown>>, tools: ToolSchema[]) {
  let n = 0;
  const model = createMockModel((_options: LanguageModelV4CallOptions) => {
    const input = turns[n++];
    if (!input) return { content: [{ type: "text", text: "done" }] };
    return {
      content: [
        {
          type: "tool-call" as const,
          toolCallId: `c${n}`,
          toolName: CALL_TOOL_NAME,
          input: JSON.stringify(input),
        },
      ],
    };
  });
  const ran: ToolCall[] = [];
  const events: EngineEvent[] = [];
  const router = new StaticToolRouter([listTool, draftTool], (call) => {
    ran.push(call);
    return { content: textContent("ok"), isError: false };
  });
  const engine = new AgentEngine(model, router, { emit: (e) => events.push(e) });
  const result = engine.run(
    config,
    "",
    [{ role: "user", content: [{ type: "text", text: "go" }] }],
    tools,
  );
  return { result, ran, events };
}

describe("the native engine and nb__call_tool", () => {
  it("runs a listed tool reached through the call tool, recording the tool it reached", async () => {
    const { result, ran, events } = run([{ name: "crm__list", arguments: {} }], [listTool]);
    await result;
    expect(ran.map((c) => c.name)).toEqual(["crm__list"]);
    const start = events.find((e) => e.type === "tool.start");
    expect(start?.data.name).toBe("crm__list");
  });

  it("holds the first call to an unlisted tool for its instructions, then runs the next", async () => {
    const { result, ran, events } = run(
      [
        { name: "crm__draft", arguments: {} },
        { name: "crm__draft", arguments: {} },
      ],
      [listTool],
    );
    await result;
    expect(ran.map((c) => c.name)).toEqual(["crm__draft"]);
    const done = events.filter((e) => e.type === "tool.done");
    expect(done[0]?.data.heldReason).toBe(TOOL_SCHEMA_PENDING);
    expect(done[0]?.data.schemaRead?.name).toBe("crm__draft");
  });
});
