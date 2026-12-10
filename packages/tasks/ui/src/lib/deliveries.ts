/**
 * A task's deliveries as its page shows and changes them: the targets in its
 * `deliver` (CONTRACT.md §5.9), the deliveries the host says the workspace's
 * connectors offer (the `deliveries` host-context key), and how each run's
 * targets ended. Nothing here names a connector or a tool: an offer is the
 * host's, and a target the person's or the agent's.
 */

import type { DeliverTarget, DeliveryOffer, RunDelivery, TaskDetail } from "../types.ts";

/**
 * The offers in a host context's `deliveries`, each with the fields the page
 * needs, or undefined when the host sends no list (another host, or a mount
 * that is not this app's page), which the page tells apart from none offered.
 */
export function readOffers(raw: unknown): DeliveryOffer[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.flatMap((o): DeliveryOffer[] => {
    if (!o || typeof o !== "object") return [];
    const { id, connector, label, description, tool, input } = o as Record<string, unknown>;
    if (typeof id !== "string" || typeof tool !== "string" || typeof label !== "string") return [];
    const isInput = !!input && typeof input === "object" && !Array.isArray(input);
    return [
      {
        id,
        connector: typeof connector === "string" ? connector : tool.split("__")[0] || tool,
        label,
        ...(typeof description === "string" ? { description } : {}),
        tool,
        ...(isInput ? { input: input as Record<string, unknown> } : {}),
      },
    ];
  });
}

/** A JSON value with object keys sorted, so two inputs compare by content. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

/** Whether two targets make the same call: the same tool and the same input, key order aside. */
export function sameTarget(a: DeliverTarget, b: DeliverTarget): boolean {
  return (
    a.tool === b.tool &&
    JSON.stringify(canonical(a.input ?? {})) === JSON.stringify(canonical(b.input ?? {}))
  );
}

/** The target an offer writes into `deliver`. */
export function targetOf(offer: DeliveryOffer): DeliverTarget {
  return { tool: offer.tool, ...(offer.input ? { input: offer.input } : {}) };
}

/** Whether an `allowedTools` entry matches `name` by the host's glob grammar: `*` is any run of characters. */
function globMatches(entry: string, name: string): boolean {
  if (!entry.includes("*")) return entry === name;
  const source = entry.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${source}$`).test(name);
}

/** Whether some entry of `allowedTools` lets the task's runs, and so its deliveries, reach `tool`. */
export function toolsCover(allowedTools: readonly string[], tool: string): boolean {
  return allowedTools.some((entry) => globMatches(entry, tool));
}

/** One offer on a task's page, and whether the task delivers through it. */
export interface OfferRow {
  offer: DeliveryOffer;
  on: boolean;
}

/** A target no offer makes (one the agent wrote), with its place in `deliver`. */
export interface OtherRow {
  target: DeliverTarget;
  index: number;
}

/**
 * The page's rows: each offer with whether the task delivers through it, then
 * every target in `deliver` that no offer makes, in their order.
 */
export function deliveryRows(
  deliver: readonly DeliverTarget[] | undefined,
  offers: readonly DeliveryOffer[],
): { offers: OfferRow[]; others: OtherRow[] } {
  const targets = deliver ?? [];
  return {
    offers: offers.map((offer) => ({
      offer,
      on: targets.some((t) => sameTarget(t, targetOf(offer))),
    })),
    others: targets
      .map((target, index) => ({ target, index }))
      .filter(({ target }) => !offers.some((o) => sameTarget(target, targetOf(o)))),
  };
}

/** The `update` manifest a change to `deliver` sends: `null` once nothing is left. */
function deliverPatch(targets: DeliverTarget[]): { deliver: DeliverTarget[] | null } {
  return { deliver: targets.length > 0 ? targets : null };
}

/**
 * The `update` manifest that turns an offer on: its target appended to
 * `deliver`, and `allowedTools` stated, with the offer's tool added when no
 * entry covers it. Stating the list is what records the person's run consent
 * for it (§9), so the delivery is not denied at the first run.
 */
export function turnOnManifest(
  d: Pick<TaskDetail, "deliver" | "allowedTools">,
  offer: DeliveryOffer,
): { deliver: DeliverTarget[] | null; allowedTools: string[] } {
  const targets = d.deliver ?? [];
  const target = targetOf(offer);
  const next = targets.some((t) => sameTarget(t, target)) ? targets : [...targets, target];
  const tools = toolsCover(d.allowedTools, offer.tool)
    ? d.allowedTools
    : [...d.allowedTools, offer.tool];
  return { ...deliverPatch([...next]), allowedTools: [...tools] };
}

/**
 * The `update` manifest that removes one target: every entry that makes the
 * same call goes, the rest stay in order. `allowedTools` is left as it is: a
 * tool there may have been the person's before the delivery was.
 */
export function removeManifest(
  d: Pick<TaskDetail, "deliver">,
  target: DeliverTarget,
): { deliver: DeliverTarget[] | null } {
  return deliverPatch((d.deliver ?? []).filter((t) => !sameTarget(t, target)));
}

/**
 * A run's delivery by the tool it called (its record names no input): the
 * label of the offer that calls that tool, else the tool.
 */
export function toolWords(tool: string, offers: readonly DeliveryOffer[]): string {
  const offer = offers.find((o) => o.tool === tool);
  return offer ? `${offer.label} (${offer.connector})` : tool;
}

/** Why a delivery did not happen, for the host's classes a person can act on; else the class itself. */
const ERROR_WORDS: Record<string, string> = {
  consent_missing: "the task's tools have not been approved since it was set up",
  tool_not_consented: "the task's tools do not include it",
  owner_not_member: "the task's owner is no longer a member of this workspace",
  unknown_tool_source: "its connector is not installed here now",
  connector_grant_denied: "its connector is not turned on here",
  workspace_admin_required: "only a workspace admin may use it",
  tool_permission_denied: "a permission refused it",
  tool_not_allowed: "it is not allowed in scheduled runs",
  host_only_tool: "it is not allowed in scheduled runs",
  input_too_large: "the result was too large to send",
  interrupted: "it was interrupted",
  timeout: "the tool did not answer in time",
  tool_error: "the tool reported an error",
  internal: "something went wrong on the host",
};

/** How one run's target ended, in a word, a tone and, unless delivered, why. */
export function outcomeWords(d: RunDelivery): {
  word: string;
  tone: "success" | "warning" | "danger" | "muted";
  why?: string;
} {
  const why = d.error ? (ERROR_WORDS[d.error] ?? d.error) : undefined;
  switch (d.status) {
    case "delivered":
      return { word: "Delivered", tone: "success" };
    case "failed":
      return { word: "Failed", tone: "danger", ...(why ? { why } : {}) };
    case "denied":
      return { word: "Not allowed", tone: "warning", ...(why ? { why } : {}) };
    case "skipped":
      return { word: "Skipped", tone: "muted", ...(why ? { why } : {}) };
    default:
      return { word: d.status, tone: "muted", ...(why ? { why } : {}) };
  }
}
