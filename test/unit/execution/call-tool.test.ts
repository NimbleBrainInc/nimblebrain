/**
 * The call tool's shared parts (`src/execution/call-tool.ts`) and every reader of
 * a saved call: unwrapping, the read rule, the instructions, and how history,
 * compaction, carry and the conversations display see a call made through it.
 */

import { describe, expect, test } from "bun:test";
import { projectConversation } from "../../../packages/conversations/src/display.ts";
import { conversationEventOf } from "../../../src/conversation/events.ts";
import type {
  ConversationEvent,
  LlmResponseEvent,
  StoredMessage,
} from "../../../src/conversation/types.ts";
import {
  CALL_TOOL,
  CALL_TOOL_NAME,
  collectSchemaReads,
  createSchemaReads,
  namingTool,
  parseCallTool,
  schemaHash,
  toolInstructions,
  unwrapCall,
} from "../../../src/execution/call-tool.ts";
import { coerceAndValidateToolInput } from "../../../src/execution/tool-call.ts";
import { compactionSummaryMessages, summarizeMessages } from "../../../src/history/compaction.ts";
import { reconstructMessages } from "../../../src/history/event-reconstructor.ts";
import { TOOL_SCHEMA_TOO_LARGE, type ToolSchema } from "../../../src/run/types.ts";
import { conversationCarry } from "../../../src/runtime/conversation-carry.ts";

const deleteAll: ToolSchema = {
  name: "crm__delete_all",
  description: "Delete every contact.",
  inputSchema: { type: "object", properties: {} },
};
const createContact: ToolSchema = {
  name: "crm__create_contact",
  description: "Create a contact.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string" },
      ref: {
        oneOf: [{ type: "string" }, { type: "object", properties: { id: { type: "string" } } }],
      },
    },
    required: ["name"],
  },
};

function text(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((c) => c.text ?? "").join("");
}

describe("unwrapCall", () => {
  test("a call through the call tool reads as the tool it reached, with its arguments", () => {
    expect(unwrapCall(CALL_TOOL_NAME, { name: "crm__get", arguments: { id: "1" } })).toEqual({
      name: "crm__get",
      input: { id: "1" },
      wrapped: true,
    });
    expect(
      unwrapCall(CALL_TOOL_NAME, JSON.stringify({ name: "crm__get", arguments: '{"id":"1"}' })),
    ).toEqual({ name: "crm__get", input: { id: "1" }, wrapped: true });
  });

  test("a direct call, or a call tool with no name, is left as it is", () => {
    expect(unwrapCall("crm__get", { id: "1" })).toEqual({
      name: "crm__get",
      input: { id: "1" },
      wrapped: false,
    });
    expect(unwrapCall(CALL_TOOL_NAME, { arguments: {} }).name).toBe(CALL_TOOL_NAME);
  });
});

describe("parseCallTool", () => {
  test("refuses itself and nb__manage_tools as the tool to call", () => {
    for (const name of [CALL_TOOL_NAME, "nb__manage_tools"]) {
      const parsed = parseCallTool({ name });
      expect("refusal" in parsed && text(parsed.refusal)).toContain("cannot be called through");
    }
  });

  test("accepts arguments sent as JSON text, and no arguments at all", () => {
    expect(parseCallTool({ name: "crm__get", arguments: '{"id":"1"}' })).toEqual({
      name: "crm__get",
      arguments: { id: "1" },
    });
    expect(parseCallTool({ name: "crm__get" })).toEqual({ name: "crm__get", arguments: undefined });
  });

  test("refuses null or unparseable arguments, naming the tool first", () => {
    for (const bad of [null, ""]) {
      const parsed = parseCallTool({ name: "crm__get", arguments: bad });
      expect("refusal" in parsed && text(parsed.refusal).startsWith("crm__get")).toBe(true);
    }
  });

  test("its schema leaves arguments optional and open, so coercion takes a string", () => {
    const props = CALL_TOOL.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(CALL_TOOL.inputSchema.required).toEqual(["name"]);
    expect(props.arguments?.additionalProperties).toBe(true);
    expect(
      coerceAndValidateToolInput({ name: "x", arguments: '{"a":1}' }, CALL_TOOL).errorResult,
    ).toBeUndefined();
  });
});

