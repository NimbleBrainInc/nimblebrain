// ---------------------------------------------------------------------------
// The org usage page: totals cards, their disclosure, and the filter bar.
//
// Usage reporting was rebuilt because spend that existed was not being shown.
// The cards can reintroduce that one layer up, in the rendering:
//
//   - the cost total omits calls whose model has no known price, so a large
//     token count beside a small dollar figure reads as cheap rather than as
//     partly unknown;
//   - task spend and runs must be shown apart from chat, which is the
//     exact spend that was invisible in the first place.
//
// Both signals are conditional, so the tests assert they appear when the data
// says they should AND stay absent when it does not — a card that always
// carries the caveat is as useless as one that never does.
//
// Rendering goes through react-dom/client directly, mirroring the other
// component tests here (happy-dom's selector parser chokes on some
// testing-library inputs).
// ---------------------------------------------------------------------------

import { afterEach, describe, expect, test } from "bun:test";
import { defineHappyDomErrorClasses } from "../../test/happy-dom";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

defineHappyDomErrorClasses();

const React = await import("react");
const ReactDOMClient = await import("react-dom/client");
const { act } = await import("react");
const {
  UsageTotalsCards,
  StatCard,
  resolveRangePreset,
  ORIGIN_LABELS,
  formatDecimal,
  formatQuantity,
  formatCurrencyAmount,
  addDecimalStrings,
} = await import("../pages/settings/usage-shared");
const {
  OrgUsageBody,
  UsageFilterBar,
  ToolUsageSection,
  reportArgs,
  rangeFor,
  labelFor,
  seriesFor,
} = await import("../pages/settings/OrgUsageTab");
const { OVERFLOW_COLOR } = await import("../components/charts/CostChart");
type UsageFilterState = Parameters<typeof UsageFilterBar>[0]["filters"];
const NO_LABELS = { users: new Map(), workspaces: new Map(), deletedWorkspaces: new Map() };
interface Mounted {
  container: HTMLDivElement;
  unmount(): void;
}
let mounted: Mounted | null = null;
afterEach(() => {
  mounted?.unmount();
  mounted = null;
});

const ZERO_TOKENS = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

/** A totals payload with the shape the aggregator produces. */
function totals(over: Record<string, unknown> = {}) {
  return {
    tokens: { ...ZERO_TOKENS, input: 1_000_000, output: 500_000 },
    cost: { ...ZERO_COST, input: 3, output: 2, total: 5 },
    llmCalls: 40,
    llmMs: 0,
    conversations: 7,
    ...over,
  } as Parameters<typeof UsageTotalsCards>[0]["totals"];
}

function render(node: React.ReactElement): HTMLDivElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = ReactDOMClient.createRoot(container);
  act(() => {
    root.render(node);
  });
  mounted = {
    container,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
  return container;
}

describe("the cost card says when its figure is incomplete", () => {
  test("names the excluded calls when some have no known price", () => {
    const el = render(
      React.createElement(UsageTotalsCards, { totals: totals({ unpricedCalls: 14 }) }),
    );
    expect(el.textContent).toContain("14");
    expect(el.textContent?.toLowerCase()).toContain("no known price");
  });

  test("says nothing when every call is priced", () => {
    // The caveat has to be absent here, or it stops meaning anything where it
    // does appear.
    const el = render(React.createElement(UsageTotalsCards, { totals: totals() }));
    expect(el.textContent?.toLowerCase()).not.toContain("no known price");
  });

  test("reads as singular for one call", () => {
    const el = render(
      React.createElement(UsageTotalsCards, { totals: totals({ unpricedCalls: 1 }) }),
    );
    expect(el.textContent).toContain("1 call with no known price");
  });
});

/** An `origin` breakdown row. */
function originRow(key: string, over: Record<string, unknown> = {}) {
  return {
    key,
    tokens: { ...ZERO_TOKENS, input: 100 },
    cost: { ...ZERO_COST, total: 1 },
    llmCalls: 1,
    conversations: 0,
    ...over,
  } as NonNullable<Parameters<typeof UsageTotalsCards>[0]["byOrigin"]>[number];
}

