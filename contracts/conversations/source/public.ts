/**
 * The public tools' schemas: the TypeBox authoring source for the `$defs`
 * entries of every tool `contract.ts` marks public.
 *
 * `contracts/scripts/emit-contracts.ts` turns this file into the published document
 * (`schemas/contracts/conversations/v1/contract.json`), and `--check` fails when
 * the committed document differs. Nothing at runtime imports this file.
 *
 * Scope (workspace and owner) and principal are never arguments: they are
 * carried by the call's authenticated context (CONTRACT.md, "Scope and
 * principal").
 */

import { type Static, Type } from "@sinclair/typebox";

/**
 * A string enum in the `{ type, enum }` form JSON Schema validators and MCP
 * clients expect, narrowed to its literals for TypeScript.
 */
function StringEnum<T extends string>(
  values: readonly T[],
  options: { description?: string } = {},
) {
  return Type.Unsafe<T>({ type: "string", enum: [...values], ...options });
}

/** A user's answer to an agent's request to use a plugin, as a stored user message carries it. */
/**
 * A user message's answer to a prompt its writer showed: the `user.message` event's own
 * value, opaque to the implementation and passed through verbatim.
 */
const PluginRequestAnswer = Type.Unknown({
  description:
    "On a user message: the pluginRequestAnswer its user.message event carries, verbatim. The writer's own value (which prompt of the writer's the message answers); the implementation never reads it. Absent when the event carries none.",
});

/** The most rows one `list` page answers. */
const LIST_LIMIT_MAX = 200;
/** The most conversations one `search` answers. */
const SEARCH_LIMIT_MAX = 100;
/** The most messages one `get` answers. */
const GET_LIMIT_MAX = 1000;
/** The longest title `update` stores; generated titles are far shorter. */
const TITLE_MAX_LENGTH = 200;

export const ConversationsListInput = Type.Object({
  limit: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: LIST_LIMIT_MAX,
      description: `Max conversations to return, 1 to ${LIST_LIMIT_MAX}. Default: 20.`,
    }),
  ),
  cursor: Type.Optional(
    Type.String({ description: "Opaque pagination cursor from a previous response." }),
  ),
  search: Type.Optional(
    Type.String({
      description:
        "Only conversations whose title or preview match, by the implementation's text matching. It SHOULD include a case-insensitive substring match.",
    }),
  ),
  sortBy: Type.Optional(
    StringEnum(["created", "updated"] as const, {
      description:
        'Sort field, newest first, ties broken by id. Default: "updated" (last activity). A conversation whose activity changes between pages MAY move under "updated": it can be repeated or skipped.',
    }),
  ),
  dateFrom: Type.Optional(
    Type.String({
      description: "Filter: only conversations created on or after this ISO 8601 date.",
    }),
  ),
  dateTo: Type.Optional(
    Type.String({
      description: "Filter: only conversations created on or before this ISO 8601 date.",
    }),
  ),
});
// No `workspaceId`: conversations are workspace-owned and the workspace is the
// call's scope (the host context), never a caller-supplied coordinate.
export type ConversationsListInput = Static<typeof ConversationsListInput>;

/**
 * Description shared by every tool that addresses one conversation.
 *
 * `id` is optional on all of them: an agent inside a chat has no way to learn
 * its own conversation id, so requiring one made the current conversation the
 * only one these tools could not reach. Omitted, it resolves from the request
 * context.
 */
const CONVERSATION_ID_DESCRIPTION =
  'Conversation ID. Omit it (or pass "current") to address the conversation this call is happening inside; required from outside a chat.';

export const ConversationsGetInput = Type.Object({
  id: Type.Optional(Type.String({ description: CONVERSATION_ID_DESCRIPTION })),
  expand: Type.Optional(
    StringEnum(["metadata", "messages", "full"] as const, {
      description:
        'How much of the conversation to return. "metadata" returns just metadata (no messages). "messages" (default) returns metadata and the most recent `limit` messages, under the implementation\'s size bound. "full" returns every message under a larger size bound; either bound keeps the newest messages and drops older ones, and says so (`truncated`).',
    }),
  ),
  limit: Type.Optional(
    Type.Integer({
      minimum: 0,
      maximum: GET_LIMIT_MAX,
      description: `Max messages to return when expand is "messages" (the default mode), 0 to ${GET_LIMIT_MAX}. Counted from the end of the conversation. Default: 20. Ignored when expand is "metadata" or "full".`,
    }),
  ),
});
export type ConversationsGetInput = Static<typeof ConversationsGetInput>;

