/**
 * Canonical token-usage shape — used by engine, runtime, conversation
 * events, storage, and cost computation.
 *
 * Aligned with what a model call reports (`ModelUsage`):
 *   inputTokens  = grand total of input-side tokens
 *                = noCache + cacheRead + cacheWrite
 *   outputTokens = grand total of output-side tokens
 *                = text + reasoning
 *   cacheReadTokens, cacheWriteTokens, reasoningTokens are SUBSETS of
 *   the totals above. Cost computation must subtract them from the totals
 *   before applying the full input/output rates.
 *
 * One shape, one definition. Anything that touches token counts uses this
 * type — there is intentionally no "partial" or "flat" alternative. The
 * compiler enforces that callers supply the full struct, which is what
 * keeps cost computation from silently dropping a field.
 */
import type { ModelUsage } from "../conversation/message.ts";

/**
 * Who a priced LLM call was made on behalf of, as distinct from *which slot*
 * made it (`LlmUsageSource` — main / title / compaction).
 *
 * Derived from the request context, never asserted by a caller: `task` when the
 * context is unattended, `chat` when it carries a conversation, `system` for a
 * call in a workspace with neither (a background job such as the briefing
 * refresh). Lives here rather than beside the counters so `api/metrics.ts` can name
 * the label type without importing the module that derives it.
 */
export type LlmCallOrigin = "chat" | "task" | "system";

/**
 * Who a tool call was for: a model call's origins, plus `direct` for a call a
 * person or their client made at a door (`/mcp/<wsId>`, the REST tool-call
 * doors, a task outcome polled at `/mcp`), inside no chat and no task run.
 * `system` stays the platform's own work, so a model line is never `direct`.
 */
export type ToolCallOrigin = LlmCallOrigin | "direct";

/**
 * Unit prices in USD per 1M tokens, resolved at write time and stored on the
 * ledger line.
 *
 * Not an accounting feature — this ledger is a display surface, not a system of
 * record. It is stored for durability across the retention window: cost is
 * otherwise computed from the live catalog at read time, and over 24 months
 * that means a price change silently restates a number already shown, while a
 * model dropped from the catalog takes its own history to `$0.00`, since
 * `costBreakdown` returns all-zeros for a model it cannot find.
 *
 * `cacheWrite5m` / `cacheWrite1h` are the two TTL tiers billed at different
 * multiples of base input; see `cost.ts`. Absent on a line whose model the
 * catalog did not know at write time, which the reader treats as unpriced —
 * distinct from priced at zero.
 */
export interface UsageRates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  reasoning?: number;
  /**
   * Rate cards for longer prompts, ascending by `aboveInputTokens`, flattened
   * the same way as the base rates. Stored with the line so a replay picks the
   * card the call was billed on. Absent for a model with one rate card.
   */
  tiers?: UsageRateTier[];
}

/** One prompt-length rate card; see `ModelCostTier` in the model catalog. */
export interface UsageRateTier {
  aboveInputTokens: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  reasoning?: number;
}

/**
 * One line of the durable usage ledger: a priced model call, one entry of a
 * tool call's usage report, or one completed connector call (ADR-0084). A line
 * with no `kind` is a model call, which is how every line written before the
 * other kinds existed still reads.
 *
 * Written only by `src/usage/record.ts`; read only by `src/usage/aggregate.ts`.
 */
export type UsageLedgerEntry = ModelUsageLedgerEntry | ToolUsageLedgerEntry | CallLedgerEntry;

/** Whether a ledger line is a tool report's entry. */
export function isToolLedgerLine(entry: UsageLedgerEntry): entry is ToolUsageLedgerEntry {
  return entry.kind === "tool";
}

/** Whether a ledger line is a connector call. */
export function isCallLedgerLine(entry: UsageLedgerEntry): entry is CallLedgerEntry {
  return entry.kind === "call";
}

/** Whether a ledger line is a model call: the only kind that carries tokens and model cost. */
export function isModelLedgerLine(entry: UsageLedgerEntry): entry is ModelUsageLedgerEntry {
  return entry.kind === undefined || entry.kind === "model";
}

/**
 * One priced LLM call, as written to the durable usage ledger.
 *
 * Usage derived from a storage side effect — a conversation JSONL happening to
 * exist, in a workspace still on disk — misses every call path that does not
 * write one. A line here is a *fact recorded at the point of spend*, which is
 * what makes a non-conversation call path visible without anyone remembering
 * to wire it.
 *
 * Written only by `src/usage/record.ts`; read only by `src/usage/aggregate.ts`.
 */
