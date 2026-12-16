/**
 * The contract's public tools over the store: what people and agents read. Each takes its
 * input (already checked against the contract's input schema) and the call's scope, and
 * returns the contract's output. A failure throws a `ToolCallError` with a public code.
 *
 * No output names a host fact (the caller's workspace or owner, a bound model, whether a
 * reply is generating): a host that shows those adds them itself. A conversation that does
 * not read (`CorruptConversationError`) answers as absent; any other failure propagates, and
 * the server answers it `internal_error`, never as absence.
 */

import { ToolCallError } from "../../server-sdk/src/index.ts";
import type { Input } from "./contract.ts";
import {
  type DisplayConversation,
  type DisplayMessage,
  type DisplayToolCall,
  projectConversation,
} from "./display.ts";
import { CorruptConversationError, summaryOf } from "./scan.ts";
import {
  ConversationNotFoundError,
  type ConversationStore,
  type Found,
  type Scope,
} from "./store.ts";

const NOT_FOUND = "Conversation not found: ";

export const notFound = (id: string) =>
  new ToolCallError("conversation_not_found", `${NOT_FOUND}${id}`);

// ── Previews ───────────────────────────────────────────────────────────────

/** The longest preview a response carries. */
export const PREVIEW_MAX_CHARS = 200;

/**
 * Cap a preview on its way out, at a word boundary in the last quarter when there is one.
 * A preview is a conversation's first user message, so uncapped it carries a whole pasted
 * document into every response that lists it. The stored preview stays whole, so `list`'s
 * `search` still matches text past the cap.
 */
export function capPreview(text: string): string {
  if (text.length <= PREVIEW_MAX_CHARS) return text;
  const head = text.slice(0, PREVIEW_MAX_CHARS - 1);
  const lastSpace = head.lastIndexOf(" ");
  const cut = lastSpace > PREVIEW_MAX_CHARS * 0.75 ? head.slice(0, lastSpace) : head;
  return `${cut}…`;
}

// ── list ───────────────────────────────────────────────────────────────────

export interface Row {
  id: string;
  title: string | null;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  lastModel: string | null;
  preview: string;
}

function rowOf(found: Found): Row {
  const { meta, preview, messageCount } = summaryOf(found.scan);
  return {
    id: found.id,
    title: meta.title,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    messageCount,
    totalInputTokens: meta.totalInputTokens,
    totalOutputTokens: meta.totalOutputTokens,
    lastModel: meta.lastModel,
    preview,
  };
}

type SortBy = "created" | "updated";
const sortKeyOf = (row: Row, sortBy: SortBy) =>
  sortBy === "created" ? row.createdAt : row.updatedAt;

