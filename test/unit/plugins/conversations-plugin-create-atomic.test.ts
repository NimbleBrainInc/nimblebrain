/**
 * `create` with events is all or nothing across a crash (CONTRACT.md §4): the conversations
 * plugin writes the whole file beside its final name, fsyncs it, and links it into place, so a
 * write that stops partway (a full disk after the header) leaves no conversation, and a later
 * `create` of the same id succeeds with every event.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore, writeDurably } from "../../../packages/conversations/src/store.ts";

const SCOPE = { workspaceId: "ws_a0a0a0a0a0a0a0a0", ownerId: "usr_atomic" };
const NOW = "2030-06-01T00:00:00.000Z";
const ID = "conv_0123456789abcdef";
const EVENTS = [
  { ts: NOW, type: "ai.example.bound", model: "m" },
  { ts: NOW, type: "user.message", content: [{ type: "text", text: "hi" }] },
];

let dir: string;
const ownerDir = () => join(dir, "workspaces", SCOPE.workspaceId, "conversations", SCOPE.ownerId);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "conversations-atomic-"));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A writer that writes the first line (the header) and then fails, as a full disk would. */
async function failsAfterHeader(path: string, text: string): Promise<void> {
  writeFileSync(path, text.slice(0, text.indexOf("\n") + 1), { flag: "wx" });
  throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
}

describe("create with events across a partial write", () => {
  test("a write that fails after the header leaves no conversation and nothing behind", async () => {
    const store = createStore(dir, { writeNew: failsAfterHeader });
    await expect(store.create(SCOPE, { id: ID, events: EVENTS }, NOW)).rejects.toThrow(/ENOSPC/);
    expect(await store.find(SCOPE, ID)).toBeNull();
    expect(await store.events(SCOPE, ID)).toBeNull();
    expect(readdirSync(ownerDir())).toEqual([]);
  });

  test("the same id is created whole afterwards, with every event", async () => {
    await createStore(dir, { writeNew: failsAfterHeader })
      .create(SCOPE, { id: ID, events: EVENTS }, NOW)
      .catch(() => {});
    const store = createStore(dir, { writeNew: writeDurably });
    const created = await store.create(SCOPE, { id: ID, events: EVENTS }, NOW);
    expect(created.lastSeq).toBe(2);
    expect((await store.events(SCOPE, ID))?.map((e) => e.seq)).toEqual([1, 2]);
    expect(readdirSync(ownerDir())).toEqual([`${ID}.jsonl`]);
  });

  test("an id already held is still refused, and its file is left as it was", async () => {
    const store = createStore(dir);
    await store.create(SCOPE, { id: ID, events: EVENTS }, NOW);
    const before = readFileSync(join(ownerDir(), `${ID}.jsonl`), "utf-8");
    await expect(store.create(SCOPE, { id: ID }, NOW)).rejects.toThrow(/already exists/);
    expect(readFileSync(join(ownerDir(), `${ID}.jsonl`), "utf-8")).toBe(before);
    expect(readdirSync(ownerDir())).toEqual([`${ID}.jsonl`]);
  });
});
