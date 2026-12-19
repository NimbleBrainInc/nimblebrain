/**
 * The call tool: one fixed tool through which a model calls any tool it was not
 * sent, shared by every place a model's call is dispatched (the engine loop and
 * the tool projection) and by every reader of a saved call.
 *
 * A run that uses it starts with a short list that does not change. A tool's
 * definition is added at the end of the chat, as the result of reading it, so
 * loading a tool never changes the front of the prompt (ADR-0080).
 *
 * The call tool is no tool of its own: dispatch unwraps it first, so every check
 * and every record sees the tool it names. It is in no tool source, so `/mcp`
 * cannot list it; the run door adds {@link CALL_TOOL} to a run's list.
 */

import { createHash } from "node:crypto";
import { MAX_TOOL_RESULT_CHARS } from "../limits.ts";
import { textContent } from "../run/content-helpers.ts";
import type { SchemaRead } from "../run/events.ts";
import {
  TOOL_SCHEMA_READ_META_KEY,
  TOOL_SCHEMA_TOO_LARGE,
  type ToolResult,
  type ToolSchema,
} from "../run/types.ts";
import { coerceAndValidateToolInput } from "./tool-call.ts";

export const CALL_TOOL_NAME = "nb__call_tool";

/** Names the call tool never calls: itself, and the engine's own tool-list state. */
const NEVER_INNER: ReadonlySet<string> = new Set([CALL_TOOL_NAME, "nb__manage_tools"]);

export const CALL_TOOL: ToolSchema = {
  name: CALL_TOOL_NAME,
  description:
    "Call a tool that is not in your list. The first time you use a tool, send only its name: " +
    "you get its instructions and nothing runs. Then call again with arguments that follow its " +
    "input schema, or {} if it takes none. Find tool names with nb__search. A tool name from " +
    "earlier in the chat that is not in your list is called through here.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "The tool's exact name, as source__tool." },
      arguments: {
        type: "object",
        additionalProperties: true,
        description:
          "The tool's own arguments. Leave out until you have read its instructions. Send {} to run a tool that takes none.",
      },
    },
    required: ["name"],
    additionalProperties: false,
  },
};

/** How `nb__search` describes itself to a run that uses the call tool. */
export const SEARCH_DESCRIPTION =
  "Search the tools you can use by keyword (scope: tools) or the connector catalog for servers to install (scope: catalog). Returns names with one line about each. A query that is one exact tool name returns that tool's full instructions. Call a match that is not in your tool list through nb__call_tool.";

/** What a search result says about calling a match. */
export const SEARCH_GUIDANCE =
  "\nA match in your tool list can be called directly. Call any other through nb__call_tool, sending only its name first.";

/** The answer to a direct call of a tool the run was not sent. */
export function notListedMessage(name: string): string {
  return NEVER_INNER.has(name)
    ? `${name} is not available in this run.`
    : `${name} is not in your tool list. Use nb__call_tool to call it: send only its name first.`;
}

/** A call as a reader needs it: the tool it reached, and that tool's arguments. */
export interface UnwrappedCall {
  name: string;
  input: Record<string, unknown>;
  /** The call went through the call tool. */
  wrapped: boolean;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : undefined;
}

/**
 * The tool a saved call reached, with its arguments. A saved block keeps the
 * call the model made, so a reader that wants the real tool asks here; model
 * replay does not.
 */
export function unwrapCall(name: string, input: unknown): UnwrappedCall {
  const outer = asObject(input) ?? {};
  const inner = outer.name;
  if (name !== CALL_TOOL_NAME || typeof inner !== "string" || inner === "") {
    return { name, input: outer, wrapped: false };
  }
  return { name: inner, input: asObject(outer.arguments) ?? {}, wrapped: true };
}

/** A call-tool call, checked: the tool it names, and its arguments when it sent any. */
export type ParsedCallTool =
  | { name: string; arguments: Record<string, unknown> | undefined }
  | { refusal: ToolResult };