describe("chat and task spend are shown apart", () => {
  test("the task card carries the task cost and counts runs", () => {
    const el = render(
      React.createElement(UsageTotalsCards, {
        totals: totals({ conversations: 7, runs: 178 }),
        byOrigin: [
          originRow("chat", { cost: { ...ZERO_COST, total: 1.25 }, conversations: 7 }),
          originRow("task", { cost: { ...ZERO_COST, total: 3.75 }, runs: 178 }),
        ],
      }),
    );
    expect(el.textContent).toContain("Chat cost");
    expect(el.textContent).toContain("$1.25");
    expect(el.textContent).toContain("7 conversations");
    expect(el.textContent).toContain("Task cost");
    expect(el.textContent).toContain("$3.75");
    expect(el.textContent).toContain("178 task runs");
  });

  test("system spend is named in the total's detail only when it exists", () => {
    const withSystem = render(
      React.createElement(UsageTotalsCards, {
        totals: totals(),
        byOrigin: [originRow("system", { cost: { ...ZERO_COST, total: 0.5 } })],
      }),
    );
    expect(withSystem.textContent).toContain("System");
    mounted?.unmount();
    mounted = null;
    const without = render(React.createElement(UsageTotalsCards, { totals: totals() }));
    expect(without.textContent).not.toContain("System");
  });
});

describe("a card reveals its detail in place", () => {
  function card() {
    return render(
      React.createElement(StatCard, {
        title: "Total cost",
        value: "$5.00",
        summary: "40 LLM calls",
        details: [
          ["Input", "$3.00"],
          ["Output", "$2.00"],
        ],
      }),
    );
  }

  test("the toggle is a button that reports its state", () => {
    const el = card();
    const button = el.querySelector("button");
    expect(button).not.toBeNull();
    expect(button?.getAttribute("type")).toBe("button");
    expect(button?.getAttribute("aria-expanded")).toBe("false");
    // It names the region it controls, and that region exists.
    const controls = button?.getAttribute("aria-controls") ?? "";
    expect(controls).not.toBe("");
    // By id lookup, not a selector: React's generated ids are not valid CSS
    // identifiers, and happy-dom's selector parser rejects them.
    expect(document.getElementById(controls)).not.toBeNull();

    act(() => button?.click());
    expect(button?.getAttribute("aria-expanded")).toBe("true");
    act(() => button?.click());
    expect(button?.getAttribute("aria-expanded")).toBe("false");
  });

  test("opening swaps which face is visible without changing the card's structure", () => {
    // Size stability comes from both faces sharing one grid cell, with the
    // hidden one `invisible` rather than unmounted: the card is always as big
    // as the bigger face. So what has to hold is that both faces stay mounted
    // and the card's own classes do not change — a face that mounted on open,
    // or a card that took a different size class, would resize the row.
    const el = card();
    const cardEl = el.querySelector('[data-slot="card"]') as HTMLElement;
    const button = el.querySelector("button") as HTMLButtonElement;
    const detail = document.getElementById(
      button.getAttribute("aria-controls") ?? "",
    ) as HTMLElement;
    const front = detail.previousElementSibling as HTMLElement;
    const before = { className: cardEl.className, faces: cardEl.querySelectorAll("dl").length };

    expect(front.className).not.toContain("invisible");
    expect(detail.className).toContain("invisible");

    act(() => button.click());
    expect(cardEl.className).toBe(before.className);
    expect(cardEl.querySelectorAll("dl").length).toBe(before.faces);
    expect(front.className).toContain("invisible");
    expect(detail.className).not.toContain("invisible");
    expect(detail.textContent).toContain("Input");
    expect(detail.textContent).toContain("$3.00");
  });
});