/** Newest first; ties broken by id, so the order is total and a cursor has one place. */
function compareRows(a: { key: string; id: string }, b: { key: string; id: string }): number {
  return b.key.localeCompare(a.key) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

/**
 * A cursor is the position of the last row returned: its sort key and id, and the sort it
 * belongs to. The next page is every row after that position, so a conversation created
 * between pages never shifts one already returned or yet to come.
 */
interface CursorPoint {
  sortBy: SortBy;
  key: string;
  id: string;
}

function encodeCursor(point: CursorPoint): string {
  return Buffer.from(JSON.stringify([point.sortBy, point.key, point.id])).toString("base64url");
}

function decodeCursor(cursor: string, sortBy: SortBy): CursorPoint {
  try {
    const [s, key, id] = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown[];
    if (s === sortBy && typeof key === "string" && typeof id === "string") {
      return { sortBy, key, id };
    }
  } catch {
    // falls through to the refusal
  }
  throw new ToolCallError(
    "invalid_input",
    `Invalid arguments for "list": cursor is not one this server issued for sortBy "${sortBy}"`,
  );
}

export type ListInput = Input<"list">;

export interface ListPage {
  conversations: Row[];
  nextCursor: string | null;
  totalCount: number;
}

/** The rows in scope that match the filters, newest first. */
export async function rowsInScope(
  store: ConversationStore,
  scope: Scope,
  input: Pick<ListInput, "search" | "sortBy" | "dateFrom" | "dateTo">,
): Promise<Row[]> {
  let rows = (await store.list(scope)).map(rowOf);
  if (input.search) {
    const q = input.search.toLowerCase();
    rows = rows.filter(
      (r) => (r.title?.toLowerCase().includes(q) ?? false) || r.preview.toLowerCase().includes(q),
    );
  }
  const { dateFrom, dateTo } = input;
  if (dateFrom) rows = rows.filter((r) => r.createdAt >= dateFrom);
  if (dateTo) rows = rows.filter((r) => r.createdAt <= dateTo);
  const sortBy = input.sortBy ?? "updated";
  return rows
    .map((row) => ({ row, key: sortKeyOf(row, sortBy), id: row.id }))
    .sort(compareRows)
    .map((x) => x.row);
}

export async function listTool(
  store: ConversationStore,
  scope: Scope,
  input: ListInput,
): Promise<ListPage> {
  const sortBy = input.sortBy ?? "updated";
  const rows = await rowsInScope(store, scope, input);
  const totalCount = rows.length;
  let rest = rows;
  if (input.cursor) {
    const at = decodeCursor(input.cursor, sortBy);
    rest = rows.filter((r) => compareRows(at, { key: sortKeyOf(r, sortBy), id: r.id }) < 0);
  }
  const limit = input.limit ?? 20;
  const page = rest.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor =
    last && page.length === limit && rest.length > limit
      ? encodeCursor({ sortBy, key: sortKeyOf(last, sortBy), id: last.id })
      : null;
  return {
    conversations: page.map((r) => ({ ...r, preview: capPreview(r.preview) })),
    nextCursor,
    totalCount,
  };
}

// ── get ────────────────────────────────────────────────────────────────────

/** Messages the default `get` returns, counted from the end. */
export const DEFAULT_GET_LIMIT = 20;
/** The compact size of the messages the default `get` returns, before older ones drop. */
export const DEFAULT_GET_CHAR_CAP = 30_000;
/** The compact size of the messages `expand: "full"` returns, before older ones drop. */
export const FULL_GET_CHAR_CAP = 1_000_000;

/** A tool call with its result's `structuredContent` removed. */
function withoutStructuredContent(tc: DisplayToolCall): DisplayToolCall {
  if (tc.result.structuredContent === undefined) return tc;
  const { structuredContent: _omitted, ...result } = tc.result;
  return { ...tc, result };
}

/**
 * A message as the bounded `get` returns it: without its tool results' `structuredContent`,
 * which is kept for the inline views a full read renders. The bounded read is an agent's,
 * and it reads the result text, so the payload would only crowd older messages out of the cap.
 */
function forBoundedRead(message: DisplayMessage): DisplayMessage {
  if (!message.toolCalls) return message;
  return {
    ...message,
    blocks: message.blocks.map((b) =>
      b.type === "tool" ? { ...b, toolCalls: b.toolCalls.map(withoutStructuredContent) } : b,
    ),
    toolCalls: message.toolCalls.map(withoutStructuredContent),
  };
}

/** Whether `err` says a conversation does not read: it answers as absent. */
const isUnreadable = (err: unknown) => err instanceof CorruptConversationError;

function selectByCharCap(messages: DisplayMessage[], cap: number) {
  const kept: DisplayMessage[] = [];
  let used = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    const size = JSON.stringify(message).length;
    if (kept.length > 0 && used + size > cap) break;
    kept.unshift(message);
    used += size;
  }
  const dropped = messages.length - kept.length;
  return { messages: kept, droppedOlderMessages: dropped, truncated: dropped > 0 };
}

/** The conversation projected, or null when it is absent or does not read. */
async function projectOrNull(store: ConversationStore, scope: Scope, id: string) {
  const loaded = await store.load(scope, id).catch((err: unknown) => {
    if (isUnreadable(err)) return null;
    throw err;
  });
  if (!loaded) return null;
  const lines = loaded.text.split("\n").filter(Boolean);
  return projectConversation(loaded.header, lines.slice(1));
}

async function project(store: ConversationStore, scope: Scope, id: string) {
  const conv = await projectOrNull(store, scope, id);
  if (!conv) throw notFound(id);
  return conv;
}

