/**
 * The datasets plugin's own rules, where no process or server is needed: what a file is read
 * into, which row is its header, what its columns are called, and what the cache drops.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SSF } from "@e965/xlsx";
import {
  type Cells,
  cellText,
  decode,
  delimiterOf,
  kindOf,
  parseDelimited,
} from "../../../packages/datasets/src/grid.ts";
import { columnNames, findHeader } from "../../../packages/datasets/src/header.ts";
import { COMPLETION_GRACE_MS, Held } from "../../../packages/datasets/src/held.ts";

const parse = (text: string, delimiter = ",") => [...parseDelimited(text, delimiter)];

describe("which files are tables", () => {
  test.each([
    ["text/csv", "a", "delimited"],
    ["text/csv; charset=utf-8", "a", "delimited"],
    ["application/vnd.ms-excel", "export.CSV", "delimited"],
    ["text/plain", "a.tsv", "delimited"],
    ["application/octet-stream", "a.xlsx", "xlsx"],
    ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "a", "xlsx"],
    ["application/vnd.ms-excel", "a.xls", null],
    ["text/plain", "notes.txt", null],
    ["application/pdf", "a.csv", null],
  ] as const)("%s %s is %p", (type, name, kind) => {
    expect(kindOf(type, name)).toBe(kind);
  });
});

describe("delimited text", () => {
  test("quotes hold delimiters, line breaks and doubled quotes", () => {
    expect(parse('a,"b, ""c""\nd",e\r\n1,,3')).toEqual([
      ["a", 'b, "c"\nd', "e"],
      ["1", null, "3"],
    ]);
  });
  test("a quote inside an unquoted cell is text, and text after a closing quote is kept", () => {
    expect(parse('5" pipe,"a"b,c')).toEqual([['5" pipe', "ab", "c"]]);
  });
  test("an empty line is a row of its own, so the rows after it keep their numbers", () => {
    expect(parse("a\n\nb\n")).toEqual([["a"], [null], ["b"]]);
  });
  test("CR alone ends a row", () => {
    expect(parse("a,b\rc,d")).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
  });
  test("a trailing delimiter is one more empty cell", () => {
    expect(parse("a,\nb,")).toEqual([
      ["a", null],
      ["b", null],
    ]);
  });
  test("a quote that never closes is refused, naming its row", () => {
    expect(() => parse('a,b\nc,"d\ne,f')).toThrow("row 2");
  });
  test.each([
    ["a;b\n1,5;2\n2,5;3\n", ";"],
    ["a\tb, c\n1\t2\n", "\t"],
    ["a|b\n1|2\n", "|"],
    ["Title\n\na,b\n1,2\n3,4\n", ","],
    ["sep=;\na;b\n", ";"],
    ["one column\nof text\n", ","],
  ])("the delimiter of %j is %j", (text, delimiter) => {
    expect(delimiterOf(text)).toBe(delimiter);
  });
  test("text is read by its byte order mark, as UTF-8, or as Windows-1252", () => {
    expect(decode(Buffer.from("\ufeffé"))).toBe("é");
    expect(decode(Buffer.from("\ufeffé", "utf16le"))).toBe("é");
    expect(decode(Buffer.from([0xe9, 0x80]))).toBe("é€");
  });
});

describe("a workbook's cells", () => {
  const text = (cell: object, date1904 = false) => cellText({ t: "n", ...cell }, SSF, date1904);
  test.each([
    ["a number is its stored value", { v: 1234.567, z: "#,##0" }, "1234.567"],
    ["with every digit it holds", { v: 0.1 + 0.2 }, "0.30000000000000004"],
    ["a 16-digit id whole", { v: 1234567890123456 }, "1234567890123456"],
    ["a small fraction in plain digits", { v: 5e-7 }, "0.0000005"],
    ["with every digit, and its sign", { v: -1.25e-10 }, "-0.000000000125"],
    ["the smallest fraction a float prints plainly, unchanged", { v: 0.000001 }, "0.000001"],
    ["a large number in plain digits", { v: 1e21 }, "1000000000000000000000"],
    ["with every digit it holds", { v: -1.2345e25 }, "-12345000000000000000000000"],
    ["the largest a float prints plainly, unchanged", { v: 1.5e20 }, "150000000000000000000"],
    ["zeros a format pads with are kept", { v: 123, z: "00000" }, "00123"],
    ["a date", { v: 46_037, z: "m/d/yy" }, "2026-01-15"],
    ["a date and time", { v: 46_037.75, z: "m/d/yy h:mm" }, "2026-01-15 18:00:00"],
    ["a time", { v: 0.25, z: "h:mm" }, "06:00:00"],
    ["a truth", { t: "b", v: true }, "TRUE"],
    ["an error", { t: "e", v: 7, w: "#DIV/0!" }, "#DIV/0!"],
    ["empty text", { t: "s", v: "" }, null],
  ])("%s", (_what, cell, want) => {
    expect(text(cell)).toBe(want);
  });
  test("a workbook that counts days from 1904", () => {
    expect(text({ v: 44_575, z: "m/d/yy" }, true)).toBe("2026-01-15");
  });
});

describe("the header row", () => {
  const header = (csv: string) =>
    findHeader(
      parse(csv)
        .map((cells, i) => ({ n: i + 1, cells }))
        .filter(({ cells }) => cells.some((c: Cells[number]) => c !== null)),
    );
  test.each([
    ["the first row", "Site,Amount\nA,1\nB,2", 1],
    ["with one record", "Site,Amount\nA,1", 1],
    [
      "under title lines",
      "Ledger\nAs of,1/2/2026\n\nDate,Site,,Amt\n1/2/2026,A,,5\n1/3/2026,B,,6",
      4,
    ],
    ["above group headings", "Date,Doc,Debit\nSite A,,\n1/2/2026,J1,5\n1/3/2026,J2,6", 1],
    ["of years", "Site,2024,2025\nA,10,20\nB,30,40", 1],
    ["of dates", "Site,1/31/2026,2/28/2026\nA,10,20\nB,30,40", 1],
    ["above a column of years", "Year,Amount\n2024,5\n2025,6\n2026,7", 1],
    ["all text", "Name,Role\nA,B\nC,D", 1],
    ["none: every row is a record", "1/2/2026,A,5\n1/3/2026,B,6\n1/4/2026,C,7", 0],
  ])("%s", (_what, csv, row) => {
    expect(header(csv)).toBe(row);
  });
});

test("column names are unique without case, never blank, and never rowid", () => {
  const header = ["Amount", "amount", "Amount_2", null, "rowid", " A\n B ", "Amount"];
  expect(columnNames(header, 8)).toEqual([
    "Amount",
    "amount_3",
    "Amount_2",
    "column_4",
    "rowid_2",
    "A B",
    "Amount_4",
    "column_8",
  ]);
  expect(columnNames(null, 2)).toEqual(["column_1", "column_2"]);
});

describe("the held files", () => {
  const alice = { workspaceId: "ws_a", ownerId: "alice" };
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function cache(maxBytes = 1_000) {
    const clock = { now: 1_000 };
    const dataDir = mkdtempSync(join(tmpdir(), "datasets-held-"));
    dirs.push(dataDir);
    const held = new Held({ dataDir, now: () => clock.now, idleMs: 100, maxBytes });
    const begin = (fileId: string, size: number, caller = alice) =>
      held.openLoad({ ...caller, fileId, kind: "delimited", size, expiresAt: clock.now + 10 });
    const hold = (fileId: string, size: number, caller = alice) => {
      const load = begin(fileId, size, caller);
      writeFileSync(load.path, "x".repeat(size));
      expect(held.complete(load)).toBe(true);
      clock.now++;
      return load;
    };
    return { held, clock, begin, hold };
  }

  test("a file no call has used within the idle time is dropped, its bytes with it", () => {
    const { held, clock, hold } = cache();
    hold("old", 10);
    hold("used", 10);
    const old = held.use(alice, "old");
    clock.now += 60;
    held.use(alice, "used");
    clock.now += 60;
    held.sweep();
    expect(held.use(alice, "old")).toBeUndefined();
    expect(existsSync(old?.dir ?? "")).toBe(false);
    expect(held.use(alice, "used")).toBeDefined();
  });

  test("room is made by dropping the longest unused, never one being read", () => {
    const { held, hold } = cache(25);
    hold("a", 10);
    hold("b", 10);
    const a = held.use(alice, "a");
    if (a) a.readers = 1;
    held.use(alice, "b");
    hold("c", 10);
    expect(["a", "b", "c"].filter((id) => held.use(alice, id))).toEqual(["a", "c"]);
  });

  test("a load may be completed again, and not once its window has passed", () => {
    const { held, clock, begin, hold } = cache();
    const done = hold("a", 10);
    expect(held.load(alice, done.loadId)).toBeDefined();
    expect(held.complete(done)).toBe(true);
    const late = begin("b", 10);
    clock.now = late.expiresAt + COMPLETION_GRACE_MS;
    expect(held.load(alice, late.loadId)).toBeUndefined();
  });

  test("a body of another length is not held", () => {
    const { held, begin } = cache();
    const load = begin("a", 10);
    expect(held.complete(load)).toBe(false);
    writeFileSync(load.path, "short");
    expect(held.complete(load)).toBe(false);
    expect(held.use(alice, "a")).toBeUndefined();
  });
});
