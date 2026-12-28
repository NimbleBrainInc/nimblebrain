import { describe, expect, it } from "bun:test";
import { effectiveRunLimits, resolveRunsConfig } from "../../../src/config/runs.ts";

describe("resolveRunsConfig", () => {
  it("fills every key with its default when the block is absent, leaving no input ceiling", () => {
    const resolved = resolveRunsConfig();
    expect(resolved).toEqual({
      maxConcurrentRuns: 2,
      maxQueuedRuns: 50,
      maxRunIterations: 50,
      maxRunInputTokens: undefined,
      maxRunDurationMs: 600_000,
      retentionDays: 180,
    });
    expect(resolved.maxRunInputTokens).toBeUndefined();
  });

  it("accepts an input ceiling far above the range work may name, up to its own maximum", () => {
    expect(resolveRunsConfig({ maxRunInputTokens: 20_000_000 }).maxRunInputTokens).toBe(20_000_000);
    expect(resolveRunsConfig({ maxRunInputTokens: 5e9 }).maxRunInputTokens).toBe(100_000_000);
    expect(resolveRunsConfig({ maxRunInputTokens: 10 }).maxRunInputTokens).toBe(1_000);
  });

  it("keeps values inside their range and clamps the rest", () => {
    const resolved = resolveRunsConfig({
      maxConcurrentRuns: 0,
      maxQueuedRuns: 5000,
      maxRunIterations: 80,
      maxRunInputTokens: 200_000,
      maxRunDurationMs: 1,
    });
    expect(resolved).toEqual({
      maxConcurrentRuns: 1,
      maxQueuedRuns: 1000,
      maxRunIterations: 50,
      maxRunInputTokens: 200_000,
      maxRunDurationMs: 10_000,
      retentionDays: 180,
    });
  });

  it("falls back to the default for a value that is not a number", () => {
    const resolved = resolveRunsConfig({
      // biome-ignore lint/plugin/double-cast: a string from hand-edited config JSON, claimed as the number the field declares
      maxConcurrentRuns: "4" as unknown as number,
      maxQueuedRuns: Number.NaN,
    });
    expect(resolved.maxConcurrentRuns).toBe(2);
    expect(resolved.maxQueuedRuns).toBe(50);
  });

  it("keeps retentionDays across its range", () => {
    for (const retentionDays of [1, 90, 36_500]) {
      expect(resolveRunsConfig({ retentionDays }).retentionDays).toBe(retentionDays);
    }
  });

  it("never clamps retentionDays: an invalid or out-of-range value is the default, never one day", () => {
    const invalid: unknown[] = [
      0,
      -1,
      0.5,
      1.5,
      36_501,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "90",
    ];
    for (const raw of invalid) {
      // biome-ignore lint/plugin/double-cast: a value from hand-edited config JSON, claimed as the number the field declares
      expect(resolveRunsConfig({ retentionDays: raw as unknown as number }).retentionDays).toBe(
        180,
      );
    }
  });

  it("allows a zero-length queue", () => {
    expect(resolveRunsConfig({ maxQueuedRuns: 0 }).maxQueuedRuns).toBe(0);
  });

  it("accepts a duration ceiling up to 30 minutes and clamps one above it", () => {
    expect(resolveRunsConfig({ maxRunDurationMs: 1_800_000 }).maxRunDurationMs).toBe(1_800_000);
    expect(resolveRunsConfig({ maxRunDurationMs: 3_600_000 }).maxRunDurationMs).toBe(1_800_000);
  });
});

describe("effectiveRunLimits", () => {
  const ceilings = resolveRunsConfig({
    maxRunIterations: 10,
    maxRunInputTokens: 50_000,
    maxRunDurationMs: 60_000,
  });

  it("lowers a cap above its ceiling", () => {
    expect(
      effectiveRunLimits(
        { maxIterations: 40, maxInputTokens: 900_000, maxRunDurationMs: 300_000 },
        ceilings,
      ),
    ).toEqual({ maxIterations: 10, maxInputTokens: 50_000, maxRunDurationMs: 60_000 });
  });

  it("runs a 30-minute task as written only when the operator raised the ceiling", () => {
    const work = { maxRunDurationMs: 1_800_000 };
    expect(effectiveRunLimits(work, resolveRunsConfig()).maxRunDurationMs).toBe(600_000);
    expect(
      effectiveRunLimits(work, resolveRunsConfig({ maxRunDurationMs: 1_800_000 })).maxRunDurationMs,
    ).toBe(1_800_000);
  });

  it("uses the runtime default for unset iterations and duration, and no input cap", () => {
    const limits = effectiveRunLimits({}, resolveRunsConfig(), 25);
    expect(limits).toEqual({ maxIterations: 25, maxRunDurationMs: 120_000 });
    expect("maxInputTokens" in limits).toBe(false);
  });

  it("keeps the work's own input cap as written when no ceiling is configured", () => {
    expect(effectiveRunLimits({ maxInputTokens: 900_000 }).maxInputTokens).toBe(900_000);
  });

  it("holds an unset input cap to a configured ceiling", () => {
    expect(effectiveRunLimits({}, ceilings).maxInputTokens).toBe(50_000);
  });
});
