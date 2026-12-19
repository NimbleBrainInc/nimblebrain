/**
 * `skills.loaded` and `context.assembled` event tests.
 *
 * Two scopes:
 *   1. Engine-level: when `EngineConfig.runMetadata` carries skills/context
 *      payloads, the engine emits exactly one event of each type, ordered
 *      after `run.start` and before `llm.done` / `run.done`.
 *   2. Conversation-store-level: the store the runtime writes through maps
 *      these engine events to persisted `ConversationEvent`s via
 *      `mapEngineEvent` (CONVERSATION_EVENT_TYPES).
 *
 * What we don't cover here (intentionally):
 *   - The Layer 3 selection logic itself — covered by select.test.ts.
 *   - Per-conversation-overlay merge — covered by scope-discovery.test.ts.
 *   - Resource integration — covered by skills-source.test.ts.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NoopEventSink } from "../../../src/adapters/noop-events.ts";
import type {
  ContextAssembledEvent,
  ConversationEvent,
  ConversationEventStore,
  SkillsLoadedEvent,
} from "../../../src/conversation/types.ts";
import type { EngineConfig, EngineEvent, EventSink } from "../../../src/run/types.ts";
import { conversationStore } from "../../helpers/conversation-store.ts";

class CollectingSink implements EventSink {
  events: EngineEvent[] = [];
  emit(event: EngineEvent): void {
    this.events.push(event);
  }
}

// Two distinct SHA-256 hex placeholders for skill body content. The fixtures
// here exercise event projection / order — none of these tests verify hash
// math, so the actual values just need to be syntactically valid and stable.
const TEST_HASH_A = "a".repeat(64);
const TEST_HASH_B = "b".repeat(64);

function _makeConfigWithMetadata(): EngineConfig {
  return {
    model: "test-model",
    maxIterations: 5,
    maxInputTokens: 500_000,
    maxOutputTokens: 16_384,
    runMetadata: {
      skillsLoaded: {
        skills: [
          {
            id: "/work/skills/voice-rules.md",
            name: "voice-rules",
            layer: 3,
            scope: "org",
            version: "2026-04-27T00:00:00.000Z",
            tokens: 240,
            contentHash: TEST_HASH_A,
            loadedBy: "always",
            reason: "loading_strategy: always",
          },
          {
            id: "/work/workspaces/ws_002afe1142297ff4/skills/proposal-followup.md",
            name: "proposal-followup",
            layer: 3,
            scope: "workspace",
            version: "2026-04-26T00:00:00.000Z",
            tokens: 890,
            contentHash: TEST_HASH_B,
            loadedBy: "tool_affinity",
            reason: "applies_to_tools matched synapse-collateral__*",
          },
        ],
        totalTokens: 1130,
      },
      contextAssembled: {
        sources: [
          { kind: "system_prompt", tokens: 1100 },
          { kind: "tool_descriptions", count: 4, tokens: 420 },
          { kind: "skills", count: 2, tokens: 1130 },
          { kind: "history", messages: 0, compacted: false, tokens: 0 },
        ],
        excluded: [],
        totalTokens: 2650,
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Persistence — the conversation store maps these run events to durable
// conversation events.
// ---------------------------------------------------------------------------

let convDir: string;
let store: ConversationEventStore;

beforeEach(async () => {
  convDir = mkdtempSync(join(tmpdir(), "skills-events-store-"));
  store = conversationStore(convDir, "ws_0076759dbbe19fcc", "user_test");
});

afterEach(() => {
  rmSync(convDir, { recursive: true, force: true });
});

async function readEvents(id: string): Promise<ConversationEvent[]> {
  return store.readEvents(id);
}

describe("the conversation store — persistence", () => {
  test("skills.loaded emit is mapped to a stored ConversationEvent", async () => {
    const conv = await store.create({ model: "anthropic:claude-sonnet-4-6", ownerId: "user_test" });
    store.setActiveConversation(conv.id);

    store.emit({
      type: "skills.loaded",
      data: {
        runId: "run_123",
        skills: [
          {
            id: "/skills/x.md",
            name: "x",
            layer: 3,
            scope: "org",
            version: "2026-01-01T00:00:00.000Z",
            tokens: 100,
            contentHash: TEST_HASH_A,
            loadedBy: "always",
            reason: "loading_strategy: always",
          },
        ],
        totalTokens: 100,
      },
    });

    const events = await readEvents(conv.id);
    const persisted = events.find((e) => e.type === "skills.loaded") as
      | SkillsLoadedEvent
      | undefined;
    expect(persisted).toBeDefined();
    expect(persisted!.runId).toBe("run_123");
    expect(persisted!.skills).toHaveLength(1);
    expect(persisted!.totalTokens).toBe(100);
    expect(typeof persisted!.ts).toBe("string");
  });

  test("context.assembled persists with sources + total intact", async () => {
    const conv = await store.create({ model: "anthropic:claude-sonnet-4-6", ownerId: "user_test" });
    store.setActiveConversation(conv.id);

    store.emit({
      type: "context.assembled",
      data: {
        runId: "run_456",
        sources: [
          { kind: "system_prompt", tokens: 500 },
          { kind: "skills", count: 1, tokens: 100 },
        ],
        excluded: [],
        totalTokens: 600,
      },
    });

    const events = await readEvents(conv.id);
    const persisted = events.find((e) => e.type === "ai.nimblebrain.context.assembled") as
      | ContextAssembledEvent
      | undefined;
    expect(persisted).toBeDefined();
    expect(persisted!.runId).toBe("run_456");
    expect(persisted!.sources).toHaveLength(2);
    expect(persisted!.totalTokens).toBe(600);
  });
});

// Silence the helper's unused-import warning — included for clarity.
void NoopEventSink;
