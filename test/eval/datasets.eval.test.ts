/**
 * Eval: questions about a spreadsheet, answered through the datasets tools.
 *
 * A generated general ledger (`test/helpers/datasets-ledger.ts`: title lines, a balance carried
 * forward, a subtotal under each month, a grand total, amounts with thousands separators) sits
 * in the person's Files as a workbook, with a budget beside it. The model is asked what a
 * person would ask, and each answer is held to the figure added up from the ledger's own
 * records. It falsifies four assumptions:
 *
 *   A1. The model finds `datasets__describe` and `datasets__query` from the question alone.
 *   A2. It reads the layout from `describe` and leaves the total and balance rows out.
 *   A3. It joins two files whose site names differ in case.
 *   A4. Asked for a chart, it calls `datasets__chart` with a result already grouped and cast.
 *
 * Run:
 *   ANTHROPIC_API_KEY=sk-ant-... bun test test/eval/datasets.eval.test.ts
 *
 * These tests call a real LLM and cost real money. They are NOT included in `bun run test` or
 * `bun run verify`.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { DEV_IDENTITY } from "../../src/identity/providers/dev.ts";
import type { ChatResult } from "../../src/runtime/types.ts";
import {
  asXlsx,
  budgetCsv,
  budgets,
  byMonth,
  bySite,
  entries,
  ledgerRows,
  money,
  net,
  SITES,
  where,
  XLSX_TYPE,
} from "../helpers/datasets-ledger.ts";
import { devWorkspace } from "../helpers/dev-provider.ts";
import { seedPluginFile } from "../helpers/files-plugin.ts";
import { getEvalRuntime, shutdownEvalRuntime } from "./helpers.ts";

beforeAll(async () => {
  const runtime = await getEvalRuntime();
  const wsId = await devWorkspace(runtime);
  await seedPluginFile(runtime, wsId, DEV_IDENTITY.id, {
    filename: "general-ledger-2026.xlsx",
    mimeType: XLSX_TYPE,
    body: asXlsx(ledgerRows()),
  });
  await seedPluginFile(runtime, wsId, DEV_IDENTITY.id, {
    filename: "site-budgets-2026.csv",
    mimeType: "text/csv",
    body: budgetCsv(),
  });
}, 60_000);

afterAll(async () => {
  await shutdownEvalRuntime();
});

async function ask(message: string): Promise<ChatResult> {
  const runtime = await getEvalRuntime();
  return runtime.chat({
    message,
    identity: DEV_IDENTITY,
    workspaceId: await devWorkspace(runtime),
    maxIterations: 20,
  });
}

/** The answer with the punctuation people write amounts with removed. */
const digits = (result: ChatResult) => result.response.replace(/[$,*_`]/g, "");

/** The calls a failed assertion needs to be read against. */
function calls(result: ChatResult): string {
  return result.toolCalls
    .map((c) => `${c.ok ? "ok " : "ERR"} ${c.name} ${JSON.stringify(c.input).slice(0, 400)}`)
    .join("\n");
}

function expectQueried(result: ChatResult): void {
  const queried = result.toolCalls.some((c) => c.name === "datasets__query" && c.ok);
  if (!queried) throw new Error(`no datasets__query call succeeded:\n${calls(result)}`);
}

function expectFigure(result: ChatResult, cents: number): void {
  expectQueried(result);
  if (!digits(result).includes(money(cents))) {
    throw new Error(
      `expected ${money(cents)} in the answer:\n${result.response}\n\n${calls(result)}`,
    );
  }
}

describe("questions about a ledger in Files", () => {
  it("one site's net expense for the year", async () => {
    const millEntries = entries.filter((e) => e.site === "Mill");
    const result = await ask(
      "In my general ledger for 2026, what is the net expense (debits minus credits) for the Mill site over the whole year, and how many Mill entries does that rest on? Give the figure to the cent.",
    );
    expectFigure(
      result,
      where((e) => e.site === "Mill"),
    );
    expect(digits(result)).toContain(String(millEntries.length));
  }, 180_000);

  it("the total of every entry, without the file's own total and balance rows", async () => {
    const result = await ask(
      "From my 2026 general ledger, what is total debits minus total credits across all journal entries, and how many entries is that? Leave out the opening balance and any subtotal or total rows. Give the figure to the cent.",
    );
    expectFigure(result, net(entries));
    expect(digits(result)).toContain(String(entries.length));
  }, 180_000);

  it("sites over budget by more than 10%, across two files", async () => {
    const result = await ask(
      "Compare my 2026 general ledger with my site budgets file: which sites have a net expense (debits minus credits) more than 10% over their budget? Name only those sites, and mention no other site in your answer.",
    );
    expectQueried(result);
    const over = new Set(
      bySite
        .filter(({ cents }, i) => cents * 10 > (budgets[i]?.cents ?? 0) * 11)
        .map(({ site }) => site.toUpperCase()),
    );
    expect(over.size).toBeGreaterThan(0);
    expect(over.size).toBeLessThan(SITES.length);
    const answer = result.response.toUpperCase();
    // The budget file names every site, and one with no entries. The question asks for no other
    // site to be mentioned, so a name anywhere in the answer is a site the answer gives as over.
    for (const { site } of budgets) {
      if (answer.includes(site) !== over.has(site)) {
        throw new Error(
          `expected ${over.has(site) ? site : `no ${site}`} in the answer:\n${result.response}\n\n${calls(result)}`,
        );
      }
    }
  }, 180_000);

  it("a chart by month, drawn from the right figures", async () => {
    const result = await ask(
      "Draw me a bar chart of net expense (debits minus credits) by month from my 2026 general ledger. Count journal entries only: leave out the opening balance, the subtotals and the total.",
    );
    // The last call is the one that drew: a call to a tool not yet loaded answers the tool's
    // instructions, and that counts as a call that succeeded.
    const chart = result.toolCalls.findLast((c) => c.name === "datasets__chart" && c.ok);
    if (!chart) throw new Error(`no datasets__chart call succeeded:\n${calls(result)}`);
    // The call's text is the rows the chart drew: a row a month, each with that month's net.
    const drawn = JSON.parse(chart.output) as { rows: Array<Array<string | null>> };
    expect(drawn.rows).toHaveLength(byMonth.length);
    const figures = new Set(drawn.rows.flat().map((cell) => Math.round(Number(cell) * 100)));
    for (const { month, cents } of byMonth) {
      if (!figures.has(cents)) {
        throw new Error(`month ${month} is not ${money(cents)} in the chart:\n${chart.output}`);
      }
    }
  }, 180_000);
});