describe("the per-user breakdown row carries the same two signals", () => {
  /** A report with one user row, shaped as the aggregator emits it. */
  function report(row: Record<string, unknown>) {
    return {
      scope: "org",
      period: { from: "2026-08-01", to: "2026-08-08" },
      totals: totals({ runs: 178 }),
      calls: [],
      tools: [],
      servers: [],
      models: [],
      labelKeys: [],
      // The body reads `breakdowns.user`, not `breakdown` — the per-dimension
      // map is what the org view groups by.
      breakdowns: {
        user: [
          {
            key: "usr_a",
            tokens: { ...ZERO_TOKENS, input: 10 },
            cost: { ...ZERO_COST },
            llmCalls: 3,
            conversations: 2,
            ...row,
          },
        ],
      },
      breakdown: [],
    } as Parameters<typeof OrgUsageBody>[0]["report"];
  }

  test("the session cell sums chats and runs", () => {
    const el = render(
      React.createElement(OrgUsageBody, {
        report: report({ runs: 9 }),
        labels: NO_LABELS,
        groupBy: "user",
      }),
    );
    // 11, not 2 — the row-level half of the same undercount.
    expect(el.textContent).toContain("11");
  });

  test("an all-unpriced user's cost is marked rather than left reading $0.00", () => {
    const el = render(
      React.createElement(OrgUsageBody, {
        report: report({ unpricedCalls: 3 }),
        labels: NO_LABELS,
        groupBy: "user",
      }),
    );
    // The count and the word together — `toContain("3")` alone passes off the
    // LLM Calls cell, which the same fixture sets to 3, so it could not fail.
    expect(el.textContent).toContain("+3 unpriced");
  });

  test("a fully priced row carries no marker", () => {
    const el = render(
      React.createElement(OrgUsageBody, { report: report({}), labels: NO_LABELS, groupBy: "user" }),
    );
    expect(el.textContent).not.toContain("unpriced");
  });
});

describe("the table follows the group-by dimension", () => {
  test("workspace rows resolve names from the roster, then from deleted workspaces", () => {
    const labels = {
      users: new Map(),
      workspaces: new Map([
        ["ws_003335b14591adb0", { id: "ws_003335b14591adb0", name: "Acme Ops" }],
      ]),
      deletedWorkspaces: new Map([["ws_00aa11bb22cc33dd", "Old Pilot"]]),
    };
    expect(labelFor("workspace", "ws_003335b14591adb0", labels)).toEqual({
      name: "Acme Ops",
      detail: null,
    });
    expect(labelFor("workspace", "ws_00aa11bb22cc33dd", labels)).toEqual({
      name: "Old Pilot",
      detail: "Deleted workspace",
    });
    expect(labelFor("workspace", "ws_003bdf4cf2ed3a6e", labels)).toEqual({
      name: "ws_003bdf4cf2ed3a6e",
      detail: "Deleted workspace",
    });
    expect(labelFor("origin", "task", labels).name).toBe("Task");
  });
});

describe("the chart stacks the costliest keys and folds the rest", () => {
  const day = {
    key: "2026-05-01",
    cost: { ...ZERO_COST, total: 21 },
    llmCalls: 6,
    stack: { a: 6, b: 5, c: 4, d: 3, e: 2, f: 1 },
  };
  const rows = (keys: string[]) =>
    keys.map((k) => originRow(k, { cost: { ...ZERO_COST, total: day.stack[k as "a"] } }));

  test("up to five keys each get their own series", () => {
    const series = seriesFor("model", rows(["e", "a", "c", "b", "d"]), NO_LABELS);
    expect(series.map((s) => s.key)).toEqual(["a", "b", "c", "d", "e"]);
    expect(series.some((s) => s.color !== undefined)).toBe(false);
  });

  test("past five, the top four stay and a muted Other carries the rest", () => {
    const series = seriesFor("model", rows(["f", "e", "a", "c", "b", "d"]), NO_LABELS);
    expect(series.map((s) => s.key)).toEqual(["a", "b", "c", "d", "__other__"]);
    const other = series[4]!;
    expect(other.label).toBe("Other");
    expect(other.color).toBe(OVERFLOW_COLOR);
    // e + f: no spend drops out of the bar.
    expect(other.value(day)).toBe(3);
    expect(series.reduce((sum, s) => sum + s.value(day), 0)).toBe(day.cost.total);
  });
});

// ---------------------------------------------------------------------------
// Date ranges and the filter bar
// ---------------------------------------------------------------------------