describe("toolInstructions", () => {
  test("are the tool's raw schema and description, in one text block, saying how to run it", () => {
    const result = toolInstructions(createContact, "Not run.", undefined);
    expect(result.isError).toBe(false);
    expect(result.content).toHaveLength(1);
    expect(text(result)).toContain(JSON.stringify(createContact.inputSchema));
    expect(text(result)).toContain("oneOf");
    expect(text(result)).toContain("or {} if it takes none");
  });

  test("too large for one result: refused by name", () => {
    const huge = { ...deleteAll, description: "x".repeat(60_000) };
    const result = toolInstructions(huge, "Not run.", undefined);
    expect(result.isError).toBe(true);
    expect(text(result).startsWith("crm__delete_all")).toBe(true);
    expect(result.structuredContent?.reason).toBe(TOOL_SCHEMA_TOO_LARGE);
  });
});

describe("the read rule", () => {
  test("a name-only call never runs, even once the tool is read", () => {
    const reads = createSchemaReads([], undefined);
    const first = reads.decide(deleteAll, { arguments: undefined, listed: false, messageId: "m1" });
    expect(first.type).toBe("held");
    reads.answered(deleteAll.name);
    const again = reads.decide(deleteAll, { arguments: undefined, listed: false, messageId: "m2" });
    expect(again.type).toBe("held");
    expect(reads.decide(deleteAll, { arguments: {}, listed: false, messageId: "m3" }).type).toBe(
      "run",
    );
  });

  test("a call with arguments to an unread tool is held and gets the instructions", () => {
    const reads = createSchemaReads([], undefined);
    const decision = reads.decide(createContact, {
      arguments: { name: "Ada" },
      listed: false,
      messageId: "m1",
    });
    expect(decision.type === "held" && decision.read?.name).toBe(createContact.name);
  });

  test("calls from the message that read a tool get one line, not the instructions again", () => {
    const reads = createSchemaReads([], undefined);
    reads.decide(createContact, { arguments: { name: "A" }, listed: false, messageId: "m1" });
    reads.answered(createContact.name);
    const sibling = reads.decide(createContact, {
      arguments: { name: "B" },
      listed: false,
      messageId: "m1",
    });
    expect(sibling.type).toBe("held");
    expect(sibling.type === "held" && sibling.read).toBeUndefined();
    expect(sibling.type === "held" && text(sibling.result)).toContain(
      "in this same set of results",
    );
  });

  test("a call that arrives while the instructions are still on their way gets one line", () => {
    const reads = createSchemaReads([], undefined);
    reads.decide(createContact, { arguments: undefined, listed: false });
    const late = reads.decide(createContact, { arguments: { name: "B" }, listed: false });
    expect(late.type === "held" && late.read).toBeUndefined();
  });

  test("an earlier turn's read counts; a changed tool is read again", () => {
    const read = { name: createContact.name, hash: schemaHash(createContact) };
    const reads = createSchemaReads([read], undefined);
    expect(
      reads.decide(createContact, { arguments: { name: "A" }, listed: false, messageId: "m" }).type,
    ).toBe("run");
    const changed = { ...createContact, description: "Create a contact, now with tags." };
    expect(
      reads.decide(changed, { arguments: { name: "A" }, listed: false, messageId: "m" }).type,
    ).toBe("held");
  });

  test("a listed tool called with arguments runs, since its definition was sent", () => {
    const reads = createSchemaReads([], undefined);
    expect(reads.decide(deleteAll, { arguments: {}, listed: true }).type).toBe("run");
  });
});

describe("namingTool", () => {
  test("starts an error with the tool it is about, once", () => {
    const named = namingTool("crm__get", {
      content: [{ type: "text", text: "boom" }],
      isError: true,
    });
    expect(text(named)).toBe("crm__get: boom");
    expect(text(namingTool("crm__get", named))).toBe("crm__get: boom");
  });
});

// ── Saved calls ─────────────────────────────────────────────────────────────

const RUN = "run_1";
const ts = () => new Date().toISOString();
const wireInput = { name: "crm__create_contact", arguments: { name: "Ada" } };

