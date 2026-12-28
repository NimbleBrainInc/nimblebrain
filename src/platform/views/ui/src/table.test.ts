import { describe, expect, test } from "bun:test";
import { cellText, columnAlign, tableColumns, tableRows } from "./Table.tsx";

describe("Table values", () => {
  test("rows are the object entries of an array; anything else is no rows", () => {
    expect(tableRows([{ a: 1 }, null, "x", [1], { b: 2 }])).toEqual([{ a: 1 }, { b: 2 }]);
    for (const value of [undefined, null, "rows", { a: 1 }, 3])
      expect(tableRows(value)).toEqual([]);
  });

  test("columns are the layout's, else the first row's keys in order", () => {
    const rows = [{ b: 1, a: 2 }, { c: 3 }];
    expect(tableColumns(undefined, rows)).toEqual([{ key: "b" }, { key: "a" }]);
    expect(tableColumns([], rows)).toEqual([{ key: "b" }, { key: "a" }]);
    expect(tableColumns([{ key: "c", label: "C" }], rows)).toEqual([{ key: "c", label: "C" }]);
    expect(tableColumns(undefined, [])).toEqual([]);
  });

  test("a cell is text: numbers as written, nested values as JSON, absent as empty", () => {
    expect(cellText("<b>x</b>")).toBe("<b>x</b>");
    expect(cellText(2024)).toBe("2024");
    expect(cellText(0)).toBe("0");
    expect(cellText(false)).toBe("false");
    expect(cellText(null)).toBe("");
    expect(cellText(undefined)).toBe("");
    expect(cellText({ a: [1, 2] })).toBe('{"a":[1,2]}');
  });

  test("a column of numbers is right-aligned unless the layout says otherwise", () => {
    const rows = [
      { n: 1, s: "a", mixed: 1, empty: null },
      { n: 2.5, s: "b", mixed: "x", empty: null },
      { n: null },
    ];
    expect(columnAlign({ key: "n" }, rows)).toBe("right");
    expect(columnAlign({ key: "s" }, rows)).toBe("left");
    expect(columnAlign({ key: "mixed" }, rows)).toBe("left");
    expect(columnAlign({ key: "empty" }, rows)).toBe("left");
    expect(columnAlign({ key: "n", align: "center" }, rows)).toBe("center");
  });
});
