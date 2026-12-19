/**
 * The single site that records one priced LLM call, one tool call's usage
 * report (`recordToolUsage`, ADR-0084), and one completed connector call
 * (`recordToolCall`).
 *
 * Every call path that spends tokens goes through here. A new one that does not
 * is invisible to cost accounting by construction — which is the defect this
 * module exists to prevent, and which the runtime has already hit four times
 * (task runs, sub-agent runs, background briefing refresh, and deleted
 * workspaces all spent money no in-product surface showed).
 *
 * Two rules hold this together:
 *
 *  1. **Attribution is derived, never asserted.** `origin` comes from the
 *     ambient request context, not from the caller. A caller that names its own
 *     origin is a caller that can be wrong about it, and the wrongness is
 *     silent — a mislabeled call still increments a counter, it just increments
 *     the wrong one.
 *  2. **`recordLlmUsage` is reachable only from here**, enforced by
 *     `scripts/check-usage-record.ts`. That is what makes rule 1 structural
 *     rather than a convention someone has to remember.
 *
 * Lives in `src/usage/` rather than beside the Prometheus counters because
 * "what a priced call is and who it was for" is a kernel accounting concern.
 * `api/metrics.ts` owns the wire format and stays a pure sink: it takes labels
 * and increments, and knows nothing about request scoping.
 */
import { type LlmUsageSource, recordLlmUsage, recordToolUsageReport } from "../api/metrics.ts";
import {
  type ConnectorIdentity,
  connectorSourceOwner,
} from "../connectors/catalog/connector-identity.ts";
import { log } from "../observability/log.ts";
import { getRequestContext } from "../runtime/request-context.ts";
import { splitInnerToolName } from "../util/tool-name.ts";
import { resolveRates } from "./cost.ts";
import type { UsageLedger } from "./ledger.ts";
import type {
  CallLedgerEntry,
  LlmCallOrigin,
  ModelUsageLedgerEntry,
  TokenUsage,
  ToolCallOrigin,
  ToolUsageItem,
  ToolUsageLedgerEntry,
} from "./types.ts";

/**
 * The process's durable ledger, installed by the runtime at startup.
 *
 * Module-level rather than a parameter because the four call sites are spread
 * across the runtime, the adapters and the tools, and threading a handle to
 * each of them would put the ledger back in the callers' hands — the thing this
 * module exists to take away. Absent in unit tests and in any embedding that
 * never starts a runtime, where the Prometheus half still records.
 */
let ledger: UsageLedger | undefined;

/** Install the process ledger. Called by `Runtime.start`. */
export function setUsageLedger(next: UsageLedger | undefined): void {
  ledger = next;
}

/**
 * Release `owned`, if it is still the installed ledger.
 *
 * A shutting-down runtime has to let go of its ledger — nothing should append
 * into the work dir of a runtime that is gone. But the global holds one
 * ledger and a process may hold two runtimes, so an unconditional release is
 * how the earlier one silently disables the later one's writes: `recordLlmCall`
 * would fall through to the Prometheus half and leave no durable line, an
 * undercount of exactly the kind the ledger exists to remove. Ownership is the
 * whole check — release when nobody has taken over, never take it from whoever
 * has.
 */
export function clearUsageLedger(owned: UsageLedger): void {
  if (ledger === owned) ledger = undefined;
}

/**
 * How a connector's lines learn its catalog id: the runtime's connector
 * identity, the one identified telemetry names connectors by. Installed with
 * the ledger; absent, a line carries no `connector`.
 */
let connectorIdentity: ConnectorIdentity | undefined;

/**
 * How long a line waits for its connector's first lookup before it is written
 * without `connector`. Later lines of the same connector read the settled
 * answer and do not wait.
 */
export const CONNECTOR_LOOKUP_WAIT_MS = 2_000;

let connectorLookupWaitMs = CONNECTOR_LOOKUP_WAIT_MS;

/**
 * Install the connector identity tool and call lines are stamped with. Called
 * by `Runtime.start`; `waitMs` is for tests.
 */
export function setUsageConnectorIdentity(
  next: ConnectorIdentity | undefined,
  opts: { waitMs?: number } = {},
): void {
  connectorIdentity = next;
  connectorLookupWaitMs = opts.waitMs ?? CONNECTOR_LOOKUP_WAIT_MS;
}

/**
 * Who this call was for, from the ambient request context alone.
 *
 * `unattended` is checked first and wins outright. A run carries `runId` and no
 * `conversationId`, so the conversation test alone would already answer
 * `system` rather than `chat` — but the flag is the direct question and does not
 * depend on which other fields a context happens to hold.
 *
 * `system` is the honest answer for a call in a workspace with no conversation
 * and no task run — a background job. A call with no scope at all also reads
 * `system`, but only the counters see it: the ledger refuses it (see
 * `recordLlmCall`). It is not a fallback for "we could not tell"; the three
 * sources of scope are exhaustive.
 */
export function originOf(): LlmCallOrigin {
  const ctx = getRequestContext();
  if (ctx?.unattended) return "task";
  return ctx?.conversationId ? "chat" : "system";
}

