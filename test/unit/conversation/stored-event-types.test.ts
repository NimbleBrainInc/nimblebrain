/**
 * The conversations contract reserves unprefixed event types to its vocabulary, and a writer's
 * own types MUST carry a reverse-DNS prefix (CONTRACT.md §4). Every event the kernel stores is
 * either a vocabulary type, read from the contract document, or `ai.nimblebrain.<name>`.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { conversationEventOf } from "../../../src/conversation/events.ts";
import {
  type ConversationEvent,
  EVENT_VOCABULARY,
  isStorableEventType,
  MODEL_BOUND,
} from "../../../src/conversation/types.ts";
import type { EngineEvent } from "../../../src/engine/types.ts";
import { conversationStore } from "../../helpers/conversation-store.ts";

const RUN = "run_1";
/** One engine event of every type the kernel persists outside the vocabulary. */
const PERSISTED: EngineEvent[] = [
  { type: "tool.progress", data: { runId: RUN, id: "t", message: "m" } },
  { type: "execution.bound", data: { runId: RUN, runtime: "native" } },
  { type: "context.assembled", data: { runId: RUN, sources: [], excluded: [], totalTokens: 0 } },
  {
    type: "connector.skill.injected",
    data: { runId: RUN, toolName: "x__y", skillName: "s", skillBody: "b", scope: "org" },
  },
  {
    type: "skill.activated",
    data: { runId: RUN, toolCallId: "t", skillName: "s", scope: "org", tokens: 1 },
  },
  {
    type: "skill.not_delivered",
    data: { runId: RUN, toolName: "x__y", skillName: "s", reason: "capped" },
  },
  { type: "skill.suppression", data: { runId: RUN, skillName: "s", suppressed: true } },
];

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("the event types the kernel stores", () => {
  test("the vocabulary is read from the document, every name unprefixed", () => {
    expect(EVENT_VOCABULARY.has("user.message")).toBe(true);
    expect(EVENT_VOCABULARY.has("metadata.title")).toBe(true);
    for (const t of EVENT_VOCABULARY) expect(t).toMatch(/^[a-z][a-z_]*\.[a-z][a-z_]*$/);
  });

  test("every engine event persisted outside the vocabulary maps to a prefixed type", () => {
    const stored = PERSISTED.map((e) => conversationEventOf(e, false)?.type);
    expect(stored.every((t) => typeof t === "string")).toBe(true);
    for (const t of stored as string[]) {
      expect(t.startsWith("ai.nimblebrain.")).toBe(true);
      expect(isStorableEventType(t)).toBe(true);
    }
    expect(stored).toContain("ai.nimblebrain.context.assembled");
    expect(stored).toContain("ai.nimblebrain.skill.activated");
    expect(isStorableEventType(MODEL_BOUND)).toBe(true);
  });

  test("the store refuses an unprefixed type outside the vocabulary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nb-stored-types-"));
    dirs.push(dir);
    const store = conversationStore(dir, "ws_0076759dbbe19fcc", "usr_test");
    const { id } = await store.create({ ownerId: "usr_test", model: "m" });
    expect(isStorableEventType("history.compacted")).toBe(false);
    const before = (await store.readEvents(id)).length;
    const unprefixed = JSON.parse(
      JSON.stringify({ ts: new Date().toISOString(), type: "history.compacted" }),
    ) as ConversationEvent;
    store.appendEvent(id, unprefixed);
    await store.flush();
    expect((await store.readEvents(id)).length).toBe(before);
  });
});