describe("range presets are whole UTC days", () => {
  // 23:30 at UTC-10 is already the next UTC day; the presets read UTC.
  const NOW = new Date("2026-03-15T09:30:00Z");

  test("last 7 days is seven days counting today", () => {
    expect(resolveRangePreset("last7", NOW)).toEqual({ from: "2026-03-09", to: "2026-03-15" });
  });

  test("last 30 days is thirty days counting today", () => {
    expect(resolveRangePreset("last30", NOW)).toEqual({ from: "2026-02-14", to: "2026-03-15" });
  });

  test("month to date starts on the 1st", () => {
    expect(resolveRangePreset("mtd", NOW)).toEqual({ from: "2026-03-01", to: "2026-03-15" });
  });

  test("last month is the whole previous calendar month, across a year boundary", () => {
    expect(resolveRangePreset("lastMonth", NOW)).toEqual({
      from: "2026-02-01",
      to: "2026-02-28",
    });
    expect(resolveRangePreset("lastMonth", new Date("2026-01-05T00:00:00Z"))).toEqual({
      from: "2025-12-01",
      to: "2025-12-31",
    });
  });

  test("uses the UTC date, not the local one", () => {
    // 2026-03-16T02:00Z is still the 15th in Hawaii; the range must say the 16th.
    expect(resolveRangePreset("last7", new Date("2026-03-16T02:00:00Z")).to).toBe("2026-03-16");
  });
});

function filterState(over: Partial<UsageFilterState> = {}): UsageFilterState {
  return {
    workspaceId: "all",
    userId: "all",
    model: "all",
    range: "last7",
    custom: { from: "2026-03-01", to: "2026-03-10" },
    groupBy: "model",
    toolGroupBy: "server",
    ...over,
  };
}

describe("filters become report arguments", () => {
  test("unset filters are omitted; set ones are passed through", () => {
    const range = { from: "2026-03-01", to: "2026-03-10" };
    expect(reportArgs(filterState(), range)).toEqual({
      scope: "org",
      from: "2026-03-01",
      to: "2026-03-10",
      groupBy: ["model", "day", "origin"],
      stackBy: "model",
      toolGroupBy: "server",
    });
    const args = reportArgs(
      filterState({
        workspaceId: "ws_003335b14591adb0",
        userId: "usr_a",
        model: "m",
        groupBy: "origin",
      }),
      range,
    );
    expect(args).toMatchObject({ workspaceId: "ws_003335b14591adb0", userId: "usr_a", model: "m" });
    // `origin` is asked for once, not twice.
    expect(args.groupBy).toEqual(["origin", "day"]);
  });

  test("a custom range with the start after the end yields no window", () => {
    expect(
      rangeFor(filterState({ range: "custom", custom: { from: "2026-03-10", to: "2026-03-01" } })),
    ).toBeNull();
    expect(rangeFor(filterState({ range: "custom" }))).toEqual({
      from: "2026-03-01",
      to: "2026-03-10",
    });
  });
});

describe("the filter bar", () => {
  const labels = {
    users: new Map([["usr_a", { id: "usr_a", email: "a@example.com", displayName: "Ada" }]]),
    workspaces: new Map([["ws_003335b14591adb0", { id: "ws_003335b14591adb0", name: "Acme Ops" }]]),
    deletedWorkspaces: new Map(),
  };

  function bar(filters: UsageFilterState, onChange: (f: UsageFilterState) => void = () => {}) {
    return render(
      React.createElement(UsageFilterBar, {
        filters,
        onChange,
        labels,
        models: ["claude-sonnet-4-5"],
      }),
    );
  }

  test("offers every filter, each with an All option and a label", () => {
    const el = bar(filterState());
    for (const [id, text] of [
      ["usage-filter-workspace", "All workspaces"],
      ["usage-filter-user", "All users"],
      ["usage-filter-model", "All models"],
    ] as const) {
      const select = el.querySelector(`#${id}`) as HTMLSelectElement;
      expect(select).not.toBeNull();
      expect(el.querySelector(`label[for="${id}"]`)).not.toBeNull();
      expect(select.options[0]?.textContent).toBe(text);
    }
    expect(el.textContent).toContain("Acme Ops");
    expect(el.textContent).toContain("Ada");
    const range = el.querySelector("#usage-filter-range") as HTMLSelectElement;
    expect([...range.options].map((o) => o.textContent)).toEqual([
      "Month to date",
      "Last 7 days",
      "Last 30 days",
      "Last month",
      "Custom range",
    ]);
    const group = el.querySelector("#usage-filter-group") as HTMLSelectElement;
    expect([...group.options].map((o) => o.textContent)).toEqual([
      "Model",
      "Workspace",
      "User",
      "Origin",
    ]);
  });

  test("date inputs appear only for a custom range", () => {
    expect(bar(filterState()).querySelector('input[type="date"]')).toBeNull();
    mounted?.unmount();
    mounted = null;
    const el = bar(filterState({ range: "custom" }));
    expect(el.querySelectorAll('input[type="date"]')).toHaveLength(2);
    expect(el.querySelector('[role="alert"]')).toBeNull();
  });

  test("an inverted custom range says so", () => {
    const el = bar(
      filterState({ range: "custom", custom: { from: "2026-03-10", to: "2026-03-01" } }),
    );
    expect(el.querySelector('[role="alert"]')?.textContent).toContain("on or before");
  });

  test("a selected model missing from the list stays selectable", () => {
    const el = bar(filterState({ model: "claude-haiku-4-5" }));
    const select = el.querySelector("#usage-filter-model") as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toContain("claude-haiku-4-5");
  });

  test("changing a select reports the new state", () => {
    let next: UsageFilterState | null = null;
    const el = bar(filterState(), (f) => {
      next = f;
    });
    const select = el.querySelector("#usage-filter-workspace") as HTMLSelectElement;
    // The prototype setter, not `select.value =`: React tracks the value it
    // last wrote, and only the native setter updates that tracker.
    const setValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
    const WindowEvent = window.Event;
    act(() => {
      setValue?.call(select, "ws_003335b14591adb0");
      select.dispatchEvent(new WindowEvent("change", { bubbles: true }));
    });
    expect((next as UsageFilterState | null)?.workspaceId).toBe("ws_003335b14591adb0");
  });
});

