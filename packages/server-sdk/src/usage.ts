/**
 * Reporting what a tool call used, on the call's own result.
 *
 * A host asks for a report by sending `_meta["ai.nimblebrain/usage"] = {}` on a
 * `tools/call`; a server answers on the result's `_meta` under the same key: one
 * entry per meter the call used, each a non-negative decimal quantity of a unit
 * from a closed list, and what the provider said it cost when it said so. The
 * shape is `schemas/usage/v1/usage.schema.json`; the decision is ADR-0084.
 *
 * Plain values only, no MCP library: a server collects its entries while the
 * call runs and passes them, with the request's `_meta`, to {@link withUsage}
 * on the result it returns.
 */

/** The `_meta` key a host asks for a report under, and a server answers it under. */
export const USAGE_META_KEY = "ai.nimblebrain/usage";

/** What one of a quantity is. The schema holds the same closed list. */
export const USAGE_UNITS = [
  "request",
  "result",
  "page",
  "token",
  "check",
  "second",
  "byte",
] as const;

export type UsageUnit = (typeof USAGE_UNITS)[number];
export type UsageStatus = "final" | "estimated";

/** One thing a call used, as a server records it. */
export interface UsageEntry {
  /** A dotted lowercase name for what was used, never an upstream vendor's name, product or unit. */
  meter: string;
  /** A finite, non-negative number, or its decimal string. */
  quantity: number | string;
  unit: UsageUnit;
  /** `final` (the default) when the provider said so; `estimated` when the server counted it. */
  status?: UsageStatus;
  /** What the provider said the entry cost, only when it returned it; `unit` is an ISO 4217 code. */
  cost?: { amount: number | string; unit: string };
}

export interface UsageReportItem {
  meter: string;
  quantity: string;
  unit: UsageUnit;
  status: UsageStatus;
  cost?: { amount: string; unit: string };
}

export interface UsageReport {
  items: UsageReportItem[];
}

const MAX_ITEMS = 16;
const MAX_DECIMAL_CHARS = 32;
const METER = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;
const CURRENCY = /^[A-Z]{3}$/;
const DECIMAL = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;

/** A decimal as an integer and the number of digits after its point. */
interface Fixed {
  digits: bigint;
  scale: number;
}

