/**
 * Workspace-aware connector lifecycle helpers.
 *
 * These functions build a process inventory from workspace definitions and
 * manage hot install/uninstall of connectors within individual workspaces.
 * Each workspace gets its own ToolRegistry with plain tool names (no compound keys).
 */

import { join } from "node:path";
import type { CatalogEntriesReader } from "../connectors/catalog/binding.ts";
import {
  type ManagedConnectorRegistry,
  managedConnectorRegistryOf,
} from "../connectors/providers/registry.ts";
import {
  brokeredConnectionPresent,
  connectorHasStaticAuth,
} from "../connectors/runtime/connector-auth.ts";
import {
  isReservedServerName,
  isUsableConnectorRef,
  resolveConnectorDataDirForRef,
  serverNameFromRef,
} from "../connectors/runtime/paths.ts";
import { setPendingAuth } from "../connectors/runtime/pending-auth-buffer.ts";
import type { ConnectorMcpDeps } from "../connectors/runtime/startup.ts";
import { startConnectorSource } from "../connectors/runtime/startup.ts";
import type { ConnectorRef, LocalConnectorMeta } from "../connectors/runtime/types.ts";
import { log } from "../observability/log.ts";
import type { PermissionStore } from "../permissions/permission-store.ts";
import type { EventSink } from "../run/types.ts";
import { hasMcpOAuthTokens } from "../tools/mcp-oauth-records.ts";
import { type ConnectorAdminDenial, ToolRegistry } from "../tools/registry.ts";
import { createServerNotificationRelay } from "../tools/server-notifications.ts";
import type { ToolSource } from "../tools/types.ts";
import { mapWithConcurrency } from "../util/concurrency.ts";
import { isHttpUrl } from "../util/url.ts";
import { WorkspaceContext } from "../workspace/context.ts";
import type { Workspace } from "../workspace/types.ts";
import type { WorkspaceStore } from "../workspace/workspace-store.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A single entry in the process inventory — one per (workspace, connector) pair. */
export interface ProcessInventoryEntry {
  /** Workspace id (e.g., "ws_0030a37f450693bf"). */
  wsId: string;
  /** The connector reference from the workspace definition. */
  connector: ConnectorRef;
  /** Absolute path to the workspace-scoped data directory for this connector. */
  dataDir: string;
  /** Plain server name (e.g., "crm"). */
  serverName: string;
  /** Manifest metadata captured during startup (if available). */
  meta?: LocalConnectorMeta | null;
  /**
   * Set when boot-start failed for an installed URL connector. The entry survives
   * so the connector keeps its lifecycle instance and placements, but the message
   * is what stops the seeder from recording an inaccurate `running` — it seeds
   * `dead` with this as `lastError` instead. Absent means the connector either
   * started or was never attempted (the not-authenticated skip).
   */
  startError?: string;
}

// ---------------------------------------------------------------------------
// Process inventory
// ---------------------------------------------------------------------------

/**
 * Name an unusable `connectors[]` row for an operator, without assuming its shape.
 */
function describeUnusableRef(ref: ConnectorRef): string {
  const keys = Object.keys(ref).join(", ") || "none";
  if (typeof ref.url !== "string") return `no url (keys: ${keys})`;
  if (!isHttpUrl(ref.url)) return `unusable url: ${JSON.stringify(ref.url)}`;
  return `no serverName (keys: ${keys})`;
}

/**
 * Build a flat process inventory from a list of workspaces.
 *
 * For each workspace, iterates its declared connectors and produces one
 * ProcessInventoryEntry per (workspace, connector) pair. The `dataDir` is
 * workspace-scoped via `resolveConnectorDataDirForRef`.
 */