// ---------------------------------------------------------------------------
// Tool usage (ADR-0084): rows as the server summed them, quantities in their
// own unit, cost only where a provider reported one, and no total that adds
// quantities across meters.
// ---------------------------------------------------------------------------

type ToolSectionProps = Parameters<typeof ToolUsageSection>[0];

const TOOL_ROWS: ToolSectionProps["tools"] = [
  {
    key: "editor",
    server: "acme-search",
    connector: "com.acme/search",
    title: "Acme Search",
    meter: "search.request",
    unit: "request",
    quantity: "1240",
    cost: { amount: "6.2000", unit: "USD" },
    entries: 1240,
    unpricedEntries: 0,
  },
  {
    key: null,
    server: "acme-search",
    connector: "com.acme/search",
    title: "Acme Search",
    meter: "search.request",
    unit: "request",
    quantity: "1",
    cost: { amount: "0.0050", unit: "USD" },
    entries: 3,
    unpricedEntries: 2,
  },
  {
    key: "editor",
    server: "acme-fetch",
    title: "acme-fetch",
    meter: "page.render",
    unit: "page",
    quantity: "12.5",
    entries: 4,
    unpricedEntries: 4,
  },
];
const TOOL_SERVERS: ToolSectionProps["servers"] = [
  { server: "acme-search", connector: "com.acme/search", title: "Acme Search", entries: 1243 },
  { server: "acme-fetch", title: "acme-fetch", entries: 4 },
];

const CALL_ROWS: ToolSectionProps["calls"] = [
  {
    key: "editor",
    server: "acme-search",
    connector: "com.acme/search",
    title: "Acme Search",
    calls: 1240,
    failed: 3,
    reported: 1240,
  },
  {
    key: null,
    server: "acme-search",
    connector: "com.acme/search",
    title: "Acme Search",
    calls: 5,
    failed: 0,
    reported: 3,
  },
  { key: "editor", server: "acme-mail", title: "acme-mail", calls: 42, failed: 1, reported: 0 },
];

function toolSection(over: Partial<ToolSectionProps> = {}): HTMLDivElement {
  return render(
    React.createElement(ToolUsageSection, {
      calls: CALL_ROWS,
      tools: TOOL_ROWS,
      servers: TOOL_SERVERS,
      labels: NO_LABELS,
      groupBy: "client",
      selected: "client",
      onGroupByChange: () => {},
      ...over,
    }),
  );
}

