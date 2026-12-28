import { type Static, type TOptional, type TSchema, Type } from "@sinclair/typebox";
import { StringEnum } from "./_shared.ts";

/**
 * Canonical list of usage breakdown dimensions. Single source of truth —
 * the TypeBox enum, the `UsageGroupBy` type, and the aggregator's runtime
 * guard (`src/usage/aggregate.ts`) all derive from this array
 * so a new dimension is added in exactly one place.
 */
export const USAGE_GROUP_BYS = [
  "day",
  "conversation",
  "model",
  "user",
  "origin",
  "provider",
  "workspace",
  "label",
] as const;

/**
 * The dimensions a `day` row can be split by (`stackBy`). Only the
 * low-cardinality ones: a day row carries one entry per key, so an id-keyed
 * dimension (`conversation`) would multiply the row count by the
 * tenant's whole history.
 */
export const USAGE_STACK_BYS = [
  "model",
  "user",
  "origin",
  "provider",
  "workspace",
  "label",
] as const;

/**
 * Who a call was for. Mirrors `ToolCallOrigin` in `src/usage/types.ts`: a model
 * call's origins (`LlmCallOrigin`), plus `direct`, which only a tool line carries.
 */
export const USAGE_ORIGINS = ["chat", "task", "system", "direct"] as const;

/**
 * The dimensions tool usage can be grouped by (`toolGroupBy`). `client` is the
 * outside client's self-reported name, which only a call at `/mcp/<wsId>` carries.
 * `label` is the value of the run label `toolLabelKey` names.
 */
export const USAGE_TOOL_GROUP_BYS = [
  "server",
  "meter",
  "workspace",
  "user",
  "client",
  "origin",
  "label",
] as const;

const UsageGroupBy = StringEnum(USAGE_GROUP_BYS, {
  description:
    "Group breakdown. Default: day. `user` buckets by the caller (org scope); " +
    "`origin` splits interactive chat from task runs; `conversation` buckets chat calls by " +
    "conversation, and leaves task runs and background jobs out of its rows (their cost " +
    "per task is in `tasks__stats`); `provider` buckets by the model string's provider " +
    "prefix; `workspace` buckets by the workspace the call was bound to; `label` buckets by " +
    "the value of the run label `labelKey` names, with calls that carry no such label in " +
    'the row keyed "".',
});

export const UsageReportInput = Type.Object({
  scope: Type.Optional(
    StringEnum(["user", "org"] as const, {
      description:
        "Aggregation scope. `user` (default) reports only the caller's own conversations. " +
        "`org` reports every user's conversations and requires org admin — pair with " +
        '`groupBy: "user"` for a per-user breakdown.',
    }),
  ),
  period: Type.Optional(
    StringEnum(["day", "week", "month", "all"] as const, {
      description:
        "Time period, in UTC days ending today. `day` is today, `week` the last 7 days " +
        "including today, `month` the month to date. Default: month.",
    }),
  ),
  from: Type.Optional(Type.String({ description: "Start date (YYYY-MM-DD). Overrides period." })),
  to: Type.Optional(Type.String({ description: "End date (YYYY-MM-DD). Default: today." })),
  groupBy: Type.Optional(
    Type.Union([
      UsageGroupBy,
      Type.Array(UsageGroupBy, {
        minItems: 1,
        description:
          'Multiple breakdowns to compute in one aggregation scan, e.g. ["user", "day"].',
      }),
    ]),
  ),
  stackBy: Type.Optional(
    StringEnum(USAGE_STACK_BYS, {
      description:
        "With `day` in `groupBy`, also split each day row's cost by this dimension, " +
        "returned as `stack` on the row. For a stacked daily chart.",
    }),
  ),
  labelKey: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        'The run label key a `label` dimension in `groupBy` or `stackBy` groups by, e.g. "campaign". ' +
        "Required with that dimension. `labelKeys` in the result lists the keys in the period.",
    }),
  ),
  workspaceId: Type.Optional(
    Type.String({
      minLength: 1,
      description: "Only calls bound to this workspace.",
    }),
  ),
  userId: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        'Only calls made by this user. Requires `scope: "org"` for anyone but the caller.',
    }),
  ),
  model: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "Only calls to this model: either the qualified string or the short name the " +
        "report's `models` rows use.",
    }),
  ),
  origin: Type.Optional(
    StringEnum(USAGE_ORIGINS, {
      description:
        "Only calls with this origin: `chat`, `task` (task runs), `system` (the platform's " +
        "own work), or `direct` (a tool call a person or their client made outside any chat " +
        "or task run; tool usage only, so it leaves every model call out).",
    }),
  ),
  toolGroupBy: Type.Optional(
    StringEnum(USAGE_TOOL_GROUP_BYS, {
      description:
        "Also split the `tools` and `calls` rows by this dimension, returned as each row's " +
        "`key`. `server` is the connector's catalog id, or its source name when it is " +
        "custom; `client` is the outside client's name, null for a call that named none; " +
        "`label` is the value of the run label `toolLabelKey` names, null for a line without it.",
    }),
  ),
  toolLabelKey: Type.Optional(
    Type.String({
      minLength: 1,
      description: 'The run label key `toolGroupBy: "label"` groups by. Required with it.',
    }),
  ),
  labels: Type.Optional(
    Type.Record(Type.String(), Type.String(), {
      description:
        "Only lines of runs carrying every one of these labels with exactly this value, e.g. " +
        '{ "campaign": "spring" }. Applies to the totals, breakdowns, `tools` and `calls`; a ' +
        "line outside a labelled run matches no label.",
    }),
  ),
});
export type UsageReportInput = Static<typeof UsageReportInput>;

