import { afterAll, describe, expect, it } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UsageToolGroupBy } from "../../../src/platform/schemas/usage.ts";
import {
  aggregateUsage,
  computeCacheHitRate,
  ledgerUsageByRun,
  MAX_BREAKDOWN_ROWS,
  resolveDateRange,
} from "../../../src/usage/aggregate.ts";
import { estimateCost, resolveRates } from "../../../src/usage/cost.ts";
import { usageMonthDir, usageMonthOf } from "../../../src/usage/paths.ts";
import type {
  CallLedgerEntry,
  ModelUsageLedgerEntry,
  ToolUsageLedgerEntry,
} from "../../../src/usage/types.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nb-usage-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

/**
 * Write calls to the ledger under `dir`, attributed to one session.
 *
 * These tests are about the aggregation — date filtering, cache-hit rate,
 * owner scoping, breakdown shape — and that is unchanged. What changed beneath
 * them is the source: spend is read from `{workDir}/usage/<YYYY-MM>/*.jsonl`
 * rather than scanned out of conversation logs, so the fixture writes the
 * former. `session` and `ownerId` stand in for what a conversation file used
 * to supply from its metadata line and its path.
 */
function writeCalls(
  dir: string,
  meta: { id: string; ownerId?: string; origin?: "chat" | "task" },
  events: Record<string, unknown>[] = [],
): void {
  const byMonth = new Map<string, string[]>();
  for (const e of events) {
    const ev = e as {
      ts: string;
      model: string;
      source?: string;
      usage: ModelUsageLedgerEntry["usage"];
      llmMs?: number;
    };
    const rates = resolveRates(ev.model);
    const entry: ModelUsageLedgerEntry = {
      ts: ev.ts,
      source: ev.source ?? "main",
      origin: meta.origin ?? "chat",
      model: ev.model,
      usage: ev.usage,
      llmMs: ev.llmMs ?? 0,
      ...((meta.origin ?? "chat") === "task" ? { runId: meta.id } : { conversationId: meta.id }),
      userId: meta.ownerId ?? "usr_test",
      workspaceId: "ws_0076759dbbe19fcc",
      ...(rates ? { rates } : {}),
    };
    const month = usageMonthOf(entry.ts);
    const lines = byMonth.get(month) ?? [];
    lines.push(JSON.stringify(entry));
    byMonth.set(month, lines);
  }
  for (const [month, lines] of byMonth) {
    const monthDir = usageMonthDir(dir, month);
    mkdirSync(monthDir, { recursive: true });
    // Appended, so several fixtures in one test share the month's shard.
    appendFileSync(join(monthDir, "test.jsonl"), `${lines.join("\n")}\n`);
  }
}

