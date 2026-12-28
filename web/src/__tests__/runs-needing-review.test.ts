import { describe, expect, test } from "bun:test";
import {
  countRunsNeedingReview,
  needsReview,
  REVIEW_LIMIT,
  type RunsPage,
} from "../hooks/useRunsNeedingReview";

describe("needsReview", () => {
  test("reads execution and verdict, never a label", () => {
    expect(needsReview({ execution: "incomplete" })).toBe(true);
    expect(needsReview({ execution: "completed", unrecoveredToolFailures: ["gmail__send"] })).toBe(
      true,
    );
    expect(needsReview({ execution: "completed" })).toBe(false);
    expect(needsReview({ execution: "incomplete", assessment: { verdict: "fail" } })).toBe(false);
    expect(needsReview({ execution: "failed", unrecoveredToolFailures: ["x"] })).toBe(false);
  });
});

describe("countRunsNeedingReview", () => {
  test("follows nextCursor: a match on a later page is counted", async () => {
    const pages: Record<string, Awaited<ReturnType<RunsPage>>> = {
      "completed:": { runs: [{ execution: "completed" }], nextCursor: "p2" },
      "completed:p2": {
        runs: [{ execution: "completed", unrecoveredToolFailures: ["x"] }],
        nextCursor: null,
      },
      "incomplete:": { runs: [], nextCursor: null },
    };
    const page: RunsPage = async (execution, cursor) =>
      pages[`${execution}:${cursor ?? ""}`] ?? { runs: [], nextCursor: null };
    expect(await countRunsNeedingReview(page)).toBe(1);
  });

  test("stops at the cap", async () => {
    let calls = 0;
    const page: RunsPage = async () => {
      calls++;
      return {
        runs: Array.from({ length: 30 }, () => ({ execution: "incomplete" })),
        nextCursor: "more",
      };
    };
    expect(await countRunsNeedingReview(page)).toBe(REVIEW_LIMIT);
    expect(calls).toBe(2);
  });
});