describe("tool usage decimals are formatted as strings", () => {
  test("quantities group their digits and carry their unit", () => {
    expect(formatQuantity("1240", "request")).toBe("1,240 requests");
    expect(formatQuantity("1", "page")).toBe("1 page");
    expect(formatQuantity("1.000", "page")).toBe("1 page");
    expect(formatQuantity("1234567.250", "second")).toBe("1,234,567.25 seconds");
  });

  test("a cost keeps every digit, padded to the currency's usual places", () => {
    expect(formatCurrencyAmount("0.0075", "USD")).toBe("$0.0075");
    expect(formatCurrencyAmount("1240", "USD")).toBe("$1,240.00");
    expect(formatCurrencyAmount("2.5", "EUR")).toBe("€2.50");
    // A well-formed code Intl has no symbol for is shown by its code.
    expect(formatCurrencyAmount("3", "XQQ")).toContain("XQQ");
  });

  test("digits beyond a float's precision survive", () => {
    expect(formatDecimal("12345678901234567.000000001")).toBe("12,345,678,901,234,567.000000001");
    expect(addDecimalStrings("0.1", "0.2")).toBe("0.3");
    expect(addDecimalStrings("6.2000", "0.0050")).toBe("6.2050");
    expect(addDecimalStrings("9", "1")).toBe("10");
  });

  test("origin labels include direct", () => {
    expect(ORIGIN_LABELS).toEqual({
      chat: "Chat",
      task: "Task",
      system: "System",
      direct: "Direct",
    });
  });
});

/** The rows of the section's `index`th table, as cell texts. */
function tableRows(el: HTMLElement, index: number): (string | null)[][] {
  const table = el.querySelectorAll("table")[index];
  return [...(table?.querySelectorAll("tbody tr") ?? [])].map((tr) =>
    [...tr.querySelectorAll("td")].map((td) => td.textContent),
  );
}

/** The headings of the section's `index`th table. */
function tableHeads(el: HTMLElement, index: number): (string | null)[] {
  const table = el.querySelectorAll("table")[index];
  return [...(table?.querySelectorAll("thead th") ?? [])].map((th) => th.textContent);
}

describe("the calls table", () => {
  test("comes first, one row per group, with calls and failures", () => {
    const el = toolSection();
    expect(el.querySelectorAll("table")).toHaveLength(2);
    expect(tableHeads(el, 0)).toEqual(["Client", "Server", "Calls", "Failed"]);
    expect(tableRows(el, 0)).toEqual([
      ["editor", "Acme Search", "1,240", "3"],
      ["Unattributed", "Acme Search", "5", "0"],
      ["editor", "acme-mail", "42", "1"],
    ]);
  });

  test("names each connector by its title, in normal type", () => {
    const el = toolSection();
    for (const index of [0, 1]) {
      const table = el.querySelectorAll("table")[index];
      const cell = [...(table?.querySelectorAll("tbody td") ?? [])].find(
        (td) => td.textContent === "Acme Search",
      );
      expect(cell).toBeDefined();
      expect(cell?.className ?? "").not.toContain("font-mono");
    }
    expect(el.textContent).not.toContain("com.acme/search");
  });

  test("grouped by server or meter, only the server column shows", () => {
    const el = toolSection({
      calls: [
        { key: null, server: "acme-mail", title: "acme-mail", calls: 2, failed: 0, reported: 0 },
      ],
      groupBy: "meter",
      selected: "meter",
    });
    expect(tableHeads(el, 0)).toEqual(["Server", "Calls", "Failed"]);
    expect(tableRows(el, 0)).toEqual([["acme-mail", "2", "0"]]);
  });

  test("calls with no reports show the calls table and no usage table", () => {
    const el = toolSection({ tools: [], servers: [] });
    expect(el.querySelectorAll("table")).toHaveLength(1);
    expect(tableHeads(el, 0)).not.toContain("Usage reported");
    expect(el.textContent).not.toContain("Reported cost");
    expect(el.textContent).not.toContain("No connector calls");
  });

  test("carries no description or footnote", () => {
    const el = toolSection({ tools: [], servers: [] });
    const section = el.querySelector("section") ?? el;
    expect(section.querySelectorAll("p")).toHaveLength(0);
  });
});