export function buildProcessInventory(
  workspaces: Workspace[],
  workDir: string,
): ProcessInventoryEntry[] {
  const entries: ProcessInventoryEntry[] = [];

  for (const ws of workspaces) {
    for (const connector of ws.connectors) {
      // A row this build can neither name nor reach is skipped, not thrown on.
      // Boot reads every workspace's `connectors[]` in one pass before any
      // per-entry containment, so throwing here takes the whole instance down
      // over one bad row — one with no serverName, or a url that is blank or
      // unparseable. Dropping just that entry is what makes the documented
      // per-entry break ("that entry no longer starts") true, and the warn
      // names the row so it can be fixed.
      const serverName = serverNameFromRef(connector);
      if (serverName === null || !isUsableConnectorRef(connector)) {
        log.warn(
          `[connectors] ${ws.id}: skipping a connector entry it cannot start — ` +
            `${describeUnusableRef(connector)}. ` +
            "Re-install it from the catalog against the server's endpoint.",
        );
        continue;
      }
      // A row named after a platform app or the system tools is never started or
      // seeded, so it cannot take that name in this workspace. Install refuses
      // such names, but a stored workspace record can still hold one; skipping
      // it here leaves the record untouched and the row inert.
      if (isReservedServerName(serverName)) {
        log.warn(
          `[connectors] ${ws.id}: skipping connector "${serverName}" — the name is reserved ` +
            "for a platform app or system tools. Re-install it under a different name.",
        );
        continue;
      }
      const dataDir = resolveConnectorDataDirForRef(workDir, ws.id, connector);

      entries.push({
        wsId: ws.id,
        connector,
        dataDir,
        serverName,
      });
    }
  }

  return entries;
}

// ---------------------------------------------------------------------------
// Workspace registry creation (shared by boot-time and JIT paths)
// ---------------------------------------------------------------------------

/**
 * What a workspace registry checks before it dispatches a call: the operator's
 * permission policy and the connector gate (`lifecycle` handlers, `adminTools`).
 * The Runtime passes one for every registry it serves, however the registry
 * came to exist (start, first reach, restore).
 */
export interface WorkspaceToolGate {
  permissionStore: PermissionStore;
  adminDenial: ConnectorAdminDenial;
}

/**
 * Create a ToolRegistry for a workspace with platform sources and the system source.
 *
 * Both boot-time startup and JIT workspace provisioning use this function to
 * ensure consistent registry contents. Platform and system sources are added
 * `shared`: one instance sits in every workspace registry, so no workspace's
 * registry may stop it. `removeSource` leaves a shared source registered and
 * running, and `Runtime.shutdown()` stops each one once.
 *
 * Every workspace registry relays its own sources' server notifications to
 * those servers' views (`createServerNotificationRelay`), stamped with this
 * workspace. That is where the workspace is known: a server sends a
 * notification on the session this workspace's registry holds, so the registry
 * is the one place that can say whose it was. Platform and system sources are
 * added `shared` — they sit in every workspace registry at once and belong to
 * none, so their notifications name no workspace and are not relayed.
 * Personal-connector and identity registries are not built here and relay
 * nothing.
 *
 * `toolGate` is required so no caller builds a workspace registry without
 * deciding what it checks. Pass `null` only for a registry that dispatches
 * unchecked on purpose (a test with no Runtime).
 */
export function createWorkspaceRegistry(
  wsId: string,
  platformSources: ToolSource[],
  systemSource: ToolSource | null,
  eventSink: EventSink,
  toolGate: WorkspaceToolGate | null,
): ToolRegistry {
  const wsRegistry = new ToolRegistry();
  if (toolGate) {
    wsRegistry.setPermissionContext(wsId, toolGate.permissionStore, toolGate.adminDenial);
  }
  wsRegistry.setServerNotificationListener(createServerNotificationRelay(wsId, eventSink));

  for (const src of platformSources) {
    wsRegistry.addSource(src, { shared: true });
  }

  if (systemSource) {
    wsRegistry.addSource(systemSource, { shared: true });
  }

  return wsRegistry;
}

// ---------------------------------------------------------------------------
// Workspace-scoped connector startup
// ---------------------------------------------------------------------------

/** URL connector variant of `ConnectorRef` (the remote-connector shape). */
type UrlConnectorRef = ConnectorRef;

/**
 * Whether a boot-time URL connector already has credentials to auto-start with.
 *
 * A brokered connector carries static auth but may STILL need a per-owner connect,
 * so its provider is asked FIRST — it is static-auth by transport, but must not
 * skip the connect gate. Other static-auth sources (provider / bearer / header)
 * carry their own credential and mint/present on demand — boot-start them. Only
 * OAuth connectors gate on persisted tokens.
 */
