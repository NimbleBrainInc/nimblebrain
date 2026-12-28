import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import {
  USAGE_META_KEY,
  USAGE_UNITS,
  type UsageEntry,
  type UsageReportItem,
  usageAsked,
  usageReport,
  withUsage,
} from "../../../packages/server-sdk/src/index.ts";

const ROOT = resolve(import.meta.dir, "../../..");
const SCHEMA = JSON.parse(
  readFileSync(resolve(ROOT, "schemas/usage/v1/usage.schema.json"), "utf-8"),
);
const validate = new Ajv2020({ strict: true }).compile(SCHEMA);

const ITEM = { meter: "search.request", quantity: "1", unit: "request", status: "final" } as const;

/**
 * Values at `result._meta["ai.nimblebrain/usage"]`, each with the schema's verdict. The Python
 * SDK's suite (`packages/server-sdk-py/tests/test_usage.py`) holds the same list: a fixture
 * added here is added there.
 */
const FIXTURES: [unknown, boolean][] = [
  [{ items: [ITEM] }, true],
  [
    {
      items: [
        { ...ITEM, cost: { amount: "0.005", unit: "USD" } },
        { meter: "page.render", quantity: "3", unit: "page", status: "estimated" },
        { meter: "model.input", quantity: "4210", unit: "token", status: "final" },
      ],
    },
    true,
  ],
  [{ items: [{ ...ITEM, quantity: "0" }] }, true],
  [{ items: [{ ...ITEM, quantity: "12.50" }] }, true],
  [{ items: [ITEM], unknownField: true }, true],
  [{ items: [{ ...ITEM, note: "ignored" }] }, true],
  [{ items: [] }, false],
  [{ items: Array(17).fill(ITEM) }, false],
  [{}, false],
  [{ items: [{ ...ITEM, quantity: "-1" }] }, false],
  [{ items: [{ ...ITEM, quantity: "1e3" }] }, false],
  [{ items: [{ ...ITEM, quantity: ".5" }] }, false],
  [{ items: [{ ...ITEM, quantity: "01" }] }, false],
  [{ items: [{ ...ITEM, quantity: 1 }] }, false],
  [{ items: [{ ...ITEM, unit: "credit" }] }, false],
  [{ items: [{ ...ITEM, status: "pending" }] }, false],
  [{ items: [{ ...ITEM, meter: "Search.Request" }] }, false],
  [{ items: [{ ...ITEM, meter: "search..request" }] }, false],
  [{ items: [{ ...ITEM, meter: "1search" }] }, false],
  [{ items: [{ ...ITEM, cost: { amount: "0.01" } }] }, false],
  [{ items: [{ ...ITEM, cost: { amount: "0.01", unit: "usd" } }] }, false],
  [{ items: [{ ...ITEM, cost: { amount: "-0.01", unit: "USD" } }] }, false],
  [{ items: [{ ...ITEM, cost: { amount: 0.01, unit: "USD" } }] }, false],
  [{ items: [{ meter: "search.request", quantity: "1", unit: "request" }] }, false],
  [null, false],
  [[ITEM], false],
];

/**
 * Figures at the numeric boundaries, each with what the report writes, or null when the entry
 * is dropped. The Python SDK's suite holds the same list.
 */
const BOUNDARIES: [number | string, string | null][] = [
  ["12345678901234567890123456789", "12345678901234567890123456789"],
  [1e-21, "0.000000000000000000001"],
  [1e21, "1000000000000000000000"],
  [1.2345678901234566e-7, "0.00000012345678901234566"],
  ["0.000000000000000000000000000001", "0.000000000000000000000000000001"],
  ["0.0000000000000000000000000000001", null],
  ["123456789012345678901234567890123", null],
  [1e40, null],
  ["1e999999999", null],
];

describe("the usage report schema", () => {
  test("is published with its own $id under usage/v1", () => {
    expect(SCHEMA.$id).toBe("https://schemas.nimblebrain.ai/usage/v1/usage.schema.json");
  });

  test.each(FIXTURES.map(([value, accepted], i) => [i, value, accepted] as const))(
    "fixture %d gets its verdict",
    (_i, value, accepted) => {
      expect(validate(value)).toBe(accepted);
    },
  );

  test("accepts every recommended meter in the unit it names", () => {
    const { meters } = JSON.parse(
      readFileSync(resolve(ROOT, "schemas/usage/v1/meters.json"), "utf-8"),
    ) as { meters: { meter: string; unit: string }[] };
    expect(meters.length).toBeGreaterThan(0);
    for (const { meter, unit } of meters) {
      expect(validate({ items: [{ meter, unit, quantity: "1", status: "final" }] })).toBe(true);
    }
  });

  test("holds the SDK's closed list of units", () => {
    expect(SCHEMA.$defs.item.properties.unit.enum).toEqual([...USAGE_UNITS]);
  });
});