export const ConversationsSearchInput = Type.Object(
  {
    query: Type.String({
      description:
        "Search query, matched by the implementation's text matching against the title and the text of messages a person sees. It SHOULD include a case-insensitive substring match. Tool calls, tool output, reasoning and usage are not searched.",
    }),
    limit: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: SEARCH_LIMIT_MAX,
        description: `Max conversations to return, 1 to ${SEARCH_LIMIT_MAX}. Default: 10.`,
      }),
    ),
  },
  { required: ["query"] },
);
export type ConversationsSearchInput = Static<typeof ConversationsSearchInput>;

export const ConversationsUpdateInput = Type.Object(
  {
    id: Type.Optional(Type.String({ description: CONVERSATION_ID_DESCRIPTION })),
    title: Type.String({
      maxLength: TITLE_MAX_LENGTH,
      description: `New title for the conversation, at most ${TITLE_MAX_LENGTH} characters.`,
    }),
  },
  { required: ["title"] },
);
export type ConversationsUpdateInput = Static<typeof ConversationsUpdateInput>;

export const ConversationsStatsInput = Type.Object({
  period: Type.Optional(
    StringEnum(["day", "week", "month", "all"] as const, {
      description: 'Time period for stats. Default: "week".',
    }),
  ),
});
export type ConversationsStatsInput = Static<typeof ConversationsStatsInput>;

export const ConversationsExportInput = Type.Object(
  {
    id: Type.Optional(Type.String({ description: CONVERSATION_ID_DESCRIPTION })),
    format: StringEnum(["markdown", "json"] as const, { description: "Export format." }),
  },
  { required: ["format"] },
);
export type ConversationsExportInput = Static<typeof ConversationsExportInput>;

// ── Output schemas ──────────────────────────────────────────────────────
//
// Each tool's result, published as its `outputSchema`. A shape projected from
// stored events admits every value an event can hold, not only what a host
// writes today.

const NullableString = Type.Union([Type.String(), Type.Null()]);

/** A conversation as its events project it: the row `list` and `update` describe. */
const ConversationSummaryFields = {
  id: Type.String(),
  createdAt: Type.String({ description: "When create stored it: its context now." }),
  updatedAt: Type.String({
    description: "Its last activity: the ts of its last event, or createdAt when it has none.",
  }),
  messageCount: Type.Number({
    description: "User messages plus runs that have at least one llm.response.",
  }),
  totalInputTokens: Type.Number({
    description: "Input tokens of every llm.response and aux.usage event.",
  }),
  totalOutputTokens: Type.Number({
    description: "Output tokens of every llm.response and aux.usage event.",
  }),
  lastModel: Type.Union([Type.String(), Type.Null()], {
    description: "The model of the last llm.response event; null when there is none.",
  }),
  preview: Type.String({
    description: "The conversation's first user message, capped for the response.",
  }),
};

/** What `conversations__update` returns: the conversation as a reader now projects it. */
export const ConversationsUpdateOutput = Type.Object({
  ...ConversationSummaryFields,
  title: NullableString,
});
export type ConversationsUpdateOutput = Static<typeof ConversationsUpdateOutput>;

/** One row of `conversations__list`. */
export const ConversationListEntry = Type.Object({
  ...ConversationSummaryFields,
  title: NullableString,
});
export type ConversationListEntry = Static<typeof ConversationListEntry>;

/** What `conversations__list` returns: one page of the workspace's conversations. */
export const ConversationsListOutput = Type.Object({
  conversations: Type.Array(ConversationListEntry),
  nextCursor: Type.Union([Type.String(), Type.Null()], {
    description: "Pass as `cursor` for the next page; null on the last page.",
  }),
  totalCount: Type.Optional(
    Type.Number({
      description:
        "The number of conversations that match the filters, on every page. The implementation MAY omit it.",
    }),
  ),
});
export type ConversationsListOutput = Static<typeof ConversationsListOutput>;

export const DisplayResourceLink = Type.Object({
  uri: Type.String(),
  name: Type.Optional(Type.String()),
  mimeType: Type.Optional(Type.String()),
  description: Type.Optional(Type.String()),
});
export type DisplayResourceLink = Static<typeof DisplayResourceLink>;

/**
 * MCP tool-result envelope — identical shape to what streaming emits, so the
 * UI consumes one type regardless of source. `content[0].text` is the tool's
 * text output; `isError` mirrors `!ok`.
 */
