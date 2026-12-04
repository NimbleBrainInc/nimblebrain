/**
 * The host context: who is calling (the principal) and the scope a call is walled to, as
 * a NimbleBrain host stamps it on every request it sends to a plugin server, at
 * `params._meta["ai.nimblebrain/context"]`. The rules are `contracts/host-context/CONTEXT.md`;
 * the shape is `schemas/host-context/v1/host-context.schema.json`, and this reader accepts
 * exactly what that schema accepts.
 *
 * Reading is not trusting: a server reads the context only from an authenticated host
 * transport (stdio, or HTTP with the host's credential).
 */

/** Who is calling: the host's own code, or a person directly or through an agent or app. */
export type Principal = "host" | "person";

/** The host context as the schema defines it. */
export interface HostContext {
  principal: Principal;
  workspaceId?: string;
  ownerId?: string;
  /** The conversation the call is made inside, during a chat turn. */
  conversationId?: string;
  /** The unattended run the call is made inside, or that a host call is made for. */
  runId?: string;
  /** True when the call is made inside an unattended run, with no person present. */
  unattended?: boolean;
  /**
   * The host's clock when it sent the request, an RFC 3339 instant in UTC (`Z`). A decision a
   * contract assigns to the call's `now` is taken on it, never on the server's own clock.
   */
  now?: string;
  /**
   * The version of the server's contract the host binds it under, `major.minor`. The server
   * answers nothing it does not define, and refuses a call whose version it does not meet
   * (`contractVersionMet`).
   */
  contractVersion?: string;
}

/**
 * The context a call is served under: the host context it carries, or `{}` when it carries
 * none. Every field may be absent: a call with no context names no principal and has no scope.
 */
export type CallContext = Partial<HostContext>;

/** The request metadata key the host context travels under. */
export const HOST_CONTEXT_META_KEY = "ai.nimblebrain/context";

const OPTIONAL_STRINGS = ["workspaceId", "ownerId", "conversationId", "runId"] as const;

/** The schema's `now`: an RFC 3339 instant in UTC, `Z` only, fractional seconds allowed. */
const NOW_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;

/** The schema's `contractVersion`: `major.minor`, each a decimal with no leading zero. */
const VERSION_PATTERN = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

/** A `contractVersion` the schema accepts. */
function isVersion(value: unknown): value is string {
  return typeof value === "string" && VERSION_PATTERN.test(value);
}

/** A non-empty string no longer than `max`. */
function isText(value: unknown, max = Number.POSITIVE_INFINITY): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

/** The context's optional fields, or undefined when one fails the schema. */
function optionalFields(r: Record<string, unknown>): Omit<HostContext, "principal"> | undefined {
  const out: Omit<HostContext, "principal"> = {};
  for (const field of OPTIONAL_STRINGS) {
    const value = r[field];
    if (value === undefined) continue;
    if (!isText(value)) return undefined;
    out[field] = value;
  }
  if (r.now !== undefined) {
    if (typeof r.now !== "string" || !NOW_PATTERN.test(r.now)) return undefined;
    out.now = r.now;
  }
  const version = r.contractVersion;
  if (version !== undefined && !isVersion(version)) return undefined;
  if (version !== undefined) out.contractVersion = version;
  if (r.unattended !== undefined) {
    if (typeof r.unattended !== "boolean") return undefined;
    out.unattended = r.unattended;
  }
  return out;
}

/**
 * The host context in a request's `params._meta`, or undefined when there is none or the
 * value fails the schema (a value that fails it is no context). Unknown fields are ignored.
 */
export function readHostContext(meta: unknown): HostContext | undefined {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return undefined;
  const raw = (meta as Record<string, unknown>)[HOST_CONTEXT_META_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (r.principal !== "host" && r.principal !== "person") return undefined;
  const fields = optionalFields(r);
  return fields ? { principal: r.principal, ...fields } : undefined;
}

/** Whether the call is the host's own. A call that names no principal is not. */
export function isHost(ctx: CallContext): boolean {
  return ctx.principal === "host";
}

/**
 * Whether a server at contract version `own` meets the call's `contractVersion`: the same
 * major, and a minor no higher than its own. A call with none is met (it is answered as at the
 * major's first minor). A server refuses a call it does not meet before any tool runs, with a
 * JSON-RPC error `-32602` whose `data.code` is {@link VERSION_UNSUPPORTED}
 * (`contracts/host-context/CONTEXT.md` §8).
 */
export function contractVersionMet(own: string, ctx: CallContext): boolean {
  const asked = ctx.contractVersion;
  if (asked === undefined) return true;
  const [ownMajor, ownMinor] = own.split(".").map(Number);
  const [major, minor] = asked.split(".").map(Number);
  return major === ownMajor && (minor ?? 0) <= (ownMinor ?? 0);
}

/** The `data.code` of the JSON-RPC refusal of a call whose `contractVersion` a server does not meet. */
export const VERSION_UNSUPPORTED = "version_unsupported";