/**
 * Record one priced LLM call.
 *
 * Like `origin`, the run a call belongs to comes from the scope it runs in, not
 * from the caller: `runId` is the context's `credentialSubject`, the run id the
 * model gateway charges the call to. One source for both, so the ledger's
 * per-run cost and the gateway's per-run charge name the same run. A run's
 * forked calls (title, compaction) run in its context, so they carry its run
 * and its origin: a conversation's title bills as `chat`, the conversation
 * whose work it is doing. A call outside any run carries no run and bills
 * `system`.
 *
 * `test/integration/compaction-wiring.test.ts` and
 * `mid-turn-compaction-wiring.test.ts` drive real folds and assert this off
 * `/metrics`, so a turn's call escaping its scope fails a test rather than
 * quietly recording its spend as unattributed.
 *
 * The run's labels come from the same scope (`RequestContext.labels`), so every
 * line a labelled run writes carries them, and no other line does.
 *
 * Fans out to both halves of the chokepoint: the process-local Prometheus
 * counters, and the durable ledger that survives the process.
 *
 * Every model call is spent in a workspace on behalf of a user, so a ledger line
 * always names both. A call whose scope lacks either is a call that escaped its
 * request context: it is logged as an error and kept off the ledger rather than
 * written with an owner made up, and the counters still count it.
 */
export function recordLlmCall(args: {
  source: LlmUsageSource;
  model: string;
  usage: TokenUsage;
  llmMs?: number;
}): void {
  const origin = originOf();
  recordLlmUsage(args.source, args.model, args.usage, origin);
  if (!ledger) return;

  const ctx = getRequestContext();
  const userId = ctx?.identity?.id;
  const workspaceId = ctx?.workspaceId;
  if (!userId || !workspaceId) {
    log.error("[usage] model call outside a workspace and user scope; not recorded", {
      source: args.source,
      model: args.model,
      hasUser: Boolean(userId),
      hasWorkspace: Boolean(workspaceId),
    });
    return;
  }
  // Rates are resolved at write time so a past call keeps costing what it cost.
  // Absent when the catalog does not know the model, which the reader reports
  // as unpriced rather than as zero.
  const rates = resolveRates(args.model);
  const entry: ModelUsageLedgerEntry = {
    ts: new Date().toISOString(),
    source: args.source,
    origin,
    model: args.model,
    usage: args.usage,
    llmMs: args.llmMs ?? 0,
    userId,
    workspaceId,
    // Each id under its own name, so no reader has to consult `origin` to learn
    // what it is holding. `runId` is the run's (per TURN in a chat, the whole
    // run when unattended), which is what makes "what did this run cost"
    // answerable at all; a line with a run and no conversation is an unattended
    // run's.
    ...(ctx.conversationId ? { conversationId: ctx.conversationId } : {}),
    ...(ctx.credentialSubject ? { runId: ctx.credentialSubject } : {}),
    ...(ctx.agentRuntime ? { runtime: ctx.agentRuntime } : {}),
    ...labelsOf(ctx.labels),
    ...(rates ? { rates } : {}),
  };
  ledger.append(entry);
}

/**
 * Who a tool call was for, named by its door rather than read from the scope.
 *
 * Only a door passes it: the REST doors and `/mcp/<wsId>` record after the
 * call's request context has ended, and a task outcome polled at `/mcp` is
 * recorded under the poll's. The values are the door's own request identity and
 * workspace, never anything the call or its result said. A call through a door
 * belongs to no run, so its lines are `direct`.
 */
export interface ToolUsageAttribution {
  userId: string | null;
  workspaceId: string | null;
  /** The outside client's self-reported name, at the MCP endpoint. */
  clientName?: string;
}

/**
 * Record one tool call's usage report: one ledger line per entry, and one
 * `nb_tool_usage_reports_total` increment per entry.
 *
 * `name` is the tool as the door or run named it, `<source>__<tool>`: the
 * source is the line's `server`, the rest its `tool`. A run's call is
 * attributed as `recordLlmCall` attributes a model call: origin, user,
 * workspace, run, conversation and the run's labels from the ambient request
 * context. A door's
 * call names its user and workspace in `attribution` and is `direct`, since it
 * belongs to no chat or task run. A
 * report with no user or no workspace is logged and kept off the ledger, as a
 * model call is; the counter still counts it.
 */
export function recordToolUsage(
  name: string,
  items: readonly ToolUsageItem[],
  attribution?: ToolUsageAttribution,
): void {
  if (items.length === 0) return;
  const { sourcePrefix: server, bareToolName: tool } = splitInnerToolName(name);
  for (const item of items) recordToolUsageReport(server, item.status);
  if (!ledger) return;
  const base = toolCallBase(server, tool, attribution, "tool usage report");
  if (!base) return;
  const clientName = attribution?.clientName;
  const target = ledger;
  withConnector(base, (stamped) => {
    for (const item of items)
      target.append(toolLine({ kind: "tool", ...stamped }, item, clientName));
  });
}