/** A number's shortest decimal form, written out in full where JavaScript would use an exponent. */
function plain(value: number): string {
  const [mantissa = "", exponent] = String(value).split("e");
  if (exponent === undefined) return mantissa;
  const shift = Number(exponent);
  // Past the schema's length either way; never build the string.
  if (Math.abs(shift) > MAX_DECIMAL_CHARS) return "";
  const [whole = "", fraction = ""] = mantissa.split(".");
  const digits = `${whole}${fraction}`;
  const point = whole.length + shift;
  if (point <= 0) return `0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return `${digits}${"0".repeat(point - digits.length)}`;
  return `${digits.slice(0, point)}.${digits.slice(point)}`;
}

/**
 * A finite, non-negative number or numeric string as a {@link Fixed}, or null.
 * Null too when the figure, written out, is longer than the schema allows.
 */
function toFixed(value: number | string): Fixed | null {
  let text: string;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) return null;
    text = plain(value);
  } else {
    text = value.trim();
  }
  if (text.includes(".")) text = text.replace(/0+$/, "").replace(/\.$/, "");
  const normalized = text.replace(/^0+(?=\d)/, "");
  if (normalized.length > MAX_DECIMAL_CHARS || !DECIMAL.test(normalized)) return null;
  const [whole, fraction = ""] = normalized.split(".");
  return { digits: BigInt(`${whole}${fraction}`), scale: fraction.length };
}

function add(a: Fixed, b: Fixed): Fixed {
  const scale = Math.max(a.scale, b.scale);
  const lift = (x: Fixed) => x.digits * 10n ** BigInt(scale - x.scale);
  return { digits: lift(a) + lift(b), scale };
}

/** The schema's decimal string for `x`, or null when it is too long. */
function wire(x: Fixed): string | null {
  const raw = x.digits.toString().padStart(x.scale + 1, "0");
  const whole = raw.slice(0, raw.length - x.scale);
  const fraction = raw.slice(raw.length - x.scale).replace(/0+$/, "");
  const text = fraction ? `${whole}.${fraction}` : whole;
  return text.length <= MAX_DECIMAL_CHARS ? text : null;
}

/** Whether a request's `_meta` asked for a usage report. */
export function usageAsked(meta: unknown): boolean {
  if (typeof meta !== "object" || meta === null) return false;
  const value = (meta as Record<string, unknown>)[USAGE_META_KEY];
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface Total {
  item: Pick<UsageReportItem, "meter" | "unit" | "status">;
  quantity: Fixed;
  cost?: Fixed;
  currency?: string;
}

/** Throw on an entry a programmer got wrong; return its status. */
function checked(entry: UsageEntry): UsageStatus {
  if (entry.meter.length > 64 || !METER.test(entry.meter)) {
    throw new Error(`usageReport: meter "${entry.meter}" is not a dotted lowercase name`);
  }
  if (!(USAGE_UNITS as readonly string[]).includes(entry.unit)) {
    throw new Error(`usageReport: unit "${entry.unit}" is not one of ${USAGE_UNITS.join(", ")}`);
  }
  const status = entry.status ?? "final";
  if (status !== "final" && status !== "estimated") {
    throw new Error(`usageReport: status "${status}" is not final or estimated`);
  }
  if (entry.cost && !CURRENCY.test(entry.cost.unit)) {
    throw new Error(`usageReport: cost unit "${entry.cost.unit}" is not an ISO 4217 code`);
  }
  return status;
}

/** Add one entry to the totals, or leave it out when its figure is not a usable number. */
function accumulate(totals: Map<string, Total>, entry: UsageEntry, status: UsageStatus): void {
  const quantity = toFixed(entry.quantity);
  const cost = entry.cost ? toFixed(entry.cost.amount) : undefined;
  if (!quantity || cost === null) return;
  const currency = entry.cost?.unit;
  const key = JSON.stringify([entry.meter, entry.unit, status, currency ?? null]);
  const total = totals.get(key);
  if (!total) {
    const item = { meter: entry.meter, unit: entry.unit, status };
    totals.set(key, cost ? { item, quantity, cost, currency } : { item, quantity });
    return;
  }
  total.quantity = add(total.quantity, quantity);
  if (total.cost && cost) total.cost = add(total.cost, cost);
}

/** A total as a report item, or null when a figure is too long to write. */
function written({ item, quantity, cost, currency }: Total): UsageReportItem | null {
  const q = wire(quantity);
  const a = cost ? wire(cost) : undefined;
  if (q === null || a === null) return null;
  return a !== undefined && currency
    ? { ...item, quantity: q, cost: { amount: a, unit: currency } }
    : { ...item, quantity: q };
}

/**
 * The report for a call's entries, or null when there is nothing to report.
 *
 * Entries of one meter, unit, status and cost unit are summed; an entry with a
 * cost and one without are kept apart. A meter, unit, status or cost unit
 * outside the rules is a programming error and throws. A quantity or cost that
 * is not a finite, non-negative number, or is longer than the schema's 32
 * characters written out, is left out, so a bad provider figure never fails the
 * call. Sums are exact. At most 16 items are kept.
 */
export function usageReport(entries: readonly UsageEntry[]): UsageReport | null {
  const totals = new Map<string, Total>();
  for (const entry of entries) accumulate(totals, entry, checked(entry));
  const items = [...totals.values()]
    .map(written)
    .filter((item): item is UsageReportItem => item !== null);
  return items.length > 0 ? { items: items.slice(0, MAX_ITEMS) } : null;
}

/**
 * `result` with the report for `entries` on its `_meta`, when `requestMeta` asked
 * for one and there is something to report; otherwise `result` unchanged. Pass a
 * call's final result, never a task handle or a request for input: what a task
 * used is reported on the result it completes with.
 */
export function withUsage<T extends { _meta?: Record<string, unknown> }>(
  result: T,
  requestMeta: unknown,
  entries: readonly UsageEntry[],
): T {
  if (!usageAsked(requestMeta)) return result;
  const report = usageReport(entries);
  if (!report) return result;
  return { ...result, _meta: { ...result._meta, [USAGE_META_KEY]: report } };
}
