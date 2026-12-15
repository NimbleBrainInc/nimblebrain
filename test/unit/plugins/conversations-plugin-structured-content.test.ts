/**
 * An inline view reads its state from its tool result's `structuredContent`. A `tool.done`
 * that stores it projects it back onto the call's result, so a reopened conversation hands the
 * view what it rendered live. The full `get` (the web's reload) carries it; the bounded `get`
 * (an agent's read) leaves it out, since the agent reads the result text.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callTool } from "../../../packages/conversations/src/server.ts";
import { type ConversationStore, createStore } from "../../../packages/conversations/src/store.ts";

const SCOPE = { workspaceId: "ws_5c5c5c5c5c5c5c5c", ownerId: "usr_sc" };
const NOW = "2030-06-01T00:00:00.000Z";
const host = { principal: "host" as const, ...SCOPE, now: NOW };
const person = { principal: "person" as const, ...SCOPE, now: NOW };
const STRUCTURED = { task: { id: "tsk_1", name: "Weekday digest" } };

let dir: string;
let store: ConversationStore;
let id: string;

interface ToolCallShape {
  id: string;
  result: { content: unknown[]; structuredContent?: unknown; isError: boolean };
}
interface MessageShape {
  role: string;
  toolCalls?: ToolCallShape[];
  blocks: Array<{ type: string; toolCalls?: ToolCallShape[] }>;
}

/** Every tool call of a `get` answer, from both `toolCalls` and the tool blocks. */
async function toolCalls(args: Record<string, unknown>): Promise<ToolCallShape[]> {
  const got = await callTool(store, "get", { id, ...args }, person);
  const { messages } = got.structuredContent as { messages: MessageShape[] };
  return messages.flatMap((m) => [
    ...(m.toolCalls ?? []),
    ...m.blocks.flatMap((b) => (b.type === "tool" ? (b.toolCalls ?? []) : [])),
  ]);
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "conversations-sc-"));
  store = createStore(dir);
  const created = await callTool(store, "create", {}, host);
  id = (created.structuredContent as { conversation: { id: string } }).conversation.id;
  const ts = (s: number) => new Date(Date.UTC(2030, 5, 1, 0, 0, s)).toISOString();
  const call = (callId: string) => ({
    type: "tool-call",
    toolCallId: callId,
    toolName: "tasks__create",
    input: {},
  });
  const appended = await callTool(
    store,
    "append_events",
    {
      id,
      events: [
        { ts: ts(0), type: "user.message", content: [{ type: "text", text: "save it" }] },
        { ts: ts(1), type: "run.start", runId: "r1" },
        {
          ts: ts(2),
          type: "llm.response",
          runId: "r1",
          content: [call("t_view"), call("t_legacy"), call("t_array")],
          usage: { inputTokens: 1, outputTokens: 1 },
        },
        {
          ts: ts(3),
          type: "tool.done",
          runId: "r1",
          id: "t_view",
          ok: true,
          ms: 1,
          output: "Saved.",
          resourceUri: "ui://tasks/saved",
          structuredContent: STRUCTURED,
        },
        // Written before tool.done stored it: reads as text alone.
        {
          ts: ts(4),
          type: "tool.done",
          runId: "r1",
          id: "t_legacy",
          ok: true,
          ms: 1,
          output: "Old.",
        },
        // Not the entry's shape (an object): skipped, never a failed read.
        {
          ts: ts(5),
          type: "tool.done",
          runId: "r1",
          id: "t_array",
          ok: true,
          ms: 1,
          output: "Odd.",
          structuredContent: [1, 2],
        },
        { ts: ts(6), type: "run.done", runId: "r1", stopReason: "complete" },
      ],
    },
    host,
  );
  expect("isError" in appended && appended.isError).toBe(false);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("structuredContent on a tool call's result", () => {
  test("the full read hands the stored payload back; other calls read as text", async () => {
    const calls = await toolCalls({ expand: "full" });
    const byId = (callId: string) => calls.filter((c) => c.id === callId).map((c) => c.result);
    for (const r of byId("t_view")) {
      expect(r).toEqual({
        content: [{ type: "text", text: "Saved." }],
        structuredContent: STRUCTURED,
        isError: false,
      });
    }
    expect(byId("t_view").length).toBeGreaterThan(0);
    for (const r of [...byId("t_legacy"), ...byId("t_array")]) {
      expect("structuredContent" in r).toBe(false);
    }
  });

  test("the bounded read leaves it out and keeps the text", async () => {
    const calls = await toolCalls({});
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect("structuredContent" in c.result).toBe(false);
    const view = calls.find((c) => c.id === "t_view");
    expect(view?.result.content).toEqual([{ type: "text", text: "Saved." }]);
  });
});
