/**
 * Every assistant message of an ended run carries its `stopReason`, `complete` included; the
 * open run's message (the conversation's last run, with no terminal event) alone carries
 * none (CONTRACT.md §4, Messages).
 */

import { describe, expect, test } from "bun:test";
import {
  type ConversationHeader,
  projectConversation,
} from "../../../packages/conversations/src/display.ts";

const MODEL = "anthropic:claude-sonnet-5-5";
const HEADER: ConversationHeader = {
  id: "conv_0123456789abcdef",
  createdAt: "2030-01-01T00:00:00.000Z",
  updatedAt: "2030-01-01T00:00:00.000Z",
  ownerId: "usr_stop",
  lastModel: null,
};

const ts = (s: number) => new Date(Date.UTC(2030, 0, 1, 0, 0, s)).toISOString();
const ask = (at: number) => ({
  ts: ts(at),
  type: "user.message",
  content: [{ type: "text", text: "q" }],
});
const start = (at: number, runId: string) => ({ ts: ts(at), type: "run.start", runId });
const reply = (at: number, runId: string) => ({
  ts: ts(at),
  type: "llm.response",
  runId,
  model: MODEL,
  content: [{ type: "text", text: `a ${runId}` }],
  usage: { inputTokens: 1, outputTokens: 1 },
});

function assistants(events: object[]) {
  const { messages } = projectConversation(
    HEADER,
    events.map((e) => JSON.stringify(e)),
  );
  return messages
    .filter((m) => m.role === "assistant")
    .map((m) => ({ content: m.content, stopReason: m.stopReason, timestamp: m.timestamp }));
}

describe("an assistant message's stopReason", () => {
  test("complete, interrupted, error and open runs each project as they ended", () => {
    const got = assistants([
      ask(0),
      start(1, "r_done"),
      reply(2, "r_done"),
      { ts: ts(3), type: "run.done", runId: "r_done", stopReason: "complete" },
      ask(10),
      start(11, "r_cut"),
      reply(12, "r_cut"),
      ask(20),
      start(21, "r_err"),
      reply(22, "r_err"),
      { ts: ts(23), type: "run.error", runId: "r_err" },
      ask(30),
      start(31, "r_open"),
      reply(32, "r_open"),
    ]);
    expect(got).toEqual([
      { content: "a r_done", stopReason: "complete", timestamp: ts(3) },
      { content: "a r_cut", stopReason: "interrupted", timestamp: ts(20) },
      { content: "a r_err", stopReason: "error", timestamp: ts(23) },
      { content: "a r_open", stopReason: undefined, timestamp: ts(31) },
    ]);
  });

  test("a run.done with no usable stopReason is complete; any other is verbatim", () => {
    const got = assistants([
      start(1, "r_none"),
      reply(2, "r_none"),
      { ts: ts(3), type: "run.done", runId: "r_none" },
      start(4, "r_odd"),
      reply(5, "r_odd"),
      { ts: ts(6), type: "run.done", runId: "r_odd", stopReason: 7 },
      start(7, "r_limit"),
      reply(8, "r_limit"),
      { ts: ts(9), type: "run.done", runId: "r_limit", stopReason: "max_iterations" },
    ]);
    expect(got.map((m) => m.stopReason)).toEqual(["complete", "complete", "max_iterations"]);
  });

  test("only the open run's message has none", () => {
    const got = assistants([
      start(1, "r_a"),
      reply(2, "r_a"),
      { ts: ts(3), type: "run.done", runId: "r_a", stopReason: "complete" },
      start(4, "r_b"),
      reply(5, "r_b"),
    ]);
    expect(got.filter((m) => m.stopReason === undefined)).toEqual([
      { content: "a r_b", stopReason: undefined, timestamp: ts(4) },
    ]);
  });
});