/** Check a call to the call tool and take it apart. The named tool is not looked up here. */
export function parseCallTool(input: Record<string, unknown>): ParsedCallTool {
  const checked = coerceAndValidateToolInput(input, CALL_TOOL);
  const named = typeof checked.input.name === "string" ? checked.input.name : "";
  if (checked.errorResult || named === "") {
    const result = checked.errorResult ?? errorResult("Send the name of the tool to call.");
    return { refusal: named ? namingTool(named, result) : result };
  }
  if (NEVER_INNER.has(named)) return { refusal: errorResult(notCallable(named)) };
  return { name: named, arguments: checked.input.arguments as Record<string, unknown> | undefined };
}

function errorResult(text: string, reason?: string): ToolResult {
  return {
    content: textContent(text),
    isError: true,
    ...(reason ? { structuredContent: { reason } } : {}),
  };
}

function notCallable(name: string): string {
  return `${name} cannot be called through nb__call_tool.`;
}

/** The answer when the run has no tool of this name, or may not call it. */
export function unavailableInner(name: string): ToolResult {
  return errorResult(
    `${name} is not available in this run. Find the tools you can call with nb__search; a tool whose connector is reconnecting is listed again later.`,
  );
}

/**
 * An error result whose text starts with the tool it is about. A worker sees
 * every tool behind the one call tool, and tells repeated failures apart by the
 * start of the text.
 */
export function namingTool(name: string, result: ToolResult): ToolResult {
  if (!result.isError) return result;
  const [first, ...rest] = result.content;
  if (first?.type === "text" && "text" in first && typeof first.text === "string") {
    if (first.text.startsWith(name)) return result;
    return { ...result, content: [{ ...first, text: `${name}: ${first.text}` }, ...rest] };
  }
  return { ...result, content: [...textContent(`${name}: the call failed.`), ...result.content] };
}

/** JSON with every object's keys in one order, so equal schemas hash alike. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => [k, canonical(v)]),
  );
}

/** Identifies the instructions a model read, so a tool that changed is read again. */
export function schemaHash(tool: ToolSchema): string {
  return createHash("sha256")
    .update(JSON.stringify(canonical([tool.description, tool.inputSchema])))
    .digest("hex");
}

/**
 * A tool's instructions: its description and its own input schema, unflattened,
 * in one text block. Refused by name when they do not fit one result, since a
 * cut schema would read as a whole one.
 */
export function toolInstructions(
  tool: ToolSchema,
  lead: string,
  maxToolResultSize: number | undefined,
): ToolResult {
  const text =
    `${lead} To run it, call nb__call_tool with its name and arguments that follow its input schema, or {} if it takes none.\n` +
    `${tool.description}\nInput schema: ${JSON.stringify(tool.inputSchema)}`;
  const limit =
    maxToolResultSize && maxToolResultSize > 0
      ? Math.min(maxToolResultSize, MAX_TOOL_RESULT_CHARS)
      : MAX_TOOL_RESULT_CHARS;
  if (text.length > limit) {
    return errorResult(
      `${tool.name} cannot be called here: its instructions are ${text.length.toLocaleString("en-US")} characters, over the limit of ${limit.toLocaleString("en-US")} for one result.`,
      TOOL_SCHEMA_TOO_LARGE,
    );
  }
  return { content: textContent(text), isError: false };
}

/**
 * The instructions as `nb__search` answers an exact tool name, marked so the
 * projection records the read. Only the platform's own in-process tools can
 * carry the marker; it is stripped from anything a connector returns.
 */
export function searchedInstructions(
  tool: ToolSchema,
  maxToolResultSize: number | undefined,
): ToolResult {
  const result = toolInstructions(
    tool,
    `These are the instructions for ${tool.name}.`,
    maxToolResultSize,
  );
  if (result.isError) return result;
  return {
    ...result,
    _meta: { [TOOL_SCHEMA_READ_META_KEY]: { name: tool.name, hash: schemaHash(tool) } },
  };
}

