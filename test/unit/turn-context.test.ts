/**
 * A run's saved `<runtime-context>` head: rebuilt onto the right user message by
 * run id, kept out of every message's text, counted by compaction, and replayed
 * with the same bytes the live turn sent.
 */

import { describe, expect, it } from "bun:test";
import type { LanguageModelV4Message } from "@ai-sdk/provider";
import {
  type ConversationEvent,
  type StoredMessage,
  TURN_CONTEXT,
  type TurnContextEvent,
} from "../../src/conversation/types.ts";
import { estimateMessagesTokens, planCompaction } from "../../src/history/compaction.ts";
import { reconstructMessages } from "../../src/history/event-reconstructor.ts";
import { conversationCarry } from "../../src/runtime/conversation-carry.ts";
import {
  replaySavedHeads,
  resolveEngineSystem,
  turnContextEvent,
} from "../../src/runtime/turn-context.ts";

const HEAD_1 = "<runtime-context>\n## Active App\nCRM\n</runtime-context>";
const HEAD_2 = "<runtime-context>\n## Active App\nInvoices\n</runtime-context>";

/** Timestamps one millisecond apart, in the order the events are written. */
let clock = Date.parse("2026-01-01T00:00:00.000Z");
const at = () => new Date(clock++).toISOString();

function user(text: string): ConversationEvent {
  return { ts: at(), type: "user.message", content: [{ type: "text", text }] };
}

function head(runId: string, text: string): TurnContextEvent {
  return { ts: at(), type: TURN_CONTEXT, runId, text };
}

/** One run that answers `reply` in text. */
function run(runId: string, reply: string): ConversationEvent[] {
  return [
    { ts: at(), type: "run.start", runId, model: "test:echo" },
    {
      ts: at(),
      type: "llm.response",
      runId,
      model: "test:echo",
      content: [{ type: "text", text: reply }],
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
      llmMs: 1,
      finishReason: "stop",
    },
    { ts: at(), type: "run.done", runId, stopReason: "complete", totalMs: 2 },
  ];
}

/**
 * Two turns. Turn 1's head lands after an unrelated event; turn 2's lands after
 * its own run.start. Both must still find their message by run id.
 */
function twoTurns(): ConversationEvent[] {
  return [
    user("turn one"),
    { ts: at(), type: "ai.nimblebrain.execution.bound", runId: "run_1", runtime: "native" },
    head("run_1", HEAD_1),
    ...run("run_1", "first answer"),
    user("turn two"),
    ...run("run_2", "second answer").slice(0, 1),
    head("run_2", HEAD_2),
    ...run("run_2", "second answer").slice(1),
  ];
}

const userMessages = (messages: StoredMessage[]) => messages.filter((m) => m.role === "user");

/** Every text a message carries in its content. */
function texts(messages: StoredMessage[]): string[] {
  return messages.flatMap((m) =>
    Array.isArray(m.content)
      ? m.content.flatMap((p) => (p.type === "text" ? [p.text] : []))
      : [m.content],
  );
}

/** A store that drops every type it does not know keeps none of the kernel's heads. */
const droppingHeads = (events: ConversationEvent[]) =>
  events.filter((e) => e.type !== TURN_CONTEXT);

describe("rebuilding history with saved heads", () => {
  it("puts each head on the user message its run opened on, matched by run id", () => {
    const [one, two] = userMessages(reconstructMessages(twoTurns()));
    expect(one?.metadata?.runtimeContext).toBe(HEAD_1);
    expect(two?.metadata?.runtimeContext).toBe(HEAD_2);
  });

  it("never puts a head in a message's content, carry, or anything that reads text", () => {
    const messages = reconstructMessages(twoTurns());
    for (const text of texts(messages)) expect(text).not.toContain("<runtime-context>");
    expect(conversationCarry(messages).userTexts).toEqual(["turn one", "turn two"]);
    // The verbatim view the UI reads carries no head in content either.
    const verbatim = reconstructMessages(twoTurns(), { ignoreCompaction: true });
    for (const text of texts(verbatim)) expect(text).not.toContain("<runtime-context>");
  });

  it("ignores a head whose run never started", () => {
    const events = [user("orphan"), head("run_missing", HEAD_1)];
    const [only] = userMessages(reconstructMessages(events));
    expect(only?.metadata?.runtimeContext).toBeUndefined();
  });

  it("keeps a head after a compaction boundary and drops the turn before it", () => {
    const events = twoTurns();
    const turnTwo = events.findIndex(
      (e) =>
        e.type === "user.message" &&
        e.content[0]?.type === "text" &&
        e.content[0].text === "turn two",
    );
    const boundary = events[turnTwo]?.ts ?? "";
    events.push({
      ts: at(),
      type: "ai.nimblebrain.history.compacted",
      summary: "Turn one asked about the CRM.",
      compactedThroughTs: boundary,
      summarizedMessageCount: 2,
    });
    const messages = reconstructMessages(events);
    const heads = messages.flatMap((m) =>
      m.metadata?.runtimeContext ? [m.metadata.runtimeContext] : [],
    );
    expect(heads).toEqual([HEAD_2]);
  });

  it("a store that drops unknown event types rebuilds exactly today's history", () => {
    const events = twoTurns();
    const rebuilt = reconstructMessages(droppingHeads(events));
    for (const m of rebuilt) expect(m.metadata?.runtimeContext).toBeUndefined();
    // Same messages as with heads, less the head metadata.
    const withHeads = reconstructMessages(events).map((m) => {
      if (!m.metadata?.runtimeContext) return m;
      const { runtimeContext: _head, ...rest } = m.metadata;
      if (Object.keys(rest).length > 0) return { ...m, metadata: rest };
      const { metadata: _metadata, ...bare } = m;
      return bare;
    });
    expect(rebuilt).toEqual(withHeads);
  });
});

