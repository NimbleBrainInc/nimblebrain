/**
 * Tool usage as the screen words it: what a run's, an item's or a batch's tool calls
 * reported using, one row per server, meter, unit and currency, as the plugin returns it.
 * Quantities and costs are decimal strings, shown as written: never summed or rounded
 * through a float here.
 */

import type { ToolUsageRow } from "../types.ts";

/** The units 1.0 defines, in their plural. Another unit is shown as written. */
const PLURAL: Record<string, string> = {
  request: "requests",
  result: "results",
  page: "pages",
  token: "tokens",
  check: "checks",
  second: "seconds",
  byte: "bytes",
};

/** "3 requests", "1 page", "0.5 seconds". */
export function quantityText(row: Pick<ToolUsageRow, "quantity" | "unit">): string {
  const unit = row.quantity === "1" ? row.unit : (PLURAL[row.unit] ?? row.unit);
  return `${row.quantity} ${unit}`;
}

/** "acme-search · search.request · 3 requests". */
export function toolUsageLine(row: ToolUsageRow): string {
  return `${row.server} · ${row.meter} · ${quantityText(row)}`;
}

/**
 * A cost in its own currency, from its decimal string: "$0.0042", "€1.20". Intl reads a
 * string as an exact decimal, so no digit is lost to a float; every digit the string has is
 * shown. A code Intl does not know, or a scale past what this engine's Intl formats, is
 * shown as written, "0.42 XTS" style.
 */
export function moneyText(cost: { amount: string; unit: string }): string {
  const scale = cost.amount.split(".")[1]?.length ?? 0;
  try {
    const base = new Intl.NumberFormat(undefined, { style: "currency", currency: cost.unit });
    const min = base.resolvedOptions().minimumFractionDigits ?? 0;
    const fmt = new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: cost.unit,
      minimumFractionDigits: min,
      maximumFractionDigits: Math.max(min, scale),
    });
    // Intl formats a numeric string as the exact decimal it writes.
    return fmt.format(cost.amount as `${number}`);
  } catch {
    return `${cost.amount} ${cost.unit}`;
  }
}
