import type { DeliveryOfferDeclaration, HostManifestMeta } from "../runtime/types.ts";

/**
 * The deliveries a server offers (`ai.nimblebrain/host` `deliveries`), checked.
 *
 * An offer is server-authored text a person reads on a task's page, and the
 * call a task makes if that person turns it on, so every field is checked
 * here and a malformed offer is dropped, never fatal: the rest survive and
 * the connector works without them. Nothing here qualifies `tool`: the reader
 * that knows the connector's server name does (`<server>__<tool>`), which is
 * what keeps an offer to the declaring server's own tools.
 */

/** The most offers one server makes; the rest are dropped. */
export const MAX_DELIVERY_OFFERS = 8;
/** The longest label and description kept. */
const LABEL_MAX = 64;
const DESCRIPTION_MAX = 200;
/** The largest serialized `input`: the tasks contract's bound on a target's input. */
const MAX_INPUT_BYTES = 16 * 1024;

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
/** A bare tool name: no separator, no glob, no whitespace. */
const BARE_TOOL_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
/** The placeholders a delivery's input may use (tasks contract §4). */
const PLACEHOLDERS: ReadonlySet<string> = new Set(["task", "headline", "output", "link"]);
const PLACEHOLDER_RE = /\{\{\s*([^}]*?)\s*\}\}/g;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Each string in a JSON value, keys included. */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      out.push(key);
      strings(item, out);
    }
  }
  return out;
}

/** Whether every `{{name}}` in the input is one of the four placeholders. */
function placeholdersKnown(input: Record<string, unknown>): boolean {
  for (const text of strings(input)) {
    for (const [, name] of text.matchAll(PLACEHOLDER_RE)) {
      if (!PLACEHOLDERS.has(name ?? "")) return false;
    }
  }
  return true;
}

function serializedBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

/** Whether a declared `input` is an object within the bound, using only the four placeholders. */
function inputAllowed(input: unknown): input is Record<string, unknown> {
  return isRecord(input) && serializedBytes(input) <= MAX_INPUT_BYTES && placeholdersKnown(input);
}

/** One offer, checked and copied, or null when it is malformed. */
function offerOf(raw: unknown): DeliveryOfferDeclaration | null {
  if (!isRecord(raw)) return null;
  const { id, label, tool, input, description } = raw;
  if (typeof id !== "string" || !ID_RE.test(id)) return null;
  if (typeof label !== "string" || label.trim() === "") return null;
  if (typeof tool !== "string" || !BARE_TOOL_RE.test(tool) || tool.includes("__")) return null;
  if (input !== undefined && !inputAllowed(input)) return null;
  return {
    id,
    label: label.trim().slice(0, LABEL_MAX),
    tool,
    ...(input !== undefined ? { input: structuredClone(input) } : {}),
    ...(typeof description === "string" && description.trim()
      ? { description: description.trim().slice(0, DESCRIPTION_MAX) }
      : {}),
  };
}

/**
 * The offers a host block declares: each one checked, a repeated `id` dropped
 * (the first stands), at most {@link MAX_DELIVERY_OFFERS}. Empty when the block
 * declares none or none is valid.
 */
export function parseDeliveryOffers(
  host: HostManifestMeta | undefined,
): DeliveryOfferDeclaration[] {
  const raw: unknown = host?.deliveries;
  if (!Array.isArray(raw)) return [];
  const out: DeliveryOfferDeclaration[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const offer = offerOf(item);
    if (!offer || seen.has(offer.id)) continue;
    seen.add(offer.id);
    out.push(offer);
    if (out.length === MAX_DELIVERY_OFFERS) break;
  }
  return out;
}
