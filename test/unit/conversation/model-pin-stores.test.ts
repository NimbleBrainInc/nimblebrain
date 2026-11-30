/**
 * `CreateConversationOptions.model` is the conversation's binding. The
 * conversations contract takes no model, so the kernel keeps it itself: the
 * store writes it as the conversation's first event (`model.bound`) and every
 * load reads it back. A conversation with no binding event runs on the last
 * model it ran on, else the instance's fallback.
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
      type: "model.bound",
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
    expect((await store.load(id))?.model).toBe("anthropic:observed");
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
});
