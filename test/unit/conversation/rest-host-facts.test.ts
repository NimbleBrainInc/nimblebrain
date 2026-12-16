/**
 * The kernel's REST door adds the host's facts the conversations contract's outputs never
 * carry: `active` on each `list` row, and on a `get` the model the kernel bound and the state
 * of the open trailing run (`pending` while a turn runs, `interrupted` once none does). The
 * open run's message is the one assistant message with no `stopReason`: every ended run's
 * carries one.
 */

import { describe, expect, test } from "bun:test";
import {
  type ConversationHostFacts,
  withRestHostFacts,
} from "../../../src/conversation/contract-store.ts";
import type { ToolResult } from "../../../src/engine/types.ts";

const START = "2030-01-01T00:00:01.000Z";

function result(structuredContent: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text: "{}" }], structuredContent, isError: false };
}

function getResult(last: Record<string, unknown>) {
  return result({
    metadata: { id: "conv_0123456789abcdef", title: null },
    totalMessages: 2,
    messages: [{ role: "user", content: "hi", timestamp: "2030-01-01T00:00:00.000Z" }, last],
  });
}

const facts = (f: Partial<ConversationHostFacts>) => ({
  isActive: () => f.active ?? false,
  of: async () => ({ model: "anthropic:m", active: false, ...f }),
});

describe("the REST door's host facts", () => {
  test("list rows carry active, and the text says the same", async () => {
    const out = await withRestHostFacts(
      "list",
      result({ conversations: [{ id: "a" }, { id: "b" }], nextCursor: null }),
      { isActive: (id) => id === "a", of: async () => null },
    );
    const page = out.structuredContent as { conversations: Array<{ active: boolean }> };
    expect(page.conversations.map((r) => r.active)).toEqual([true, false]);
    const [text] = out.content;
    expect(JSON.parse(text?.type === "text" ? text.text : "")).toEqual(page);
  });

  test("get carries the bound model, and marks the open run pending while a turn runs", async () => {
    const open = { role: "assistant", content: "partial", timestamp: START };
    const out = await withRestHostFacts("get", getResult(open), facts({ active: true }));
    const got = out.structuredContent as {
      metadata: { model: string };
      messages: Array<Record<string, unknown>>;
    };
    expect(got.metadata.model).toBe("anthropic:m");
    expect(got.messages.at(-1)).toMatchObject({ pending: true });
  });

  test("get carries pinned only when the model was picked", async () => {
    const ended = { role: "assistant", content: "done", timestamp: START, stopReason: "complete" };
    const metadataOf = async (f: Partial<ConversationHostFacts>) =>
      (
        (await withRestHostFacts("get", getResult(ended), facts(f))).structuredContent as {
          metadata: Record<string, unknown>;
        }
      ).metadata;
    expect((await metadataOf({ pinned: true })).pinned).toBe(true);
    expect("pinned" in (await metadataOf({}))).toBe(false);
  });

  test("an open run with no turn running reads as interrupted", async () => {
    const open = { role: "assistant", content: "partial", timestamp: START };
    const out = await withRestHostFacts("get", getResult(open), facts({ active: false }));
    const last = (
      out.structuredContent as { messages: Array<Record<string, unknown>> }
    ).messages.at(-1);
    expect(last).toMatchObject({ stopReason: "interrupted" });
    expect(last?.pending).toBeUndefined();
  });

  test("an ended run is left as it ended, whether or not a turn runs", async () => {
    for (const stopReason of ["complete", "interrupted", "error", "max_iterations"]) {
      const ended = {
        role: "assistant",
        content: "done",
        timestamp: "2030-01-01T00:00:09.000Z",
        stopReason,
      };
      for (const active of [true, false]) {
        const out = await withRestHostFacts("get", getResult(ended), facts({ active }));
        expect(
          (out.structuredContent as { messages: Array<Record<string, unknown>> }).messages.at(-1),
        ).toEqual(ended);
      }
    }
  });

  test("a last user message is left alone", async () => {
    const user = { role: "user", content: "next", timestamp: START };
    const out = await withRestHostFacts("get", getResult(user), facts({ active: true }));
    expect(
      (out.structuredContent as { messages: Array<Record<string, unknown>> }).messages.at(-1),
    ).toEqual(user);
  });

  test("an error result or another tool passes unchanged", async () => {
    const err: ToolResult = { content: [{ type: "text", text: "no" }], isError: true };
    expect(await withRestHostFacts("get", err, facts({}))).toBe(err);
    const other = result({ content: "md" });
    expect(await withRestHostFacts("export", other, facts({}))).toBe(other);
  });
});
