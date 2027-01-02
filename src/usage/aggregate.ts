/**
 * Usage aggregation — the ONE reader of tenant-level spend.
 *
 * Source of truth: the durable usage ledger (`src/usage/ledger.ts`), one line
 * per priced LLM call, beside tool report entries and connector calls, which
 * are read apart. Scanning `llm.response` events out of conversation
 * JSONL files would make usage a function of whether a conversation file
 * happened to exist — so task runs, sub-agent runs, the background briefing
 * and deleted workspaces would all spend money it never saw.
 *
 * **There is exactly one reader, deliberately.** Two readers can disagree,
 * and the disagreement hides an undercount. Per-conversation display still reads `llm.response` from the
 * conversation log, because "what happened in this conversation" is a different
 * question from "what did this tenant spend" — but neither side may sum the
 * other's source.
 *
 * Cost comes from the rates stored on each line, falling back to the live
 * catalog for lines written before a model was priced. A line the catalog still
 * cannot price is reported as unpriced rather than as zero.
 */

import { readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type ConnectorRecordsOwner,
  connectorSourceOwner,
} from "../connectors/catalog/connector-identity.ts";
import { getProviderFromModel } from "../model/catalog.ts";
import {
  USAGE_GROUP_BYS,
  type UsageGroupBy,
  type UsageOrigin,
  type UsageStackBy,
  type UsageToolGroupBy,
} from "../platform/schemas/usage.ts";
import { costBreakdown } from "./cost.ts";
import { isBackfillShard, usageMonthDir, usageMonthsInRange } from "./paths.ts";
import { addDecimal, createToolUsageTally, type ToolUsageTally } from "./tool-report.ts";
import {
  type CallLedgerEntry,
  isCallLedgerLine,
  isModelLedgerLine,
  isToolLedgerLine,
  type ModelUsageLedgerEntry,
  type RunToolUsage,
  type ToolUsageLedgerEntry,
  type UsageLedgerEntry,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * One model-call ledger line, as the aggregation reads it. Tool lines
 * (`kind: "tool"`) are read apart, into {@link ToolUsageTotal}, and call lines
 * (`kind: "call"`) into {@link ToolCallTotal}; neither reaches anything that
 * sums tokens or model cost.
 *
 * `rates` is the difference that matters: present means the line prices from
 * what it cost at the time, absent means the catalog did not know the model and
 * the line is *unpriced* — which is not the same as priced at zero, and is
 * reported separately so an approximate month cannot read as a free one.
 */
type LlmCallRecord = ModelUsageLedgerEntry;

interface TokenBreakdown {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

interface CostBreakdown {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export interface UsageTotals {
  tokens: TokenBreakdown;
  cost: CostBreakdown;
  llmCalls: number;
  llmMs: number;
  /** Distinct chat conversations. Task runs are counted by `runs`, not here. */
  conversations: number;
  /** Distinct task runs — tasks, which have no conversation to count. */
  runs?: number;
  /**
   * Calls whose model no price could be found for, at write time or now.
   *
   * Present only when non-zero. Their tokens are in the totals and their cost
   * is not, so a report carrying this is saying its dollar figure is
   * incomplete — as distinct from a spend of zero, which is what a bare
   * `$0.00` beside a large token count would otherwise imply. Backfilled
   * task history is the common case.
   */
  unpricedCalls?: number;
  /** Input-side cache-hit rate (0–1). See `computeCacheHitRate`. */
  cacheHitRate?: number;
}

export interface ModelUsage {
  model: string;
  tokens: TokenBreakdown;
  cost: CostBreakdown;
  llmCalls: number;
  /** Input-side cache-hit rate (0–1). See `computeCacheHitRate`. */
  cacheHitRate?: number;
}

/**
 * How much of a dimension's breakdown was returned, when the cap bound.
 *
 * Present per dimension only when rows were dropped, so its absence means the
 * breakdown is complete. `totals` is unaffected either way — it is accumulated
 * from every record, not from these rows — so this reports a narrower VIEW,
 * never missing spend.
 */
export interface BreakdownTruncation {
  /** Rows in the response: the {@link MAX_BREAKDOWN_ROWS} costliest. */
  returned: number;
  /** Rows the dimension has in full. */
  total: number;
}

export interface BreakdownEntry {
  key: string;
  tokens: TokenBreakdown;
  cost: CostBreakdown;
  llmCalls: number;
  /** Distinct chat conversations. Task runs are counted by `runs`, not here. */
  conversations: number;
  /** Distinct task runs — tasks, which have no conversation to count. */
  runs?: number;
  /**
   * Calls whose model no price could be found for, at write time or now.
   *
   * Present only when non-zero. Their tokens are in the totals and their cost
   * is not, so a report carrying this is saying its dollar figure is
   * incomplete — as distinct from a spend of zero, which is what a bare
   * `$0.00` beside a large token count would otherwise imply. Backfilled
   * task history is the common case.
   */
  unpricedCalls?: number;
  /** Input-side cache-hit rate (0–1). See `computeCacheHitRate`. */
  cacheHitRate?: number;
  /**
   * Cost total per key of the `stackBy` dimension, on `day` rows when it was
   * requested. Keys with no spend that day are absent.
   */
  stack?: Record<string, number>;
}

/**
 * Input-side cache-hit rate: the fraction of input tokens served from cache
 * (cheap reads) rather than re-written or sent uncached —
 * `cacheRead / (input + cacheRead + cacheWrite)`, 0 when there were no input
 * tokens. A healthy long conversation trends high (the growing prefix is read
 * back each turn); a thrashing one trends low (the prefix is re-written every
 * turn). This is the standing signal the prompt-cache work keeps high. `input` here is the NON-cached portion (the
 * aggregator's `tokens.input`), so the three terms sum to the input-side total.
 */
export function computeCacheHitRate(t: {
  input: number;
  cacheRead: number;
  cacheWrite: number;
}): number {
  const denom = t.input + t.cacheRead + t.cacheWrite;
  return denom > 0 ? t.cacheRead / denom : 0;
}

/**
 * What tool calls reported using on one meter of one server, in one unit
 * (ADR-0084), with the cost the provider reported in one currency.
 *
 * Quantities and costs are exact decimal sums of the reported strings, never
 * floats. Entries that reported no cost join the row of their (server, meter,
 * unit) when its reported costs are all in one currency, and are counted in
 * `unpricedEntries`; otherwise they stand in a row with no `cost`.
 */
export interface ToolUsageTotal {
  /**
   * The row's value of the requested `toolGroupBy` dimension; null for a
   * `client` row of calls that named no client. Absent without `toolGroupBy`.
   */
  key?: string | null;
  /** See {@link ToolCallTotal.server}. */
  server: string;
  /** See {@link ToolCallTotal.connector}. */
  connector?: string;
  /** See {@link ToolCallTotal.title}. */
  title: string;
  meter: string;
  unit: string;
  quantity: string;
  /** The sum of the costs the provider reported. Absent when no entry reported one. */
  cost?: { amount: string; unit: string };
  /** Report entries summed into this row. */
  entries: number;
  /** Of `entries`, those that reported no cost. */
  unpricedEntries: number;
}

/**
 * A server that reported tool usage in the period, with how many entries. A
 * server absent here reported nothing, which is unknown rather than free.
 */
export interface ToolServerSummary {
  /** See {@link ToolCallTotal.server}. */
  server: string;
  /** See {@link ToolCallTotal.connector}. */
  connector?: string;
  /** See {@link ToolCallTotal.title}. */
  title: string;
  entries: number;
}

/**
 * The connector calls of one server in the period (ADR-0084), whether or not
 * they reported usage: a fact the host observed, not a figure about usage.
 */
export interface ToolCallTotal {
  /**
   * The row's value of the requested `toolGroupBy` dimension; null for a
   * `client` row of calls that named no client, or a `meter` row (a call names
   * no meter). Absent without `toolGroupBy`.
   */
  key?: string | null;
  /**
   * The source name the calls went to. A row of a catalog connector merges its
   * installs, and names the first of their source names in sort order.
   */
  server: string;
  /**
   * The connector's catalog id, which the row is grouped by. Absent for a
   * custom connector, and for lines written before lines carried it, which
   * group by `server`.
   */
  connector?: string;
  /**
   * What to call the connector: its catalog entry's title, or `server` when it
   * is custom or its catalog entry is no longer offered.
   */
  title: string;
  /** Completed calls. */
  calls: number;
  /** Of `calls`, those that failed. */
  failed: number;
  /** Of `calls`, those whose result carried a usage report. */
  reported: number;
}

export interface UsageReport {
  period: { from: string; to: string };
  totals: UsageTotals;
  /**
   * Tool usage totals by server, meter and unit, and by the `toolGroupBy`
   * dimension when one is set. Empty when no tool reported any.
   */
  tools: ToolUsageTotal[];
  /** The servers that reported tool usage, by name. See {@link ToolServerSummary}. */
  servers: ToolServerSummary[];
  /**
   * Connector calls by server, and by the `toolGroupBy` dimension when one is
   * set. Empty when no connector was called.
   */
  calls: ToolCallTotal[];
  models: ModelUsage[];
  /**
   * The distinct run label keys on the lines read, after every filter, sorted:
   * the keys a `label` dimension can group by in this period.
   */
  labelKeys: string[];
  breakdown: BreakdownEntry[];
  breakdowns: Partial<Record<UsageGroupBy, BreakdownEntry[]>>;
  /**
   * Dimensions whose breakdown hit {@link MAX_BREAKDOWN_ROWS}. Absent when
   * every breakdown is complete, so a consumer that ignores it still reads a
   * complete report correctly and a partial one is never silently mistaken for
   * the whole set.
   */
  truncatedBreakdowns?: Partial<Record<UsageGroupBy, BreakdownTruncation>>;
}

interface BreakdownAccumulator {
  tokens: TokenBreakdown;
  cost: CostBreakdown;
  llmCalls: number;
  /** Chat session ids. Task runs go in `runIds` — the same split `totals` makes. */
  sids: Set<string>;
  runIds: Set<string>;
  unpricedCalls: number;
  /** Cost per `stackBy` key. Created only on `day` rows when `stackBy` is set. */
  stack?: Map<string, number>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createTokenBreakdown(): TokenBreakdown {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

function createCostBreakdown(): CostBreakdown {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
}

/**
 * Decompose a model's TokenUsage into the four cost-bearing buckets
 * (input/output/cacheRead/cacheWrite) plus parallel cost numbers. Cost
 * comes from `costBreakdown` in src/usage/cost.ts — single source of
 * truth, so the dashboard total can't drift from the live per-turn
 * `usage.costUsd`. Token-side math: `usage.inputTokens` is the AI SDK
 * V4 grand total (includes cacheRead and cacheWrite); the `input`
 * bucket is the non-cached portion. Clamp to 0 guards against corrupted
 * records where the cache subtotals exceed the total.
 */
function decomposeUsage(record: LlmCallRecord): { tokens: TokenBreakdown; cost: CostBreakdown } {
  const cacheRead = record.usage.cacheReadTokens ?? 0;
  const cacheWrite = record.usage.cacheWriteTokens ?? 0;
  const inputNonCached = Math.max(record.usage.inputTokens - cacheRead - cacheWrite, 0);

  const tokens: TokenBreakdown = {
    input: inputNonCached,
    output: record.usage.outputTokens,
    cacheRead,
    cacheWrite,
  };

  // Stored rates win over the catalog, so a past call keeps the price it was
  // charged at. `rates` absent falls back to the catalog, which prices a model
  // the ledger predates; still-unknown yields zeros, and `isPriced` is what
  // keeps that zero from being read as "free" — see `accumulateRecord`.
  const cost = costBreakdown(record.model, record.usage, record.rates);
  return { tokens, cost };
}

function addTokens(target: TokenBreakdown, src: TokenBreakdown): void {
  target.input += src.input;
  target.output += src.output;
  target.cacheRead += src.cacheRead;
  target.cacheWrite += src.cacheWrite;
}

function addCost(target: CostBreakdown, cost: CostBreakdown): void {
  target.input += cost.input;
  target.output += cost.output;
  target.cacheRead += cost.cacheRead;
  target.cacheWrite += cost.cacheWrite;
  target.total += cost.total;
}

/**
 * Whether this line's cost is a real number rather than an absence.
 *
 * True when the line carries stored rates, or when the catalog can still price
 * its model. False for a model the catalog has never known: those lines
 * contribute tokens and no dollars, and are counted separately so the total
 * reads as incomplete rather than as zero.
 */
function isPriced(record: LlmCallRecord): boolean {
  if (record.rates) return true;
  return costBreakdown(record.model, { inputTokens: 1, outputTokens: 0 }).total > 0;
}

/**
 * Normalize model ID by stripping any `provider:` prefix and date suffix for
 * grouping/display. The prefix match is generic (`^[a-z0-9-]+:`) so a new
 * provider like `nebius:` is handled without editing this (and the sibling
 * copies in the usage UIs). Exported for the drift-pinning test.
 */
export function normalizeModel(model: string): string {
  return model.replace(/^[a-z0-9-]+:/, "").replace(/-\d{8}$/, "");
}

function isDateInRange(date: string, range: { from: string; to: string }): boolean {
  return date >= range.from && date <= range.to;
}

function isUsageGroupBy(value: string): value is UsageGroupBy {
  return (USAGE_GROUP_BYS as readonly string[]).includes(value);
}

function normalizeGroupBys(groupBy: string | string[]): UsageGroupBy[] {
  const requested = Array.isArray(groupBy) ? groupBy : [groupBy];
  const valid = requested.filter(isUsageGroupBy);
  const fallback: UsageGroupBy[] = ["day"];
  return [...new Set(valid.length > 0 ? valid : fallback)];
}

/**
 * The row of a record without the grouped label: `""`, which no label value
 * can be (a value is 1 to 256 characters), so it never merges with a real one.
 */
export const UNLABELLED_KEY = "";

/** The row a record belongs to in a dimension that describes every record. */
function keyFor(
  record: LlmCallRecord,
  dimension: Exclude<UsageGroupBy, "conversation">,
  modelKey: string,
  labelKey: string | undefined,
): string {
  switch (dimension) {
    case "label":
      return labelValue(record, labelKey) ?? UNLABELLED_KEY;
    case "model":
      return modelKey;
    case "user":
      return record.userId;
    case "origin":
      return record.origin;
    case "provider":
      return getProviderFromModel(record.model);
    case "workspace":
      return record.workspaceId;
    case "day":
      return record.ts.slice(0, 10);
  }
}

/**
 * The row a record belongs to in one dimension, or `undefined` when the
 * dimension does not describe it. Only `conversation` can be undefined: a task
 * run or a background job has no conversation, so its calls are in the totals
 * and in no conversation row, rather than in a row standing for "no conversation".
 */
function groupKeyFor(
  record: LlmCallRecord,
  groupBy: UsageGroupBy,
  modelKey: string,
  labelKey: string | undefined,
): string | undefined {
  return groupBy === "conversation"
    ? record.conversationId
    : keyFor(record, groupBy, modelKey, labelKey);
}

function getBreakdownAccumulator(
  map: Map<string, BreakdownAccumulator>,
  key: string,
): BreakdownAccumulator {
  let accumulator = map.get(key);
  if (!accumulator) {
    accumulator = {
      tokens: createTokenBreakdown(),
      cost: createCostBreakdown(),
      llmCalls: 0,
      sids: new Set(),
      runIds: new Set(),
      unpricedCalls: 0,
    };
    map.set(key, accumulator);
  }
  return accumulator;
}

function emptyBreakdownEntry(key: string): BreakdownEntry {
  return {
    key,
    tokens: createTokenBreakdown(),
    cost: createCostBreakdown(),
    llmCalls: 0,
    conversations: 0,
  };
}

/**
 * Most rows any one breakdown returns.
 *
 * Sized so a full report stays a few hundred KB rather than tens of MB: at the
 * ~0.85 KB a row serializes to, this is ~210 KB. Every low-cardinality
 * dimension (`user`, `model`, `origin`, `provider`) sits far below it and is
 * unaffected; it binds only on the id-keyed ones.
 */
export const MAX_BREAKDOWN_ROWS = 250;

/**
 * Widest window, in days, that `day` grouping will zero-fill.
 *
 * A year of daily points is already more than a chart reads; past that the
 * empty days are noise, and the row count stops being a property of the data
 * and becomes one of whatever `from` the caller sent.
 */
export const MAX_ZERO_FILL_DAYS = 366;

/**
 * Inclusive day count of a resolved range.
 *
 * An endpoint that will not parse counts as infinitely wide, so a caller who
 * sends one gets the fill skipped rather than attempted. `from` and `to` are
 * unvalidated strings off the wire and this is the only thing standing between
 * one of them and a fill loop, so it fails closed: the safe answer to "how wide
 * is this window" when the window is unreadable is "too wide".
 *
 * Nothing downstream depends on that today — the fill loop parses the same
 * string, so an unreadable endpoint stops it immediately, and the range filter
 * upstream has already dropped every record, leaving the whole report empty.
 * That makes the disposition unobservable through `aggregateUsage` and untested
 * on purpose. It is here so the guard's correctness is a property of the guard
 * rather than a coincidence of how two other call sites happen to fail.
 */
function rangeDays(range: { from: string; to: string }): number {
  const from = Date.parse(`${range.from}T00:00:00Z`);
  const to = Date.parse(`${range.to}T00:00:00Z`);
  if (Number.isNaN(from) || Number.isNaN(to)) return Number.POSITIVE_INFINITY;
  return Math.floor((to - from) / 86_400_000) + 1;
}

function finalizeBreakdown(
  map: Map<string, BreakdownAccumulator>,
  groupBy: UsageGroupBy,
  range: { from: string; to: string },
): BreakdownEntry[] {
  const breakdown: BreakdownEntry[] = [...map.entries()]
    .map(([key, data]) => ({
      key,
      tokens: data.tokens,
      cost: data.cost,
      llmCalls: data.llmCalls,
      conversations: data.sids.size,
      ...(data.runIds.size > 0 ? { runs: data.runIds.size } : {}),
      ...(data.unpricedCalls > 0 ? { unpricedCalls: data.unpricedCalls } : {}),
      cacheHitRate: computeCacheHitRate(data.tokens),
      ...(data.stack ? { stack: Object.fromEntries(data.stack) } : {}),
    }))
    .sort((a, b) => a.key.localeCompare(b.key));

  // Cap the rows. `conversation` is keyed on an id the ledger mints per
  // thread, so its cardinality grows with every conversation the tenant ever
  // has — over the retention window that is tens of thousands of
  // rows, and the whole report is serialized twice (the text the model reads
  // and the structured copy) before anything trims it. The engine bounds what
  // reaches the MODEL at `MAX_TOOL_RESULT_CHARS`, but the full string is built
  // in the process first and the unbounded copy is what gets persisted to the
  // conversation record, so the ceiling has to be here rather than downstream.
  //
  // Top-N by cost, because the question a breakdown answers is where the money
  // went; the rows dropped are the cheapest ones. `totals` is accumulated from
  // every record independently of this, so capping loses no spend from the
  // report — only rows from one view of it, and `truncatedBreakdowns` says so.
  //
  // `day` is exempt because it is zero-filled below to a contiguous series that
  // a capped set would put holes in. Its own ceiling is the zero-fill guard,
  // which stops filling once the window is too wide to be a chart — without
  // that, `day` is the one dimension whose row count follows the requested
  // RANGE rather than anything the tenant did.
  if (groupBy !== "day" && breakdown.length > MAX_BREAKDOWN_ROWS) {
    return [...breakdown]
      .sort((a, b) => b.cost.total - a.cost.total)
      .slice(0, MAX_BREAKDOWN_ROWS)
      .sort((a, b) => a.key.localeCompare(b.key));
  }

  // For day grouping over a window narrow enough to read, zero-fill missing
  // days so the chart and table show the whole window rather than only the days
  // with activity.
  //
  // The guard is on the RANGE, not on how the range was asked for. `period` is
  // not the only thing that sets it: `from` overrides the period entirely
  // (`resolveDateRange`) and is an unvalidated string off the wire, so a
  // `from` predating the ledger walks one row per calendar day from then to
  // today — tens of thousands of rows from a single stored record, serialized
  // in full and persisted unbounded to the conversation record. Testing
  // `period === "all"` only caught the one spelling of a wide window that goes
  // through `period`, which is why this is a width test: it subsumes `all`
  // (2020-01-01 to today is far past the ceiling) and covers every other way a
  // caller can ask for one.
  //
  // Skipping the fill is not truncation — every day with activity is still
  // returned, so nothing is dropped and there is nothing to report. What is
  // lost is the empty days, which is exactly the noise the window was too wide
  // to be showing.
  if (groupBy !== "day" || rangeDays(range) > MAX_ZERO_FILL_DAYS) return breakdown;

  const byKey = new Map(breakdown.map((e) => [e.key, e]));
  const filled: BreakdownEntry[] = [];
  const cursor = new Date(`${range.from}T00:00:00Z`);
  const end = new Date(`${range.to}T00:00:00Z`);
  while (cursor <= end) {
    const key = cursor.toISOString().slice(0, 10);
    filled.push(byKey.get(key) ?? emptyBreakdownEntry(key));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return filled;
}

export function resolveDateRange(
  period: string,
  from?: string,
  to?: string,
): { from: string; to: string } {
  const now = new Date();
  const toDate = to ?? now.toISOString().slice(0, 10);

  if (from) return { from, to: toDate };

  switch (period) {
    case "day":
      return { from: toDate, to: toDate };
    case "week": {
      // Seven UTC days counting `to` itself, so the range is `to - 6 .. to`.
      const d = new Date(`${toDate}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() - 6);
      return { from: d.toISOString().slice(0, 10), to: toDate };
    }
    case "all":
      return { from: "2020-01-01", to: toDate };
    default: {
      const d = new Date(`${toDate}T00:00:00Z`);
      d.setUTCDate(1);
      return { from: d.toISOString().slice(0, 10), to: toDate };
    }
  }
}

// ---------------------------------------------------------------------------
// Core aggregation
// ---------------------------------------------------------------------------

/**
 * Optional filters/dimensions layered on top of the date range.
 *
 * `ownerFilter` is the authorization boundary for the self-view: when set, only
 * lines whose `userId` matches are aggregated. The caller (the usage tool
 * handler) sets it to the requester's own id, so a non-admin physically cannot
 * aggregate another user's spend — the filter runs here, below the tool
 * surface, and cannot be bypassed by a malformed call.
 */
export interface AggregateUsageOptions {
  from?: string;
  to?: string;
  /** Restrict to calls made by this user id. Omit for every user. */
  ownerFilter?: string;
  /**
   * Narrow the records before aggregation, so totals, rows and models all
   * describe the same subset. Each is ANDed with the others and with
   * `ownerFilter`, so none of them can widen an owner-filtered read.
   */
  filters?: UsageFilters;
  /** Split each `day` row's cost by this dimension. See `BreakdownEntry.stack`. */
  stackBy?: UsageStackBy;
  /** Split the `tools` rows by this dimension. See `ToolUsageTotal.key`. */
  toolGroupBy?: UsageToolGroupBy;
  /** The label key a `label` dimension in `groupBy` or `stackBy` groups by. */
  labelKey?: string;
  /** The label key `toolGroupBy: "label"` groups by. */
  toolLabelKey?: string;
  /**
   * The display titles of catalog connectors. Without it every row is titled
   * by its `server`.
   */
  connectorTitles?: ConnectorTitles;
}

/**
 * The catalog titles of `wanted`'s connectors, by catalog id: each id with the
 * owners whose lines named it, whose catalogs may hold an entry no listing
 * does. An id left out is titled by its row's source name.
 */
export type ConnectorTitles = (
  wanted: ReadonlyMap<string, readonly ConnectorRecordsOwner[]>,
) => Promise<ReadonlyMap<string, string>>;

export interface UsageFilters {
  /** Only calls bound to this workspace. */
  workspaceId?: string;
  /** Only calls made by this user. */
  userId?: string;
  /** Only calls to this model, matched as the qualified string or its short name. */
  model?: string;
  origin?: UsageOrigin;
  /** Only lines carrying every one of these labels with exactly this value. */
  labels?: Readonly<Record<string, string>>;
}

/**
 * Whether a record passes every set filter.
 *
 * Each filter reads the field through the same derivation its `groupBy`
 * dimension uses, so selecting a row's key as a filter returns exactly that
 * row's records: a model matches by the short name the `models` rows carry.
 */
function matchesFilters(record: UsageLedgerEntry, filters: UsageFilters): boolean {
  if (filters.workspaceId !== undefined && record.workspaceId !== filters.workspaceId) {
    return false;
  }
  if (filters.userId !== undefined && record.userId !== filters.userId) return false;
  if (filters.model !== undefined) {
    // A tool or call line names no model, so a model filter leaves it out.
    if (!isModelLedgerLine(record)) return false;
    if (record.model !== filters.model && normalizeModel(record.model) !== filters.model) {
      return false;
    }
  }
  if (filters.origin !== undefined && record.origin !== filters.origin) return false;
  if (filters.labels !== undefined && !carriesLabels(record, filters.labels)) return false;
  return true;
}

/** Whether a line carries every label in `wanted` with exactly its value. */
function carriesLabels(
  record: UsageLedgerEntry,
  wanted: Readonly<Record<string, string>>,
): boolean {
  for (const [key, value] of Object.entries(wanted)) {
    if (labelValue(record, key) !== value) return false;
  }
  return true;
}

/**
 * Why a `label` dimension cannot be read without its key, or null when every
 * `label` dimension asked for names one. The report's caller refuses such a
 * request before reading anything.
 */
export function labelDimensionRefusal(request: {
  groupBy?: string | string[];
  stackBy?: string;
  labelKey?: string;
  toolGroupBy?: string;
  toolLabelKey?: string;
}): string | null {
  const groupBys = request.groupBy === undefined ? [] : [request.groupBy].flat();
  if ((groupBys.includes("label") || request.stackBy === "label") && !request.labelKey) {
    return 'Grouping by "label" needs `labelKey`: the label key to group by.';
  }
  if (request.toolGroupBy === "label" && !request.toolLabelKey) {
    return '`toolGroupBy: "label"` needs `toolLabelKey`: the label key to group by.';
  }
  return null;
}

/** Parse one shard's lines into the records in range the caller may see. */
function parseShard(
  text: string,
  range: { from: string; to: string },
  ownerFilter?: string,
  filters: UsageFilters = {},
): UsageLedgerEntry[] {
  const out: UsageLedgerEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    let entry: UsageLedgerEntry;
    try {
      entry = JSON.parse(line) as UsageLedgerEntry;
    } catch {
      // A torn tail line — the writer appends, so only the last can be partial.
      continue;
    }
    if (!entry.ts || !isDateInRange(entry.ts.slice(0, 10), range)) continue;
    if (ownerFilter !== undefined && entry.userId !== ownerFilter) continue;
    if (!matchesFilters(entry, filters)) continue;
    out.push(entry);
  }
  return out;
}

/** One month's shards, backfill first so accumulation is deterministic. */
function shardsForMonth(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
  } catch {
    return []; // No spend recorded that month.
  }
  return names.sort(
    (a, b) => Number(isBackfillShard(b)) - Number(isBackfillShard(a)) || a.localeCompare(b),
  );
}

/**
 * Read the ledger lines in range, oldest month first.
 *
 * A month's directory holds one shard per writer plus, on a deployment that
 * predates the live writer, `backfill.jsonl`. All are read: the backfill shard
 * covers the period before the live writer existed and stops at the writer's
 * first line, so the two do not overlap.
 */
async function readLedger(
  workDir: string,
  range: { from: string; to: string },
  ownerFilter?: string,
  filters?: UsageFilters,
): Promise<UsageLedgerEntry[]> {
  const records: UsageLedgerEntry[] = [];
  for (const month of usageMonthsInRange(range.from, range.to)) {
    const dir = usageMonthDir(workDir, month);
    for (const shard of shardsForMonth(dir)) {
      try {
        records.push(
          ...parseShard(await readFile(join(dir, shard), "utf-8"), range, ownerFilter, filters),
        );
      } catch {
        // Shard vanished between listing and read (retention sweep); skip it.
      }
    }
  }
  return records;
}

interface AggregationSink {
  totals: UsageTotals;
  conversationIds: Set<string>;
  /** Distinct task-run ids, kept apart from conversations. See `accumulateRecord`. */
  runIds: Set<string>;
  unpricedCalls: number;
  modelMap: Map<string, ModelUsage>;
  breakdownMaps: Map<UsageGroupBy, Map<string, BreakdownAccumulator>>;
  groupBys: UsageGroupBy[];
  stackBy?: UsageStackBy;
  labelKey?: string;
}

/** Get or create the per-model accumulator for `modelKey`. */
function getModelUsage(map: Map<string, ModelUsage>, modelKey: string): ModelUsage {
  let usage = map.get(modelKey);
  if (!usage) {
    usage = {
      model: modelKey,
      tokens: createTokenBreakdown(),
      cost: createCostBreakdown(),
      llmCalls: 0,
    };
    map.set(modelKey, usage);
  }
  return usage;
}

/** The unattended run a line belongs to: its run, when it has no conversation. */
function unattendedRunId(
  record: Pick<LlmCallRecord, "conversationId" | "runId">,
): string | undefined {
  return record.conversationId ? undefined : record.runId;
}

/** Fold one record's tokens/cost into totals, per-model, and every groupBy breakdown. */
function accumulateRecord(record: LlmCallRecord, sink: AggregationSink): void {
  const { tokens, cost } = decomposeUsage(record);

  addTokens(sink.totals.tokens, tokens);
  addCost(sink.totals.cost, cost);
  sink.totals.llmMs += record.llmMs;
  // Each id under its own name, so a task is never counted as a conversation.
  if (record.conversationId) sink.conversationIds.add(record.conversationId);
  const runId = unattendedRunId(record);
  if (runId) sink.runIds.add(runId);
  // Unpriced is not free. A line the catalog cannot price contributes tokens
  // and zero dollars, and this is the count that says the dollar figure is
  // incomplete rather than the spend being zero.
  const priced = isPriced(record);
  if (!priced) sink.unpricedCalls++;

  // Per-model (normalized to strip date suffix and provider prefix)
  const modelKey = normalizeModel(record.model);
  const model = getModelUsage(sink.modelMap, modelKey);
  addTokens(model.tokens, tokens);
  addCost(model.cost, cost);
  model.llmCalls++;

  for (const dimension of sink.groupBys) {
    const map = sink.breakdownMaps.get(dimension)!;
    const key = groupKeyFor(record, dimension, modelKey, sink.labelKey);
    if (key === undefined) continue;
    const bucket = getBreakdownAccumulator(map, key);
    addTokens(bucket.tokens, tokens);
    addCost(bucket.cost, cost);
    bucket.llmCalls++;
    // Same split as `totals`, so a breakdown row cannot report a task as a
    // conversation while the totals disagree.
    if (record.conversationId) bucket.sids.add(record.conversationId);
    if (runId) bucket.runIds.add(runId);
    if (!priced) bucket.unpricedCalls++;
    if (dimension === "day" && sink.stackBy) {
      addToStack(bucket, keyFor(record, sink.stackBy, modelKey, sink.labelKey), cost.total);
    }
  }
}

/** Add one record's cost to a day row's `stackBy` split. */
function addToStack(bucket: BreakdownAccumulator, key: string, cost: number): void {
  bucket.stack ??= new Map();
  bucket.stack.set(key, (bucket.stack.get(key) ?? 0) + cost);
}

/**
 * The ledger's lines by kind. Model calls, tool reports and connector calls are
 * different facts: tokens and model cost are summed from model lines only, tool
 * usage from tool lines only, calls from call lines only.
 */
function splitByKind(lines: readonly UsageLedgerEntry[]): {
  records: LlmCallRecord[];
  toolLines: ToolUsageLedgerEntry[];
  callLines: CallLedgerEntry[];
} {
  const records: LlmCallRecord[] = [];
  const toolLines: ToolUsageLedgerEntry[] = [];
  const callLines: CallLedgerEntry[] = [];
  for (const line of lines) {
    if (isToolLedgerLine(line)) toolLines.push(line);
    else if (isCallLedgerLine(line)) callLines.push(line);
    else if (isModelLedgerLine(line)) records.push(line);
  }
  return { records, toolLines, callLines };
}

/**
 * Aggregate tenant spend from the durable usage ledger under `workDir`.
 *
 * 1. Read the shards for every month the range spans, dropping out-of-range
 *    lines, lines failing `filters`, and — when `ownerFilter` is set — anyone
 *    else's
 * 2. Derive totals, splitting chat conversations from task runs and counting
 *    the calls no price could be found for
 * 3. Derive per-model and per-dimension breakdowns, which make the same split
 */
export async function aggregateUsage(
  workDir: string,
  period: string,
  groupBy: string | string[],
  options: AggregateUsageOptions = {},
): Promise<UsageReport> {
  const { from, to, ownerFilter, filters, stackBy, toolGroupBy, labelKey, toolLabelKey } = options;
  const { connectorTitles } = options;
  const refused = labelDimensionRefusal({ groupBy, stackBy, labelKey, toolGroupBy, toolLabelKey });
  if (refused) throw new Error(refused);
  const range = resolveDateRange(period, from, to);
  const groupBys = normalizeGroupBys(groupBy);

  const lines = await readLedger(workDir, range, ownerFilter, filters);
  const { records, toolLines, callLines } = splitByKind(lines);
  const titleOf = await connectorTitler([...toolLines, ...callLines], connectorTitles);
  // Derive totals
  const totals: UsageTotals = {
    tokens: createTokenBreakdown(),
    cost: createCostBreakdown(),
    llmCalls: records.length,
    llmMs: 0,
    conversations: 0,
  };
  const sink: AggregationSink = {
    totals,
    conversationIds: new Set<string>(),
    runIds: new Set<string>(),
    unpricedCalls: 0,
    modelMap: new Map<string, ModelUsage>(),
    breakdownMaps: new Map<UsageGroupBy, Map<string, BreakdownAccumulator>>(),
    groupBys,
    stackBy,
    ...(labelKey !== undefined ? { labelKey } : {}),
  };
  for (const dimension of groupBys) sink.breakdownMaps.set(dimension, new Map());

  for (const record of records) accumulateRecord(record, sink);

  totals.conversations = sink.conversationIds.size;
  // Both optional counts are omitted at zero rather than emitted as `0`, the
  // same rule the breakdown rows follow — one convention for one payload.
  if (sink.runIds.size > 0) totals.runs = sink.runIds.size;
  if (sink.unpricedCalls > 0) totals.unpricedCalls = sink.unpricedCalls;
  totals.cacheHitRate = computeCacheHitRate(totals.tokens);

  const models = [...sink.modelMap.values()]
    .map((m) => {
      m.cacheHitRate = computeCacheHitRate(m.tokens);
      return m;
    })
    .sort((a, b) => b.cost.total - a.cost.total);
  const breakdowns: Partial<Record<UsageGroupBy, BreakdownEntry[]>> = {};
  const truncatedBreakdowns: Partial<Record<UsageGroupBy, BreakdownTruncation>> = {};
  for (const [dimension, map] of sink.breakdownMaps) {
    const rows = finalizeBreakdown(map, dimension, range);
    breakdowns[dimension] = rows;
    // `map.size` is the pre-cap key count. Compared only off `day`, whose row
    // count can exceed it by design once the zero-fill has run.
    if (dimension !== "day" && map.size > rows.length) {
      truncatedBreakdowns[dimension] = { returned: rows.length, total: map.size };
    }
  }
  const breakdown = breakdowns[groupBys[0]!] ?? [];

  return {
    period: range,
    totals,
    // Before the rows, deliberately. The report is serialized in key order and
    // the engine head-truncates what the model sees at `MAX_TOOL_RESULT_CHARS`;
    // emitted after a capped breakdown this lands tens of thousands of
    // characters past the cut, so the one consumer that needs to know the rows
    // are partial is the one consumer that would never see it.
    ...(Object.keys(truncatedBreakdowns).length > 0 ? { truncatedBreakdowns } : {}),
    tools: aggregateToolUsage(toolLines, toolGroupBy, toolLabelKey, titleOf),
    servers: reportingServers(toolLines, titleOf),
    calls: aggregateToolCalls(callLines, toolGroupBy, toolLabelKey, titleOf),
    models,
    labelKeys: labelKeysOf(lines),
    breakdown,
    breakdowns,
  };
}

// ---------------------------------------------------------------------------
// Tool usage
// ---------------------------------------------------------------------------

/** A tool or call line: the connector lines rows are grouped from. */
type ConnectorLine = ToolUsageLedgerEntry | CallLedgerEntry;

/**
 * Which connector a line's call went to: its catalog id, the same across every
 * workspace's and person's install, or its source name for a custom connector
 * and a line written before lines carried the id.
 */
function connectorOf(line: ConnectorLine): string {
  return line.connector ?? line.server;
}

/** A row's title from its catalog id and (representative) source name. */
type TitleOf = (row: { connector?: string; server: string }) => string;

/**
 * The titler for `lines`' rows: each catalog connector's title, read once for
 * the report, or the row's source name when there is none.
 */
async function connectorTitler(
  lines: readonly ConnectorLine[],
  connectorTitles: ConnectorTitles | undefined,
): Promise<TitleOf> {
  const wanted = new Map<string, Map<string, ConnectorRecordsOwner>>();
  for (const line of lines) {
    if (!line.connector) continue;
    const owners = wanted.get(line.connector) ?? new Map<string, ConnectorRecordsOwner>();
    const { owner } = connectorSourceOwner(line.server, line);
    if (owner) owners.set(JSON.stringify(owner), owner);
    wanted.set(line.connector, owners);
  }
  const titles =
    connectorTitles && wanted.size > 0
      ? await connectorTitles(
          new Map([...wanted].map(([id, owners]) => [id, [...owners.values()]] as const)),
        )
      : new Map<string, string>();
  return (row) => (row.connector ? titles.get(row.connector) : undefined) ?? row.server;
}

/**
 * The source name a merged row names: the first in sort order, so a report
 * reads the same whichever install's line came first.
 */
function representative(current: string, next: string): string {
  return next.localeCompare(current) < 0 ? next : current;
}

/**
 * Sum tool lines by (server, meter, unit) and by the currency of their reported
 * cost, then fold each group's unpriced entries into its one priced row, when
 * it has exactly one. With `groupBy`, the dimension's value leads every grouping
 * key and lands on the row as `key`. See {@link ToolUsageTotal}.
 */
function aggregateToolUsage(
  lines: readonly ToolUsageLedgerEntry[],
  groupBy: UsageToolGroupBy | undefined,
  labelKey: string | undefined,
  titleOf: TitleOf,
): ToolUsageTotal[] {
  const groups = new Map<string, ToolUsageTotal[]>();
  for (const row of sumToolLines(lines, groupBy, labelKey)) {
    const key = JSON.stringify([row.key ?? null, row.connector ?? row.server, row.meter, row.unit]);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return [...groups.values()]
    .flatMap(mergeUnpriced)
    .map((row) => ({ ...row, title: titleOf(row) }))
    .sort(byToolRow);
}

/**
 * A tool line's value of a `toolGroupBy` dimension; null for a line with no
 * client, or without the grouped label.
 */
function toolKeyFor(
  line: ToolUsageLedgerEntry,
  groupBy: UsageToolGroupBy,
  labelKey: string | undefined,
): string | null {
  switch (groupBy) {
    case "label":
      return labelOf(line, labelKey);
    case "server":
      return connectorOf(line);
    case "meter":
      return line.meter;
    case "workspace":
      return line.workspaceId;
    case "user":
      return line.userId;
    case "client":
      return line.clientName ?? null;
    case "origin":
      return line.origin;
  }
}

/** One row per (dimension, server, meter, unit, reported cost currency), summed exactly. */
function sumToolLines(
  lines: readonly ToolUsageLedgerEntry[],
  groupBy: UsageToolGroupBy | undefined,
  labelKey: string | undefined,
): ToolUsageTotal[] {
  const rows = new Map<string, ToolUsageTotal>();
  for (const line of lines) {
    const key = groupBy ? toolKeyFor(line, groupBy, labelKey) : undefined;
    const rowKey = JSON.stringify([
      key ?? null,
      connectorOf(line),
      line.meter,
      line.unit,
      line.cost?.unit ?? null,
    ]);
    let row = rows.get(rowKey);
    if (!row) {
      row = emptyToolRow(line, groupBy ? { key: key ?? null } : {});
      rows.set(rowKey, row);
    }
    row.server = representative(row.server, line.server);
    row.quantity = addDecimal(row.quantity, line.quantity);
    row.entries++;
    if (line.cost && row.cost) row.cost.amount = addDecimal(row.cost.amount, line.cost.amount);
    else row.unpricedEntries++;
  }
  return [...rows.values()];
}

/** A zero row for `line`'s (server, meter, unit, cost currency), with its key when grouped. */
function emptyToolRow(line: ToolUsageLedgerEntry, keyed: { key?: string | null }): ToolUsageTotal {
  const currency = line.cost?.unit;
  return {
    ...keyed,
    server: line.server,
    ...(line.connector ? { connector: line.connector } : {}),
    title: line.server,
    meter: line.meter,
    unit: line.unit,
    quantity: "0",
    ...(currency ? { cost: { amount: "0", unit: currency } } : {}),
    entries: 0,
    unpricedEntries: 0,
  };
}

/**
 * One (server, meter, unit)'s rows, its unpriced row merged into its priced
 * row when it has exactly one; otherwise as they are, since entries with no
 * cost belong to no one currency.
 */
function mergeUnpriced(group: ToolUsageTotal[]): ToolUsageTotal[] {
  const unpriced = group.find((r) => !r.cost);
  const priced = group.filter((r) => r.cost);
  const only = priced.length === 1 ? priced[0] : undefined;
  if (!unpriced || !only) return group;
  return [
    {
      ...only,
      server: representative(only.server, unpriced.server),
      quantity: addDecimal(only.quantity, unpriced.quantity),
      entries: only.entries + unpriced.entries,
      unpricedEntries: only.unpricedEntries + unpriced.unpricedEntries,
    },
  ];
}

/** Each connector that reported, with its entry count, by title. */
function reportingServers(
  lines: readonly ToolUsageLedgerEntry[],
  titleOf: TitleOf,
): ToolServerSummary[] {
  const rows = new Map<string, ToolServerSummary>();
  for (const line of lines) {
    const id = connectorOf(line);
    const row = rows.get(id);
    if (row) {
      row.server = representative(row.server, line.server);
      row.entries++;
    } else {
      rows.set(id, {
        server: line.server,
        ...(line.connector ? { connector: line.connector } : {}),
        title: line.server,
        entries: 1,
      });
    }
  }
  return [...rows.values()]
    .map((row) => ({ ...row, title: titleOf(row) }))
    .sort((a, b) => byConnector(a, b));
}

/** A call line's value of a `toolGroupBy` dimension; null where the dimension does not describe a call. */
function callKeyFor(
  line: CallLedgerEntry,
  groupBy: UsageToolGroupBy,
  labelKey: string | undefined,
): string | null {
  switch (groupBy) {
    case "label":
      return labelOf(line, labelKey);
    case "server":
      return connectorOf(line);
    case "meter":
      return null;
    case "workspace":
      return line.workspaceId;
    case "user":
      return line.userId;
    case "client":
      return line.clientName ?? null;
    case "origin":
      return line.origin;
  }
}

/** One row per (dimension, server): its calls, failures, and calls that reported. */
function aggregateToolCalls(
  lines: readonly CallLedgerEntry[],
  groupBy: UsageToolGroupBy | undefined,
  labelKey: string | undefined,
  titleOf: TitleOf,
): ToolCallTotal[] {
  const rows = new Map<string, ToolCallTotal>();
  for (const line of lines) {
    const key = groupBy ? callKeyFor(line, groupBy, labelKey) : undefined;
    const rowKey = JSON.stringify([key ?? null, connectorOf(line)]);
    let row = rows.get(rowKey);
    if (!row) {
      row = emptyCallRow(line, groupBy ? { key: key ?? null } : {});
      rows.set(rowKey, row);
    }
    row.server = representative(row.server, line.server);
    row.calls++;
    if (!line.ok) row.failed++;
    if (line.reported) row.reported++;
  }
  return [...rows.values()]
    .map((row) => ({ ...row, title: titleOf(row) }))
    .sort((a, b) => compareKeys(a.key, b.key) || byConnector(a, b));
}

/** A zero calls row for `line`'s connector, with its key when grouped. */
function emptyCallRow(line: CallLedgerEntry, keyed: { key?: string | null }): ToolCallTotal {
  return {
    ...keyed,
    server: line.server,
    ...(line.connector ? { connector: line.connector } : {}),
    title: line.server,
    calls: 0,
    failed: 0,
    reported: 0,
  };
}

/** By title, then source name, then catalog id (a custom connector first). */
function byConnector(
  a: { title: string; server: string; connector?: string },
  b: { title: string; server: string; connector?: string },
): number {
  return (
    a.title.localeCompare(b.title) ||
    a.server.localeCompare(b.server) ||
    (a.connector ?? "").localeCompare(b.connector ?? "")
  );
}

/** By key (a null key last), then connector, meter, unit and currency. */
function byToolRow(a: ToolUsageTotal, b: ToolUsageTotal): number {
  return (
    compareKeys(a.key, b.key) ||
    byConnector(a, b) ||
    a.meter.localeCompare(b.meter) ||
    a.unit.localeCompare(b.unit) ||
    (a.cost?.unit ?? "").localeCompare(b.cost?.unit ?? "")
  );
}

/** A line's value of the label `labelKey`, or null when it carries none. */
function labelOf(line: UsageLedgerEntry, labelKey: string | undefined): string | null {
  return labelValue(line, labelKey) ?? null;
}

/**
 * A line's value of the label `key`, read as an own property only. A valid key
 * can name an `Object.prototype` member (`constructor`), and a plain lookup on
 * a line without that label would return the inherited member instead of
 * nothing. Every read of a label by key goes through here.
 */
function labelValue(line: UsageLedgerEntry, key: string | undefined): string | undefined {
  const labels = line.labels;
  return key !== undefined && labels !== undefined && Object.hasOwn(labels, key)
    ? labels[key]
    : undefined;
}

/** The distinct label keys across `lines`, sorted. */
function labelKeysOf(lines: readonly UsageLedgerEntry[]): string[] {
  const keys = new Set<string>();
  for (const line of lines) {
    if (line.labels) for (const key of Object.keys(line.labels)) keys.add(key);
  }
  return [...keys].sort();
}

function compareKeys(a: string | null | undefined, b: string | null | undefined): number {
  if (a == null || b == null) return a == null ? (b == null ? 0 : 1) : -1;
  return a.localeCompare(b);
}

// ---------------------------------------------------------------------------
// Usage of named unattended runs
// ---------------------------------------------------------------------------

/** What the ledger recorded for one unattended run. */
export interface MeteredRun {
  inputTokens: number;
  outputTokens: number;
  /** Priced as the report prices it; an unpriced line adds nothing. */
  costUsd: number;
  /** The earliest model line's time, or the earliest tool line's when it has none. */
  firstAt: string;
  /** What its tool calls reported using, from its tool lines; empty when none. */
  toolUsage: RunToolUsage[];
}

/**
 * What the ledger says each of a set of unattended runs used, by run id: every
 * line from `range.from` onward with no conversation whose `runId` is one of
 * `runIds` (and, when given, bound to `workspaceId`). Its tokens and cost come
 * from model lines only; its tool usage from its tool lines, summed per server,
 * meter, unit and currency. A line is written as each model or tool call
 * completes, so a run that never reported its end (lost in a crash) is counted
 * too. Synchronous, and reads only the month shards the range spans.
 */
export function ledgerUsageByRun(
  workDir: string,
  runIds: ReadonlySet<string>,
  range: { from: string; to: string },
  workspaceId?: string,
): Map<string, MeteredRun> {
  const out = new Map<string, MeteredRun>();
  if (runIds.size === 0) return out;
  const filters = workspaceId !== undefined ? { workspaceId } : {};
  // A run's tool lines, kept apart so its model figures are exactly the model lines'.
  const tools = new Map<string, RunToolLines>();
  for (const month of usageMonthsInRange(range.from, range.to)) {
    const dir = usageMonthDir(workDir, month);
    for (const shard of shardsForMonth(dir)) {
      const lines = parseShard(readShardSync(join(dir, shard)), range, undefined, filters);
      for (const record of modelLines(lines)) {
        const runId = unattendedRunId(record);
        if (runId && runIds.has(runId)) out.set(runId, meteredWith(out.get(runId), record));
      }
      tallyRunToolLines(lines, runIds, tools);
    }
  }
  for (const [runId, { tally, firstAt }] of tools) {
    const metered = out.get(runId) ?? { inputTokens: 0, outputTokens: 0, costUsd: 0, firstAt };
    out.set(runId, { ...metered, toolUsage: tally.list() });
  }
  return out;
}

/** One run's tool lines so far: their tally, and the earliest line's time. */
interface RunToolLines {
  tally: ToolUsageTally;
  firstAt: string;
}

/** Add each tool line of one of `runIds` to its run's tally in `tools`. */
function tallyRunToolLines(
  lines: readonly UsageLedgerEntry[],
  runIds: ReadonlySet<string>,
  tools: Map<string, RunToolLines>,
): void {
  for (const line of lines) {
    if (!isToolLedgerLine(line)) continue;
    const runId = unattendedRunId(line);
    if (!runId || !runIds.has(runId)) continue;
    const seen = tools.get(runId) ?? { tally: createToolUsageTally(), firstAt: line.ts };
    seen.tally.add(line.server, line);
    if (line.ts < seen.firstAt) seen.firstAt = line.ts;
    tools.set(runId, seen);
  }
}

/** The model-call lines of `lines`: a run's metering counts model spend only. */
function modelLines(lines: readonly UsageLedgerEntry[]): LlmCallRecord[] {
  return lines.filter(isModelLedgerLine);
}

/** A run's metering with one more line added. */
function meteredWith(seen: MeteredRun | undefined, record: LlmCallRecord): MeteredRun {
  const cost = costBreakdown(record.model, record.usage, record.rates).total;
  if (!seen) {
    return {
      inputTokens: record.usage.inputTokens,
      outputTokens: record.usage.outputTokens,
      costUsd: cost,
      firstAt: record.ts,
      toolUsage: [],
    };
  }
  return {
    inputTokens: seen.inputTokens + record.usage.inputTokens,
    outputTokens: seen.outputTokens + record.usage.outputTokens,
    costUsd: seen.costUsd + cost,
    // biome-ignore lint/complexity/useMathMinMax: both are ISO timestamp strings, and Math.min would return NaN
    firstAt: seen.firstAt < record.ts ? seen.firstAt : record.ts,
    toolUsage: [],
  };
}

/** A shard's text, or empty when it vanished between listing and read (retention sweep). */
function readShardSync(path: string): string {
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return "";
  }
}
