/**
 * The conversations contract bounds its public inputs: `update`'s title has a maximum
 * length, and every limit is an integer within a range. The plugin validates each call
 * against the contract document, so an input past a bound is `invalid_input` and nothing is
 * written.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FULL_GET_CHAR_CAP } from "../../../packages/conversations/src/public-tools.ts";
import { callTool, eventsPage } from "../../../packages/conversations/src/server.ts";
import { type ConversationStore, createStore } from "../../../packages/conversations/src/store.ts";

const SCOPE = { workspaceId: "ws_b0b0b0b0b0b0b0b0", ownerId: "usr_bounds" };
const NOW = "2030-06-01T00:00:00.000Z";
const host = { principal: "host" as const, ...SCOPE, now: NOW };
const person = { principal: "person" as const, ...SCOPE, now: NOW };

let dir: string;
let store: ConversationStore;
let id: string;

/** The `code` of a tool error, or null for a success. */
function codeOf(result: Awaited<ReturnType<typeof callTool>>): string | null {
  if (!("isError" in result) || !result.isError) return null;
  return (JSON.parse(result.content[0]?.text ?? "{}") as { code: string }).code;
}

async function title(): Promise<unknown> {
  const got = await callTool(store, "get", { id, expand: "metadata" }, person);
  return (got.structuredContent as { metadata: { title: unknown } }).metadata.title;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "conversations-bounds-"));
  store = createStore(dir);
  const created = await callTool(store, "create", {}, host);
  id = (created.structuredContent as { conversation: { id: string } }).conversation.id;
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("bounded inputs", () => {
  test("a title past 200 characters is invalid_input, and the title is unchanged", async () => {
    expect(codeOf(await callTool(store, "update", { id, title: "t".repeat(200) }, person))).toBe(
      null,
    );
    expect(await title()).toBe("t".repeat(200));
    const refused = await callTool(store, "update", { id, title: "x".repeat(201) }, person);
    expect(codeOf(refused)).toBe("invalid_input");
    expect(await title()).toBe("t".repeat(200));
    const events = await callTool(store, "events", { id }, host);
    expect((events.structuredContent as { lastSeq: number }).lastSeq).toBe(1);
  });

  test.each([
    ["list", { limit: 201 }],
    ["list", { limit: 0 }],
    ["list", { limit: 1.5 }],
    ["search", { query: "x", limit: 101 }],
    ["search", { query: "x", limit: 0 }],
    ["get", { id: "conv_0000000000000000", limit: 1001 }],
    ["get", { id: "conv_0000000000000000", limit: -1 }],
    ["events", { id: "conv_0000000000000000", limit: 5001 }],
  ] as const)("%s with %o is invalid_input", async (tool, args) => {
    const ctx = tool === "events" ? host : person;
    expect(codeOf(await callTool(store, tool, { ...args }, ctx))).toBe("invalid_input");
  });

  test("limits at their maximum are accepted", async () => {
    expect(codeOf(await callTool(store, "list", { limit: 200 }, person))).toBe(null);
    expect(codeOf(await callTool(store, "search", { query: "x", limit: 100 }, person))).toBe(null);
    expect(codeOf(await callTool(store, "get", { id, limit: 1000 }, person))).toBe(null);
  });
});

describe("bounded outputs", () => {
  test("an events page stops at its byte bound, and never answers none while events remain", () => {
    const all = [1, 2, 3, 4].map((seq) => ({
      seq,
      event: { ts: "t", type: "x", body: "y".repeat(100) },
    }));
    const size = Buffer.byteLength(JSON.stringify(all[0]));
    expect(eventsPage(all, 0, undefined, 5000, size * 2).map((e) => e.seq)).toEqual([1, 2]);
    // One event larger than the bound still comes: a reader always progresses.
    expect(eventsPage(all, 2, undefined, 5000, 1).map((e) => e.seq)).toEqual([3]);
    expect(eventsPage(all, 0, 3, 5000, size * 10).map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(eventsPage(all, 0, undefined, 1, size * 10).map((e) => e.seq)).toEqual([1]);
    expect(eventsPage(all, 4, undefined, 5000)).toEqual([]);
  });

  test("get with expand full keeps the newest messages under its bound, and says so", async () => {
    const big = await callTool(store, "create", {}, host);
    const bigId = (big.structuredContent as { conversation: { id: string } }).conversation.id;
    const chunk = "z".repeat(Math.ceil(FULL_GET_CHAR_CAP / 3));
    const events = [0, 1, 2, 3].map((i) => ({
      ts: `2030-06-01T00:00:0${i}.000Z`,
      type: "user.message",
      content: [{ type: "text", text: `${i}${chunk}` }],
    }));
    await callTool(store, "append_events", { id: bigId, events }, host);
    const got = (await callTool(store, "get", { id: bigId, expand: "full" }, person))
      .structuredContent as {
      messages: Array<{ content: string }>;
      totalMessages: number;
      truncated?: boolean;
      droppedOlderMessages?: number;
    };
    expect(got.totalMessages).toBe(4);
    expect(got.truncated).toBe(true);
    expect(got.messages.length + (got.droppedOlderMessages ?? 0)).toBe(4);
    expect(got.messages.at(-1)?.content.startsWith("3")).toBe(true);
  });
});