describe("the tool usage section", () => {
  test("renders one row per group, with quantity, cost and unpriced count", () => {
    const el = toolSection({ calls: [] });
    const rows = [...el.querySelectorAll("tbody tr")].map((tr) =>
      [...tr.querySelectorAll("td")].map((td) => td.textContent),
    );
    expect(rows).toEqual([
      ["editor", "Acme Search", "search.request", "1,240 requests", "$6.20", "0"],
      ["Unattributed", "Acme Search", "search.request", "1 request", "$0.005", "2"],
      ["editor", "acme-fetch", "page.render", "12.5 pages", "—", "4"],
    ]);
    const heads = [...el.querySelectorAll("thead th")].map((th) => th.textContent);
    expect(heads).toEqual(["Client", "Server", "Meter", "Quantity", "Cost", "Unpriced"]);
  });

  test("totals cost per currency only", () => {
    const el = toolSection();
    expect(el.textContent).toContain("Reported cost: $6.205");
    // Quantities are never added across rows: 1,240 + 1 + 12.5 appears nowhere.
    expect(el.textContent).not.toContain("1,253.5");
  });

  test("keeps currencies apart", () => {
    const el = toolSection({
      tools: [
        { ...TOOL_ROWS[0]!, cost: { amount: "1", unit: "USD" } },
        { ...TOOL_ROWS[1]!, cost: { amount: "2", unit: "EUR" }, unpricedEntries: 0 },
      ],
    });
    expect(el.textContent).toContain("Reported cost: €2.00 · $1.00");
  });

  test("shows no cost line when no provider reported a cost", () => {
    const el = toolSection({ tools: TOOL_ROWS.map(({ cost: _cost, ...row }) => row) });
    expect(el.textContent).not.toContain("Reported cost");
  });

  test("an empty period says no connector was called", () => {
    const el = toolSection({ calls: [], tools: [], servers: [] });
    expect(el.textContent).toContain("No connector calls in this period.");
    expect(el.querySelector("table")).toBeNull();
  });

  test("grouped by server, the key is not shown twice", () => {
    const el = toolSection({
      calls: [],
      tools: [TOOL_ROWS[0]!, TOOL_ROWS[2]!].map((r) => ({ ...r, key: r.connector ?? r.server })),
      groupBy: "server",
      selected: "server",
    });
    const heads = [...el.querySelectorAll("thead th")].map((th) => th.textContent);
    expect(heads).toEqual(["Server", "Meter", "Quantity", "Cost", "Unpriced"]);
  });

  test("workspace, user and origin keys resolve through the page's labels", () => {
    const labels = {
      users: new Map([["usr_a", { id: "usr_a", email: "a@example.com", displayName: "Ada" }]]),
      workspaces: new Map(),
      deletedWorkspaces: new Map(),
    };
    const el = toolSection({
      calls: [],
      tools: [{ ...TOOL_ROWS[0]!, key: "usr_a" }],
      labels,
      groupBy: "user",
      selected: "user",
    });
    expect(el.querySelector("tbody td")?.textContent).toBe("Adaa@example.com");
    mounted?.unmount();
    mounted = null;
    const byOrigin = toolSection({
      calls: [],
      tools: [{ ...TOOL_ROWS[0]!, key: "direct" }],
      groupBy: "origin",
      selected: "origin",
    });
    expect(byOrigin.querySelector("tbody td")?.textContent).toBe("Direct");
  });

  test("the picker offers every dimension and reports a change", () => {
    let next: string | null = null;
    const el = toolSection({
      onGroupByChange: (d) => {
        next = d;
      },
    });
    const select = el.querySelector("#usage-tool-group") as HTMLSelectElement;
    expect(el.querySelector('label[for="usage-tool-group"]')).not.toBeNull();
    expect([...select.options].map((o) => o.textContent)).toEqual([
      "Server",
      "Meter",
      "Workspace",
      "User",
      "Client",
      "Origin",
    ]);
    const setValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
    const WindowEvent = window.Event;
    act(() => {
      setValue?.call(select, "meter");
      select.dispatchEvent(new WindowEvent("change", { bubbles: true }));
    });
    expect(next as string | null).toBe("meter");
  });

  test("the picker's dimension is sent as toolGroupBy", () => {
    const args = reportArgs(filterState({ toolGroupBy: "client" }), {
      from: "2026-03-01",
      to: "2026-03-10",
    });
    expect(args.toolGroupBy).toBe("client");
  });

  test("the page body renders the tool section with no model usage", () => {
    const el = render(
      React.createElement(OrgUsageBody, {
        report: {
          scope: "org",
          period: { from: "2026-08-01", to: "2026-08-08" },
          totals: totals({ llmCalls: 0 }),
          calls: CALL_ROWS,
          tools: TOOL_ROWS,
          servers: TOOL_SERVERS,
          models: [],
          labelKeys: [],
          breakdowns: {},
          breakdown: [],
        } as Parameters<typeof OrgUsageBody>[0]["report"],
        labels: NO_LABELS,
        groupBy: "model",
        toolGroupBy: "client",
      }),
    );
    expect(el.textContent).toContain("No usage data for this period.");
    expect(el.textContent).toContain("Tool usage");
    expect(el.textContent).toContain("1,240 requests");
    expect(el.textContent).toContain("Acme Search");
    expect(el.textContent).not.toContain("Not reported");
  });
});

