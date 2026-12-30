/**
 * Usage platform source — provides usage analytics via the `usage__report`
 * tool.
 *
 * Delegates to the shared aggregator, which reads the durable ledger under
 * `{workDir}/usage/` — the sole source for tenant-level spend. Nothing here
 * scans storage: a line carries the identity, workspace and session it was
 * spent under, so attribution is a field on the record rather than something
 * derived from where a file happens to sit.
 *
 * Two scopes:
 *
 *   - `scope: "user"` (default) — only the caller's own spend, enforced by an
 *     `ownerFilter` in the aggregator (below this tool's surface, so a
 *     malformed call can't widen it) that fails closed on a line with no
 *     `userId`.
 *   - `scope: "org"` — every user's spend, attributed by owner. Gated to org
 *     admin via `ORG_ADMIN_ROLES`, matching the
 *     `manage_users` precedent.
 */

import type { ConnectorRecordsOwner } from "../../connectors/catalog/connector-identity.ts";
import { ORG_ADMIN_ROLES } from "../../identity/types.ts";
import { textContent } from "../../run/content-helpers.ts";
import type { EventSink } from "../../run/types.ts";
import type { Runtime } from "../../runtime/runtime.ts";
import {
  defineKernelApp,
  type KernelTool,
  READ_ONLY,
  type ToolErrorResult,
  type TypedToolResult,
  typedTool,
} from "../../tools/in-process-app.ts";
import type { McpSource } from "../../tools/mcp-source.ts";
import { WORKSPACE_OPTIONAL_META } from "../../tools/workspace-optional.ts";
import {
  aggregateUsage,
  type ConnectorTitles,
  labelDimensionRefusal,
} from "../../usage/aggregate.ts";
import { UsageReportInput, UsageReportOutput } from "../schemas/usage.ts";

const USAGE_REPORT_DESCRIPTION =
  "Get aggregated usage (tokens, cost, LLM calls) recorded at the point of spend. " +
  'Defaults to `scope: "user"` — only your own spend. ' +
  '`scope: "org"` reports every user\'s usage and requires org admin; ' +
  'pair it with `groupBy: "user"` for a per-user breakdown. ' +
  "`workspaceId`, `userId`, `model`, and `origin` narrow the calls counted. " +
  "Tool usage comes back in `tools` by server, meter and unit, split further by " +
  "`toolGroupBy` when set, and `servers` lists the servers that reported any. " +
  "`calls` counts every connector call by server, whether or not it reported usage. " +
  "A catalog connector is one row across its installs, keyed by its catalog id " +
  "(`connector`), and every row carries the `title` to show. " +
  "`labels` narrows to the lines of runs carrying those labels; `labelKeys` lists the label " +
  'keys in the period, and the `label` dimension groups by one: `groupBy` or `stackBy` "label" ' +
  'with `labelKey`, `toolGroupBy` "label" with `toolLabelKey`.';

/**
 * Resolve the owner filter and scope for a request, enforcing the org-admin
 * gate. Returns either an error result (denied) or the resolved
 * `{ scope, ownerFilter }`.
 *
 * - `scope: "org"`: requires `ORG_ADMIN_ROLES`. No owner filter (all users).
 * - `scope: "user"` (default): filter to the caller's own id. An
 *   unauthenticated caller is denied (no id to scope
 *   to — fail closed rather than leak the whole org).
 */
function resolveScope(
  runtime: Runtime,
  requestedScope: "user" | "org",
): { scope: "user" | "org"; ownerFilter?: string } | { error: string } {
  const identity = runtime.getCurrentIdentity();
  if (!identity) {
    return { error: "No authenticated identity." };
  }

  if (requestedScope === "org") {
    if (!ORG_ADMIN_ROLES.has(identity.orgRole)) {
      return { error: "Org-scope usage requires org admin." };
    }
    return { scope: "org", ownerFilter: undefined };
  }

  // user scope — gate to the caller's own conversations.
  return { scope: "user", ownerFilter: identity.id };
}

/**
 * Catalog connectors' titles, from the connector list the Plugins pages read:
 * the listings first, then, for an id they lack, the catalog of each owner
 * whose lines named it, since a plugin's server record is its owner's alone.
 * An id no catalog holds any more is left out, and its row keeps its source
 * name. A catalog that cannot be read is skipped.
 */