/** A run whose one call went through the call tool, saved with debug off. */
function savedRun(): ConversationEvent[] {
  const llm: LlmResponseEvent = {
    ts: ts(),
    type: "llm.response",
    runId: RUN,
    model: "m",
    content: [
      {
        type: "tool-call",
        toolCallId: "c1",
        toolName: CALL_TOOL_NAME,
        input: JSON.stringify(wireInput),
      },
    ],
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    llmMs: 1,
    finishReason: "tool-calls",
  } as LlmResponseEvent;
  const start = conversationEventOf(
    {
      type: "tool.start",
      data: {
        runId: RUN,
        id: "c1",
        name: "crm__create_contact",
        input: { name: "Ada" },
        unwrapped: true,
      },
    },
    false,
  );
  const done = conversationEventOf(
    {
      type: "tool.done",
      data: {
        runId: RUN,
        id: "c1",
        name: "crm__create_contact",
        ok: true,
        ms: 1,
        output: "created",
        schemaRead: { name: "crm__create_contact", hash: "h" },
      },
    },
    false,
  );
  return [
    { ts: ts(), type: "user.message", content: [{ type: "text", text: "add Ada" }] },
    { ts: ts(), type: "run.start", runId: RUN, model: "m" },
    llm,
    start as ConversationEvent,
    done as ConversationEvent,
    { ts: ts(), type: "run.done", runId: RUN, stopReason: "complete" } as ConversationEvent,
  ];
}

describe("a saved call through the call tool", () => {
  test("tool.start keeps the real input with debug off; a direct call's input stays debug-only", () => {
    const events = savedRun();
    expect(events[3]).toMatchObject({ name: "crm__create_contact", input: { name: "Ada" } });
    const direct = conversationEventOf(
      { type: "tool.start", data: { runId: RUN, id: "c2", name: "crm__get", input: { id: 1 } } },
      false,
    );
    expect(direct && "input" in direct).toBe(false);
    expect(events[4]).toMatchObject({ schemaRead: { name: "crm__create_contact", hash: "h" } });
  });

  test("replay keeps the wire call, and stamps the read on the tool message", () => {
    const messages = reconstructMessages(savedRun());
    const assistant = messages.find((m) => m.role === "assistant") as StoredMessage;
    const call = Array.isArray(assistant.content) ? assistant.content[0] : undefined;
    expect(call?.type === "tool-call" && call.toolName).toBe(CALL_TOOL_NAME);
    expect(assistant.metadata?.toolCalls?.[0]).toMatchObject({
      name: "crm__create_contact",
      input: { name: "Ada" },
    });
    const tool = messages.find((m) => m.role === "tool");
    expect(tool?.metadata?.schemaRead).toEqual({ name: "crm__create_contact", hash: "h" });
  });

  test("the conversations display shows the tool it reached, from saved events only", () => {
    const lines = savedRun().map((e) => JSON.stringify(e));
    const projected = projectConversation(
      { id: "conv_1", createdAt: ts(), updatedAt: ts() } as Parameters<
        typeof projectConversation
      >[0],
      lines,
    );
    const call = projected.messages.flatMap((m) => m.toolCalls ?? [])[0];
    expect(call).toMatchObject({ name: "crm__create_contact", input: { name: "Ada" } });
  });

  test("carry and the compaction transcript read the tool it reached", async () => {
    const messages = reconstructMessages(savedRun());
    expect(conversationCarry(messages).calledTools).toEqual(["crm__create_contact"]);
    let transcript = "";
    await summarizeMessages(async (req) => {
      transcript = req.text;
      return {
        text: "summary",
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    }, messages);
    expect(transcript).toContain('[tool-call crm__create_contact({"name":"Ada"})]');
  });
});

describe("collectSchemaReads", () => {
  test("a saved read counts on the next turn; compaction folds it away, so the tool is read again", () => {
    const messages = reconstructMessages(savedRun());
    expect(collectSchemaReads(messages)).toEqual([{ name: "crm__create_contact", hash: "h" }]);
    const compacted = compactionSummaryMessages("Ada was added.", ts());
    expect(collectSchemaReads(compacted)).toEqual([]);
  });
});