describe("usageReport", () => {
  test("sums one meter, unit, status and currency, and keeps priced and unpriced apart", () => {
    const report = usageReport([
      {
        meter: "search.request",
        quantity: 1,
        unit: "request",
        cost: { amount: "0.005", unit: "USD" },
      },
      {
        meter: "search.request",
        quantity: "1",
        unit: "request",
        cost: { amount: 0.0025, unit: "USD" },
      },
      { meter: "search.request", quantity: 1, unit: "request" },
      { meter: "page.render", quantity: 1, unit: "page", status: "estimated" },
      { meter: "page.render", quantity: 2, unit: "page", status: "estimated" },
    ]);
    expect(validate(report)).toBe(true);
    expect(report).toEqual({
      items: [
        {
          meter: "search.request",
          quantity: "2",
          unit: "request",
          status: "final",
          cost: { amount: "0.0075", unit: "USD" },
        },
        { meter: "search.request", quantity: "1", unit: "request", status: "final" },
        { meter: "page.render", quantity: "3", unit: "page", status: "estimated" },
      ],
    });
  });

  test("adds decimals exactly", () => {
    const report = usageReport([
      { meter: "search.request", quantity: 0.1, unit: "request" },
      { meter: "search.request", quantity: 0.2, unit: "request" },
      { meter: "page.render", quantity: 100, unit: "page" },
      { meter: "model.input", quantity: 1e-7, unit: "token" },
    ]);
    expect(report?.items.map((i) => i.quantity)).toEqual(["0.3", "100", "0.0000001"]);
    expect(validate(report)).toBe(true);
  });

  test.each(BOUNDARIES)("writes %p exactly, or leaves it out", (figure, written) => {
    const report = usageReport([
      { meter: "search.request", quantity: 1, unit: "request" },
      {
        meter: "search.result",
        quantity: figure,
        unit: "result",
        cost: { amount: figure, unit: "USD" },
      },
    ]);
    expect(validate(report)).toBe(true);
    const items: UsageReportItem[] = [ITEM];
    if (written !== null) {
      items.push({
        meter: "search.result",
        quantity: written,
        unit: "result",
        status: "final",
        cost: { amount: written, unit: "USD" },
      });
    }
    expect(report).toEqual({ items });
  });

  test("sums exactly past the default decimal precision", () => {
    const report = usageReport([
      { meter: "search.result", quantity: "12345678901234567890123456789", unit: "result" },
      { meter: "search.result", quantity: "2", unit: "result" },
    ]);
    expect(report?.items[0]?.quantity).toBe("12345678901234567890123456791");
  });

  test("leaves out a bad provider figure instead of throwing", () => {
    const report = usageReport([
      { meter: "search.request", quantity: 1, unit: "request" },
      { meter: "search.result", quantity: Number.NaN, unit: "result" },
      { meter: "search.result", quantity: -2, unit: "result" },
      { meter: "search.result", quantity: "1e3", unit: "result" },
    ]);
    expect(report).toEqual({ items: [ITEM] });
  });

  test("is null when nothing was used", () => {
    expect(usageReport([])).toBeNull();
  });

  test("keeps at most sixteen items", () => {
    const entries: UsageEntry[] = Array.from({ length: 20 }, (_, i) => ({
      meter: `meter.m${i}`,
      quantity: 1,
      unit: "request",
    }));
    const report = usageReport(entries);
    expect(report?.items).toHaveLength(16);
    expect(validate(report)).toBe(true);
  });

  test.each([
    [{ meter: "Search", quantity: 1, unit: "request" }],
    [{ meter: "exa", quantity: 1, unit: "credit" }],
    [{ meter: "search.request", quantity: 1, unit: "request", status: "pending" }],
    [
      {
        meter: "search.request",
        quantity: 1,
        unit: "request",
        cost: { amount: "0.01", unit: "usd" },
      },
    ],
  ])("throws on a programming error: %p", (entry) => {
    expect(() => usageReport([entry as UsageEntry])).toThrow(/^usageReport: /);
  });
});

describe("withUsage", () => {
  const entries: UsageEntry[] = [{ meter: "search.request", quantity: 1, unit: "request" }];
  const result: { content: unknown[]; _meta?: Record<string, unknown> } = {
    content: [],
    _meta: { other: true },
  };

  test("puts the report on the result when the request asked", () => {
    expect(withUsage(result, { [USAGE_META_KEY]: {} }, entries)).toEqual({
      content: [],
      _meta: { other: true, [USAGE_META_KEY]: { items: [ITEM] } },
    });
  });

  test("leaves the result alone when the request did not ask", () => {
    expect(withUsage(result, undefined, entries)).toBe(result);
    expect(withUsage(result, { [USAGE_META_KEY]: true }, entries)).toBe(result);
  });

  test("leaves the result alone when nothing was used", () => {
    expect(withUsage(result, { [USAGE_META_KEY]: {} }, [])).toBe(result);
  });

  test("reads only an object as asking", () => {
    expect(usageAsked({ [USAGE_META_KEY]: {} })).toBe(true);
    expect(usageAsked({ [USAGE_META_KEY]: [] })).toBe(false);
    expect(usageAsked({ [USAGE_META_KEY]: null })).toBe(false);
    expect(usageAsked(null)).toBe(false);
  });
});
