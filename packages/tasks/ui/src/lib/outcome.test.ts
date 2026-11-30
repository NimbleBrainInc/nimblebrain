/** The one reading of a run: its label derived from execution, verdict and tool failures. */
import { describe, expect, test } from "bun:test";
import { isFailure, labelOf, outcomeOf, runLabel } from "./outcome.ts";

describe("runLabel", () => {
  test.each([
    ["queued", "Queued"],
    ["running", "Running"],
    ["skipped", "Skipped"],
    ["cancelled", "Cancelled"],
    ["failed", "Failed"],
    ["incomplete", "Needs review"],
    ["completed", "Succeeded"],
  ])("%s reads %s", (execution, label) => {
    expect(runLabel({ execution })).toBe(label);
  });
  test("a failed verdict reads Poor result, from a run's assessment or a row's verdict", () => {
    expect(runLabel({ execution: "completed", assessment: { verdict: "fail" } })).toBe(
      "Poor result",
    );
    expect(runLabel({ execution: "incomplete", verdict: "fail" })).toBe("Poor result");
    expect(
      runLabel({ execution: "completed", verdict: "fail", unrecoveredToolFailures: ["a__x"] }),
    ).toBe("Poor result");
    // A verdict never relabels a run that left no deliverable.
    expect(runLabel({ execution: "failed", verdict: "fail" })).toBe("Failed");
  });
  test("a completed run with an unrecovered tool failure, or degraded, needs review", () => {
    expect(runLabel({ execution: "completed", unrecoveredToolFailures: ["a__x"] })).toBe(
      "Needs review",
    );
    expect(runLabel({ execution: "completed", unrecoveredToolFailures: [] })).toBe("Succeeded");
    expect(runLabel({ execution: "completed", degraded: true })).toBe("Needs review");
    expect(runLabel({ execution: "completed", verdict: "pass" })).toBe("Succeeded");
  });
  test("an unknown execution reads as itself: ended, neither success nor failure", () => {
    expect(runLabel({ execution: "paused_for_review", verdict: "fail" })).toBe("paused_for_review");
    expect(outcomeOf(runLabel({ execution: "paused_for_review" }))).toEqual({
      word: "paused_for_review",
      tone: "muted",
    });
    expect(isFailure({ execution: "paused_for_review" })).toBe(false);
    expect(isFailure({ execution: "failed" })).toBe(true);
  });
  test("a record with no execution yet has no label", () => {
    expect(labelOf(undefined)).toBeUndefined();
    expect(labelOf({})).toBeUndefined();
    expect(labelOf({ execution: "completed", degraded: true })).toBe("Needs review");
  });
});