async function urlConnectorHasBootAuth(
  managedConnectors: ManagedConnectorRegistry,
  connector: UrlConnectorRef,
  wsId: string,
  serverName: string,
  workDir: string,
): Promise<boolean> {
  return (
    brokeredConnectionPresent(managedConnectors, connector, wsId, workDir) ??
    (connectorHasStaticAuth(connector) ||
      (await hasMcpOAuthTokens({ type: "workspace", wsId }, serverName)))
  );
}

/**
 * Inventory entry for an installed URL connector that is NOT running after the boot
 * loop — either never attempted (no tokens yet) or attempted and failed
 * (`startError`).
 *
 * The entry survives either way because installed and running are independent
 * facts. Only surviving entries reach `seedWorkspaceConnectorInstances`, so a
 * dropped entry costs the connector its lifecycle instance AND its placements: the
 * app vanishes from the shell, and `tryRecoverSource` — which resolves the ref
 * off that instance — can never revive it. Keeping it means the app stays
 * visible with an honest connection state and heals on next use.
 *
 * The placements ride on the ref itself — `buildSeededInstance` reads
 * `ref.ui` first — so they survive with the entry. `meta.ui` mirrors the same
 * value only to keep the `LocalConnectorMeta` shape whole; it is never the source.
 */
function unstartedUrlConnectorEntry(
  entry: ProcessInventoryEntry,
  connector: UrlConnectorRef,
  startError?: string,
): ProcessInventoryEntry {
  return {
    ...entry,
    meta: {
      version: "remote",
      ui: connector.ui ?? null,
    },
    ...(startError ? { startError } : {}),
  };
}

/**
 * Start all connectors across all workspaces, returning a per-workspace ToolRegistry.
 *
 * Reads workspaces from the store, builds the process inventory,
 * and spawns one connector process per entry. Each workspace gets its own
 * ToolRegistry containing:
 * - Platform sources (in-process MCP — conversations, files, home, etc.)
 * - System source (`nb`, in-process MCP)
 * - Workspace-specific connector sources (subprocess or remote MCP)
 *
 * Returns a Map<wsId, ToolRegistry> plus the inventory entries for lifecycle seeding.
 */
