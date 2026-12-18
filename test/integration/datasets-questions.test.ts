/**
 * The datasets contract's acceptance questions (`contracts/datasets/CONTRACT.md` §9) asked of the
 * plugin over a generated ledger: title lines, a blank header, a balance carried forward, a
 * subtotal under each month and a grand total, amounts with thousands separators, and a budget
 * whose site names differ in case. Each question runs over the ledger as CSV and as XLSX.
 *
 * The expected answers are added up here in whole cents from the records the ledger is written
 * from, never by the engine. The SQL follows the plugin's guide, and takes the date format from
 * `describe`, as an agent does.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { utils, write } from "@e965/xlsx";
import { plugin } from "../../packages/datasets/src/main.ts";
import { datasetsCaller } from "../helpers/datasets-plugin.ts";

// ── The ledger ───────────────────────────────────────────────────────────

const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const SITES = ["Harbor North", "Harbor South", "Harbor West", "Mill", "Orchard", "Quarry", "Ridge"];
const VENDORS = ["Acme Supply", "Brightline", "Corner Print"];
const MONTHS = Array.from({ length: 12 }, (_, m) => m + 1);

interface Entry {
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

const entries: Entry[] = MONTHS.flatMap((month) =>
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

const net = (list: Entry[]) => list.reduce((sum, e) => sum + e.debit - e.credit, 0);
const where = (keep: (e: Entry) => boolean) => net(entries.filter(keep));
/** Cents as the engine answers a decimal(18,2). */
const money = (cents: number) => (cents / 100).toFixed(2);
const bySite = SITES.map((site) => ({ site, cents: where((e) => e.site === site) }));
const byMonth = MONTHS.map((month) => ({ month, cents: where((e) => e.month === month) }));
const descending = <T extends { cents: number }>(list: T[]) =>
  [...list].sort((a, b) => b.cents - a.cents);

type Cell = string | number | null | { date: [month: number, day: number] };