function llmEvent(
  overrides: Partial<{
    ts: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    llmMs: number;
  }> = {},
): Record<string, unknown> {
  return {
    type: "llm.response",
    ts: overrides.ts ?? "2026-04-10T12:00:00Z",
    model: overrides.model ?? "anthropic:claude-sonnet-4-5-20250929",
    usage: {
      inputTokens: overrides.inputTokens ?? 1000,
      outputTokens: overrides.outputTokens ?? 500,
      cacheReadTokens: overrides.cacheReadTokens ?? 0,
      cacheWriteTokens: overrides.cacheWriteTokens ?? 0,
    },
    llmMs: overrides.llmMs ?? 200,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("aggregateUsage", () => {
  it("sums tokens across a session's ledger entries", async () => {
    const dir = makeTmpDir();
    writeCalls(dir, { id: "conv-1" }, [
      llmEvent({ inputTokens: 500, outputTokens: 200 }),
      llmEvent({ inputTokens: 300, outputTokens: 100 }),
    ]);

    const report = await aggregateUsage(dir, "all", "day");

    expect(report.totals.tokens.input).toBe(800);
    expect(report.totals.tokens.output).toBe(300);
    expect(report.totals.llmCalls).toBe(2);
    expect(report.totals.conversations).toBe(1);
  });

  it("counts forked calls (ledger source compaction, title) toward totals", async () => {
    const dir = makeTmpDir();
    // The runtime records a history fold as `source: "compaction"` and an
    // auto-title as `source: "title"`, beside the turn's own `main` calls.
    writeCalls(dir, { id: "conv-aux" }, [
      llmEvent({ inputTokens: 1000, outputTokens: 500 }),
      {
        ts: "2026-04-10T12:05:00Z",
        source: "compaction",
        model: "anthropic:claude-haiku-4-5-20251001",
        usage: { inputTokens: 400, outputTokens: 60, cacheReadTokens: 0, cacheWriteTokens: 0 },
        llmMs: 120,
      },
      {
        ts: "2026-04-10T12:06:00Z",
        source: "title",
        model: "anthropic:claude-haiku-4-5-20251001",
        usage: { inputTokens: 50, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 },
        llmMs: 40,
      },
    ]);

    const report = await aggregateUsage(dir, "all", "day");

    // The main turn and both forked calls are counted.
    expect(report.totals.tokens.input).toBe(1450);
    expect(report.totals.tokens.output).toBe(568);
    expect(report.totals.llmCalls).toBe(3);
  });

  it("excludes an entry timestamped before the report window", async () => {
    const dir = makeTmpDir();

    writeCalls(dir, { id: "updated-today" }, [
      llmEvent({ ts: "2026-04-11T23:00:00Z", inputTokens: 9999, outputTokens: 9999 }),
    ]);

    const report = await aggregateUsage(dir, "day", "day", {
      from: "2026-04-12",
      to: "2026-04-12",
    });

    expect(report.totals.tokens.input).toBe(0);
    expect(report.totals.tokens.output).toBe(0);
    expect(report.totals.llmCalls).toBe(0);
    expect(report.totals.conversations).toBe(0);
    expect(report.models).toHaveLength(0);
    expect(report.breakdown).toHaveLength(1);
    expect(report.breakdown[0].key).toBe("2026-04-12");
    expect(report.breakdown[0].llmCalls).toBe(0);
  });

  it("counts an entry timestamped inside the report window", async () => {
    const dir = makeTmpDir();

    writeCalls(dir, { id: "updated-later" }, [
      llmEvent({ ts: "2026-04-10T12:00:00Z", inputTokens: 100, outputTokens: 50 }),
    ]);

    const report = await aggregateUsage(dir, "month", "day", {
      from: "2026-04-01",
      to: "2026-04-30",
    });

    expect(report.totals.tokens.input).toBe(100);
    expect(report.totals.tokens.output).toBe(50);
    expect(report.totals.llmCalls).toBe(1);
    expect(report.totals.conversations).toBe(1);
  });

  it("computes cost correctly from model catalog", async () => {
    const dir = makeTmpDir();
    // claude-sonnet-4-5-20250929: input=$3/M, output=$15/M, cacheRead=$0.30/M.
    // Cache writes bill at the 1-hour TTL rate the engine uses: 2x input = $6/M.
    // AI SDK V3 contract: inputTokens is grand total = noCache + cacheRead + cacheWrite.
    // So 2_000_000 total = 500K noCache + 500K cacheRead + 1M cacheWrite.
    writeCalls(dir, { id: "cost-conv" }, [
      llmEvent({
        model: "anthropic:claude-sonnet-4-5-20250929",
        inputTokens: 2_000_000,
        outputTokens: 1_000_000,
        cacheReadTokens: 500_000,
        cacheWriteTokens: 1_000_000,
      }),
    ]);

    const report = await aggregateUsage(dir, "all", "day");

    const cost = report.totals.cost;
    // Non-cached input = 2M - 500K - 1M = 500K. 500K * $3/M = $1.50.
    expect(cost.input).toBeCloseTo(1.5, 4);
    expect(cost.output).toBeCloseTo(15.0, 4);
    expect(cost.cacheRead).toBeCloseTo(0.15, 4);
    expect(cost.cacheWrite).toBeCloseTo(6.0, 4);
    expect(cost.total).toBeCloseTo(1.5 + 15.0 + 0.15 + 6.0, 4);

    // Token breakdown: input is the non-cached portion, not the grand total.
    expect(report.totals.tokens.input).toBe(500_000);
    expect(report.totals.tokens.cacheRead).toBe(500_000);
    expect(report.totals.tokens.cacheWrite).toBe(1_000_000);
    expect(report.totals.tokens.output).toBe(1_000_000);
  });

  it("groups by day correctly using event timestamp", async () => {
    const dir = makeTmpDir();

    writeCalls(dir, { id: "md" }, [
      llmEvent({ ts: "2026-04-10T08:00:00Z", inputTokens: 100, outputTokens: 50 }),
      llmEvent({ ts: "2026-04-10T09:00:00Z", inputTokens: 200, outputTokens: 100 }),
      llmEvent({ ts: "2026-04-11T10:00:00Z", inputTokens: 400, outputTokens: 200 }),
    ]);

    const report = await aggregateUsage(dir, "all", "day");

    expect(report.breakdown).toHaveLength(2);

    const day10 = report.breakdown.find((b) => b.key === "2026-04-10");
    const day11 = report.breakdown.find((b) => b.key === "2026-04-11");

    expect(day10).toBeDefined();
    expect(day10!.tokens.input).toBe(300);
    expect(day10!.tokens.output).toBe(150);
    expect(day10!.llmCalls).toBe(2);

    expect(day11).toBeDefined();
    expect(day11!.tokens.input).toBe(400);
    expect(day11!.tokens.output).toBe(200);
    expect(day11!.llmCalls).toBe(1);
  });

  it("returns empty report for empty directory", async () => {
    const dir = makeTmpDir();

    const report = await aggregateUsage(dir, "all", "day");

    expect(report.totals.tokens.input).toBe(0);
    expect(report.totals.tokens.output).toBe(0);
    expect(report.totals.llmCalls).toBe(0);
    expect(report.totals.conversations).toBe(0);
    expect(report.models).toHaveLength(0);
    expect(report.breakdown).toHaveLength(0);
  });

  it("returns empty report for non-existent directory", async () => {
    const report = await aggregateUsage(`/tmp/does-not-exist-${Date.now()}`, "all", "day");

    expect(report.totals.llmCalls).toBe(0);
    expect(report.totals.conversations).toBe(0);
  });

  it("zero-fills missing days in bounded period", async () => {
    const dir = makeTmpDir();
    writeCalls(dir, { id: "sp" }, [
      llmEvent({ ts: "2026-04-10T08:00:00Z", inputTokens: 100, outputTokens: 50 }),
      llmEvent({ ts: "2026-04-12T10:00:00Z", inputTokens: 200, outputTokens: 100 }),
    ]);

    const report = await aggregateUsage(dir, "week", "day", {
      from: "2026-04-10",
      to: "2026-04-12",
    });

    expect(report.breakdown).toHaveLength(3);
    expect(report.breakdown[0].key).toBe("2026-04-10");
    expect(report.breakdown[1].key).toBe("2026-04-11");
    expect(report.breakdown[1].llmCalls).toBe(0);
    expect(report.breakdown[2].key).toBe("2026-04-12");
  });

  it("returns multiple breakdown dimensions from one aggregation", async () => {
    const dir = makeTmpDir();
    writeCalls(dir, { id: "alice", ownerId: "usr_alice" }, [
      llmEvent({ ts: "2026-04-10T08:00:00Z", inputTokens: 100, outputTokens: 50 }),
      llmEvent({ ts: "2026-04-12T10:00:00Z", inputTokens: 200, outputTokens: 100 }),
    ]);
    writeCalls(dir, { id: "bob", ownerId: "usr_bob" }, [
      llmEvent({ ts: "2026-04-11T10:00:00Z", inputTokens: 400, outputTokens: 200 }),
    ]);

    const report = await aggregateUsage(dir, "week", ["user", "day"], {
      from: "2026-04-10",
      to: "2026-04-12",
    });

    expect(report.breakdown).toEqual(report.breakdowns.user);
    expect(report.breakdowns.user?.map((b) => b.key)).toEqual(["usr_alice", "usr_bob"]);
    expect(report.breakdowns.day?.map((b) => b.key)).toEqual([
      "2026-04-10",
      "2026-04-11",
      "2026-04-12",
    ]);
    expect(report.breakdowns.day?.[0].tokens.input).toBe(100);
    expect(report.breakdowns.day?.[1].tokens.input).toBe(400);
    expect(report.breakdowns.day?.[2].tokens.input).toBe(200);
    expect(report.totals.tokens.input).toBe(700);
    expect(report.totals.conversations).toBe(2);
  });

  it("aggregator cost.total matches estimateCost for the same inputs (drift guard)", async () => {
    // Regression: pre-fix, decomposeUsage's cost math diverged from
    // estimateCost on models with cost.reasoning. Today no catalog model
    // has that field so the values match by coincidence — pin the
    // equivalence so future divergence fails this test instead of
    // silently producing dashboard ≠ live-cost numbers.
    const dir = makeTmpDir();
    const usage = {
      inputTokens: 2_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 500_000,
      cacheWriteTokens: 1_000_000,
      reasoningTokens: 200_000,
    };
    writeCalls(dir, { id: "drift" }, [
      llmEvent({
        model: "anthropic:claude-sonnet-4-5-20250929",
        ...usage,
      }),
    ]);
    const report = await aggregateUsage(dir, "all", "day");
    const expectedTotal = estimateCost("anthropic:claude-sonnet-4-5-20250929", usage);
    expect(report.totals.cost.total).toBeCloseTo(expectedTotal, 8);
  });

  it("UsageReport shape contract — pins the wire-format key set", async () => {
    // Regression: external consumers (web shell, dashboards) read fields
    // off this report. A silent rename here is what produced the
    // `cost.cacheCreation` → `cacheWrite` cross-package breakage that
    // crashed the web/src/pages/settings/UsageTab. Pin the exact key
    // set so any future rename fails this test instead of going
    // unnoticed until a UI panel throws on render.
    const dir = makeTmpDir();
    writeCalls(dir, { id: "shape" }, [
      llmEvent({
        model: "anthropic:claude-sonnet-4-5-20250929",
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 100,
        cacheWriteTokens: 200,
      }),
    ]);
    const report = await aggregateUsage(dir, "all", "day");

    // Top-level
    expect(Object.keys(report).sort()).toEqual([
      "breakdown",
      "breakdowns",
      "calls",
      "labelKeys",
      "models",
      "period",
      "servers",
      "tools",
      "totals",
    ]);
    expect(report.labelKeys).toEqual([]);
    expect(report.tools).toEqual([]);
    expect(report.servers).toEqual([]);
    expect(report.calls).toEqual([]);
    expect(report.breakdowns.day).toEqual(report.breakdown);

    // totals.tokens — exact bucket set; if a rename happens, this fails
    expect(Object.keys(report.totals.tokens).sort()).toEqual([
      "cacheRead",
      "cacheWrite",
      "input",
      "output",
    ]);

    // totals.cost — same buckets plus `total`
    expect(Object.keys(report.totals.cost).sort()).toEqual([
      "cacheRead",
      "cacheWrite",
      "input",
      "output",
      "total",
    ]);

    // models[] entry shape
    expect(report.models.length).toBeGreaterThan(0);
    const m = report.models[0]!;
    expect(Object.keys(m).sort()).toEqual(["cacheHitRate", "cost", "llmCalls", "model", "tokens"]);
    expect(Object.keys(m.tokens).sort()).toEqual(["cacheRead", "cacheWrite", "input", "output"]);
    expect(Object.keys(m.cost).sort()).toEqual([
      "cacheRead",
      "cacheWrite",
      "input",
      "output",
      "total",
    ]);

    // breakdown[] entry shape
    expect(report.breakdown.length).toBeGreaterThan(0);
    const b = report.breakdown[0]!;
    expect(Object.keys(b).sort()).toEqual([
      "cacheHitRate",
      "conversations",
      "cost",
      "key",
      "llmCalls",
      "tokens",
    ]);
  });

  it("computes the input-side cache-hit rate on totals, models, and breakdown", async () => {
    const dir = makeTmpDir();
    // One call: 1000 input total = 700 cacheRead + 200 cacheWrite + 100 non-cached.
    // hit rate = 700 / (100 + 700 + 200) = 0.7
    writeCalls(dir, { id: "hit" }, [
      llmEvent({
        model: "anthropic:claude-sonnet-4-5-20250929",
        inputTokens: 1000,
        outputTokens: 10,
        cacheReadTokens: 700,
        cacheWriteTokens: 200,
      }),
    ]);
    const report = await aggregateUsage(dir, "all", "day");
    expect(report.totals.cacheHitRate).toBeCloseTo(0.7, 6);
    expect(report.models[0]!.cacheHitRate).toBeCloseTo(0.7, 6);
    expect(report.breakdown[0]!.cacheHitRate).toBeCloseTo(0.7, 6);
  });

  it("computeCacheHitRate is 0 when there are no input tokens", () => {
    expect(computeCacheHitRate({ input: 0, cacheRead: 0, cacheWrite: 0 })).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// By-user aggregation + owner filter (org/audit surface)
// ---------------------------------------------------------------------------

describe("aggregateUsage — by user", () => {
  /** Two owners, three conversations: alice has two, bob has one. */
  function seedTwoOwners(dir: string): void {
    writeCalls(dir, { id: "alice-1", ownerId: "usr_alice" }, [
      llmEvent({ ts: "2026-04-10T10:00:00Z", inputTokens: 100, outputTokens: 50 }),
    ]);
    writeCalls(dir, { id: "alice-2", ownerId: "usr_alice" }, [
      llmEvent({ ts: "2026-04-11T10:00:00Z", inputTokens: 200, outputTokens: 100 }),
    ]);
    writeCalls(dir, { id: "bob-1", ownerId: "usr_bob" }, [
      llmEvent({ ts: "2026-04-10T11:00:00Z", inputTokens: 400, outputTokens: 200 }),
    ]);
  }

  it("groupBy:user buckets the breakdown by conversation owner", async () => {
    const dir = makeTmpDir();
    seedTwoOwners(dir);

    const report = await aggregateUsage(dir, "all", "user");

    expect(report.breakdown).toHaveLength(2);
    const alice = report.breakdown.find((b) => b.key === "usr_alice");
    const bob = report.breakdown.find((b) => b.key === "usr_bob");

    expect(alice).toBeDefined();
    // alice: 100 + 200 input, 50 + 100 output, 2 conversations, 2 calls
    expect(alice!.tokens.input).toBe(300);
    expect(alice!.tokens.output).toBe(150);
    expect(alice!.conversations).toBe(2);
    expect(alice!.llmCalls).toBe(2);

    expect(bob).toBeDefined();
    expect(bob!.tokens.input).toBe(400);
    expect(bob!.conversations).toBe(1);
    expect(bob!.llmCalls).toBe(1);

    // Org totals still span everyone.
    expect(report.totals.tokens.input).toBe(700);
    expect(report.totals.conversations).toBe(3);
  });

  it("ownerFilter restricts aggregation to one owner's conversations", async () => {
    const dir = makeTmpDir();
    seedTwoOwners(dir);

    const report = await aggregateUsage(dir, "all", "day", { ownerFilter: "usr_alice" });

    // Only alice's two conversations counted; bob's 400 input is excluded.
    expect(report.totals.tokens.input).toBe(300);
    expect(report.totals.tokens.output).toBe(150);
    expect(report.totals.conversations).toBe(2);
    expect(report.totals.llmCalls).toBe(2);
  });

  it("ownerFilter for an owner with no conversations yields an empty report", async () => {
    const dir = makeTmpDir();
    seedTwoOwners(dir);

    const report = await aggregateUsage(dir, "all", "user", { ownerFilter: "usr_nobody" });

    expect(report.totals.conversations).toBe(0);
    expect(report.totals.llmCalls).toBe(0);
    expect(report.breakdown).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// resolveDateRange — timezone safety
// ---------------------------------------------------------------------------

describe("resolveDateRange", () => {
  it("'month' range starts on the 1st regardless of timezone", () => {
    // Bug: new Date("2026-04-30") in PDT = April 29 local.
    // setDate(1) then gives March 1 local → "2026-03-02" UTC.
    // Correct: from should always be "2026-04-01".
    const range = resolveDateRange("month", undefined, "2026-04-30");
    expect(range.from).toBe("2026-04-01");
    expect(range.to).toBe("2026-04-30");
  });

  it("'month' range correct for January (no year rollback)", () => {
    const range = resolveDateRange("month", undefined, "2026-01-15");
    expect(range.from).toBe("2026-01-01");
    expect(range.to).toBe("2026-01-15");
  });

  it("'week' range is seven UTC days counting the end day", () => {
    const range = resolveDateRange("week", undefined, "2026-04-30");
    expect(range.from).toBe("2026-04-24");
    expect(range.to).toBe("2026-04-30");
  });

  it("'week' range across month boundary", () => {
    const range = resolveDateRange("week", undefined, "2026-05-03");
    expect(range.from).toBe("2026-04-27");
    expect(range.to).toBe("2026-05-03");
  });

  it("'week' zero-fills exactly seven day rows", async () => {
    // The day count is what a "last 7 days" chart shows, so pin it through
    // the aggregation rather than only through the range arithmetic.
    const dir = makeTmpDir();
    const report = await aggregateUsage(dir, "week", "day", { to: "2026-05-03" });
    expect(report.breakdown).toHaveLength(7);
    expect(report.breakdown[0]?.key).toBe("2026-04-27");
    expect(report.breakdown[6]?.key).toBe("2026-05-03");
  });

  it("'day' range returns same date for from and to", () => {
    const range = resolveDateRange("day", undefined, "2026-04-30");
    expect(range.from).toBe("2026-04-30");
    expect(range.to).toBe("2026-04-30");
  });

  it("explicit from/to passed through unchanged", () => {
    const range = resolveDateRange("month", "2026-03-01", "2026-04-30");
    expect(range.from).toBe("2026-03-01");
    expect(range.to).toBe("2026-04-30");
  });
});

describe("breakdown rows make the same split as totals", () => {
  it("counts a task run under runs, not conversations, in every row", async () => {
    const dir = makeTmpDir();
    writeCalls(dir, { id: "conv_1", ownerId: "usr_a" }, [llmEvent({ inputTokens: 10 })]);
    writeCalls(dir, { id: "run_1", ownerId: "usr_a", origin: "task" }, [
      llmEvent({ inputTokens: 20 }),
    ]);

    const report = await aggregateUsage(dir, "all", "day");

    // The defect this pins: totals split the two and the rows did not, so one
    // payload disagreed with itself and the UI's conversations column read 2.
    expect(report.totals.conversations).toBe(1);
    expect(report.totals.runs).toBe(1);
    const row = report.breakdown[0];
    expect(row?.conversations).toBe(1);
    expect(row?.runs).toBe(1);
  });

  it("reports unpriced calls per row, not only in totals", async () => {
    const dir = makeTmpDir();
    writeCalls(dir, { id: "run_1", origin: "task" }, [
      llmEvent({ model: "unknown-model-xyz", inputTokens: 100 }),
    ]);

    const report = await aggregateUsage(dir, "all", "day");
    expect(report.totals.unpricedCalls).toBe(1);
    expect(report.breakdown[0]?.unpricedCalls).toBe(1);
  });

  it("groups by origin and by provider", async () => {
    const dir = makeTmpDir();
    writeCalls(dir, { id: "conv_1" }, [llmEvent({ model: "nebius:zai-org/GLM-5.1" })]);
    writeCalls(dir, { id: "run_1", origin: "task" }, [llmEvent({ model: "anthropic:claude-x" })]);

    const byOrigin = await aggregateUsage(dir, "all", "origin");
    expect(byOrigin.breakdown.map((b) => b.key).sort()).toEqual(["chat", "task"]);

    const byProvider = await aggregateUsage(dir, "all", "provider");
    expect(byProvider.breakdown.map((b) => b.key).sort()).toEqual(["anthropic", "nebius"]);
  });
});

// ---------------------------------------------------------------------------
// The id split: a conversation and a task run, each under its own name
// ---------------------------------------------------------------------------

/** Write one record in whichever shape the caller spells out. */
function writeRecord(dir: string, fields: Partial<ModelUsageLedgerEntry>): void {
  const entry: ModelUsageLedgerEntry = {
    ts: "2026-04-10T12:00:00Z",
    source: "main",
    origin: "chat",
    model: "anthropic:claude-sonnet-4-5-20250929",
    usage: { inputTokens: 1000, outputTokens: 500 },
    llmMs: 200,
    userId: "usr_test",
    workspaceId: "ws_0076759dbbe19fcc",
    ...fields,
  };
  const monthDir = usageMonthDir(dir, usageMonthOf(entry.ts));
  mkdirSync(monthDir, { recursive: true });
  appendFileSync(join(monthDir, "test.jsonl"), `${JSON.stringify(entry)}\n`);
}

describe("the ledger's id split", () => {
  it("counts a new-shape chat record as a conversation", async () => {
    const dir = makeTmpDir();
    writeRecord(dir, { conversationId: "conv_new", runId: "turn-1" });

    const report = await aggregateUsage(dir, "all", "day");
    expect(report.totals.conversations).toBe(1);
    expect(report.totals.runs ?? 0).toBe(0);
  });

  it("counts a line with a run and no conversation as a run, not a conversation", async () => {
    const dir = makeTmpDir();
    writeRecord(dir, { origin: "task", runId: "run_new" });

    const report = await aggregateUsage(dir, "all", "day");
    expect(report.totals.runs).toBe(1);
    expect(report.totals.conversations).toBe(0);
  });

  it("leaves calls with no conversation out of the conversation rows, and in the totals", async () => {
    // A task run and a background job have no conversation. They are neither
    // listed as one under their own id nor gathered into a row standing for none.
    const dir = makeTmpDir();
    writeRecord(dir, { origin: "task", runId: "run_x" });
    writeRecord(dir, { origin: "system" });
    writeRecord(dir, { conversationId: "conv_x", runId: "turn-2" });

    const report = await aggregateUsage(dir, "all", "conversation");
    expect((report.breakdowns.conversation ?? []).map((r) => r.key)).toStrictEqual(["conv_x"]);
    expect(report.totals.llmCalls).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// Breakdown row cap
// ---------------------------------------------------------------------------

describe("the breakdown row cap", () => {
  // `conversation` and `turn` are keyed on ids minted per thread and per turn,
  // so their row count grows with everything the tenant has ever done. The
  // whole report is serialized twice before anything trims it, and the
  // unbounded copy is what lands in the conversation record.

  /** N conversations, each one record, costing more the higher its index. */
  function writeGraduatedConversations(dir: string, n: number): void {
    for (let i = 0; i < n; i++) {
      writeRecord(dir, {
        conversationId: `conv_${String(i).padStart(5, "0")}`,
        usage: { inputTokens: 1000 + i, outputTokens: 500 },
      });
    }
  }

  it("caps the rows and says so", async () => {
    const dir = makeTmpDir();
    writeGraduatedConversations(dir, MAX_BREAKDOWN_ROWS + 40);

    const report = await aggregateUsage(dir, "all", "conversation");
    expect(report.breakdowns.conversation).toHaveLength(MAX_BREAKDOWN_ROWS);
    expect(report.truncatedBreakdowns?.conversation).toEqual({
      returned: MAX_BREAKDOWN_ROWS,
      total: MAX_BREAKDOWN_ROWS + 40,
    });
  });

  it("announces the truncation before the rows it is about", async () => {
    // The report is serialized in key order and the engine head-truncates what
    // the model sees, so this field emitted after a capped breakdown lands past
    // the cut — invisible to the one consumer that has to know the rows are
    // partial. Order is load-bearing here, not cosmetic.
    const dir = makeTmpDir();
    writeGraduatedConversations(dir, MAX_BREAKDOWN_ROWS + 40);

    const report = await aggregateUsage(dir, "all", "conversation");
    const keys = Object.keys(report);
    expect(keys.indexOf("truncatedBreakdowns")).toBeGreaterThan(-1);
    expect(keys.indexOf("truncatedBreakdowns")).toBeLessThan(keys.indexOf("breakdowns"));
    expect(keys.indexOf("truncatedBreakdowns")).toBeLessThan(keys.indexOf("breakdown"));
  });

  it("keeps the costliest rows, not an arbitrary slice", async () => {
    // Cost rises with the index, so the cheapest 40 are the ones dropped. A cap
    // that sliced the key-sorted list would keep exactly the wrong end.
    const dir = makeTmpDir();
    writeGraduatedConversations(dir, MAX_BREAKDOWN_ROWS + 40);

    const keys = (await aggregateUsage(dir, "all", "conversation")).breakdowns.conversation!.map(
      (r) => r.key,
    );
    expect(keys).not.toContain("conv_00000");
    expect(keys).toContain(`conv_${String(MAX_BREAKDOWN_ROWS + 39).padStart(5, "0")}`);
  });

  it("returns capped rows in key order, as an uncapped breakdown does", async () => {
    const dir = makeTmpDir();
    writeGraduatedConversations(dir, MAX_BREAKDOWN_ROWS + 40);

    const keys = (await aggregateUsage(dir, "all", "conversation")).breakdowns.conversation!.map(
      (r) => r.key,
    );
    expect(keys).toEqual([...keys].sort((a, b) => a.localeCompare(b)));
  });

  it("loses no spend — totals still count every record", async () => {
    // The property that makes capping safe: `totals` is accumulated from the
    // records, not from the rows, so a narrower view never understates spend.
    const dir = makeTmpDir();
    const n = MAX_BREAKDOWN_ROWS + 40;
    writeGraduatedConversations(dir, n);

    const report = await aggregateUsage(dir, "all", "conversation");
    expect(report.totals.llmCalls).toBe(n);
    expect(report.totals.conversations).toBe(n);
    const shown = report.breakdowns.conversation!.reduce((sum, r) => sum + r.llmCalls, 0);
    expect(shown).toBeLessThan(report.totals.llmCalls);
  });

  it("says nothing when the breakdown is complete", async () => {
    // Absence is the signal, so it must be absent rather than zero-valued.
    const dir = makeTmpDir();
    writeGraduatedConversations(dir, 3);

    const report = await aggregateUsage(dir, "all", "conversation");
    expect(report.truncatedBreakdowns).toBeUndefined();
  });

  it("stops zero-filling `day` once the window is too wide to be a chart", async () => {
    // `from` overrides the period entirely and is an unvalidated string off the
    // wire, so the row count follows the REQUESTED RANGE, not the data: one
    // stored record with a `from` predating the ledger walked one row per
    // calendar day to today. That made `day` — the dimension deliberately
    // exempted from the cap — the only unbounded one left.
    const dir = makeTmpDir();
    writeRecord(dir, { ts: "2026-04-10T12:00:00Z", conversationId: "conv_one" });

    const report = await aggregateUsage(dir, "month", "day", { from: "1970-01-01" });
    // Only the day that has activity; no fill across the intervening decades.
    expect(report.breakdowns.day).toHaveLength(1);
    expect(report.breakdowns.day![0]!.key).toBe("2026-04-10");
  });

  it("still zero-fills a window narrow enough to read", async () => {
    // The other arm: the guard is a width test, so an ordinary range keeps the
    // contiguous series the chart is built on.
    const dir = makeTmpDir();
    writeRecord(dir, { ts: "2026-04-10T12:00:00Z", conversationId: "conv_one" });

    const report = await aggregateUsage(dir, "month", "day", {
      from: "2026-04-01",
      to: "2026-04-30",
    });
    expect(report.breakdowns.day).toHaveLength(30);
  });

  it("does not cap `day`, whose zero-fill needs a contiguous series", async () => {
    // Deliberately ABOVE the row cap: at 40 days this test passed whether or
    // not the exemption existed, which is no test at all. `day` feeds a chart
    // and a cap would punch holes in it, so it is exempt from the ROW cap; what
    // bounds it instead is the zero-fill width guard the two tests above pin.
    // Here every day is a day with activity, so nothing is filled or dropped.
    const dir = makeTmpDir();
    const days = MAX_BREAKDOWN_ROWS + 50;
    const start = new Date("2025-01-01T12:00:00Z");
    for (let i = 0; i < days; i++) {
      const ts = new Date(start.getTime() + i * 86_400_000).toISOString();
      writeRecord(dir, { ts, conversationId: `conv_${String(i).padStart(5, "0")}` });
    }

    const report = await aggregateUsage(dir, "all", "day");
    expect(report.breakdowns.day).toHaveLength(days);
    expect(report.truncatedBreakdowns?.day).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Workspace grouping, filters, and the per-day stack
// ---------------------------------------------------------------------------

describe("workspace grouping and filters", () => {
  /**
   * Four calls across two users, two workspaces, two models, and every origin. Input tokens are distinct powers of ten so any
   * subset's total names exactly which calls it holds.
   */
  function seed(dir: string): void {
    writeRecord(dir, {
      userId: "usr_a",
      workspaceId: "ws_00164434d8dd7ffb",
      conversationId: "conv_1",
      model: "anthropic:claude-sonnet-4-5-20250929",
      usage: { inputTokens: 1, outputTokens: 0 },
      ts: "2026-04-10T12:00:00Z",
    });
    writeRecord(dir, {
      userId: "usr_a",
      workspaceId: "ws_002038aa71ea4b8a",
      origin: "task",
      runId: "run_1",
      model: "anthropic:claude-haiku-4-5-20251001",
      usage: { inputTokens: 10, outputTokens: 0 },
      ts: "2026-04-10T13:00:00Z",
    });
    writeRecord(dir, {
      userId: "usr_b",
      workspaceId: "ws_00164434d8dd7ffb",
      conversationId: "conv_2",
      model: "anthropic:claude-haiku-4-5-20251001",
      usage: { inputTokens: 100, outputTokens: 0 },
      ts: "2026-04-11T12:00:00Z",
    });
    writeRecord(dir, {
      userId: "usr_b",
      workspaceId: "ws_00164434d8dd7ffb",
      origin: "system",
      model: "anthropic:claude-haiku-4-5-20251001",
      usage: { inputTokens: 1000, outputTokens: 0 },
      ts: "2026-04-11T13:00:00Z",
    });
  }

  it("groupBy:workspace buckets by workspaceId", async () => {
    const dir = makeTmpDir();
    seed(dir);
    const report = await aggregateUsage(dir, "all", "workspace");
    const byKey = Object.fromEntries(report.breakdown.map((r) => [r.key, r.tokens.input]));
    expect(byKey).toEqual({ ws_00164434d8dd7ffb: 1101, ws_002038aa71ea4b8a: 10 });
  });

  it("filters by workspace", async () => {
    const dir = makeTmpDir();
    seed(dir);
    const alpha = await aggregateUsage(dir, "all", "day", {
      filters: { workspaceId: "ws_00164434d8dd7ffb" },
    });
    expect(alpha.totals.tokens.input).toBe(1101);
  });

  it("filters by user", async () => {
    const dir = makeTmpDir();
    seed(dir);
    const report = await aggregateUsage(dir, "all", "day", { filters: { userId: "usr_a" } });
    expect(report.totals.tokens.input).toBe(11);
    expect(report.totals.llmCalls).toBe(2);
  });

  it("filters by model, by short name or qualified string", async () => {
    const dir = makeTmpDir();
    seed(dir);
    const short = await aggregateUsage(dir, "all", "day", {
      filters: { model: "claude-haiku-4-5" },
    });
    expect(short.totals.tokens.input).toBe(1110);
    expect(short.models.map((m) => m.model)).toEqual(["claude-haiku-4-5"]);
    const qualified = await aggregateUsage(dir, "all", "day", {
      filters: { model: "anthropic:claude-sonnet-4-5-20250929" },
    });
    expect(qualified.totals.tokens.input).toBe(1);
  });

  it("filters by origin", async () => {
    const dir = makeTmpDir();
    seed(dir);
    const task = await aggregateUsage(dir, "all", "day", { filters: { origin: "task" } });
    expect(task.totals.tokens.input).toBe(10);
    expect(task.totals.runs).toBe(1);
    expect(task.totals.conversations).toBe(0);
  });

  it("ANDs filters with each other and with ownerFilter", async () => {
    const dir = makeTmpDir();
    seed(dir);
    const both = await aggregateUsage(dir, "all", "day", {
      filters: { workspaceId: "ws_00164434d8dd7ffb", model: "claude-haiku-4-5" },
    });
    expect(both.totals.tokens.input).toBe(1100);
    // A userId filter naming someone other than the owner cannot widen the read.
    const crossed = await aggregateUsage(dir, "all", "day", {
      ownerFilter: "usr_a",
      filters: { userId: "usr_b" },
    });
    expect(crossed.totals.llmCalls).toBe(0);
  });

  it("stackBy splits each day row's cost by the dimension, and the split sums to the row", async () => {
    const dir = makeTmpDir();
    seed(dir);
    const report = await aggregateUsage(dir, "all", ["day", "workspace"], {
      from: "2026-04-10",
      to: "2026-04-12",
      stackBy: "workspace",
    });
    const days = report.breakdowns.day ?? [];
    expect(days.map((d) => d.key)).toEqual(["2026-04-10", "2026-04-11", "2026-04-12"]);
    expect(Object.keys(days[0]?.stack ?? {}).sort()).toEqual([
      "ws_00164434d8dd7ffb",
      "ws_002038aa71ea4b8a",
    ]);
    expect(Object.keys(days[1]?.stack ?? {})).toEqual(["ws_00164434d8dd7ffb"]);
    for (const day of days.slice(0, 2)) {
      const sum = Object.values(day.stack ?? {}).reduce((a, b) => a + b, 0);
      expect(sum).toBeCloseTo(day.cost.total, 12);
    }
    // A zero-filled day has no spend to split.
    expect(days[2]?.stack).toBeUndefined();
    // Only `day` rows carry it.
    expect(report.breakdowns.workspace?.[0]?.stack).toBeUndefined();
  });

  it("omits stack when stackBy is not requested", async () => {
    const dir = makeTmpDir();
    seed(dir);
    const report = await aggregateUsage(dir, "all", "day");
    expect(report.breakdown.every((d) => d.stack === undefined)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Tool usage lines (ADR-0084)
// ---------------------------------------------------------------------------

/** Write one tool usage line, with the fields a test cares about. */
function writeToolLine(dir: string, fields: Partial<ToolUsageLedgerEntry> = {}): void {
  const entry: ToolUsageLedgerEntry = {
    kind: "tool",
    ts: "2026-04-10T12:00:00Z",
    origin: "chat",
    userId: "usr_test",
    workspaceId: "ws_0076759dbbe19fcc",
    conversationId: "conv_tool",
    runId: "run_tool",
    server: "search",
    tool: "find",
    meter: "search.request",
    quantity: "1",
    unit: "request",
    status: "final",
    ...fields,
  };
  const monthDir = usageMonthDir(dir, usageMonthOf(entry.ts));
  mkdirSync(monthDir, { recursive: true });
  appendFileSync(join(monthDir, "test.jsonl"), `${JSON.stringify(entry)}\n`);
}

describe("tool usage lines", () => {
  it("leave every model total and breakdown as it was", async () => {
    const plain = makeTmpDir();
    const mixed = makeTmpDir();
    for (const dir of [plain, mixed]) {
      writeRecord(dir, { conversationId: "conv_1", runId: "turn-1" });
      writeRecord(dir, { origin: "task", runId: "run_1" });
    }
    writeToolLine(mixed, { conversationId: "conv_2", runId: "turn-9" });
    writeToolLine(mixed, { origin: "task", conversationId: undefined, runId: "run_9" });
    const groupBys = ["day", "conversation", "model", "user", "origin", "provider", "workspace"];

    const a = await aggregateUsage(plain, "all", groupBys);
    const b = await aggregateUsage(mixed, "all", groupBys);
    expect({ ...b, tools: [], servers: [] }).toEqual(a);
    expect(b.tools).toHaveLength(1);
  });

  it("sums quantities and costs exactly, counting priced and unpriced entries", async () => {
    const dir = makeTmpDir();
    writeToolLine(dir, { quantity: "0.1", cost: { amount: "0.0050", unit: "USD" } });
    writeToolLine(dir, { quantity: "0.2", cost: { amount: "0.0025", unit: "USD" } });
    writeToolLine(dir, { quantity: "3" });
    writeToolLine(dir, { meter: "search.result", unit: "result", quantity: "10" });
    writeToolLine(dir, { server: "fetch", meter: "page.render", unit: "page", quantity: "2" });

    const { tools } = await aggregateUsage(dir, "all", "day");
    expect(tools).toEqual([
      {
        server: "fetch",
        title: "fetch",
        meter: "page.render",
        unit: "page",
        quantity: "2",
        entries: 1,
        unpricedEntries: 1,
      },
      {
        server: "search",
        title: "search",
        meter: "search.request",
        unit: "request",
        quantity: "3.3",
        cost: { amount: "0.0075", unit: "USD" },
        entries: 3,
        unpricedEntries: 1,
      },
      {
        server: "search",
        title: "search",
        meter: "search.result",
        unit: "result",
        quantity: "10",
        entries: 1,
        unpricedEntries: 1,
      },
    ]);
  });

  it("keeps costs in different currencies apart, and unpriced entries in a row of their own", async () => {
    const dir = makeTmpDir();
    writeToolLine(dir, { cost: { amount: "1", unit: "USD" } });
    writeToolLine(dir, { cost: { amount: "2", unit: "EUR" } });
    writeToolLine(dir, {});

    const { tools } = await aggregateUsage(dir, "all", "day");
    expect(tools.map((t) => [t.cost?.unit, t.quantity, t.entries, t.unpricedEntries])).toEqual([
      [undefined, "1", 1, 1],
      ["EUR", "1", 1, 0],
      ["USD", "1", 1, 0],
    ]);
  });

  it("respect the workspace, user, owner, origin and period filters, and a model filter drops them", async () => {
    const dir = makeTmpDir();
    writeToolLine(dir, { quantity: "1" });
    writeToolLine(dir, { quantity: "2", userId: "usr_other" });
    writeToolLine(dir, { quantity: "4", workspaceId: "ws_00aaaaaaaaaaaaaa" });
    writeToolLine(dir, { quantity: "8", origin: "task" });
    writeToolLine(dir, { quantity: "16", ts: "2026-03-10T12:00:00Z" });

    const sum = async (opts: Parameters<typeof aggregateUsage>[3]) =>
      (await aggregateUsage(dir, "month", "day", { from: "2026-04-01", to: "2026-04-30", ...opts }))
        .tools[0]?.quantity;
    expect(await sum({})).toBe("15");
    expect(await sum({ ownerFilter: "usr_test" })).toBe("13");
    expect(await sum({ filters: { userId: "usr_other" } })).toBe("2");
    expect(await sum({ filters: { workspaceId: "ws_00aaaaaaaaaaaaaa" } })).toBe("4");
    expect(await sum({ filters: { origin: "task" } })).toBe("8");
    expect(await sum({ filters: { model: "claude-sonnet-4-5" } })).toBeUndefined();
    expect(await sum({ from: "2026-03-01", to: "2026-03-31" })).toBe("16");
  });

  it("a direct origin filter leaves every model call out and keeps the direct tool lines", async () => {
    const dir = makeTmpDir();
    writeRecord(dir, { origin: "system" });
    writeToolLine(dir, { quantity: "1", origin: "system" });
    writeToolLine(dir, { quantity: "2", origin: "direct", conversationId: undefined });
    const report = await aggregateUsage(dir, "all", "day", { filters: { origin: "direct" } });
    expect(report.totals.llmCalls).toBe(0);
    expect(report.tools.map((t) => t.quantity)).toEqual(["2"]);
  });

  it("are not counted in a run's metering", () => {
    const dir = makeTmpDir();
    writeRecord(dir, { origin: "task", runId: "run_m" });
    writeToolLine(dir, { origin: "task", conversationId: undefined, runId: "run_m" });
    const metered = ledgerUsageByRun(dir, new Set(["run_m"]), {
      from: "2026-04-01",
      to: "2026-04-30",
    });
    expect(metered.get("run_m")?.inputTokens).toBe(1000);
  });

  it("give a run's metering its tool usage, from that run's lines only, summed exactly", () => {
    const plain = makeTmpDir();
    const mixed = makeTmpDir();
    for (const dir of [plain, mixed]) {
      writeRecord(dir, { origin: "task", runId: "run_t", ts: "2026-04-10T12:00:00Z" });
      writeRecord(dir, { origin: "task", runId: "run_t", ts: "2026-04-10T12:05:00Z" });
    }
    const runLine = { origin: "task" as const, conversationId: undefined, runId: "run_t" };
    const usd = (amount: string) => ({ amount, unit: "USD" });
    writeToolLine(mixed, { ...runLine, server: "acme-search", quantity: "0.1", cost: usd("0.1") });
    writeToolLine(mixed, { ...runLine, server: "acme-search", quantity: "0.2", cost: usd("0.2") });
    writeToolLine(mixed, { ...runLine, server: "acme-search", quantity: "2" });
    writeToolLine(mixed, { ...runLine, server: "acme-search", quantity: "1", cost: usd("0.5") });
    // Another run, a chat turn of the same run id, and another workspace: none of them count.
    writeToolLine(mixed, { ...runLine, runId: "run_other", server: "acme-search", quantity: "9" });
    writeToolLine(mixed, { origin: "task", runId: "run_t", server: "acme-search", quantity: "7" });
    writeToolLine(mixed, {
      ...runLine,
      server: "acme-search",
      quantity: "5",
      workspaceId: "ws_00aaaaaaaaaaaaaa",
    });
    const range = { from: "2026-04-01", to: "2026-04-30" };
    const ws = "ws_0076759dbbe19fcc";

    const before = ledgerUsageByRun(plain, new Set(["run_t"]), range, ws).get("run_t");
    const after = ledgerUsageByRun(mixed, new Set(["run_t"]), range, ws).get("run_t");
    if (!before || !after) throw new Error("the run was not metered");
    expect(before.toolUsage).toEqual([]);
    expect({ ...after, toolUsage: [] }).toEqual(before);
    expect(after.toolUsage).toEqual([
      {
        server: "acme-search",
        meter: "search.request",
        unit: "request",
        quantity: "1.3",
        cost: { amount: "0.8", unit: "USD" },
        entries: 3,
        unpricedEntries: 0,
      },
      {
        server: "acme-search",
        meter: "search.request",
        unit: "request",
        quantity: "2",
        entries: 1,
        unpricedEntries: 1,
      },
    ]);
  });

  it("meter a run that wrote only tool lines, with no tokens and no cost", () => {
    const dir = makeTmpDir();
    writeToolLine(dir, { origin: "task", conversationId: undefined, runId: "run_only" });
    const metered = ledgerUsageByRun(dir, new Set(["run_only"]), {
      from: "2026-04-01",
      to: "2026-04-30",
    }).get("run_only");
    expect(metered).toMatchObject({ inputTokens: 0, outputTokens: 0, costUsd: 0 });
    expect(metered?.firstAt).toBe("2026-04-10T12:00:00Z");
    expect(metered?.toolUsage.map((row) => row.quantity)).toEqual(["1"]);
  });
});

describe("tool usage grouped by toolGroupBy", () => {
  /** Lines across two servers, users, workspaces, clients and origins. */
  function seed(dir: string): void {
    writeToolLine(dir, { quantity: "1", clientName: "editor", origin: "direct" });
    writeToolLine(dir, { quantity: "2", userId: "usr_b", cost: { amount: "0.01", unit: "USD" } });
    writeToolLine(dir, {
      quantity: "4",
      workspaceId: "ws_00aaaaaaaaaaaaaa",
      origin: "task",
      cost: { amount: "0.02", unit: "USD" },
    });
    writeToolLine(dir, {
      server: "acme-search",
      meter: "page.render",
      unit: "page",
      quantity: "8",
      clientName: "editor",
      origin: "direct",
    });
  }

  const rowsOf = async (dir: string, toolGroupBy: UsageToolGroupBy) =>
    (await aggregateUsage(dir, "all", "day", { toolGroupBy })).tools.map((t) => [
      t.key,
      t.server,
      t.meter,
      t.quantity,
      t.cost?.amount,
      t.entries,
      t.unpricedEntries,
    ]);

  it("by server", async () => {
    const dir = makeTmpDir();
    seed(dir);
    expect(await rowsOf(dir, "server")).toEqual([
      ["acme-search", "acme-search", "page.render", "8", undefined, 1, 1],
      ["search", "search", "search.request", "7", "0.03", 3, 1],
    ]);
  });

  it("by meter", async () => {
    const dir = makeTmpDir();
    seed(dir);
    expect(await rowsOf(dir, "meter")).toEqual([
      ["page.render", "acme-search", "page.render", "8", undefined, 1, 1],
      ["search.request", "search", "search.request", "7", "0.03", 3, 1],
    ]);
  });

  it("by workspace", async () => {
    const dir = makeTmpDir();
    seed(dir);
    expect(await rowsOf(dir, "workspace")).toEqual([
      ["ws_0076759dbbe19fcc", "acme-search", "page.render", "8", undefined, 1, 1],
      ["ws_0076759dbbe19fcc", "search", "search.request", "3", "0.01", 2, 1],
      ["ws_00aaaaaaaaaaaaaa", "search", "search.request", "4", "0.02", 1, 0],
    ]);
  });

  it("by user", async () => {
    const dir = makeTmpDir();
    seed(dir);
    expect(await rowsOf(dir, "user")).toEqual([
      ["usr_b", "search", "search.request", "2", "0.01", 1, 0],
      ["usr_test", "acme-search", "page.render", "8", undefined, 1, 1],
      ["usr_test", "search", "search.request", "5", "0.02", 2, 1],
    ]);
  });

  it("by client, with calls that named none under a null client, last", async () => {
    const dir = makeTmpDir();
    seed(dir);
    expect(await rowsOf(dir, "client")).toEqual([
      ["editor", "acme-search", "page.render", "8", undefined, 1, 1],
      ["editor", "search", "search.request", "1", undefined, 1, 1],
      [null, "search", "search.request", "6", "0.03", 2, 0],
    ]);
  });

  it("by origin", async () => {
    const dir = makeTmpDir();
    seed(dir);
    expect(await rowsOf(dir, "origin")).toEqual([
      ["chat", "search", "search.request", "2", "0.01", 1, 0],
      ["direct", "acme-search", "page.render", "8", undefined, 1, 1],
      ["direct", "search", "search.request", "1", undefined, 1, 1],
      ["task", "search", "search.request", "4", "0.02", 1, 0],
    ]);
  });

  it("applies the filters before grouping", async () => {
    const dir = makeTmpDir();
    seed(dir);
    const report = await aggregateUsage(dir, "all", "day", {
      toolGroupBy: "client",
      filters: { origin: "direct" },
    });
    expect(report.tools.map((t) => [t.key, t.server, t.quantity])).toEqual([
      ["editor", "acme-search", "8"],
      ["editor", "search", "1"],
    ]);
    const user = await aggregateUsage(dir, "all", "day", {
      toolGroupBy: "server",
      filters: { userId: "usr_b" },
    });
    expect(user.tools.map((t) => [t.key, t.quantity])).toEqual([["search", "2"]]);
    expect(user.servers).toEqual([{ server: "search", title: "search", entries: 1 }]);
  });

  it("leaves the rows exactly as they were without toolGroupBy", async () => {
    const dir = makeTmpDir();
    seed(dir);
    const { tools } = await aggregateUsage(dir, "all", "day");
    expect(tools).toEqual([
      {
        server: "acme-search",
        title: "acme-search",
        meter: "page.render",
        unit: "page",
        quantity: "8",
        entries: 1,
        unpricedEntries: 1,
      },
      {
        server: "search",
        title: "search",
        meter: "search.request",
        unit: "request",
        quantity: "7",
        cost: { amount: "0.03", unit: "USD" },
        entries: 3,
        unpricedEntries: 1,
      },
    ]);
    for (const row of tools) expect(row).not.toHaveProperty("key");
  });

  it("lists each server that reported, with its entry count", async () => {
    const dir = makeTmpDir();
    seed(dir);
    writeRecord(dir, {});
    const { servers } = await aggregateUsage(dir, "all", "day");
    expect(servers).toEqual([
      { server: "acme-search", title: "acme-search", entries: 1 },
      { server: "search", title: "search", entries: 3 },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Connector call lines (ADR-0084)
// ---------------------------------------------------------------------------

/** Write one connector call line, with the fields a test cares about. */
function writeCallLine(dir: string, fields: Partial<CallLedgerEntry> = {}): void {
  const entry: CallLedgerEntry = {
    kind: "call",
    ts: "2026-04-10T12:00:00Z",
    origin: "chat",
    userId: "usr_test",
    workspaceId: "ws_0076759dbbe19fcc",
    conversationId: "conv_call",
    runId: "run_call",
    server: "acme-mail",
    tool: "send",
    ok: true,
    ms: 40,
    reported: false,
    ...fields,
  };
  const monthDir = usageMonthDir(dir, usageMonthOf(entry.ts));
  mkdirSync(monthDir, { recursive: true });
  appendFileSync(join(monthDir, "test.jsonl"), `${JSON.stringify(entry)}\n`);
}

describe("connector call lines", () => {
  it("leave every model total, breakdown and tool row as it was", async () => {
    const plain = makeTmpDir();
    const mixed = makeTmpDir();
    for (const dir of [plain, mixed]) {
      writeRecord(dir, { conversationId: "conv_1", runId: "turn-1" });
      writeRecord(dir, { origin: "task", runId: "run_1" });
      writeToolLine(dir, {});
    }
    writeCallLine(mixed, { conversationId: "conv_2", runId: "turn-9" });
    writeCallLine(mixed, { origin: "task", conversationId: undefined, runId: "run_9" });
    const groupBys = ["day", "conversation", "model", "user", "origin", "provider", "workspace"];

    const a = await aggregateUsage(plain, "all", groupBys);
    const b = await aggregateUsage(mixed, "all", groupBys);
    expect({ ...b, calls: [] }).toEqual(a);
    expect(b.calls).toEqual([
      { server: "acme-mail", title: "acme-mail", calls: 2, failed: 0, reported: 0 },
    ]);
  });

  it("are not counted in a run's metering", () => {
    const dir = makeTmpDir();
    writeRecord(dir, { origin: "task", runId: "run_c" });
    writeCallLine(dir, { origin: "task", conversationId: undefined, runId: "run_c" });
    const metered = ledgerUsageByRun(dir, new Set(["run_c"]), {
      from: "2026-04-01",
      to: "2026-04-30",
    });
    expect(metered.get("run_c")?.inputTokens).toBe(1000);
  });

  it("count calls, failures and reports per server", async () => {
    const dir = makeTmpDir();
    writeCallLine(dir, {});
    writeCallLine(dir, { ok: false });
    writeCallLine(dir, { server: "acme-crm", reported: true });
    writeCallLine(dir, { server: "acme-crm", reported: true, ok: false });
    writeCallLine(dir, { server: "acme-crm" });

    const { calls, tools } = await aggregateUsage(dir, "all", "day");
    expect(calls).toEqual([
      { server: "acme-crm", title: "acme-crm", calls: 3, failed: 1, reported: 2 },
      { server: "acme-mail", title: "acme-mail", calls: 2, failed: 1, reported: 0 },
    ]);
    expect(tools).toEqual([]);
  });

  it("group by toolGroupBy, with a null key where the dimension does not describe a call", async () => {
    const dir = makeTmpDir();
    writeCallLine(dir, { clientName: "editor", origin: "direct", conversationId: undefined });
    writeCallLine(dir, { userId: "usr_b" });
    writeCallLine(dir, { server: "acme-crm", workspaceId: "ws_00aaaaaaaaaaaaaa", origin: "task" });
    const rows = async (toolGroupBy: UsageToolGroupBy) =>
      (await aggregateUsage(dir, "all", "day", { toolGroupBy })).calls.map((c) => [
        c.key,
        c.server,
        c.calls,
      ]);
    expect(await rows("server")).toEqual([
      ["acme-crm", "acme-crm", 1],
      ["acme-mail", "acme-mail", 2],
    ]);
    expect(await rows("meter")).toEqual([
      [null, "acme-crm", 1],
      [null, "acme-mail", 2],
    ]);
    expect(await rows("workspace")).toEqual([
      ["ws_0076759dbbe19fcc", "acme-mail", 2],
      ["ws_00aaaaaaaaaaaaaa", "acme-crm", 1],
    ]);
    expect(await rows("user")).toEqual([
      ["usr_b", "acme-mail", 1],
      ["usr_test", "acme-crm", 1],
      ["usr_test", "acme-mail", 1],
    ]);
    expect(await rows("client")).toEqual([
      ["editor", "acme-mail", 1],
      [null, "acme-crm", 1],
      [null, "acme-mail", 1],
    ]);
    expect(await rows("origin")).toEqual([
      ["chat", "acme-mail", 1],
      ["direct", "acme-mail", 1],
      ["task", "acme-crm", 1],
    ]);
  });

  it("respect the workspace, user, owner, origin and period filters, and a model filter drops them", async () => {
    const dir = makeTmpDir();
    writeCallLine(dir, {});
    writeCallLine(dir, { userId: "usr_other" });
    writeCallLine(dir, { workspaceId: "ws_00aaaaaaaaaaaaaa" });
    writeCallLine(dir, { origin: "direct" });
    writeCallLine(dir, { ts: "2026-03-10T12:00:00Z" });

    const count = async (opts: Parameters<typeof aggregateUsage>[3]) =>
      (await aggregateUsage(dir, "month", "day", { from: "2026-04-01", to: "2026-04-30", ...opts }))
        .calls[0]?.calls;
    expect(await count({})).toBe(4);
    expect(await count({ ownerFilter: "usr_test" })).toBe(3);
    expect(await count({ filters: { userId: "usr_other" } })).toBe(1);
    expect(await count({ filters: { workspaceId: "ws_00aaaaaaaaaaaaaa" } })).toBe(1);
    expect(await count({ filters: { origin: "direct" } })).toBe(1);
    expect(await count({ filters: { model: "claude-sonnet-4-5" } })).toBeUndefined();
    expect(await count({ from: "2026-03-01", to: "2026-03-31" })).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Run labels (ADR-0084): filtered and grouped on read
// ---------------------------------------------------------------------------

describe("run labels", () => {
  /**
   * Two labelled runs and one unlabelled chat, each with a model line, a tool
   * line and a call line.
   */
  function writeLabelled(dir: string): void {
    const TASK = { origin: "task" as const, conversationId: undefined };
    const spring = { campaign: "spring", lead: "acme" };
    const autumn = { campaign: "autumn" };
    writeRecord(dir, { origin: "task", runId: "run_s", labels: spring });
    writeRecord(dir, { origin: "task", runId: "run_a", labels: autumn });
    writeRecord(dir, { conversationId: "conv_1", runId: "turn-1" });
    writeToolLine(dir, { ...TASK, runId: "run_s", labels: spring, quantity: "2" });
    writeToolLine(dir, { ...TASK, runId: "run_a", labels: autumn, quantity: "3" });
    writeToolLine(dir, { quantity: "5" });
    writeCallLine(dir, { ...TASK, runId: "run_s", labels: spring });
    writeCallLine(dir, { ...TASK, runId: "run_a", labels: autumn });
    writeCallLine(dir, {});
  }

  it("the filter narrows the totals, breakdowns, tools and calls to lines carrying every label", async () => {
    const dir = makeTmpDir();
    writeLabelled(dir);
    const report = await aggregateUsage(dir, "all", ["origin", "model"], {
      toolGroupBy: "server",
      filters: { labels: { campaign: "spring" } },
    });
    expect(report.totals.llmCalls).toBe(1);
    expect(report.totals.runs).toBe(1);
    expect(report.breakdowns.origin?.map((r) => [r.key, r.llmCalls])).toEqual([["task", 1]]);
    expect(report.breakdowns.model?.map((r) => r.llmCalls)).toEqual([1]);
    expect(report.tools.map((r) => r.quantity)).toEqual(["2"]);
    expect(report.calls.map((r) => r.calls)).toEqual([1]);

    const both = await aggregateUsage(dir, "all", "day", {
      filters: { labels: { campaign: "spring", lead: "acme" } },
    });
    expect(both.totals.llmCalls).toBe(1);
    const mismatched = await aggregateUsage(dir, "all", "day", {
      filters: { labels: { campaign: "spring", lead: "other" } },
    });
    expect(mismatched.totals.llmCalls).toBe(0);
    expect(mismatched.tools).toEqual([]);
    expect(mismatched.calls).toEqual([]);
  });

  it("groups model breakdowns by a label key, unlabelled lines in the row keyed empty", async () => {
    const dir = makeTmpDir();
    writeLabelled(dir);
    const report = await aggregateUsage(dir, "all", ["label", "day"], {
      labelKey: "campaign",
      stackBy: "label",
    });
    expect(report.breakdowns.label?.map((r) => [r.key, r.llmCalls])).toEqual([
      ["", 1],
      ["autumn", 1],
      ["spring", 1],
    ]);
    const day = report.breakdowns.day?.find((r) => r.llmCalls > 0);
    expect(Object.keys(day?.stack ?? {}).sort()).toEqual(["", "autumn", "spring"]);

    const byLead = await aggregateUsage(dir, "all", "label", { labelKey: "lead" });
    expect(byLead.breakdown.map((r) => [r.key, r.llmCalls])).toEqual([
      ["", 2],
      ["acme", 1],
    ]);
  });

  it("groups tools and calls by a label key, lines without it under null", async () => {
    const dir = makeTmpDir();
    writeLabelled(dir);
    const report = await aggregateUsage(dir, "all", "day", {
      toolGroupBy: "label",
      toolLabelKey: "campaign",
    });
    expect(report.tools.map((r) => [r.key, r.quantity])).toEqual([
      ["autumn", "3"],
      ["spring", "2"],
      [null, "5"],
    ]);
    expect(report.calls.map((r) => [r.key, r.calls])).toEqual([
      ["autumn", 1],
      ["spring", 1],
      [null, 1],
    ]);
  });

  it("reads a key named like an Object.prototype member only from the line's own labels", async () => {
    const dir = makeTmpDir();
    const TASK = { origin: "task" as const, conversationId: undefined };
    const named = { constructor: "campaign-a" };
    const other = { campaign: "spring" };
    writeRecord(dir, { origin: "task", runId: "run_c", labels: named });
    writeRecord(dir, { origin: "task", runId: "run_s", labels: other });
    writeToolLine(dir, { ...TASK, runId: "run_c", labels: named, quantity: "2" });
    writeToolLine(dir, { ...TASK, runId: "run_s", labels: other, quantity: "3" });
    writeCallLine(dir, { ...TASK, runId: "run_c", labels: named });
    writeCallLine(dir, { ...TASK, runId: "run_s", labels: other });

    const report = await aggregateUsage(dir, "all", "label", {
      labelKey: "constructor",
      toolGroupBy: "label",
      toolLabelKey: "toString",
    });
    expect(report.breakdown.map((r) => [r.key, r.llmCalls])).toEqual([
      ["", 1],
      ["campaign-a", 1],
    ]);
    expect(report.tools.map((r) => [r.key, r.quantity])).toEqual([[null, "5"]]);
    expect(report.calls.map((r) => [r.key, r.calls])).toEqual([[null, 2]]);

    const byConstructor = await aggregateUsage(dir, "all", "day", {
      toolGroupBy: "label",
      toolLabelKey: "constructor",
      filters: { labels: { constructor: "campaign-a" } },
    });
    expect(byConstructor.totals.llmCalls).toBe(1);
    expect(byConstructor.tools.map((r) => [r.key, r.quantity])).toEqual([["campaign-a", "2"]]);
    expect(byConstructor.calls.map((r) => [r.key, r.calls])).toEqual([["campaign-a", 1]]);
  });

  it("refuses a label dimension without its key", async () => {
    const dir = makeTmpDir();
    await expect(aggregateUsage(dir, "all", "label")).rejects.toThrow("labelKey");
    await expect(aggregateUsage(dir, "all", "day", { stackBy: "label" })).rejects.toThrow(
      "labelKey",
    );
    await expect(aggregateUsage(dir, "all", "day", { toolGroupBy: "label" })).rejects.toThrow(
      "toolLabelKey",
    );
  });

  it("lists the distinct label keys, sorted, after the filters", async () => {
    const dir = makeTmpDir();
    writeLabelled(dir);
    expect((await aggregateUsage(dir, "all", "day")).labelKeys).toEqual(["campaign", "lead"]);
    const autumn = await aggregateUsage(dir, "all", "day", {
      filters: { labels: { campaign: "autumn" } },
    });
    expect(autumn.labelKeys).toEqual(["campaign"]);
    const chatOnly = await aggregateUsage(dir, "all", "day", { filters: { origin: "chat" } });
    expect(chatOnly.labelKeys).toEqual([]);
  });

  it("leaves the report as it was when labels are not asked for", async () => {
    const plain = makeTmpDir();
    const labelled = makeTmpDir();
    writeRecord(plain, { origin: "task", runId: "run_1" });
    writeToolLine(plain, {});
    writeCallLine(plain, {});
    writeRecord(labelled, { origin: "task", runId: "run_1", labels: { campaign: "spring" } });
    writeToolLine(labelled, { labels: { campaign: "spring" } });
    writeCallLine(labelled, { labels: { campaign: "spring" } });
    const options = { toolGroupBy: "server" as const };
    const a = await aggregateUsage(plain, "all", ["day", "model", "origin"], options);
    const b = await aggregateUsage(labelled, "all", ["day", "model", "origin"], options);
    expect({ ...b, labelKeys: [] }).toEqual(a);
    expect(b.labelKeys).toEqual(["campaign"]);
  });
});

// ---------------------------------------------------------------------------
// Connector identity: rows group by the catalog id a line carries
// ---------------------------------------------------------------------------

describe("connector identity", () => {
  const WS_A = "ws_00aaaaaaaaaaaaaa";
  const WS_B = "ws_00bbbbbbbbbbbbbb";

  /** One catalog connector installed twice, a person's own copy, and a custom one. */
  function seedInstalls(dir: string): void {
    for (const write of [writeCallLine, writeToolLine]) {
      write(dir, { server: "acme-search", connector: "com.acme/search", workspaceId: WS_A });
      write(dir, { server: "search-2", connector: "com.acme/search", workspaceId: WS_B });
      write(dir, { server: "my_search", connector: "com.acme/search", userId: "usr_b" });
      write(dir, { server: "acme-search", workspaceId: WS_B });
    }
  }

  const titles = async (wanted: ReadonlyMap<string, readonly unknown[]>) =>
    new Map(
      [...wanted.keys()].filter((id) => id === "com.acme/search").map((id) => [id, "Search"]),
    );

  it("merges a catalog connector's installs into one row with its catalog title", async () => {
    const dir = makeTmpDir();
    seedInstalls(dir);
    const report = await aggregateUsage(dir, "all", "day", { connectorTitles: titles });
    expect(report.calls).toEqual([
      { server: "acme-search", title: "acme-search", calls: 1, failed: 0, reported: 0 },
      {
        server: "acme-search",
        connector: "com.acme/search",
        title: "Search",
        calls: 3,
        failed: 0,
        reported: 0,
      },
    ]);
    expect(report.tools.map((t) => [t.title, t.server, t.connector, t.quantity])).toEqual([
      ["acme-search", "acme-search", undefined, "1"],
      ["Search", "acme-search", "com.acme/search", "3"],
    ]);
    expect(report.servers).toEqual([
      { server: "acme-search", title: "acme-search", entries: 1 },
      { server: "acme-search", connector: "com.acme/search", title: "Search", entries: 3 },
    ]);
  });

  it("asks for each catalog id's title with the owners whose lines named it", async () => {
    const dir = makeTmpDir();
    seedInstalls(dir);
    let asked: ReadonlyMap<string, readonly unknown[]> | undefined;
    await aggregateUsage(dir, "all", "day", {
      connectorTitles: async (wanted) => {
        asked = wanted;
        return new Map();
      },
    });
    expect([...(asked?.keys() ?? [])]).toEqual(["com.acme/search"]);
    expect(asked?.get("com.acme/search")).toEqual([
      { workspaceId: WS_A },
      { workspaceId: WS_B },
      { userId: "usr_b" },
    ]);
  });

  it("titles a catalog id no catalog resolves by its source name", async () => {
    const dir = makeTmpDir();
    seedInstalls(dir);
    const { calls } = await aggregateUsage(dir, "all", "day", {
      connectorTitles: async () => new Map(),
    });
    expect(calls.map((c) => [c.title, c.connector, c.calls])).toEqual([
      ["acme-search", undefined, 1],
      ["acme-search", "com.acme/search", 3],
    ]);
  });

  it("groups lines that carry no catalog id by their source name", async () => {
    const dir = makeTmpDir();
    writeCallLine(dir, { server: "acme-mail" });
    writeCallLine(dir, { server: "acme-mail", workspaceId: WS_B });
    writeCallLine(dir, { server: "acme-crm" });
    const { calls } = await aggregateUsage(dir, "all", "day", { connectorTitles: titles });
    expect(calls.map((c) => [c.title, c.server, c.calls])).toEqual([
      ["acme-crm", "acme-crm", 1],
      ["acme-mail", "acme-mail", 2],
    ]);
    for (const row of calls) expect(row).not.toHaveProperty("connector");
  });

  it("groups toolGroupBy server by the catalog id, or the source name of a custom connector", async () => {
    const dir = makeTmpDir();
    seedInstalls(dir);
    const report = await aggregateUsage(dir, "all", "day", {
      toolGroupBy: "server",
      connectorTitles: titles,
    });
    expect(report.calls.map((c) => [c.key, c.title, c.calls])).toEqual([
      ["acme-search", "acme-search", 1],
      ["com.acme/search", "Search", 3],
    ]);
    expect(report.tools.map((t) => [t.key, t.title, t.quantity])).toEqual([
      ["acme-search", "acme-search", "1"],
      ["com.acme/search", "Search", "3"],
    ]);
  });
});
