/**
 * Tool usage: what a run's tool calls reported using, as the host summed it and sent it in
 * the outcome (`run_outcome.toolUsage`, CONTRACT.md §8). The host meters; this plugin stores
 * the rows and sums them for a batch item (across its reruns) and a batch.
 *
 * A row is one (server, meter, unit, cost currency or none). Quantities and costs are
 * non-negative decimal strings, summed exactly here, never through a float, never across a
 * unit or a currency, and never converted. Tool cost stays out of `costUsd`.
 */

/** One row of a run's tool usage. */
export interface ToolUsageRow {
  server: string;
  meter: string;
  unit: string;
  quantity: string;
  cost?: { amount: string; unit: string };
  entries: number;
  unpricedEntries: number;
}

const DECIMAL = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;

/** A decimal as an integer and the number of digits after its point. */
function toFixed(text: string): { digits: bigint; scale: number } | null {
  if (!DECIMAL.test(text)) return null;
  const [whole = "0", fraction = ""] = text.split(".");
  return { digits: BigInt(`${whole}${fraction}`), scale: fraction.length };
}

function written(digits: bigint, scale: number): string {
  const raw = digits.toString().padStart(scale + 1, "0");
  const whole = raw.slice(0, raw.length - scale);
  const fraction = raw.slice(raw.length - scale).replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

/** The exact sum of two non-negative decimal strings. One that is not a decimal adds nothing. */
export function addDecimal(a: string, b: string): string {
  const x = toFixed(a);
  const y = toFixed(b);
  if (!x) return y ? written(y.digits, y.scale) : "0";
  if (!y) return written(x.digits, x.scale);
  const scale = Math.max(x.scale, y.scale);
  const lift = (f: { digits: bigint; scale: number }) => f.digits * 10n ** BigInt(scale - f.scale);
  return written(lift(x) + lift(y), scale);
}

function keyOf(row: ToolUsageRow): string {
  return JSON.stringify([row.server, row.meter, row.unit, row.cost?.unit ?? null]);
}

function copy(row: ToolUsageRow): ToolUsageRow {
  return { ...row, ...(row.cost ? { cost: { ...row.cost } } : {}) };
}

/**
 * Every row of `lists` summed per (server, meter, unit, currency), in the order each was first
 * seen. Undefined when there is none, so a record or a view without usage carries no field.
 */
export function sumToolUsage(
  ...lists: ReadonlyArray<readonly ToolUsageRow[] | undefined>
): ToolUsageRow[] | undefined {
  const rows = new Map<string, ToolUsageRow>();
  for (const list of lists) {
    for (const row of list ?? []) {
      const key = keyOf(row);
      const seen = rows.get(key);
      if (!seen) {
        rows.set(key, copy(row));
        continue;
      }
      seen.quantity = addDecimal(seen.quantity, row.quantity);
      if (seen.cost && row.cost) seen.cost.amount = addDecimal(seen.cost.amount, row.cost.amount);
      seen.entries += row.entries;
      seen.unpricedEntries += row.unpricedEntries;
    }
  }
  return rows.size > 0 ? [...rows.values()] : undefined;
}