// ---------------------------------------------------------------------------
// Run labels: one dimension per label key the report lists, in both pickers.
// ---------------------------------------------------------------------------

describe("run label dimensions", () => {
  const range = { from: "2026-03-01", to: "2026-03-10" };

  function optionTexts(el: HTMLElement, id: string): string[] {
    const select = el.querySelector(`#${id}`) as HTMLSelectElement;
    return [...select.options].map((o) => o.textContent ?? "");
  }

  function choose(el: HTMLElement, id: string, value: string): void {
    const select = el.querySelector(`#${id}`) as HTMLSelectElement;
    const setValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
    const WindowEvent = window.Event;
    act(() => {
      setValue?.call(select, value);
      select.dispatchEvent(new WindowEvent("change", { bubbles: true }));
    });
  }

  function filterBar(
    labelKeys: string[],
    onChange: (f: UsageFilterState) => void = () => {},
  ): HTMLDivElement {
    return render(
      React.createElement(UsageFilterBar, {
        filters: filterState(),
        onChange,
        labels: NO_LABELS,
        models: [],
        labelKeys,
      }),
    );
  }

  test("with no label keys, neither picker changes", () => {
    expect(optionTexts(filterBar([]), "usage-filter-group")).toEqual([
      "Model",
      "Workspace",
      "User",
      "Origin",
    ]);
    mounted?.unmount();
    mounted = null;
    expect(optionTexts(toolSection({ labelKeys: [] }), "usage-tool-group")).toEqual([
      "Server",
      "Meter",
      "Workspace",
      "User",
      "Client",
      "Origin",
    ]);
  });

  test("each label key is offered in the model usage picker, and choosing one reports it", () => {
    let next: UsageFilterState | null = null;
    const el = filterBar(["campaign", "lead"], (f) => {
      next = f;
    });
    expect(optionTexts(el, "usage-filter-group").slice(4)).toEqual([
      "Label: campaign",
      "Label: lead",
    ]);
    choose(el, "usage-filter-group", "label:campaign");
    expect((next as UsageFilterState | null)?.groupBy).toBe("label:campaign");
  });

  test("each label key is offered in the tool picker, and choosing one reports it", () => {
    let next: string | null = null;
    const el = toolSection({
      labelKeys: ["campaign"],
      onGroupByChange: (d) => {
        next = d;
      },
    });
    expect(optionTexts(el, "usage-tool-group").slice(6)).toEqual(["Label: campaign"]);
    choose(el, "usage-tool-group", "label:campaign");
    expect(next as string | null).toBe("label:campaign");
  });

  test("a label dimension is sent as the label dimension with its key", () => {
    const args = reportArgs(
      filterState({ groupBy: "label:campaign", toolGroupBy: "label:lead" }),
      range,
    );
    expect(args).toMatchObject({
      groupBy: ["label", "day", "origin"],
      stackBy: "label",
      labelKey: "campaign",
      toolGroupBy: "label",
      toolLabelKey: "lead",
    });
    const plain = reportArgs(filterState(), range);
    expect(plain).not.toHaveProperty("labelKey");
    expect(plain).not.toHaveProperty("toolLabelKey");
  });

  test("a label row reads its value, and the row without the label reads Unlabelled", () => {
    expect(labelFor("label:campaign", "spring", NO_LABELS).name).toBe("spring");
    expect(labelFor("label:campaign", "", NO_LABELS).name).toBe("Unlabelled");
    const el = toolSection({
      calls: [],
      tools: [{ ...TOOL_ROWS[0]!, key: null }],
      groupBy: "label:campaign",
      selected: "label:campaign",
    });
    expect(el.querySelector("thead th")?.textContent).toBe("campaign");
    expect(el.querySelector("tbody td")?.textContent).toBe("Unlabelled");
  });
});