export const DisplayToolResult = Type.Object({
  content: Type.Array(Type.Object({ type: Type.String(), text: Type.Optional(Type.String()) })),
  structuredContent: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  isError: Type.Boolean(),
});
export type DisplayToolResult = Static<typeof DisplayToolResult>;

export const DisplayToolCall = Type.Object({
  id: Type.String(),
  name: Type.String({ description: "The tool's name as the run called it." }),
  status: StringEnum(["done", "error"] as const, {
    description: "Terminal status — tool calls from history are never mid-flight.",
  }),
  ok: Type.Boolean(),
  ms: Type.Number(),
  input: Type.Record(Type.String(), Type.Unknown()),
  result: DisplayToolResult,
  resourceUri: Type.Optional(Type.String()),
  resourceLinks: Type.Optional(Type.Array(DisplayResourceLink)),
});
export type DisplayToolCall = Static<typeof DisplayToolCall>;

export const DisplayBlock = Type.Union([
  Type.Object({ type: StringEnum(["text"] as const), text: Type.String() }),
  Type.Object({ type: StringEnum(["reasoning"] as const), text: Type.String() }),
  Type.Object({ type: StringEnum(["tool"] as const), toolCalls: Type.Array(DisplayToolCall) }),
]);
export type DisplayBlock = Static<typeof DisplayBlock>;

export const DisplayUsage = Type.Object({
  inputTokens: Type.Number(),
  outputTokens: Type.Number(),
  cacheReadTokens: Type.Optional(Type.Number()),
  /**
   * Cache-write and reasoning subtotals, carried so a `get` or JSON export
   * holds the turn's full usage, not only its input and output tokens.
   */
  cacheWriteTokens: Type.Optional(Type.Number()),
  reasoningTokens: Type.Optional(Type.Number()),
  model: Type.String({
    description: "Model of the last LLM call in the run (runs can switch models mid-turn).",
  }),
  llmMs: Type.Number(),
});
export type DisplayUsage = Static<typeof DisplayUsage>;

export const DisplayFile = Type.Object({
  id: Type.String(),
  filename: Type.String(),
  mimeType: Type.String(),
  size: Type.Number(),
  extracted: Type.Boolean(),
});
export type DisplayFile = Static<typeof DisplayFile>;

/** One skill in a turn's `skills.loaded` telemetry, projected for display. */
export const DisplaySkill = Type.Object({
  id: Type.String(),
  name: Type.String({ description: "The skill's own name — safe to render directly." }),
  connector: Type.Optional(
    Type.String({ description: "The MCP server that published it; absent for filesystem skills." }),
  ),
  // A string, not an enum: the scope is read from the recorded event, and a
  // record keeps the vocabulary current when it was written (`bundle` and
  // `platform` name tiers that are `provided` and `org` today).
  scope: Type.String({
    description: 'Storage tier the skill loaded from: "org", "workspace", "user" or "provided".',
  }),
  tokens: Type.Number(),
  loadedBy: Type.String(),
  reason: Type.String(),
});
export type DisplaySkill = Static<typeof DisplaySkill>;

/** A turn's skills-loaded telemetry — the ledger line's data. */
export const DisplaySkillsContext = Type.Object({
  skills: Type.Array(DisplaySkill),
  totalTokens: Type.Number(),
});
export type DisplaySkillsContext = Static<typeof DisplaySkillsContext>;

/**
 * A single chat turn as it should be rendered. One per `user.message` event
 * and one per `run.start`→`run.done` span — never split per iteration.
 */
export const DisplayMessage = Type.Object({
  role: StringEnum(["user", "assistant"] as const),
  content: Type.String({ description: "Aggregated text across all text blocks." }),
  blocks: Type.Array(DisplayBlock, {
    description: "Ordered content blocks — the primary structure for rendering.",
  }),
  timestamp: Type.String({
    description:
      "A user message's: its event's ts. An assistant message's: its run's run.done or run.error ts, the ts of the event that interrupted it, or, while the run is open, its run.start's ts.",
  }),
  userId: Type.Optional(Type.String()),
  toolCalls: Type.Optional(
    Type.Array(DisplayToolCall, { description: "All tool calls flattened out of blocks." }),
  ),
  /** Aggregate LLM usage for the whole turn; absent on user messages. */
  usage: Type.Optional(DisplayUsage),
  files: Type.Optional(Type.Array(DisplayFile)),
  pluginRequestAnswer: Type.Optional(PluginRequestAnswer),
  stopReason: Type.Optional(
    Type.String({
      description:
        'On every assistant message of an ended run, why it ended: its run.done stopReason, verbatim, with "complete" for a finished reply (and for a run.done whose stopReason is absent or not a non-empty string); "error" for run.error; "interrupted" for a run a later user.message or run.start ended with no terminal event between. Absent on user messages and only on the open run\'s message (the conversation\'s last run, with no terminal event), so its absence on an assistant message means that run is open. Whether an open run is still generating is the host\'s to know, not the implementation\'s.',
    }),
  ),
  /**
   * Skills the runtime composed into this turn's prompt (the `skills.loaded`
   * event for the run) — the Context Ledger's durable source. Absent when the
   * turn loaded none.
   */
  skillsLoaded: Type.Optional(DisplaySkillsContext),
});
export type DisplayMessage = Static<typeof DisplayMessage>;