export interface ModelUsageLedgerEntry {
  /** Absent on every line written before tool lines existed; read as `model`. */
  kind?: "model";
  /** ISO-8601, the call's completion time. */
  ts: string;
  /** Which slot made the call: main loop, or a forked fast slot. */
  source: string;
  /** Who the call was for, derived from the request scope. */
  origin: LlmCallOrigin;
  /** Qualified, e.g. `nebius:zai-org/GLM-5.1`. The prefix is the provider. */
  model: string;
  usage: TokenUsage;
  llmMs: number;
  /** `identity.id` from the request context. */
  userId: string;
  /** The one workspace the call was bound to. */
  workspaceId: string;
  /**
   * The chat thread this call belongs to. Absent for an unattended run (which
   * has no conversation) and for a background job.
   */
  conversationId?: string;
  /**
   * The run this call belongs to — one `run.start`→`run.done` span, which is
   * one assistant turn — and the run the model gateway charges it to
   * (`RequestContext.credentialSubject`). Present for chat and unattended runs
   * alike, including the calls a run forks (title, compaction); absent for a
   * call outside any run. With no `conversationId`, it is an unattended run's
   * id: what the run worker meters an interrupted run by.
   */
  runId?: string;
  /**
   * The agent runtime that reported this usage, when its agent reports its
   * own (`RuntimeCapabilities.usage: "reported"`). Such a line is the agent's
   * count of its model calls, not one NimbleBrain measured (ADR-0056).
   */
  runtime?: string;
  /**
   * The labels of the run that produced this line (`RunSpec.labels`), as its
   * source named them. Absent when the run carried none, and on every line
   * outside a run (a chat, a door's call).
   */
  labels?: Record<string, string>;
  /** Resolved unit prices. Absent when the catalog did not know the model. */
  rates?: UsageRates;
}

/** What one of a tool usage quantity is: the closed list `schemas/usage/v1` holds. */
export const TOOL_USAGE_UNITS = [
  "request",
  "result",
  "page",
  "token",
  "check",
  "second",
  "byte",
] as const;
export type ToolUsageUnit = (typeof TOOL_USAGE_UNITS)[number];

/** `final` when the provider said so; `estimated` when the server counted it. */
export type ToolUsageStatus = "final" | "estimated";

/**
 * One entry of a tool call's usage report, as the host keeps it after
 * validating the report against `schemas/usage/v1/usage.schema.json`: the
 * schema's known fields only. Every number is a non-negative decimal string.
 */
export interface ToolUsageItem {
  /** The server's dotted meter name. Its string, shown as text, never interpreted. */
  meter: string;
  quantity: string;
  unit: ToolUsageUnit;
  status: ToolUsageStatus;
  /** What the provider said the entry cost; `unit` is an ISO 4217 code. */
  cost?: { amount: string; unit: string };
}

/**
 * What one run's tool calls reported using, summed per (server, meter, unit,
 * cost currency): `quantity` and `cost.amount` are exact decimal sums of the
 * entries' strings, never through a float, and never across a unit or a
 * currency. A row with no `cost` sums the entries that carried none.
 */
export interface RunToolUsage {
  /** The tool source the calls went to: the connector's server name. */
  server: string;
  meter: string;
  unit: ToolUsageUnit;
  /** A non-negative decimal string. */
  quantity: string;
  /** What the provider said the entries cost, in one ISO 4217 currency. */
  cost?: { amount: string; unit: string };
  /** How many report entries were summed into the row. */
  entries: number;
  /** How many of them carried no cost. */
  unpricedEntries: number;
}

/**
 * One entry of a tool call's usage report, as written to the durable ledger:
 * the entry as the server sent it, where the call came from, and the
 * attribution a model call's line carries. One line per entry.
 */
export interface ToolUsageLedgerEntry {
  kind: "tool";
  /** ISO-8601, when the host received the report. */
  ts: string;
  origin: ToolCallOrigin;
  userId: string;
  workspaceId: string;
  conversationId?: string;
  runId?: string;
  /**
   * The labels of the run that produced this line (`RunSpec.labels`), as its
   * source named them. Absent when the run carried none, and on every line
   * outside a run (a chat, a door's call).
   */
  labels?: Record<string, string>;
  /** The tool source the call went to: the connector's server name. */
  server: string;
  /**
   * The connector's catalog id, when it is a catalog entry's server: stamped
   * when the line is written, since its install record may be gone by the time
   * the line is read. Usage groups by it across installs. Absent for a custom
   * connector.
   */
  connector?: string;
  /** The tool's bare name on that server. */
  tool: string;
  meter: string;
  /** A non-negative decimal string, as the server sent it. */
  quantity: string;
  unit: ToolUsageUnit;
  status: ToolUsageStatus;
  cost?: { amount: string; unit: string };
  /** The outside client's self-reported name, for a call made at the MCP endpoint. */
  clientName?: string;
}

/**
 * One completed call to a connector, as the host observed it, whether or not
 * the server reported usage (ADR-0084). A fact about the call, not a figure
 * about usage: a server that never reports shows its calls and no usage, never
 * a cost of zero. Its attribution is a tool line's.
 */
