/**
 * A generated general ledger as an accounting system exports one, and what is true of it: the
 * file the datasets contract's acceptance questions are asked of (`contracts/datasets/CONTRACT.md`
 * §9). It has title lines, a blank header, a balance carried forward, a subtotal under each month
 * and a grand total, amounts with thousands separators, and a budget whose site names differ in
 * case.
 *
 * Every figure here is added up in whole cents from the records the ledger is written from,
 * never by an engine.
 */

import { utils, write } from "@e965/xlsx";

export const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const SITES = [
  "Harbor North",
  "Harbor South",
  "Harbor West",
  "Mill",
  "Orchard",
  "Quarry",
  "Ridge",
];
const VENDORS = ["Acme Supply", "Brightline", "Corner Print"];
export const MONTHS = Array.from({ length: 12 }, (_, m) => m + 1);

export interface Entry {
  month: number;
  day: number;
  journal: string;
  site: string;
  text: string;
  /** In cents. One is 0. */
  debit: number;
  credit: number;
}

/** The same numbers on every run. */
let seed = 20_261_217;
function below(n: number): number {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return Math.floor((seed / 2_147_483_648) * n);
}

export const entries: Entry[] = MONTHS.flatMap((month) =>
  Array.from({ length: 200 }, (_, i) => {
    const cents = 100 + below(500_000);
    const isCredit = below(5) === 0;
    return {
      month,
      day: 1 + below(28),
      journal: `JE-${100 + below(40)}`,
      // Ridge is idle in March and in August.
      site: SITES[below(month === 3 || month === 8 ? 6 : 7)] ?? "",
      text: `${VENDORS[below(3)]}, invoice ${month}${i}`,
      debit: isCredit ? 0 : cents,
      credit: isCredit ? cents : 0,
    };
  }),
);

export const net = (list: Entry[]) => list.reduce((sum, e) => sum + e.debit - e.credit, 0);
export const where = (keep: (e: Entry) => boolean) => net(entries.filter(keep));
/** Cents as the engine answers a decimal(18,2). */
export const money = (cents: number) => (cents / 100).toFixed(2);
export const bySite = SITES.map((site) => ({ site, cents: where((e) => e.site === site) }));
export const byMonth = MONTHS.map((month) => ({ month, cents: where((e) => e.month === month) }));
export const descending = <T extends { cents: number }>(list: T[]) =>
  [...list].sort((a, b) => b.cents - a.cents);

type Cell = string | number | null | { date: [month: number, day: number] };

/** The ledger's rows as its system lays them out, amounts in cents. */
export function ledgerRows(): Cell[][] {
  const total = (label: string, list: Entry[]): Cell[] => [
    null,
    null,
    null,
    label,
    null,
    list.reduce((s, e) => s + e.debit, 0),
    list.reduce((s, e) => s + e.credit, 0),
  ];
  return [
    ["General Ledger"],
    ["Fiscal year 2026"],
    [],
    ["Date", "Journal", "Site", "Description", null, "Debit", "Credit"],
    [{ date: [1, 1] }, null, null, "Balance forward", null, 98_765_432, null],
    ...MONTHS.flatMap((month) => {
      const list = entries.filter((e) => e.month === month);
      return [
        ...list.map((e): Cell[] => [
          { date: [e.month, e.day] },
          e.journal,
          e.site,
          e.text,
          null,
          e.debit || null,
          e.credit || null,
        ]),
        total("Subtotal", list),
      ];
    }),
    total("Grand total", entries),
  ];
}

export function asCsv(rows: Cell[][]): Buffer {
  const text = (cell: Cell) => {
    if (cell === null) return "";
    if (typeof cell === "number") {
      return `"${(cell / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}"`;
    }
    if (typeof cell === "string") return cell.includes(",") ? `"${cell}"` : cell;
    return `${cell.date[0]}/${cell.date[1]}/2026`;
  };
  return Buffer.from(rows.map((r) => r.map(text).join(",")).join("\r\n"));
}

export function asXlsx(rows: Cell[][]): Buffer {
  const cell = (c: Cell) => {
    if (c === null || typeof c === "string") return c;
    if (typeof c === "number") return { t: "n", v: c / 100, z: "#,##0" };
    const day = Date.UTC(2026, c.date[0] - 1, c.date[1]) / 86_400_000 + 25_569;
    return { t: "n", v: day, z: "m/d/yyyy" };
  };
  const book = utils.book_new();
  utils.book_append_sheet(book, utils.aoa_to_sheet(rows.map((r) => r.map(cell))), "GL");
  return write(book, { type: "buffer", bookType: "xlsx" });
}

/** Each site's budget, some passed by more than 10%, and one for a site with no entries. */
export const budgets = [
  ...bySite.map(({ site, cents }, i) => ({
    site: site.toUpperCase(),
    cents: Math.round(cents * (i % 3 === 0 ? 0.8 : 1.05)),
  })),
  { site: "SUMMIT", cents: 1_000_000 },
];

/** The budget file's text: a header, then a site and its budget on each line. */
export function budgetCsv(): string {
  return `Site,Budget\n${budgets.map((b) => `${b.site},${money(b.cents)}`).join("\n")}\n`;
}
