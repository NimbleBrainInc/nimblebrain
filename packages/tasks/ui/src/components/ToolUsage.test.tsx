/** What tool calls reported using, under a run's cost and a batch's progress, and nothing without it. */
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { moneyText, quantityText, toolUsageLine } from "../lib/tool-usage.ts";
import type { TaskRun, ToolUsageRow } from "../types.ts";
import { CostDetail } from "./ResultView.tsx";
import { ToolUsageList } from "./ToolUsage.tsx";

const SEARCH: ToolUsageRow = {
  server: "acme-search",
  meter: "search.request",
  unit: "request",
  quantity: "3",
  cost: { amount: "0.0042", unit: "USD" },
  entries: 3,
  unpricedEntries: 0,
};
const PAGES: ToolUsageRow = {
  server: "acme-search",
  meter: "page.render",
  unit: "page",
  quantity: "1",
  entries: 1,
  unpricedEntries: 1,
};

describe("tool usage words", () => {
  test("a row reads server · meter · quantity unit, the unit plural unless it is one", () => {
    expect(toolUsageLine(SEARCH)).toBe("acme-search · search.request · 3 requests");
    expect(toolUsageLine(PAGES)).toBe("acme-search · page.render · 1 page");
    expect(quantityText({ quantity: "0.5", unit: "second" })).toBe("0.5 seconds");
    expect(quantityText({ quantity: "2", unit: "credit" })).toBe("2 credit");
  });

  test("a cost keeps every digit its decimal string has, in its own currency", () => {
    expect(moneyText({ amount: "0.0042", unit: "USD" })).toContain("0.0042");
    expect(moneyText({ amount: "0.10000000000000000001", unit: "USD" })).toContain(
      "0.10000000000000000001",
    );
    expect(moneyText({ amount: "1.5", unit: "USD" })).toContain("1.50");
    expect(moneyText({ amount: "0.000000000000000000001", unit: "USD" })).toContain(
      "0.000000000000000000001",
    );
    const past = `0.${"0".repeat(100)}1`;
    expect(moneyText({ amount: past, unit: "USD" })).toBe(`${past} USD`);
    expect(moneyText({ amount: "2", unit: "not-a-code" })).toBe("2 not-a-code");
  });
});

describe("ToolUsageList", () => {
  test("one line per row, with its cost when it has one", () => {
    const html = renderToStaticMarkup(<ToolUsageList rows={[SEARCH, PAGES]} />);
    expect(html).toContain("Tool usage");
    expect(html).toContain("acme-search · search.request · 3 requests");
    expect(html).toContain('<span class="tool-usage-cost">$0.0042</span>');
    expect(html).toContain("acme-search · page.render · 1 page");
    expect(html.match(/tool-usage-cost/g)?.length).toBe(1);
  });

  test("renders nothing without rows", () => {
    expect(renderToStaticMarkup(<ToolUsageList rows={[]} />)).toBe("");
    expect(renderToStaticMarkup(<ToolUsageList />)).toBe("");
  });
});

describe("a run's cost detail", () => {
  const run: TaskRun = { id: "run_1", taskId: "t", execution: "completed", costUsd: 0.25 };

  test("lists its tool usage under the model cost and tokens, apart from them", () => {
    const html = renderToStaticMarkup(
      <CostDetail run={{ ...run, toolUsage: [SEARCH] }} result={null} />,
    );
    expect(html.indexOf("Tokens")).toBeLessThan(html.indexOf("Tool usage"));
    expect(html).toContain("$0.25");
    expect(html).toContain("acme-search · search.request · 3 requests");
  });

  test("shows no tool usage when the run has none", () => {
    const html = renderToStaticMarkup(<CostDetail run={run} result={null} />);
    expect(html).not.toContain("Tool usage");
  });
});