function catalogTitles(runtime: Runtime): ConnectorTitles {
  return async (wanted) => {
    const titles = new Map<string, string>();
    const listed = runtime.getConnectorCatalog();
    const take = async (read: () => Promise<Map<string, { name: string }>>) => {
      try {
        const byId = await read();
        for (const id of wanted.keys()) {
          const entry = byId.get(id);
          if (entry && !titles.has(id)) titles.set(id, entry.name);
        }
      } catch {
        // A catalog that cannot be read titles nothing; its rows keep their names.
      }
    };
    await take(() => listed.catalogByIdMap());
    const read = new Set<string>();
    for (const [id, owners] of wanted) {
      for (const owner of owners) {
        if (titles.has(id)) break;
        const key = JSON.stringify(owner);
        if (read.has(key)) continue;
        read.add(key);
        await take(() =>
          runtime.getConnectorCatalog(pluginOwnerOf(owner), { sharing: listed }).catalogByIdMap(),
        );
      }
    }
    return titles;
  };
}

/** The catalog owner of a connector's records. */
function pluginOwnerOf(
  owner: ConnectorRecordsOwner,
): { kind: "workspace"; wsId: string } | { kind: "person"; userId: string } {
  return "workspaceId" in owner
    ? { kind: "workspace", wsId: owner.workspaceId }
    : { kind: "person", userId: owner.userId };
}

/** A refusal, read by the model as plain text. */
function fail(message: string): ToolErrorResult {
  return { content: textContent(message), isError: true };
}

export function createUsageSource(runtime: Runtime, eventSink: EventSink): McpSource {
  const tools: KernelTool[] = [
    typedTool({
      name: "report",
      requires: { org: "org-admin", user: "caller" },
      annotations: READ_ONLY,
      description: USAGE_REPORT_DESCRIPTION,
      meta: { ...WORKSPACE_OPTIONAL_META },
      inputSchema: UsageReportInput,
      outputSchema: UsageReportOutput,
      handler: async (args): Promise<TypedToolResult<typeof UsageReportOutput>> => {
        try {
          const requestedScope = args.scope ?? "user";

          const resolved = resolveScope(runtime, requestedScope);
          if ("error" in resolved) {
            return fail(resolved.error);
          }
          // A user-scope caller may name only themselves. Refused rather than
          // returned empty, so asking for a peer's spend reads as not allowed
          // instead of as "they spent nothing". The aggregator ANDs this with
          // `ownerFilter` regardless, so it could not widen the read anyway.
          if (
            resolved.ownerFilter !== undefined &&
            args.userId !== undefined &&
            args.userId !== resolved.ownerFilter
          ) {
            return fail('Filtering by another user requires scope: "org".');
          }

          const period = args.period ?? "month";
          const groupBy = args.groupBy ?? "day";
          // A `label` dimension and its key go together; the schema cannot say
          // so at its root, where no model provider accepts a conditional.
          const labelRefused = labelDimensionRefusal({ ...args, groupBy });
          if (labelRefused) return fail(labelRefused);

          // The ledger is tenant-wide and workspace-agnostic: a line carries the
          // workspace it was bound to, so there is nothing to enumerate. The
          // owner filter below is what scopes the read, and it fails closed.
          const report = await aggregateUsage(runtime.getWorkDir(), period, groupBy, {
            from: args.from,
            to: args.to,
            ownerFilter: resolved.ownerFilter,
            stackBy: args.stackBy,
            toolGroupBy: args.toolGroupBy,
            labelKey: args.labelKey,
            toolLabelKey: args.toolLabelKey,
            connectorTitles: catalogTitles(runtime),
            filters: {
              workspaceId: args.workspaceId,
              userId: args.userId,
              model: args.model,
              origin: args.origin,
              labels: args.labels,
            },
          });

          const out: UsageReportOutput = { scope: resolved.scope, ...report };
          return {
            content: textContent(JSON.stringify(out, null, 2)),
            structuredContent: out,
            isError: false,
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return {
            content: textContent(JSON.stringify({ error: message })),
            isError: true,
          };
        }
      },
    }),
  ];

  // No UI resource. Usage has one rendering, the `/org/usage` settings page,
  // for the same reason it has one reader: a second surface over the same
  // numbers has nothing keeping it in step, and the two deleted here proved it
  // — neither carried the unpriced caveat or the sessions split the page
  // gained, and nothing failed when they fell behind. See the ledger's
  // one-reader merge bar.
  return defineKernelApp(
    {
      name: "usage",
      version: "1.0.0",
      tools,
    },
    eventSink,
  );
}