export type UsageGroupBy = (typeof USAGE_GROUP_BYS)[number];
export type UsageStackBy = (typeof USAGE_STACK_BYS)[number];
export type UsageOrigin = (typeof USAGE_ORIGINS)[number];
export type UsageToolGroupBy = (typeof USAGE_TOOL_GROUP_BYS)[number];

// ── Output schemas (§2.1) ──────────────────────────────────────────────
//
// What `usage__report` returns: the `UsageReport` the aggregator
// (`src/usage/aggregate.ts`) produces, with the resolved `scope`. The SDK
// client checks each success against `UsageReportOutput`, so the two stay in
// lockstep or the call fails. Every field is derived by the aggregator rather
// than copied from a ledger line, from the fields every line carries (`ts`,
// `origin`, `model`, the two token totals, `llmMs`; see `UsageLedgerEntry`),
// so the shape does not vary with the age of the lines it reads. Tool usage
// lines are summed apart into `tools`, and connector call lines into `calls`;
// neither touches a token or cost total. A breakdown `key` is a free string: a day, a model, an id, or `"none"` / `"unknown"` for
// an absent one. A `label` row of lines without the label is keyed `""`, which
// no label value can be.

const Count = (description?: string) =>
  Type.Integer({ minimum: 0, ...(description ? { description } : {}) });

const CacheHitRate = Type.Number({
  description: "Input-side cache-hit rate (0–1). See `computeCacheHitRate` in the aggregator.",
});

export const UsageTokenBreakdown = Type.Object({
  /** Non-cached input tokens. */
  input: Type.Number(),
  output: Type.Number(),
  cacheRead: Type.Number(),
  cacheWrite: Type.Number(),
});
export type UsageTokenBreakdown = Static<typeof UsageTokenBreakdown>;

/** Cost in USD per token bucket, and their sum. */
export const UsageCostBreakdown = Type.Object({
  input: Type.Number(),
  output: Type.Number(),
  cacheRead: Type.Number(),
  cacheWrite: Type.Number(),
  total: Type.Number(),
});
export type UsageCostBreakdown = Static<typeof UsageCostBreakdown>;

export const UsageModelEntry = Type.Object({
  /** The model string with its provider prefix and date suffix stripped. */
  model: Type.String(),
  tokens: UsageTokenBreakdown,
  cost: UsageCostBreakdown,
  llmCalls: Count(),
  cacheHitRate: Type.Optional(CacheHitRate),
});
export type UsageModelEntry = Static<typeof UsageModelEntry>;

export const UsageBreakdownEntry = Type.Object({
  key: Type.String(),
  tokens: UsageTokenBreakdown,
  cost: UsageCostBreakdown,
  llmCalls: Count(),
  conversations: Count(
    "Distinct chat conversations. Task runs are counted by `runs`, as in `totals`.",
  ),
  runs: Type.Optional(Count("Distinct task runs in this bucket. Present only when non-zero.")),
  unpricedCalls: Type.Optional(
    Count("Calls with no resolvable price. Present only when non-zero. See `totals`."),
  ),
  cacheHitRate: Type.Optional(CacheHitRate),
  stack: Type.Optional(
    Type.Record(Type.String(), Type.Number(), {
      description:
        "Cost total (USD) per key of the requested `stackBy` dimension. On `day` rows only, " +
        "only when `stackBy` was set, and only keys with spend that day.",
    }),
  ),
});
export type UsageBreakdownEntry = Static<typeof UsageBreakdownEntry>;

/** How many rows a capped breakdown returned, of how many exist. */
const UsageBreakdownTruncation = Type.Object({
  returned: Count(),
  total: Count(),
});

// One optional property per dimension. A `Type.Record` keyed by a `StringEnum`
// compiles to `{ not: {} }`, so the keys are spelled out instead.
function ByGroupBy<T extends TSchema>(value: T, options: { description?: string } = {}) {
  return Type.Object(
    Object.fromEntries(
      USAGE_GROUP_BYS.map((k) => [k, Type.Optional(value) as TOptional<T>]),
    ) as Record<UsageGroupBy, TOptional<T>>,
    options,
  );
}

/** Decimal strings, summed exactly; never a float. */
const Decimal = (description: string) => Type.String({ description });

/** How every tool and call row names its connector. */
const ConnectorFields = {
  server: Type.String({
    description:
      "The connector's source name. A catalog connector's row merges its installs and names " +
      "the first of their source names.",
  }),
  connector: Type.Optional(
    Type.String({
      description:
        "The connector's catalog id, which the row is grouped by across installs. Absent " +
        "for a custom connector, which is grouped by `server`.",
    }),
  ),
  title: Type.String({
    description:
      "What to call the connector: its catalog entry's title, or `server` when it is custom " +
      "or its catalog entry is no longer offered.",
  }),
};

