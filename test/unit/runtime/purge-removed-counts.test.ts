import { describe, expect, test } from "bun:test";
import { removedCounts } from "../../../src/runtime/runtime.ts";

describe("a workspace purge's removed counts", () => {
  test("reads each kind's count from { removed: { <kind>: integer } }", () => {
    expect(removedCounts({ removed: { tasks: 3, runs: 0, batches: 1 } })).toEqual({
      tasks: 3,
      runs: 0,
      batches: 1,
    });
    expect(removedCounts({ removed: {} })).toEqual({});
  });

  test("refuses an answer with no counts, or a count that is not a non-negative integer", () => {
    expect(() => removedCounts({})).toThrow(/no removed counts/);
    expect(() => removedCounts({ removed: [] })).toThrow(/no removed counts/);
    expect(() => removedCounts({ deleted: [{ id: "conv_1", ownerId: "u" }] })).toThrow(
      /no removed counts/,
    );
    for (const n of [-1, 1.5, "2", null, ["conv_1"]]) {
      expect(() => removedCounts({ removed: { conversations: n } })).toThrow(
        /removed.conversations is not a non-negative integer/,
      );
    }
  });
});
