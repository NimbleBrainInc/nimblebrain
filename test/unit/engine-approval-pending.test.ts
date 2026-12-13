import { describe, expect, it } from "bun:test";
import { StaticToolRouter } from "../../src/adapters/static-router.ts";
import { textContent } from "../../src/engine/content-helpers.ts";
import { AgentEngine } from "../../src/engine/engine.ts";
import type { EngineEvent, ToolCall, ToolResult, ToolSchema } from "../../src/engine/types.ts";
import { APPROVAL_PENDING_META_KEY } from "../../src/engine/types.ts";
import { createMockModel } from "../helpers/mock-model.ts";

const tools: ToolSchema[] = ["ats__move", "ats__email"].map((name) => ({
  name,
  description: name,
  inputSchema: {},
}));

/** Runs turns of tool-call names; a turn past the last one answers in text. */
async function run(turns: string[][], pending: string) {
  const executed: string[] = [];
  const events: EngineEvent[] = [];
  let calls = 0;
  const model = createMockModel(() => {
    const names = turns[calls++];
    if (!names) return { content: [{ type: "text", text: "Waiting for your approval." }] };
    return {
      content: names.map((name) => ({
        type: "tool-call" as const,
        toolCallId: `${calls}-${name}`,
        toolName: name,
        input: "{}",
      })),
    };
  });
  const handler = (call: ToolCall): ToolResult => {
    executed.push(call.name);
    return call.name === pending
      ? {
          content: textContent("approval_pending"),
          isError: false,
          _meta: { [APPROVAL_PENDING_META_KEY]: true },
        }
      : { content: textContent("ok"), isError: false };
  };
  const engine = new AgentEngine(model, new StaticToolRouter(tools, handler), {
    emit: (e) => events.push(e),
  });
  const result = await engine.run(
    { model: "mock", maxIterations: 10, maxInputTokens: 500_000, maxOutputTokens: 4096 },
    "",
    [{ role: "user", content: [{ type: "text", text: "hire Sam" }] }],
    tools,
  );
  return { result, executed, calls, events };
}

describe("a call that waits for approval", () => {
  it("lets the model say so, and ends the run", async () => {
    const { result, executed, calls } = await run([["ats__move"]], "ats__move");
    expect(executed).toEqual(["ats__move"]);
    expect(calls).toBe(2);
    expect(result.stopReason).toBe("complete");
    expect(result.output).toContain("Waiting");
  });

  it("runs nothing the model calls after it", async () => {
    const { result, executed, calls } = await run(
      [["ats__move"], ["ats__email"], ["ats__email"]],
      "ats__move",
    );
    expect(executed).toEqual(["ats__move"]);
    expect(calls).toBe(2);
    expect(result.stopReason).toBe("complete");
  });

  it("leaves a run with no such call alone", async () => {
    const { executed } = await run([["ats__move"], ["ats__email"]], "none");
    expect(executed).toEqual(["ats__move", "ats__email"]);
  });

  it("ends the run even when the tool's repeated errors have tripped the loop guard", async () => {
    let n = 0;
    let modelCalls = 0;
    const model = createMockModel(() => {
      modelCalls++;
      return {
        content: [
          {
            type: "tool-call" as const,
            toolCallId: `c${modelCalls}`,
            toolName: "ats__move",
            input: "{}",
          },
        ],
      };
    });
    const handler = (): ToolResult =>
      ++n < 6
        ? { content: textContent("approval_pending"), isError: true }
        : {
            content: textContent("approval_pending"),
            isError: false,
            _meta: { [APPROVAL_PENDING_META_KEY]: true },
          };
    const engine = new AgentEngine(model, new StaticToolRouter(tools, handler), {
      emit: () => {},
    });
    await engine.run(
      { model: "mock", maxIterations: 20, maxInputTokens: 500_000, maxOutputTokens: 4096 },
      "",
      [{ role: "user", content: [{ type: "text", text: "go" }] }],
      tools,
    );
    expect(n).toBe(6);
    expect(modelCalls).toBe(7);
  });
});