export interface CallLedgerEntry {
  kind: "call";
  /** ISO-8601, when the call completed. */
  ts: string;
  origin: ToolCallOrigin;
  userId: string;
  workspaceId: string;
  conversationId?: string;
  runId?: string;
  /**
   * The labels of the run that produced this line (`RunSpec.labels`), as its
   * source named them. Absent when the run carried none, and on every line
   * outside a run (a chat, a door's call).
   */
  labels?: Record<string, string>;
  /** The tool source the call went to: the connector's server name. */
  server: string;
  /**
   * The connector's catalog id, when it is a catalog entry's server: stamped
   * when the line is written, since its install record may be gone by the time
   * the line is read. Usage groups by it across installs. Absent for a custom
   * connector.
   */
  connector?: string;
  /** The tool's bare name on that server. */
  tool: string;
  /** Whether the call succeeded: false for an `isError` result or a thrown call. */
  ok: boolean;
  /** How long the call took, in milliseconds. */
  ms: number;
  /** Whether the call's result carried a valid usage report. */
  reported: boolean;
  /** The outside client's self-reported name, for a call made at the MCP endpoint. */
  clientName?: string;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  /**
   * The portion of `cacheWriteTokens` written with a 1-HOUR TTL (billed at 2x
   * base input vs 1.25x for the 5-minute remainder). The engine tiers TTL by
   * breakpoint stability (1h on system+tools, 5m on the rolling history), so
   * this distinguishes the two for accurate costing. Subset of
   * `cacheWriteTokens`; the rest is the 5-minute portion. Absent on legacy
   * events (pre-tiering, when all writes were 1h) — cost treats absent as
   * all-1h so historical figures stay correct.
   */
  cacheWrite1hTokens?: number;
}

/**
 * Map an AI SDK V4 `doGenerate`/`doStream` usage struct into the canonical
 * `TokenUsage`.
 *
 * Deliberately omits `cacheWrite1hTokens` — that 1h/5m split comes from
 * provider metadata the engine reads separately, not from this usage struct.
 * Cost treats an absent split as all-1h (the 2x rate; see `cost.ts`), so a
 * caller that sets `cache_control` breakpoints AND maps usage only through here
 * would over-cost its cache writes. Safe for the current callers (the forked
 * `fast`-slot utility calls — compaction summarizer, auto-title —
 * issue raw `doGenerate` with no breakpoints, so `cacheWriteTokens` is ~0); the
 * engine layers the 1h split on top of this for the main loop.
 */
export function tokenUsageFromV4(usage: ModelUsage): TokenUsage {
  return {
    inputTokens: usage.inputTokens.total ?? 0,
    outputTokens: usage.outputTokens.total ?? 0,
    cacheReadTokens: usage.inputTokens.cacheRead ?? 0,
    cacheWriteTokens: usage.inputTokens.cacheWrite ?? 0,
    reasoningTokens: usage.outputTokens.reasoning ?? 0,
  };
}

/** Zero-valued TokenUsage. Convenience for accumulators. */
export function emptyUsage(): TokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    // cacheWrite1hTokens is intentionally left undefined: it is tri-state, where
    // absent means "no TTL split reported" (cost treats that as all-1h). Forcing
    // it to 0 here would wrongly mark every accumulated write as 5-minute.
  };
}

/** Add `delta` into `target` in place. */
export function addUsage(target: TokenUsage, delta: TokenUsage): void {
  target.inputTokens += delta.inputTokens;
  target.outputTokens += delta.outputTokens;
  target.cacheReadTokens = (target.cacheReadTokens ?? 0) + (delta.cacheReadTokens ?? 0);
  target.cacheWriteTokens = (target.cacheWriteTokens ?? 0) + (delta.cacheWriteTokens ?? 0);
  // Preserve the tri-state: only materialize a number once some call actually
  // reported a 1h split, so "no split reported" stays absent (→ cost assumes 1h)
  // rather than collapsing to an explicit 0 (→ cost would assume all 5-minute).
  //
  // ASSUMES all deltas are same-era (same deploy): either all carry the split or
  // none do. That holds within a run (every event is same-deploy) and is the
  // only way addUsage is used today — the usage aggregator sums per-record
  // *costs* (each priced correctly by costBreakdown), never raw usage across the
  // boundary. Mixing a split-bearing delta with a legacy (no-split) one would
  // mis-bucket the legacy writes as 5-minute; that cross-deploy aggregation is
  // out of scope here (handled per-record at the cost boundary).
  if (target.cacheWrite1hTokens != null || delta.cacheWrite1hTokens != null) {
    target.cacheWrite1hTokens = (target.cacheWrite1hTokens ?? 0) + (delta.cacheWrite1hTokens ?? 0);
  }
  target.reasoningTokens = (target.reasoningTokens ?? 0) + (delta.reasoningTokens ?? 0);
}