export async function getTool(
  store: ConversationStore,
  scope: Scope,
  input: Input<"get"> & { id: string },
) {
  const conv = await project(store, scope, input.id);
  const metadata = {
    id: conv.meta.id,
    title: conv.meta.title,
    createdAt: conv.meta.createdAt,
    updatedAt: conv.meta.updatedAt,
    totalInputTokens: conv.meta.totalInputTokens,
    totalOutputTokens: conv.meta.totalOutputTokens,
    lastModel: conv.meta.lastModel,
  };
  const expand = input.expand ?? "messages";
  if (expand === "metadata") {
    return { metadata, messages: [], totalMessages: conv.messageCount };
  }
  const full = expand === "full";
  const limit = input.limit !== undefined && input.limit >= 0 ? input.limit : DEFAULT_GET_LIMIT;
  const windowed = full
    ? conv.messages
    : limit === 0
      ? []
      : conv.messages.slice(-limit).map(forBoundedRead);
  const cap = full ? FULL_GET_CHAR_CAP : DEFAULT_GET_CHAR_CAP;
  const { messages, droppedOlderMessages, truncated } = selectByCharCap(windowed, cap);
  // Small flags before the large `messages`, so a reader that slices from the end keeps them.
  return {
    metadata,
    totalMessages: conv.messageCount,
    ...(truncated
      ? {
          truncated: true,
          droppedOlderMessages,
          truncationHint: full
            ? `Returned the newest ${messages.length} of ${windowed.length} messages; the older ${droppedOlderMessages} exceeded the ${cap}-char response budget. Export the conversation for the whole transcript.`
            : `Returned ${messages.length} of the requested ${windowed.length} trailing messages; the older ${droppedOlderMessages} exceeded the ${cap}-char response budget. Use expand:"full" only if you genuinely need the entire transcript, or narrow the limit.`,
        }
      : {}),
    messages,
  };
}

// ── search ─────────────────────────────────────────────────────────────────

const SNIPPET_CONTEXT = 100;
const MAX_SNIPPETS_PER_CONVERSATION = 3;

function extractSnippet(text: string, at: number, length: number): string {
  const start = Math.max(0, at - SNIPPET_CONTEXT);
  const end = Math.min(text.length, at + length + SNIPPET_CONTEXT);
  let snippet = text.slice(start, end);
  if (start > 0) snippet = `...${snippet}`;
  if (end < text.length) snippet = `${snippet}...`;
  return snippet;
}

/**
 * The text a person sees in a conversation: its title, then each message's text blocks in
 * order. Tool calls, reasoning, usage and the stored events' own fields are not text a
 * person reads, so a search never matches them.
 */
function visibleTexts(conv: DisplayConversation): string[] {
  const texts = conv.meta.title ? [conv.meta.title] : [];
  for (const message of conv.messages) {
    for (const block of message.blocks) {
      if (block.type === "text" && block.text) texts.push(block.text);
    }
  }
  return texts;
}

function snippetsOf(texts: string[], query: string): Array<{ snippet: string }> {
  const q = query.toLowerCase();
  const matches: Array<{ snippet: string }> = [];
  for (const text of texts) {
    if (matches.length >= MAX_SNIPPETS_PER_CONVERSATION) break;
    const pos = text.toLowerCase().indexOf(q);
    if (pos >= 0) matches.push({ snippet: extractSnippet(text, pos, query.length) });
  }
  return matches;
}

export async function searchTool(store: ConversationStore, scope: Scope, input: Input<"search">) {
  const query = input.query.trim();
  if (!query) {
    throw new ToolCallError(
      "invalid_input",
      'Invalid arguments for "search": query is required and cannot be empty',
    );
  }
  const limit = input.limit ?? 10;
  const results: Array<{ id: string; title: string | null; matches: Array<{ snippet: string }> }> =
    [];
  for (const row of await rowsInScope(store, scope, {})) {
    if (results.length >= limit) break;
    const conv = await projectOrNull(store, scope, row.id);
    if (!conv) continue;
    const matches = snippetsOf(visibleTexts(conv), query);
    if (matches.length > 0) results.push({ id: row.id, title: row.title, matches });
  }
  // `totalMatches` is optional, and this search stops at `limit`, so it cannot state one.
  return { results };
}

// ── update ─────────────────────────────────────────────────────────────────

/**
 * Retitle: append a `metadata.title` event at the call's context `now`, then answer what a
 * reader now projects.
 */
export async function updateTool(
  store: ConversationStore,
  scope: Scope,
  input: Input<"update"> & { id: string },
  now: string,
) {
  try {
    await store.append(scope, input.id, [{ ts: now, type: "metadata.title", title: input.title }]);
  } catch (err) {
    if (err instanceof ConversationNotFoundError || isUnreadable(err)) throw notFound(input.id);
    throw err;
  }
  const found = await store.find(scope, input.id).catch((err: unknown) => {
    if (isUnreadable(err)) return null;
    throw err;
  });
  if (!found) throw notFound(input.id);
  const { meta, preview, messageCount } = summaryOf(found.scan);
  return {
    id: meta.id,
    title: meta.title,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    messageCount,
    totalInputTokens: meta.totalInputTokens,
    totalOutputTokens: meta.totalOutputTokens,
    lastModel: meta.lastModel,
    preview: capPreview(preview),
  };
}

