/**
 * `CreateConversationOptions.model` is the conversation's binding. The
 * conversations contract takes no model, so the kernel keeps it itself: the
 * store writes it as the conversation's first event (`ai.nimblebrain.model.bound`) and every
 * load reads it back, once: the binding is cached per conversation. A
 * conversation with no binding event runs on the last model it ran on, else the
 * instance's fallback.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConversationEvent } from "../../../src/conversation/types.ts";
import { conversationStore, inProcessConversations } from "../../helpers/conversation-store.ts";

const MODEL = "nebius:moonshotai/Kimi-K2.6";
const WORKSPACE = "ws_0076759dbbe19fcc";
const OWNER = "usr_test";
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nb-model-pin-stores-"));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** Drop the binding event (seq 1) from a stored conversation, as a failed binding append leaves it. */
function unbind(dir: string, id: string): void {
  const path = join(dir, "workspaces", WORKSPACE, "conversations", OWNER, `${id}.jsonl`);
  const [header, , ...rest] = readFileSync(path, "utf8").split("\n");
  writeFileSync(path, [header, ...rest].join("\n"));
}

describe("the contract store keeps the model binding", () => {
  test("create writes it as the first event, and a load reads it back", async () => {
    const store = conversationStore(tempDir(), WORKSPACE, OWNER);
    const conversation = await store.create({ ownerId: OWNER, model: MODEL });
    expect(conversation.model).toBe(MODEL);
    expect((await store.readEvents(conversation.id))[0]).toMatchObject({
      type: "ai.nimblebrain.model.bound",
      model: MODEL,
    });
    expect((await store.load(conversation.id))?.model).toBe(MODEL);
  });

  test("without a binding event, a conversation runs on its last model", async () => {
    const dir = tempDir();
    const store = conversationStore(dir, WORKSPACE, OWNER);
    const { id } = await store.create({ ownerId: OWNER, model: MODEL });
    store.appendEvent(id, {
      ts: new Date().toISOString(),
      type: "llm.response",
      runId: "r1",
      model: "anthropic:observed",
      content: [],
      usage: { inputTokens: 1, outputTokens: 1 },
      llmMs: 1,
    } as ConversationEvent);
    await store.flush();
    unbind(dir, id);
    // A fresh adapter, as after a restart: the one that wrote the binding cached it.
    const reader = inProcessConversations(dir).forScope({ workspaceId: WORKSPACE, ownerId: OWNER });
    expect((await reader.load(id))?.model).toBe("anthropic:observed");
  });

  test("with neither, it runs on the instance's fallback", async () => {
    const dir = tempDir();
    const { id } = await conversationStore(dir, WORKSPACE, OWNER).create({
      ownerId: OWNER,
      model: MODEL,
    });
    unbind(dir, id);
    const store = inProcessConversations(dir, {
      fallbackModel: () => "anthropic:fallback",
    }).forScope({ workspaceId: WORKSPACE, ownerId: OWNER });
    expect((await store.load(id))?.model).toBe("anthropic:fallback");
  });

  test("an implicit binding (model: null) ignores lastModel and resolves live fallbackModel", async () => {
    const dir = tempDir();
    let currentFallback = "anthropic:claude-sonnet-5-5";
    const store = inProcessConversations(dir, {
      fallbackModel: () => currentFallback,
    }).forScope({ workspaceId: WORKSPACE, ownerId: OWNER });
    const created = await store.create({ ownerId: OWNER, model: null });
    expect(created.model).toBe("anthropic:claude-sonnet-5-5");
    expect((await store.readEvents(created.id))[0]).toMatchObject({
      type: "ai.nimblebrain.model.bound",
      model: null,
    });
    store.appendEvent(created.id, {
      ts: new Date().toISOString(),
      type: "llm.response",
      runId: "r1",
      model: "claude-code-subscription:sonnet",
      content: [],
      usage: { inputTokens: 1, outputTokens: 1 },
      llmMs: 1,
    } as ConversationEvent);
    await store.flush();

    currentFallback = "local:fixture";
    const reloaded = inProcessConversations(dir, {
      fallbackModel: () => currentFallback,
    }).forScope({ workspaceId: WORKSPACE, ownerId: OWNER });
    expect((await reloaded.load(created.id))?.model).toBe("local:fixture");
  });

  test("a load reads the binding from the plugin once, and a delete forgets it", async () => {
    const dir = tempDir();
    const { id } = await conversationStore(dir, WORKSPACE, OWNER).create({
      ownerId: OWNER,
      model: MODEL,
    });
    const calls: string[] = [];
    const conversations = inProcessConversations(dir, { onCall: (tool) => calls.push(tool) });
    const scope = { workspaceId: WORKSPACE, ownerId: OWNER };
    const store = conversations.forScope(scope);
    expect((await store.load(id))?.model).toBe(MODEL);
    expect(calls).toEqual(["get", "events"]);
    calls.length = 0;
    expect((await store.load(id))?.model).toBe(MODEL);
    expect((await conversations.hostFacts(scope, id))?.model).toBe(MODEL);
    expect(calls).toEqual(["get", "get"]);

    // A create writes the binding and remembers it: its loads add no events call.
    calls.length = 0;
    const created = await store.create({ ownerId: OWNER, model: "anthropic:other" });
    expect((await store.load(created.id))?.model).toBe("anthropic:other");
    expect(calls).not.toContain("events");

    // Deleted and made again under the same id elsewhere: the binding is read anew.
    await store.delete(id);
    await conversationStore(dir, WORKSPACE, OWNER).create({
      id,
      ownerId: OWNER,
      model: "anthropic:again",
    });
    expect((await store.load(id))?.model).toBe("anthropic:again");
  });
});
