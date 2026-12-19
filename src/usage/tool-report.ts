/**
 * The one reader of a tool call's usage report (ADR-0084).
 *
 * A server reports what a call used on the result's `_meta` under
 * {@link USAGE_META_KEY}, answering a `tools/call` whose request `_meta`
 * carried the same key. The report is the server's claim, accepted from the
 * wire because it grants nothing: it is validated against the published schema
 * (`schemas/usage/v1/usage.schema.json`), a malformed one is dropped whole, and
 * a field the schema does not name is ignored. Every string in it is shown as
 * text, never interpreted.
 *
 * The report never reaches a model or another client: every door that hands a
 * result on strips the key with {@link withoutUsageReport}.
 *
 * Imports nothing from the runtime, so the engine and every door can use it.
 */

import type { ValidateFunction } from "ajv";
import Ajv2020 from "ajv/dist/2020";
import usageSchema from "../../schemas/usage/v1/usage.schema.json";
import { log } from "../observability/log.ts";
import { splitInnerToolName } from "../util/tool-name.ts";
import type { RunToolUsage, ToolUsageItem } from "./types.ts";

/**
 * The `_meta` key a host asks for a report under and a server answers under.
 * The same string as the server SDK's `USAGE_META_KEY`, which the kernel does
 * not import; a unit test holds the two equal.
 */
export const USAGE_META_KEY = "ai.nimblebrain/usage";

let validator: ValidateFunction | undefined;

function validate(value: unknown): boolean {
  validator ??= new Ajv2020({ allErrors: true, strict: false }).compile(usageSchema);
  return validator(value);
}

/**
 * The entries of the report in `meta`, or null when there is none or it is
 * malformed. Only the schema's known fields are kept.
 */
export function readUsageReport(meta: unknown): ToolUsageItem[] | null {
  if (typeof meta !== "object" || meta === null) return null;
  const report = (meta as Record<string, unknown>)[USAGE_META_KEY];
  if (report === undefined) return null;
  if (!validate(report)) {
    log.debug("mcp", "malformed usage report dropped", {
      errors: validator?.errors?.slice(0, 3).map((e) => `${e.instancePath} ${e.message}`),
    });
    return null;
  }
  return (report as { items: ToolUsageItem[] }).items.map((item) => ({
    meter: item.meter,
    quantity: item.quantity,
    unit: item.unit,
    status: item.status,
    ...(item.cost ? { cost: { amount: item.cost.amount, unit: item.cost.unit } } : {}),
  }));
}

/**
 * `meta` without the usage report: the same object when it carries none, and
 * `undefined` when the report was all it held.
 */
export function withoutUsageReport(
  meta: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!meta || !(USAGE_META_KEY in meta)) return meta;
  const { [USAGE_META_KEY]: _report, ...rest } = meta;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

/** A request `_meta` that asks the server for a usage report, keeping what it carried. */
export function askingForUsage(meta: Record<string, unknown> | undefined): Record<string, unknown> {
  return { ...meta, [USAGE_META_KEY]: {} };
}

// ---------------------------------------------------------------------------
// Exact decimal sums
// ---------------------------------------------------------------------------

/** A decimal as an integer and the number of digits after its point. */
interface Fixed {
  digits: bigint;
  scale: number;
}

const DECIMAL = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;

function toFixed(text: string): Fixed | null {
  if (!DECIMAL.test(text)) return null;
  const [whole = "0", fraction = ""] = text.split(".");
  return { digits: BigInt(`${whole}${fraction}`), scale: fraction.length };
}

function written(x: Fixed): string {
  const raw = x.digits.toString().padStart(x.scale + 1, "0");
  const whole = raw.slice(0, raw.length - x.scale);
  const fraction = raw.slice(raw.length - x.scale).replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

/**
 * The exact sum of two non-negative decimal strings, never through a float.
 * A string that is not one (a hand-edited ledger line) adds nothing.
 */
export function addDecimal(a: string, b: string): string {
  const x = toFixed(a);
  const y = toFixed(b);
  if (!x) return y ? written(y) : "0";
  if (!y) return written(x);
  const scale = Math.max(x.scale, y.scale);
  const lift = (f: Fixed) => f.digits * 10n ** BigInt(scale - f.scale);
  return written({ digits: lift(x) + lift(y), scale });
}

// ---------------------------------------------------------------------------
// A run's tool usage
// ---------------------------------------------------------------------------

/** What one row of a run's tool usage sums: an entry as a report or a ledger line holds it. */
type MeteredEntry = Pick<ToolUsageItem, "meter" | "quantity" | "unit" | "cost">;

/** Sums report entries into a run's tool usage rows, in the order each row was first seen. */
export interface ToolUsageTally {
  add(server: string, entry: MeteredEntry): void;
  /**
   * Add what one call's server reported (`tool.done`'s `usage`), under the
   * server its name's source prefix names. A held call ran nothing, so it adds nothing.
   */
  addCall(call: { name: string; usage?: readonly MeteredEntry[]; held?: unknown }): void;
  /** The rows so far, each a copy. */
  list(): RunToolUsage[];
}

/**
 * A tally of a run's tool usage: one row per (server, meter, unit, cost
 * currency or none), its quantity and cost summed exactly ({@link addDecimal}).
 * A row never mixes units or currencies, and nothing is converted.
 */
export function createToolUsageTally(): ToolUsageTally {
  const rows = new Map<string, RunToolUsage>();
  const tally: ToolUsageTally = {
    addCall(call) {
      if (!call.usage || call.held) return;
      const { sourcePrefix: server } = splitInnerToolName(call.name);
      for (const entry of call.usage) tally.add(server, entry);
    },
    add(server, entry) {
      const currency = entry.cost?.unit ?? null;
      const key = JSON.stringify([server, entry.meter, entry.unit, currency]);
      const row = rows.get(key);
      if (!row) {
        rows.set(key, {
          server,
          meter: entry.meter,
          unit: entry.unit,
          quantity: addDecimal("0", entry.quantity),
          ...(entry.cost
            ? { cost: { amount: addDecimal("0", entry.cost.amount), unit: entry.cost.unit } }
            : {}),
          entries: 1,
          unpricedEntries: entry.cost ? 0 : 1,
        });
        return;
      }
      row.quantity = addDecimal(row.quantity, entry.quantity);
      if (row.cost && entry.cost) row.cost.amount = addDecimal(row.cost.amount, entry.cost.amount);
      row.entries += 1;
      if (!entry.cost) row.unpricedEntries += 1;
    },
    list: () =>
      [...rows.values()].map((row) => ({ ...row, ...(row.cost ? { cost: { ...row.cost } } : {}) })),
  };
  return tally;
}