// ── stats ──────────────────────────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;
const PERIOD_MS = { day: DAY_MS, week: 7 * DAY_MS, month: 30 * DAY_MS } as const;

interface ModelStats {
  inputTokens: number;
  outputTokens: number;
  conversations: number;
}

function modelStats(byModel: Map<string, ModelStats>, model: string): ModelStats {
  let stats = byModel.get(model);
  if (!stats) {
    stats = { inputTokens: 0, outputTokens: 0, conversations: 0 };
    byModel.set(model, stats);
  }
  return stats;
}

function countToolCalls(counts: Map<string, number>, calls: DisplayToolCall[] | undefined): void {
  for (const tc of calls ?? []) counts.set(tc.name, (counts.get(tc.name) ?? 0) + 1);
}

/** Fold one conversation's turns into per-model usage and tool counts. */
function foldMessages(
  messages: DisplayMessage[],
  byModel: Map<string, ModelStats>,
  toolCounts: Map<string, number>,
): void {
  const models = new Set<string>();
  for (const msg of messages) {
    if (msg.role !== "assistant") continue;
    if (msg.usage?.model) {
      models.add(msg.usage.model);
      const stats = modelStats(byModel, msg.usage.model);
      stats.inputTokens += msg.usage.inputTokens;
      stats.outputTokens += msg.usage.outputTokens;
    }
    countToolCalls(toolCounts, msg.toolCalls);
  }
  for (const model of models) modelStats(byModel, model).conversations += 1;
}

/** Usage over the period that ends at the call's context `now`. */
export async function statsTool(
  store: ConversationStore,
  scope: Scope,
  input: Input<"stats">,
  nowIso: string,
) {
  const now = new Date(nowIso);
  const period = input.period ?? "week";
  const since = period === "all" ? "" : new Date(now.getTime() - PERIOD_MS[period]).toISOString();
  const until = nowIso;
  const rows = await rowsInScope(store, scope, {
    ...(since ? { dateFrom: since } : {}),
    dateTo: until,
    sortBy: "created",
  });
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  const byModel = new Map<string, ModelStats>();
  const toolCounts = new Map<string, number>();
  for (const row of rows) {
    const conv = await projectOrNull(store, scope, row.id);
    if (!conv) continue;
    totalInputTokens += conv.meta.totalInputTokens;
    totalOutputTokens += conv.meta.totalOutputTokens;
    foldMessages(conv.messages, byModel, toolCounts);
  }
  return {
    period: { since, until },
    totalConversations: rows.length,
    totalInputTokens,
    totalOutputTokens,
    byModel: Object.fromEntries(byModel),
    topTools: [...toolCounts]
      .map(([name, callCount]) => ({ name, callCount }))
      .sort((a, b) => b.callCount - a.callCount),
  };
}

// ── export ─────────────────────────────────────────────────────────────────

const truncate = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max)}...`);

function resultText(tc: DisplayToolCall): string {
  for (const block of tc.result.content) {
    if (block.type === "text" && typeof block.text === "string") return block.text;
  }
  return "";
}

function renderMessage(msg: DisplayMessage): string {
  const parts: string[] = [msg.role === "user" ? "## User" : "## Assistant", ""];
  if (msg.content) parts.push(msg.content);
  for (const tc of msg.toolCalls ?? []) {
    parts.push("");
    parts.push(`> **Tool call:** ${tc.name}`);
    parts.push(`> Input: ${truncate(JSON.stringify(tc.input), 100)}`);
    parts.push(`> Result: ${truncate(resultText(tc), 200)}`);
  }
  return parts.join("\n");
}

export async function exportTool(
  store: ConversationStore,
  scope: Scope,
  input: Input<"export"> & { id: string },
) {
  const conv = await project(store, scope, input.id);
  if (input.format === "json") return { content: JSON.stringify(conv.messages, null, 2) };
  const lines = [
    `# Conversation: ${conv.meta.title || "Untitled"}`,
    "",
    `**Created:** ${conv.meta.createdAt}`,
    `**Messages:** ${conv.messageCount}`,
    `**Tokens:** ${conv.meta.totalInputTokens} in / ${conv.meta.totalOutputTokens} out`,
    "",
    "---",
  ];
  for (const msg of conv.messages) lines.push("", renderMessage(msg), "", "---");
  return { content: lines.join("\n") };
}
