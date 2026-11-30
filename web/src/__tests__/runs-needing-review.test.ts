import { describe, expect, test } from "bun:test";
import { needsReview } from "../hooks/useRunsNeedingReview";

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