export const UsageToolEntry = Type.Object({
  key: Type.Optional(
    Type.Union([Type.String(), Type.Null()], {
      description:
        "The row's value of the requested `toolGroupBy` dimension. Present only when " +
        "`toolGroupBy` was set; null for a `client` row of calls that named no client.",
    }),
  ),
  ...ConnectorFields,
  meter: Type.String({
    description: "What was used, as the server named it. The server's string, shown as text.",
  }),
  unit: Type.String({ description: "What one of `quantity` is: request, result, page, ..." }),
  quantity: Decimal("The exact sum of the reported quantities, as a decimal string."),
  cost: Type.Optional(
    Type.Object(
      {
        amount: Decimal("The exact sum of the reported costs, as a decimal string."),
        unit: Type.String({ description: "An ISO 4217 currency code." }),
      },
      {
        description:
          "What the provider reported these entries cost. Absent when no entry reported one.",
      },
    ),
  ),
  entries: Count("Report entries summed into this row."),
  unpricedEntries: Count(
    "Of `entries`, those whose provider reported no cost: the cost covers the rest only.",
  ),
});
export type UsageToolEntry = Static<typeof UsageToolEntry>;

export const UsageToolServer = Type.Object({
  ...ConnectorFields,
  entries: Count("Report entries it sent in the period, after the filters."),
});
export type UsageToolServer = Static<typeof UsageToolServer>;

export const UsageToolCalls = Type.Object({
  key: Type.Optional(
    Type.Union([Type.String(), Type.Null()], {
      description:
        "The row's value of the requested `toolGroupBy` dimension. Present only when " +
        "`toolGroupBy` was set; null for a `client` row of calls that named no client, " +
        "and for every row under `meter`, since a call names no meter.",
    }),
  ),
  ...ConnectorFields,
  calls: Count("Completed calls to the connector."),
  failed: Count("Of `calls`, those that failed."),
  reported: Count(
    "Of `calls`, those whose result carried a usage report. Fewer than `calls` means the " +
      "rest are unknown, not free.",
  ),
});
export type UsageToolCalls = Static<typeof UsageToolCalls>;

export const UsageReportOutput = Type.Object({
  scope: StringEnum(["user", "org"] as const, {
    description: "Echoes the resolved scope, so a consumer knows a self view from an org view.",
  }),
  period: Type.Object({ from: Type.String(), to: Type.String() }),
  totals: Type.Object({
    tokens: UsageTokenBreakdown,
    cost: UsageCostBreakdown,
    llmCalls: Count(),
    llmMs: Type.Number(),
    conversations: Count("Distinct chat conversations. Task runs are counted by `runs`."),
    runs: Type.Optional(Count("Distinct task runs, which have no conversation to count.")),
    unpricedCalls: Type.Optional(
      Count(
        "Calls no price could be found for. Present only when non-zero. Their tokens are in " +
          "the totals and their cost is not, so this says the dollar figure is incomplete " +
          "rather than the spend being zero.",
      ),
    ),
    cacheHitRate: Type.Optional(CacheHitRate),
  }),
  tools: Type.Array(UsageToolEntry, {
    description:
      "What tool calls reported using, by server, meter and unit, with the cost their " +
      "providers reported (ADR-0084). Filtered as the model totals are; a `model` filter " +
      "leaves every tool entry out. Empty when no tool in range reported usage; a server " +
      "that reports nothing is unknown, not free.",
  }),
  servers: Type.Array(UsageToolServer, {
    description:
      "Each server that reported tool usage in the period, by name, with its entry count. " +
      "A connected server absent here reported nothing, which is unknown, not free.",
  }),
  calls: Type.Array(UsageToolCalls, {
    description:
      "Every connector call in the period, by server (and by `toolGroupBy` when set), " +
      "whether or not it reported usage: how many, how many failed, and how many carried " +
      "a report. Calls to the kernel and its platform apps are not counted. Filtered as " +
      "`tools` is.",
  }),
  models: Type.Array(UsageModelEntry),
  labelKeys: Type.Array(Type.String(), {
    description:
      "The distinct run label keys on the lines in the period, after the filters, sorted. " +
      "Any of them can be grouped by with the `label` dimension.",
  }),
  breakdown: Type.Array(UsageBreakdownEntry, {
    description: "The rows of the first requested `groupBy` dimension.",
  }),
  breakdowns: ByGroupBy(Type.Array(UsageBreakdownEntry), {
    description: "The rows of every requested `groupBy` dimension, by dimension.",
  }),
  truncatedBreakdowns: Type.Optional(
    ByGroupBy(UsageBreakdownTruncation, {
      description:
        "Dimensions whose breakdown was capped at the costliest rows, with how many rows " +
        "exist in full. Absent when every breakdown is complete, so its presence says a row " +
        "list is a top-N view. `totals` counts every record, capped rows included.",
    }),
  ),
});
export type UsageReportOutput = Static<typeof UsageReportOutput>;