/** What the host observed of one completed connector call. */
export interface ToolCallOutcome {
  ok: boolean;
  ms: number;
  /** Whether the call's result carried a usage report. */
  reported: boolean;
}

/**
 * Record one completed connector call: one `call` ledger line, whether or not
 * the server reported usage (ADR-0084). The caller decides what is a connector
 * call; this attributes it exactly as `recordToolUsage` attributes a report: a
 * run's call from the ambient request context, a door's from `attribution`, as
 * `direct`. A call with no user or no workspace is logged and kept off the
 * ledger.
 */
export function recordToolCall(
  name: string,
  outcome: ToolCallOutcome,
  attribution?: ToolUsageAttribution,
): void {
  if (!ledger) return;
  const { sourcePrefix: server, bareToolName: tool } = splitInnerToolName(name);
  const base = toolCallBase(server, tool, attribution, "connector call");
  if (!base) return;
  const clientName = attribution?.clientName;
  const target = ledger;
  withConnector(base, (stamped) => {
    const entry: CallLedgerEntry = {
      kind: "call",
      ...stamped,
      ok: outcome.ok,
      ms: Math.max(0, Math.round(outcome.ms)),
      reported: outcome.reported,
      ...(clientName ? { clientName } : {}),
    };
    target.append(entry);
  });
}

/** The attribution a tool call's lines share. */
type ToolCallBase = Omit<CallLedgerEntry, "kind" | "ok" | "ms" | "reported" | "clientName">;

/**
 * Hand `write` the call's base with its connector's catalog id, when the
 * source is a catalog entry's. The base is built before this, from the scope
 * the call completed in, so a lookup that settles later cannot change who the
 * line is for or when it happened.
 *
 * Synchronous once a connector's answer is cached, which is every call after
 * its first. The first waits for the lookup, at most
 * {@link CONNECTOR_LOOKUP_WAIT_MS}; a lookup that is slower or fails writes the
 * line without `connector`, never not at all.
 */
function withConnector(base: ToolCallBase, write: (stamped: ToolCallBase) => void): void {
  const identity = connectorIdentity;
  const { owner, serverName } = connectorSourceOwner(base.server, base);
  if (!identity || !owner) {
    write(base);
    return;
  }
  const stamp = (id: string | undefined): ToolCallBase => (id ? { ...base, connector: id } : base);
  const known = identity.peek(owner, serverName);
  if (known) {
    write(stamp(known.id));
    return;
  }
  let written = false;
  const once = (id: string | undefined) => {
    if (written) return;
    written = true;
    clearTimeout(timer);
    write(stamp(id));
  };
  const timer = setTimeout(() => once(undefined), connectorLookupWaitMs);
  timer.unref?.();
  void identity.resolve(owner, serverName).then(once, () => once(undefined));
}

/**
 * The attribution a tool call's lines share, or null when the call has no user
 * or no workspace, which is logged: such a line would need an owner made up.
 */
function toolCallBase(
  server: string,
  tool: string,
  attribution: ToolUsageAttribution | undefined,
  what: string,
): ToolCallBase | null {
  const ctx = getRequestContext();
  const userId = attribution ? attribution.userId : ctx?.identity?.id;
  const workspaceId = attribution ? attribution.workspaceId : ctx?.workspaceId;
  if (!userId || !workspaceId) {
    log.error(`[usage] ${what} outside a workspace and user scope; not recorded`, {
      server,
      tool,
      hasUser: Boolean(userId),
      hasWorkspace: Boolean(workspaceId),
    });
    return null;
  }
  const origin: ToolCallOrigin = attribution ? "direct" : originOf();
  return {
    ts: new Date().toISOString(),
    origin,
    userId,
    workspaceId,
    // Each id under its own name, as on a model call's line.
    ...(ctx?.conversationId ? { conversationId: ctx.conversationId } : {}),
    ...(ctx?.credentialSubject ? { runId: ctx.credentialSubject } : {}),
    // A door's call belongs to no run, so it carries no labels.
    ...(attribution ? {} : labelsOf(ctx?.labels)),
    server,
    tool,
  };
}

/**
 * The run's labels as a line's field: a copy, written only when there is one,
 * so a line outside a labelled run carries no `labels` key at all.
 */
function labelsOf(labels: Readonly<Record<string, string>> | undefined): {
  labels?: Record<string, string>;
} {
  return labels && Object.keys(labels).length > 0 ? { labels: { ...labels } } : {};
}

/** One report entry as a ledger line, on the call's attribution. */
function toolLine(
  base: Omit<ToolUsageLedgerEntry, "meter" | "quantity" | "unit" | "status">,
  item: ToolUsageItem,
  clientName: string | undefined,
): ToolUsageLedgerEntry {
  return {
    ...base,
    meter: item.meter,
    quantity: item.quantity,
    unit: item.unit,
    status: item.status,
    ...(item.cost ? { cost: { amount: item.cost.amount, unit: item.cost.unit } } : {}),
    ...(clientName ? { clientName } : {}),
  };
}