describe("replaying saved heads", () => {
  /** Turn 2's rehydrated messages, before the door attaches the fresh head. */
  function turnTwoMessages(events: ConversationEvent[]): {
    stored: StoredMessage[];
    messages: LanguageModelV4Message[];
  } {
    const stored = reconstructMessages(events);
    // Rehydration strips the platform extras; text-only messages are otherwise unchanged.
    const messages = stored.map(
      ({ role, content }) => ({ role, content }) as LanguageModelV4Message,
    );
    return { stored, messages };
  }

  it("puts back the exact part the live turn sent, through the same helper", () => {
    // Turn 1 live: the door attaches HEAD_1 to the opening message.
    const live: LanguageModelV4Message[] = [
      { role: "user", content: [{ type: "text", text: "turn one" }] },
    ];
    resolveEngineSystem(live, "system", HEAD_1);

    const events = [user("turn one"), head("run_1", HEAD_1), ...run("run_1", "first answer")];
    const { stored, messages } = turnTwoMessages(events);
    replaySavedHeads(stored, messages);

    expect(JSON.stringify(messages[0])).toBe(JSON.stringify(live[0]));
  });

  it("leaves the newest message for the fresh head, which lands last", () => {
    const events = [
      user("turn one"),
      head("run_1", HEAD_1),
      ...run("run_1", "first answer"),
      user("turn two"),
    ];
    const { stored, messages } = turnTwoMessages(events);
    replaySavedHeads(stored, messages);
    const { attached } = resolveEngineSystem(messages, "system", HEAD_2);

    expect(attached).toBe(true);
    const heads = messages.flatMap((m) =>
      m.role === "user" && m.content[0]?.type === "text" ? [m.content[0].text] : [],
    );
    expect(heads).toEqual([HEAD_1, HEAD_2]);
  });

  it("with no saved heads, replay changes nothing", () => {
    const { stored, messages } = turnTwoMessages(droppingHeads(twoTurns()));
    const before = structuredClone(messages);
    replaySavedHeads(stored, messages);
    expect(messages).toEqual(before);
  });

  it("folds the head into the system when no user message can carry it, and saves nothing", () => {
    const messages: LanguageModelV4Message[] = [];
    expect(resolveEngineSystem(messages, "system", HEAD_1)).toEqual({
      system: `system\n\n${HEAD_1}`,
      attached: false,
    });
  });

  it("the saved event is a kernel type naming its run", () => {
    const event = turnContextEvent("run_9", HEAD_1);
    expect(event).toMatchObject({
      type: "ai.nimblebrain.turn.context",
      runId: "run_9",
      text: HEAD_1,
    });
  });
});

describe("compaction counts saved heads", () => {
  it("adds each head's size to the estimate", () => {
    const events = twoTurns();
    const withHeads = estimateMessagesTokens(reconstructMessages(events));
    const without = estimateMessagesTokens(reconstructMessages(droppingHeads(events)));
    expect(withHeads - without).toBe(Math.ceil(HEAD_1.length / 4) + Math.ceil(HEAD_2.length / 4));
  });

  it("a history whose heads push it past the trigger is compacted", () => {
    const big = `<runtime-context>\n${"guide ".repeat(2000)}\n</runtime-context>`;
    const events: ConversationEvent[] = [];
    for (let i = 0; i < 4; i++) {
      events.push(user(`question ${i}`), head(`run_${i}`, big), ...run(`run_${i}`, `answer ${i}`));
    }
    const budget = 6000;
    expect(planCompaction(reconstructMessages(events), { budget }).shouldCompact).toBe(true);
    expect(
      planCompaction(reconstructMessages(droppingHeads(events)), { budget }).shouldCompact,
    ).toBe(false);
  });
});