/** Metadata `conversations__get` returns for a conversation. */
export const ConversationMetadata = Type.Object({
  id: Type.String(),
  title: NullableString,
  createdAt: Type.String(),
  updatedAt: Type.String(),
  totalInputTokens: Type.Number(),
  totalOutputTokens: Type.Number(),
  lastModel: NullableString,
});
export type ConversationMetadata = Static<typeof ConversationMetadata>;

/**
 * What `conversations__get` returns. `expand: "metadata"` sends no messages; `"messages"` the
 * most recent `limit` under a size bound; `"full"` every message under a larger one. Either
 * bound drops older messages first and says so.
 */
export const ConversationsGetOutput = Type.Object({
  metadata: ConversationMetadata,
  totalMessages: Type.Number({ description: "Every message the conversation projects to." }),
  truncated: Type.Optional(
    Type.Boolean({
      description:
        "Present, and true, when the size bound dropped older messages from what expand and limit asked for.",
    }),
  ),
  droppedOlderMessages: Type.Optional(
    Type.Number({ description: "How many older messages the size bound dropped." }),
  ),
  truncationHint: Type.Optional(Type.String()),
  messages: Type.Array(DisplayMessage),
});
export type ConversationsGetOutput = Static<typeof ConversationsGetOutput>;

/** What `conversations__export` returns: the transcript as Markdown or as JSON text. */
export const ConversationsExportOutput = Type.Object({ content: Type.String() });
export type ConversationsExportOutput = Static<typeof ConversationsExportOutput>;

/** One conversation whose messages matched a `conversations__search` query. */
export const ConversationSearchResult = Type.Object({
  id: Type.String(),
  title: NullableString,
  matches: Type.Array(Type.Object({ snippet: Type.String() })),
});
export type ConversationSearchResult = Static<typeof ConversationSearchResult>;

/** What `conversations__search` returns. */
export const ConversationsSearchOutput = Type.Object({
  results: Type.Array(ConversationSearchResult, {
    description: "Matching conversations, most recently active first, at most limit.",
  }),
  totalMatches: Type.Optional(
    Type.Number({
      description:
        "The number of conversations that match, which MAY exceed results when limit cut them. The implementation MAY omit it.",
    }),
  ),
});
export type ConversationsSearchOutput = Static<typeof ConversationsSearchOutput>;

/** One model's share of a `conversations__stats` period. */
export const ConversationModelStats = Type.Object({
  inputTokens: Type.Number(),
  outputTokens: Type.Number(),
  conversations: Type.Number({ description: "Conversations with a turn on this model." }),
});
export type ConversationModelStats = Static<typeof ConversationModelStats>;

/** What `conversations__stats` returns: token usage for the period in the current workspace. */
export const ConversationsStatsOutput = Type.Object({
  period: Type.Object({
    since: Type.String({
      description:
        'The period\'s lower bound: until less 1, 7 or 30 days for "day", "week" and "month"; "" for "all".',
    }),
    until: Type.String({ description: "The call's context now." }),
  }),
  totalConversations: Type.Number({
    description: "Conversations created in the period; the totals below are theirs.",
  }),
  totalInputTokens: Type.Number(),
  totalOutputTokens: Type.Number(),
  byModel: Type.Record(Type.String(), ConversationModelStats, {
    description: "Usage keyed by model id.",
  }),
  topTools: Type.Array(Type.Object({ name: Type.String(), callCount: Type.Number() }), {
    description: "Tools by call count, most-called first.",
  }),
});
export type ConversationsStatsOutput = Static<typeof ConversationsStatsOutput>;