/** The ledger's rows as its system lays them out, amounts in cents. */
function ledgerRows(): Cell[][] {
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

function asCsv(rows: Cell[][]): Buffer {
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

function asXlsx(rows: Cell[][]): Buffer {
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
const budgets = [
  ...bySite.map(({ site, cents }, i) => ({
    site: site.toUpperCase(),
    cents: Math.round(cents * (i % 3 === 0 ? 0.8 : 1.05)),
  })),
  { site: "SUMMIT", cents: 1_000_000 },
];

// ── The questions ────────────────────────────────────────────────────────

const NET = "sum(coalesce(debit, 0) - coalesce(credit, 0))";

interface Question {
  ask: string;
  sql: string;
  want: string[][];
}

const [topMonth] = descending(byMonth);
const lowMonth = descending(byMonth).at(-1);
const largest = entries.reduce((a, b) => (b.debit > a.debit ? b : a));
const overBudget = bySite.filter(({ cents }, i) => cents * 10 > (budgets[i]?.cents ?? 0) * 11);

const QUESTIONS: Question[] = [
  {
    ask: "one site's net expense",
    sql: `select ${NET} from r where site = 'Mill'`,
    want: [[money(where((e) => e.site === "Mill"))]],
  },
  {
    ask: "the same, by month",
    sql: `select month(day), ${NET} from r where site = 'Mill' group by 1 order by 1`,
    want: MONTHS.map((m) => [String(m), money(where((e) => e.site === "Mill" && e.month === m))]),
  },
  {
    ask: "the five highest sites",
    sql: `select site, ${NET} as net from r group by 1 order by net desc limit 5`,
    want: descending(bySite)
      .slice(0, 5)
      .map(({ site, cents }) => [site, money(cents)]),
  },
  {
    ask: "the total across the file, without its total rows",
    sql: `select ${NET}, count(*) from r`,
    want: [[money(net(entries)), String(entries.length)]],
  },
  {
    ask: "the highest and the lowest month",
    sql: `select arg_max(m, net), max(net), arg_min(m, net), min(net)
          from (select month(day) as m, ${NET} as net from r group by 1)`,
    want: [[topMonth, lowMonth].flatMap((m) => [String(m?.month), money(m?.cents ?? Number.NaN)])],
  },
  {
    ask: "the largest single debit, with its site and document",
    sql: "select site, journal, debit from r order by debit desc nulls last limit 1",
    want: [[largest.site, largest.journal, money(largest.debit)]],
  },
  {
    ask: "a subtotal over sites named alike, and each one",
    sql: `select coalesce(site, 'All'), ${NET} from r where site like 'Harbor%'
          group by rollup (site) order by site nulls last`,
    want: [
      ...bySite.slice(0, 3).map(({ site, cents }) => [site, money(cents)]),
      ["All", money(where((e) => e.site.startsWith("Harbor")))],
    ],
  },
  {
    ask: "one vendor's net, from the description",
    sql: `select ${NET} from r where text ilike '%brightline%'`,
    want: [[money(where((e) => e.text.startsWith("Brightline")))]],
  },
  {
    ask: "the net and the count of one journal's entries",
    sql: `select ${NET}, count(*) from r where journal = 'JE-107'`,
    want: [
      [
        money(where((e) => e.journal === "JE-107")),
        String(entries.filter((e) => e.journal === "JE-107").length),
      ],
    ],
  },
  {
    ask: "one quarter against another",
    sql: `select quarter(day), ${NET} from r where quarter(day) in (1, 2) group by 1 order by 1`,
    want: [
      ["1", money(where((e) => e.month <= 3))],
      ["2", money(where((e) => e.month > 3 && e.month <= 6))],
    ],
  },
  {
    ask: "sites with no activity in some month",
    sql: `select s.site, m.month from (select distinct site from r) s, range(1, 13) m(month)
          where not exists (select 1 from r where r.site = s.site and month(r.day) = m.month)
          order by 1, 2`,
    want: SITES.flatMap((site) =>
      MONTHS.filter((m) => !entries.some((e) => e.site === site && e.month === m)).map((m) => [
        site,
        String(m),
      ]),
    ),
  },
  {
    ask: "sites over budget by more than 10%, across two files",
    sql: `select s.site, s.net, b.amount
          from (select site, ${NET} as net from r group by 1) s
          full join (select "Site" as site, cast("Budget" as decimal(18,2)) as amount from budget) b
            on lower(trim(s.site)) = lower(trim(b.site))
          where s.net > b.amount * 1.1 order by 1`,
    want: overBudget.map(({ site, cents }) => [
      site,
      money(cents),
      money(budgets[SITES.indexOf(site)]?.cents ?? Number.NaN),
    ]),
  },
];

// ── Asking them ──────────────────────────────────────────────────────────

let dataDir: string;
let env: ReturnType<typeof plugin>;
let caller: ReturnType<typeof datasetsCaller>;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "datasets-questions-"));
  env = plugin({ dataDir });
  caller = datasetsCaller(env);
  await caller.load("gl_csv", asCsv(ledgerRows()));
  await caller.load("gl_xlsx", asXlsx(ledgerRows()), XLSX_TYPE);
  const budget = budgets.map((b) => `${b.site},${money(b.cents)}`);
  await caller.load("budget", `Site,Budget\n${budget.join("\n")}\n`);
});

afterAll(() => {
  env?.stop();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

describe.each(["gl_csv", "gl_xlsx"])("the acceptance questions over %s", (id) => {
  const file = `files://${id}`;
  let dateFormat: string;

  beforeAll(async () => {
    const d = await caller.person("describe", { file });
    expect(d.columns[0]).toMatchObject({ name: "Date", looksLike: "date" });
    dateFormat = d.columns[0].formats[0];
  });

  /** The records alone, typed: what the guide tells an agent to build first. */
  const records = () => {
    const amount = (c: string) => `try_cast(replace("${c}", ',', '') as decimal(18,2))`;
    return `r as (select try_strptime("Date", '${dateFormat}') as day, "Journal" as journal,
        "Site" as site, "Description" as text, ${amount("Debit")} as debit,
        ${amount("Credit")} as credit
      from ledger where "Date" is not null and "Site" is not null)`;
  };
  const tables = [
    { name: "ledger", file },
    { name: "budget", file: "files://budget" },
  ];

  it("describe shows the header, every row, and each total and balance row as odd", async () => {
    const d = await caller.person("describe", { file });
    expect(d.headerRow).toBe(4);
    expect(d.rows).toBe(entries.length + 14);
    expect(d.oddRowCount).toBe(14);
    expect(d.columns.map((c: { name: string }) => c.name)).toEqual([
      "Date",
      "Journal",
      "Site",
      "Description",
      "column_5",
      "Debit",
      "Credit",
    ]);
  });

  it.each(QUESTIONS.map((q) => [q.ask, q] as const))("%s", async (_ask, { sql, want }) => {
    expect(want.length).toBeGreaterThan(0);
    const answer = await caller.person("query", { tables, sql: `with ${records()} ${sql}` });
    expect(answer.error).toBeUndefined();
    expect(answer.rows).toEqual(want);
  });
});