export async function startWorkspaceConnectors(
  workspaceStore: Pick<WorkspaceStore, "list">,
  platformSources: ToolSource[],
  systemSource: ToolSource | null,
  // Required. Propagated to every McpSource so task-augmented tool calls
  // can emit `tool.task_status` and a source its `connector.health`.
  // Pass `new NoopEventSink()` only if intentionally discarding events.
  eventSink: EventSink,
  opts: {
    allowInsecureRemotes?: boolean;
    workDir?: string;
    /**
     * Per-workspace host-resources deps factory. Threaded into
     * `startConnectorSource` so re-spawned connectors register inbound
     * `ai.nimblebrain/resources/*` handlers across platform restarts —
     * without this, every restart silently loses host-resources support
     * until the next reinstall. Runtime threads `Runtime.getConnectorMcpDeps`
     * through here.
     */
    getConnectorMcpDeps?: (wsId: string) => ConnectorMcpDeps | undefined;
    /**
     * The operator catalog, which a minted fleet connector needs to start: its
     * credential settings come from its catalog entry (`resolveRefTransport`).
     * One the catalog no longer offers fails to start and is kept as an
     * unstarted entry carrying the reason.
     */
    readCatalog: CatalogEntriesReader;
    /**
     * Fired when a boot-started URL connector's connection later loses its
     * authorization mid-session (a tool call hit `UnauthorizedError`). Unlike
     * `onInteractiveAuthRequired` — which buffers via `setPendingAuth` because
     * `ConnectorLifecycleManager` doesn't exist yet at boot — this fires LATER
     * (on a post-boot tool call), by which time the runtime's late-bound
     * lifecycle exists, so the runtime wires it straight to
     * `recordConnectionStateChange(... "reauth_required")`.
     */
    onAuthLost?: (wsId: string, serverName: string) => void;
    /**
     * The configured brokered providers. A brokered connector's boot readiness is
     * its provider's to answer (`hasConnection`); with none passed, every
     * connector falls back to the generic static-auth / persisted-token check.
     */
    managedConnectors?: ManagedConnectorRegistry;
    /**
     * The gate each registry built here enforces on dispatch (`WorkspaceToolGate`).
     * Required; `null` builds registries that dispatch unchecked, for a test with
     * no Runtime.
     */
    toolGate: ((wsId: string) => WorkspaceToolGate) | null;
  },
): Promise<{ registries: Map<string, ToolRegistry>; entries: ProcessInventoryEntry[] }> {
  const workDir = opts?.workDir ?? join(process.env.NB_WORK_DIR ?? "", ".nimblebrain");
  const managedConnectors = opts?.managedConnectors ?? managedConnectorRegistryOf([]);
  const workspaces = await workspaceStore.list();
  const inventory = buildProcessInventory(workspaces, workDir);

  // Group inventory by workspace
  const byWorkspace = new Map<string, ProcessInventoryEntry[]>();
  for (const entry of inventory) {
    const list = byWorkspace.get(entry.wsId) ?? [];
    list.push(entry);
    byWorkspace.set(entry.wsId, list);
  }

  // Also create registries for workspaces with no connectors
  for (const ws of workspaces) {
    if (!byWorkspace.has(ws.id)) {
      byWorkspace.set(ws.id, []);
    }
  }

  const registries = new Map<string, ToolRegistry>();
  for (const wsId of byWorkspace.keys()) {
    registries.set(
      wsId,
      createWorkspaceRegistry(
        wsId,
        platformSources,
        systemSource,
        eventSink,
        opts.toolGate?.(wsId) ?? null,
      ),
    );
  }

  // Flatten (wsId, entry) pairs and start them through a bounded worker pool.
  // Sequential startup bottlenecked on Python interpreter cold-start for each
  // connector subprocess; concurrent fan-out lets k8s/CPU overlap them. Capped to
  // keep peak memory/CPU bounded regardless of installed-connector count — a pod
  // with many connectors won't OOM-kill itself on boot.
  //
  // Note: if a workspace ever declares two connectors that resolve to the same
  // serverName, the loser still fails with "already registered" (per-entry
  // try/catch keeps siblings unaffected), but *which one loses* is now
  // completion-ordered rather than declaration-ordered. Workspace definitions
  // shouldn't contain duplicates — this is a note for future incident triage,
  // not a fix target.
  const flat = Array.from(byWorkspace.entries()).flatMap(([wsId, wsEntries]) =>
    wsEntries.map((entry) => ({ wsId, entry })),
  );
  const resultEntries: ProcessInventoryEntry[] = new Array(flat.length);
  const concurrency = resolveConnectorStartConcurrency();
  const startMs = Date.now();

  await mapWithConcurrency(flat, concurrency, async ({ wsId, entry }, idx) => {
    const wsRegistry = registries.get(wsId);
    if (!wsRegistry) return; // unreachable: registries is keyed by every wsId in byWorkspace

    // URL connectors without persisted tokens skip auto-start at boot —
    // there's nothing to connect with. Their Connection state is the seed's
    // to derive (`seedInstance`): `not_authenticated` until the user clicks
    // Connect (which triggers `lifecycle.startAuth`), or `reauth_required`
    // when the tokens were deleted because the credential was rejected
    // (`auth_lost`). This is what keeps a fresh install silent — no surprise
    // OAuth banner on a connector the user added but hasn't authenticated yet.
    //
    // A brokered connector's readiness is its provider's answer, not a token file
    // — mirrors the discriminator in `lifecycle.seedUrlConnectionState`, which
    // consumes the same predicate.
    //
    // Every URL connector here is workspace-scoped. Personal connectors live
    // on the identity plane and never reach this path.
    if (
      !(await urlConnectorHasBootAuth(
        managedConnectors,
        entry.connector,
        entry.wsId,
        entry.serverName,
        workDir,
      ))
    ) {
      log.info(
        `[connectors] Skipping boot start for URL connector "${entry.serverName}" — no tokens are stored`,
      );
      resultEntries[idx] = unstartedUrlConnectorEntry(entry, entry.connector);
      return;
    }

    try {
      const result = await startConnectorSource(entry.connector, wsRegistry, eventSink, {
        allowInsecureRemotes: opts?.allowInsecureRemotes,
        workspaceContext: new WorkspaceContext({ wsId: entry.wsId, workDir }),
        // URL connectors that hit interactive OAuth fire this BEFORE
        // ConnectorLifecycleManager exists (it's constructed in
        // `Runtime.start` after this boot loop). Buffer the
        // authorization URL keyed by (wsId, serverName); lifecycle
        // consumes the buffer in `seedInstance` and constructs a
        // Connection in `pending_auth`. Without this, the pending_auth
        // signal would be silently dropped and the UI banner would
        // never appear for boot-time connectors.
        onInteractiveAuthRequired: (authorizationUrl: string) => {
          setPendingAuth(entry.wsId, entry.serverName, authorizationUrl);
        },
        // Mid-session auth loss fires post-boot (a tool call), so the
        // runtime's late-bound lifecycle exists by then — wire straight
        // through to flip the Connection to reauth_required.
        ...(opts?.onAuthLost
          ? { onAuthLost: () => opts.onAuthLost?.(entry.wsId, entry.serverName) }
          : {}),
        // Re-register inbound host-resources handlers on respawn so connectors
        // installed with host-resources support don't silently lose the
        // capability across platform restarts.
        connectorMcp: opts?.getConnectorMcpDeps?.(entry.wsId),
        readCatalog: opts.readCatalog,
      });
      // Use the actual source name from the registry (may differ from path-derived name)
      resultEntries[idx] = { ...entry, serverName: result.sourceName, meta: result.meta };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `[workspace-runtime] Failed to start ${entry.serverName} in ${wsId}: ${msg}\n`,
      );
      // A URL connector that failed to start is still installed, and the failure is
      // often transient — a dependency that was mid-roll when this loop ran, and
      // is reachable seconds later. Two things keep it recoverable, and it needs
      // BOTH: the inventory entry survives (see `unstartedUrlConnectorEntry`) so the
      // lifecycle instance and its placements live on, and `startConnectorSource`
      // leaves the source itself in the registry so `HealthMonitor` reconnects it
      // without anyone asking. The seeder still reads `startError` and records the
      // connection `dead`, not `running`: the connector is registered, but its
      // connection is honestly down until a restart reconnects it, which records
      // `running` (`recordSourceRecovered`).
      resultEntries[idx] = unstartedUrlConnectorEntry(entry, entry.connector, msg);
    }
  });

  const finalEntries = resultEntries.filter((e): e is ProcessInventoryEntry => !!e);
  // A failed URL connector survives as an entry (it stays installed), so the
  // started count excludes it explicitly — otherwise this line reads "20/20"
  // while three connectors are dead, and the one boot-time signal that a
  // dependency was unreachable disappears.
  //
  // The count and the failure tally are all this line promises. Recovery is not
  // its business, and asserting anything about it from here means asserting a
  // distant subsystem's behavior from inside the boot loop.
  const failed = finalEntries.filter((e) => e.startError).length;
  if (flat.length > 0) {
    const elapsedMs = Date.now() - startMs;
    log.info(
      `[workspace-runtime] Started ${finalEntries.length - failed}/${flat.length} connectors in ${elapsedMs}ms (concurrency=${concurrency})${
        failed > 0 ? ` — ${failed} failed to start` : ""
      }`,
    );
  }
  return { registries, entries: finalEntries };
}

/**
 * Max connectors to start in parallel during `startWorkspaceConnectors`. Override with
 * `NB_CONNECTOR_START_CONCURRENCY`. Default 4 keeps peak memory/CPU bounded on a
 * 2-CPU/4Gi pod while capturing most of the serial→parallel win. Set to 1 for
 * sequential starts.
 */
export function resolveConnectorStartConcurrency(): number {
  const raw = process.env.NB_CONNECTOR_START_CONCURRENCY;
  if (raw === undefined || raw === "") return 4;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 1 ? n : 4;
}