/** The read a search result is marked with, if any. */
export function searchedRead(result: ToolResult): SchemaRead | undefined {
  const raw = result._meta?.[TOOL_SCHEMA_READ_META_KEY] as
    | { name?: unknown; hash?: unknown }
    | undefined;
  return typeof raw?.name === "string" && typeof raw.hash === "string"
    ? { name: raw.name, hash: raw.hash }
    : undefined;
}

/** What a call through the call tool does. */
export type ReadDecision =
  | { type: "run" }
  /** Nothing runs: the model gets `result`. `read` is set on the call that carries the instructions. */
  | { type: "held"; result: ToolResult; read?: SchemaRead }
  | { type: "refused"; result: ToolResult };

/** Which tools' instructions the model has read, for one run. */
export interface SchemaReads {
  /**
   * Decide a call before anything else checks it. No `arguments` means read:
   * it never runs. A call with arguments runs only when the tool was read, by a
   * model message before this one.
   */
  decide(
    tool: ToolSchema,
    call: {
      arguments: Record<string, unknown> | undefined;
      /** The model message the call came from, when the caller knows it. */
      messageId?: string;
      /** The tool is in the list the model was sent, so it has its definition. */
      listed: boolean;
    },
  ): ReadDecision;
  /** A search answered with the tool's instructions. */
  searched(read: SchemaRead, messageId: string | undefined): void;
  /** The result carrying `name`'s instructions is on its way to the model. */
  answered(name: string): void;
}

interface ReadState {
  hash: string;
  /** The model message that read it in this run; absent for an earlier turn's read. */
  messageId?: string;
  /** Its instructions have not left yet, so a call arriving now was written without them. */
  answering?: boolean;
}

export function createSchemaReads(
  earlier: readonly SchemaRead[],
  maxToolResultSize: number | undefined,
): SchemaReads {
  const reads = new Map<string, ReadState>(earlier.map((r) => [r.name, { hash: r.hash }]));

  /** Read by a call this one was written beside, so its writer has not seen the instructions. */
  const isSibling = (state: ReadState, messageId: string | undefined) =>
    state.answering === true || (messageId !== undefined && state.messageId === messageId);

  /** Record a read that is on its way to the model. */
  const reading = (read: SchemaRead, messageId: string | undefined) => {
    reads.set(read.name, {
      hash: read.hash,
      answering: true,
      ...(messageId !== undefined ? { messageId } : {}),
    });
  };

  return {
    decide(tool, call) {
      if (call.listed && call.arguments) return { type: "run" };
      const read = { name: tool.name, hash: schemaHash(tool) };
      const state = reads.get(tool.name);
      const current = state?.hash === read.hash ? state : undefined;
      if (current && isSibling(current, call.messageId)) return siblingHeld(tool.name);
      if (current && call.arguments) return { type: "run" };
      const result = toolInstructions(
        tool,
        `Not run: these are the instructions for ${tool.name}.`,
        maxToolResultSize,
      );
      if (result.isError) return { type: "refused", result };
      if (!current) reading(read, call.messageId);
      return { type: "held", result, read };
    },
    searched(read, messageId) {
      if (reads.get(read.name)?.hash !== read.hash) reading(read, messageId);
    },
    answered(name) {
      const state = reads.get(name);
      if (state) state.answering = false;
    },
  };
}

function siblingHeld(name: string): ReadDecision {
  return {
    type: "held",
    result: {
      content: textContent(
        `Not run: the instructions for ${name} are in this same set of results. Read them, then call again.`,
      ),
      isError: false,
    },
  };
}

/**
 * The tools whose instructions a conversation's history carries, by the hash of
 * what was read; a later read of the same tool replaces an earlier one. Reads
 * the marks the reconstructor puts on tool messages, never result text, which
 * any connector can write. A compaction that folds the message drops its mark,
 * so the tool is read again.
 */
export function collectSchemaReads(
  messages: readonly { metadata?: { schemaRead?: SchemaRead } }[],
): SchemaRead[] {
  const reads = new Map<string, SchemaRead>();
  for (const { metadata } of messages) {
    if (metadata?.schemaRead) reads.set(metadata.schemaRead.name, metadata.schemaRead);
  }
  return [...reads.values()];
}
