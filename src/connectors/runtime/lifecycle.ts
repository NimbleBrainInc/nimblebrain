import { rmSync } from "node:fs";
import { oauthClientIdentity } from "../../brand/index.ts";
import type { AccountLookup } from "../../connectors/catalog/account-lookup.ts";
import type { CatalogEntriesReader } from "../../connectors/catalog/binding.ts";
import type { ConnectorRecordsOwner } from "../../connectors/catalog/connector-identity.ts";
import type { ManagedConnectorProvider } from "../../connectors/providers/managed-provider.ts";
import {
  type ManagedConnectorRegistry,
  managedConnectorRegistryOf,
} from "../../connectors/providers/registry.ts";
import type { ConnectorOwner } from "../../identity/connector-owner.ts";
import { IdentityConnectorStore } from "../../identity/connector-store.ts";
import { mcpClientMetadataUrl } from "../../oauth/client-metadata.ts";
import { mcpAuthCallbackUrl } from "../../oauth/mcp-callback-url.ts";
import { log } from "../../observability/log.ts";
import type { EventSink } from "../../run/types.ts";
import type { PlacementRegistry } from "../../runtime/placement-registry.ts";
import {
  CONNECTOR_SKILLS_SUBDIR,
  removeConnectorSkillsForServer,
} from "../../skills/connector-skill-store.ts";
import { personalConnectorWireName } from "../../tools/identity-sources.ts";
import {
  clearMcpOAuthAuthLost,
  hasMcpOAuthAuthLost,
  hasMcpOAuthTokens,
  McpOAuthRecords,
  setMcpOAuthAuthLost,
} from "../../tools/mcp-oauth-records.ts";
import { McpSource } from "../../tools/mcp-source.ts";
import {
  OAuthFlowAbandonedError,
  OAuthFlowExpiredError,
  OAuthFlowRefusedError,
  peekFlowOwner,
} from "../../tools/oauth-flow-registry.ts";
import { SharedSourceRef, type SourceStart, ToolRegistry } from "../../tools/registry.ts";
import type { ToolSource } from "../../tools/types.ts";
import { WorkspaceOAuthProvider } from "../../tools/workspace-oauth-provider.ts";
import { validateAdditionalAuthorizationParams } from "../../util/oauth-params.ts";
import { WorkspaceContext } from "../../workspace/context.ts";
import { resolveWorkspaceDisplayName } from "../../workspace/workspace-store.ts";
import { AccountLookups } from "./account-lookups.ts";
import { brokeredConnectorDir, brokeredRef } from "./brokered.ts";
import {
  type Connection,
  type ConnectionState,
  summarizeConnectionState,
  WORKSPACE_PRINCIPAL_ID,
} from "./connection.ts";
import { brokeredConnectionPresent, connectorHasStaticAuth } from "./connector-auth.ts";
import { sanitizePlacements } from "./defaults.ts";
import { catalogIdFor, catalogTransportOptions } from "./in-band-auth-errors.ts";
import { resolveStaticOAuthClient, type StaticOAuthClient } from "./oauth-static-client.ts";
import { defaultWorkDir, isUsableConnectorRef, validateServerName } from "./paths.ts";
import { consumePendingAuth } from "./pending-auth-buffer.ts";
import {
  buildUrlOAuthProvider,
  type ConnectorMcpDeps,
  composeConnectorMcpContext,
  resolveRefTransport,
  SourceStartSupersededError,
  startConnectorSource,
} from "./startup.ts";
import type { BrokeredRef, ConnectorInstance, ConnectorRef, ConnectorUiMeta } from "./types.ts";

/**
 * The message a person reads when a connect attempt fails.
 *
 * `lastError` is a user-visible surface, not a diagnostic field:
 * `deriveConnectorStatus` passes it through as `statusReason`, the connector
 * card renders it verbatim, and `manage_connectors` hands it to the agent. A
 * typed error therefore carries the sentence written for that reader; every
 * other error keeps its raw text, which is still the most useful thing we can
 * say about it. The raw text is logged either way, so nothing is lost to the
 * operator. (#1245)
 */
export function userFacingStartError(err: unknown, raw: string): string {
  if (err instanceof OAuthFlowExpiredError || err instanceof OAuthFlowRefusedError) {
    return err.userMessage;
  }
  return raw;
}

/** What an unbound lifecycle reads: no workspace has a registry. */
const NO_WORKSPACE_REGISTRIES: ReadonlyMap<string, ToolRegistry> = new Map();
const DISCONNECT_REVOKE_TIMEOUT_MS = 15_000;

/** Manifest-derived metadata `seedInstance` accepts for a connector it is seeding,
 *  running or not. */
type SeedManifestMeta = {
  manifestName?: string;
  version: string;
  description?: string;
  ui: ConnectorUiMeta | null;
};

/**
 * A user-initiated interactive connect (`startIdentityAuth`) can't start a clean
 * OAuth flow because a start for the same `(userId, serverName)` is already in
 * flight, or the source is already connected. A sign-in that only waits on its
 * person is not this: Connect resumes it. Retriable and NOT a server fault —
 * the caller should back off and retry, not read logs. Surfaced as a `409` at
 * the route layer.
 */
export class ConnectorBusyError extends Error {
  readonly serverName: string;
  readonly userId: string;
  constructor(serverName: string, userId: string) {
    super(
      `[lifecycle] "${serverName}" is already connecting or connected for ${userId} — retry shortly`,
    );
    this.name = "ConnectorBusyError";
    this.serverName = serverName;
    this.userId = userId;
  }
}

/** A workspace connector is already running; changing its account requires a disconnect first. */
export class ConnectorAlreadyConnectedError extends Error {
  constructor(serverName: string) {
    super(`[lifecycle] "${serverName}" is already connected — disconnect before reconnecting`);
    this.name = "ConnectorAlreadyConnectedError";
  }
}

// Connection states that end an OAuth flow's lifetime from the
// coalesce-mutex's perspective. `starting` and `pending_auth` are
// deliberately omitted — they are the in-flight states that the mutex
// exists to coalesce across. Used by `recordConnectionStateChange` to
// release `authFlowsInFlight` slots; see the field comment for the full
// invariant.
const AUTH_FLOW_TERMINAL_STATES: ReadonlySet<ConnectionState> = new Set<ConnectionState>([
  "running",
  "dead",
  "crashed",
  "stopped",
  "not_authenticated",
  "reauth_required",
]);

/**
 * Single source of truth for the `authFlowsInFlight` Map key. The mutex
 * is keyed on the unique tuple `(serverName, wsId, principalId)` — any
 * caller assembling the key by hand would risk drifting from the
 * canonical shape (extra delimiters, wrong order) and silently breaking
 * the coalesce. One helper, two call sites: the wrapper's set/delete
 * and `recordConnectionStateChange`'s terminal-state delete.
 */
function authFlowKey(serverName: string, wsId: string, principalId: string): string {
  return `${serverName}|${wsId}|${principalId}`;
}

/**
 * One line per real connection transition, so "when did this workspace connect,
 * disconnect or lose auth on X" is answerable from logs alone. A first record
 * (`from` absent) is boot seeding, which the start path already logs per
 * connector, and a same-state repeat is a reconfirm — neither is logged.
 */
function logTransition(
  serverName: string,
  wsId: string,
  from: ConnectionState | undefined,
  next: Connection,
): void {
  if (from === undefined || from === next.state) return;
  const fields = {
    wsId,
    serverName,
    principalId: next.principalId,
    from,
    to: next.state,
    ...(next.lastError ? { lastError: next.lastError } : {}),
  };
  const message = `[lifecycle] connection ${serverName} ${from} → ${next.state}`;
  if (next.state === "dead" || next.state === "reauth_required") log.warn(message, fields);
  else log.info(message, fields);
}

/**
 * The disconnect outcome as one line. The state transition it causes is logged
 * by `recordConnectionStateChange`; this line carries what that one can't —
 * whether the vendor was told. A failed upstream revoke is a grant still live at
 * the vendor, so it logs at warn.
 */
function logDisconnect(
  serverName: string,
  wsId: string,
  brokered: boolean,
  outcome: {
    revoked: { access?: boolean; refresh?: boolean };
    deletedLocal: boolean;
    revokeError?: string;
  },
): void {
  const fields = { wsId, serverName, brokered, ...outcome };
  const message = `[lifecycle] disconnect ${serverName}`;
  if (outcome.revokeError) log.warn(message, fields);
  else log.info(message, fields);
}

// ---------------------------------------------------------------------------
// ConnectorLifecycleManager — owns the state of all installed connectors and
// provides the formal install / uninstall / start / stop / restart flows
// described in PRODUCT_SPEC ss3.2-3.4.
// ---------------------------------------------------------------------------

/** Where a workspace connector's sign-in runs, and the OAuth client it signs in as. */
export interface StartAuthOptions {
  workDir: string;
  /** The redirect URI the client presents: this instance's callback. */
  callbackUrl: string;
  allowInsecureRemotes?: boolean;
  /**
   * The Client ID Metadata Document the client presents to a server that takes
   * one. Omitted: this instance's own (`mcpClientMetadataUrl`). `null`: none,
   * so every server is registered with. A caller that signs in as another
   * client names its document here, as it names that client's `callbackUrl`.
   */
  clientMetadataUrl?: string | null;
}

export class ConnectorLifecycleManager {
  private instances = new Map<string, ConnectorInstance>();
  private placementRegistry: PlacementRegistry | null = null;
  /**
   * In-flight OAuth flows, keyed by `${serverName}|${wsId}|${principalId}`.
   *
   * **Invariant: at most one OAuth flow is alive per key at a time.**
   *
   * A flow's lifetime is bounded by the connection state machine, NOT by
   * promise resolution. The slot is set when `startAuth` constructs a fresh
   * flow and cleared from `recordConnectionStateChange` when the connection
   * reaches a terminal state (running / dead / crashed / not_authenticated /
   * reauth_required / stopped). While the slot is held, every subsequent
   * `startAuth` for the same key coalesces — returning the SAME promise the
   * first call returned, so concurrent callers all see the same
   * `authorizationUrl`. No second flow runs, so no second DCR or
   * `startAuthorization` runs, so the shared `verifier.json` and `client.json`
   * on disk are never clobbered mid-flight.
   *
   * This is the structural correctness story for the multi-fire / multi-tab
   * scenarios (UI hammering Connect via a re-render loop; two tabs both
   * clicking Connect simultaneously). Pre-fix, every inbound call started a
   * fresh flow that overwrote disk state — the user's chosen auth URL then
   * exchanged with someone else's verifier and the vendor returned
   * `invalid_code`. Coalescing eliminates the race by collapsing N calls into
   * 1 flow rather than trying to make N flows coexist on shared disk state.
   *
   * Lifetime authority: terminal state transitions in
   * `recordConnectionStateChange`. The `.catch(clear)` in the wrapper is a
   * fallback for pre-state-record sync failures (instance not found, invalid
   * principal) where no state transition will ever fire — without it, those
   * paths would lock the slot forever.
   */
  private authFlowsInFlight = new Map<string, Promise<{ authorizationUrl: string | null }>>();
  /**
   * Factory for per-workspace host-resources deps. Set by Runtime after
   * construction (`setConnectorMcpDepsFactory`). When set, every install
   * path threads the matching deps through `startConnectorSource` so the
   * spawned connector's McpSource registers inbound handlers for
   * `ai.nimblebrain/resources/{read,list}`. Null in test/minimal
   * runtimes that don't wire the host-resources subsystem — connectors
   * spawned in that mode can't call host-resources methods (the
   * handlers are never registered).
   */
  private getConnectorMcpDeps: ((wsId: string) => ConnectorMcpDeps) | null = null;

  /**
   * Reads the operator catalog. Set by Runtime after construction
   * (`setCatalogReader`). Every path here that builds a connection from an
   * installed ref passes it to `resolveRefTransport`, which a minted fleet
   * connector needs: its credential settings come from its catalog entry at
   * every start. Read only through {@link catalogReader}.
   */
  private readCatalog: CatalogEntriesReader | null = null;

  /**
   * The wired catalog reader, or one that rejects when none is wired. This is
   * the one runtime guard left on the catalog: the reader arrives after
   * construction (`setCatalogReader`, the lifecycle's settable-dependency
   * pattern), so the type cannot require it here. An unwired reader rejects,
   * which `resolveRefTransport` reads as an unreadable catalog, so a minted
   * connector fails to start rather than mint from its stored copy.
   */
  private catalogReader(): CatalogEntriesReader {
    return (
      this.readCatalog ??
      (() => Promise.reject(new Error("catalog reader not wired (setCatalogReader)")))
    );
  }

  /**
   * Notified when a workspace connection reaches `running`.
   *
   * Wired by the runtime at construction ({@link setConnectionRunningObserver})
   * so the hooks reconcile can run at the one moment both halves it needs are
   * true: a live source to hand a URL to, and a connector whose declarations
   * can be read. It exists as a settable observer rather than a direct call so
   * the lifecycle keeps knowing nothing about hooks, the workspace store, or
   * the connector catalog — the same shape as `setConnectorMcpDepsFactory` above.
   *
   * Must not throw and must not block: it is called synchronously from a state
   * transition on the hot connection path.
   */
  private onConnectionRunning: ((wsId: string, serverName: string) => void) | null = null;

  /**
   * The runtime's resolved work directory (`resolveWorkDir(config)`), wired by
   * Runtime after construction. Connector-skill cleanup on uninstall must use
   * THIS — not `defaultWorkDir()` — so it matches where install
   * (`runtime.getWorkDir()`) and the per-turn loader (`WorkspaceContext`)
   * resolve the `connector-skills/` store: those honor `config.workDir`, while
   * `defaultWorkDir()` only reads `NB_WORK_DIR`/`~/.nimblebrain`. The two
   * diverge when an operator sets `workDir` in `nimblebrain.json` with
   * `NB_WORK_DIR` unset. Null in minimal/test runtimes that don't wire it →
   * falls back to `defaultWorkDir()` (where the two coincide).
   */
  private resolvedWorkDir: string | null = null;

  /**
   * The configured brokered providers, wired by Runtime after construction.
   *
   * Empty until wired, which is the honest default for a minimal/test runtime
   * that configures no broker: with no provider registered, brokered teardown
   * and boot-state derivation fall back to what the kernel can do alone
   * (removing the credential directory; the generic auth check). A lifecycle
   * that IS running brokered connectors but was never handed the registry would
   * silently skip upstream revocation, so the skip is logged where it happens.
   */
  private managedConnectors: ManagedConnectorRegistry = managedConnectorRegistryOf([]);

  constructor(
    private eventSink: EventSink,
    private allowInsecureRemotes = false,
  ) {}

  /** Wire the runtime's resolved work directory (called by Runtime after construction). */
  setWorkDir(workDir: string): void {
    this.resolvedWorkDir = workDir;
  }

  /** Wire the configured managed-connector providers (called by Runtime after construction). */
  setManagedConnectorRegistry(registry: ManagedConnectorRegistry): void {
    this.managedConnectors = registry;
  }

  /**
   * The provider that owns this ref's brokered install, plus the ref itself.
   * `undefined` for a runtime-native ref, or for a brokered one whose provider
   * this deployment has not configured — the latter is logged, because it is
   * the case where a teardown or a probe silently does less than it should.
   */
  private brokeredProvider(
    ref: ConnectorRef | undefined,
    context: string,
  ): { provider: ManagedConnectorProvider; brokered: BrokeredRef } | undefined {
    const brokered = brokeredRef(ref);
    if (!brokered) return undefined;
    const provider = this.managedConnectors.get(brokered.provider);
    if (!provider) {
      log.warn(
        `[lifecycle] ${context}: no "${brokered.provider}" managed-connector provider is ` +
          `registered — skipping its half for ${brokered.connectorId}`,
      );
      return undefined;
    }
    return { provider, brokered };
  }

  /**
   * Whether disconnecting this connector means anything: its connection rests on
   * a credential a person authorized, which Disconnect revokes and Connect
   * re-establishes. True for a native OAuth connection and for a brokered one whose
   * provider can reconnect. False when the credential is configuration rather than a
   * sign-in — a platform-minted `provider` token or a stored bearer or header, the set
   * `connectorHasStaticAuth` names — because there is nothing to revoke and nothing
   * for a person to redo. The web offers Disconnect only where this is true; the
   * disconnect tool refuses an established connection where it is false.
   */
  isDisconnectable(ref: ConnectorRef | undefined): boolean {
    if (!ref) return false;
    const brokered = brokeredRef(ref);
    if (brokered) {
      const provider = this.managedConnectors.get(brokered.provider);
      return !!provider && brokerCanReconnect(provider);
    }
    return !connectorHasStaticAuth(ref);
  }

  /** Set the PlacementRegistry (called by Runtime after construction). */
  setPlacementRegistry(pr: PlacementRegistry): void {
    this.placementRegistry = pr;
  }

  /**
   * Wire the host-resources deps factory. Called by Runtime once the
   * resolver + rate-limit are constructed. When unset, sources start
   * without inbound `ai.nimblebrain/resources/*` handlers registered; a
   * server that needs them probes at runtime and adapts.
   */
  setConnectorMcpDepsFactory(factory: (wsId: string) => ConnectorMcpDeps): void {
    this.getConnectorMcpDeps = factory;
  }

  /** Wire the operator catalog reader. See {@link readCatalog}. */
  setCatalogReader(reader: CatalogEntriesReader): void {
    this.readCatalog = reader;
  }

  /**
   * Fire the connection-reached-running observer, for workspace connections only.
   *
   * A per-user (identity-plane) connection has no workspace-scoped hook to
   * provision, so it is not a transition anyone here is waiting for. Guarded
   * because this runs synchronously inside a state transition: an observer that
   * throws must not be able to take one down.
   */
  private notifyConnectionRunning(
    serverName: string,
    wsId: string,
    principalId: string,
    newState: ConnectionState,
  ): void {
    if (newState !== "running" || principalId !== WORKSPACE_PRINCIPAL_ID) return;
    if (!this.onConnectionRunning) return;
    try {
      this.onConnectionRunning(wsId, serverName);
    } catch (err) {
      log.warn("[lifecycle] connection-running observer threw", {
        serverName,
        wsId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Register the connection-reached-running observer. See the field doc. */
  setConnectionRunningObserver(observer: (wsId: string, serverName: string) => void): void {
    this.onConnectionRunning = observer;
  }

  /** Internal: resolve the workspace's host-resources deps, or undefined when unwired. */
  private resolveConnectorMcpDeps(wsId: string): ConnectorMcpDeps | undefined {
    return this.getConnectorMcpDeps?.(wsId);
  }

  // ---- Queries -----------------------------------------------------------

  /** Get a snapshot of all tracked connector instances. */
  getInstances(): ConnectorInstance[] {
    return [...this.instances.values()];
  }

  /**
   * Get a single instance by server name, scoped to a workspace.
   *
   * Checks workspace-scoped key (`name|wsId`) — every lookup must
   * be workspace-scoped to prevent cross-workspace data leakage.
   */
  getInstance(serverName: string, wsId: string): ConnectorInstance | undefined {
    return this.instances.get(`${serverName}|${wsId}`);
  }

  /** Remove an instance from tracking (workspace-scoped). */
  removeInstance(serverName: string, wsId: string): boolean {
    return this.instances.delete(`${serverName}|${wsId}`);
  }

  /** Update an existing instance's host UI metadata (workspace-scoped). */
  setInstanceUi(serverName: string, wsId: string, ui: ConnectorUiMeta | null): boolean {
    const instance = this.instances.get(`${serverName}|${wsId}`);
    if (!instance) return false;
    instance.ui = ui;
    return true;
  }

  // ---- Connector skills -------------------------------------------

  /**
   * Remove every skill materialized for a connection in the owner's
   * `connector-skills/<serverName>/`. Called on uninstall. Best-effort — a
   * missing store is a no-op.
   */
  removeBoundSkills(serverName: string, wsId: string, workDir: string): void {
    try {
      const connectorSkillsDir = new WorkspaceContext({ wsId, workDir }).getDataPath(
        CONNECTOR_SKILLS_SUBDIR,
      );
      removeConnectorSkillsForServer(connectorSkillsDir, serverName);
    } catch (err) {
      log.warn(
        `[connector-skills] failed to remove overlays for ${serverName}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  // ---- Uninstall ---------------------------------------------------------

  /**
   * Uninstall a connector (PRODUCT_SPEC ss3.4). Every connector is user-removable —
   * there is no `protected` guard.
   *
   * 1. Stop MCP server
   * 2. Remove source from ToolRegistry
   * 3. Emit connector.uninstalled
   * 4. Data is NOT deleted
   *
   * The workspace record is the connector's persistence, and the caller
   * (`manage_connectors`) rewrites it — this manager owns the live connection,
   * not the file.
   */
  async uninstall(nameOrPath: string, registry: ToolRegistry, wsId: string): Promise<void> {
    const { serverName, instance } = this.resolveUninstallTarget(nameOrPath, wsId);

    // Stop server, remove from registry. Every connector is user-removable
    // (no `protected` guard — install/uninstall is symmetric for all classes).
    await registry.removeSource(serverName);

    // Step 3b — Unregister placements for this workspace only
    if (this.placementRegistry) {
      this.placementRegistry.unregister(serverName, wsId);
    }

    // Track state change before removing
    if (instance) {
      this.transition(instance, "stopped");
      this.instances.delete(`${serverName}|${wsId}`);
    }

    // Step 4c — Clean up workspace-scoped credentials (best-effort).
    // Credentials are config, not data — they should not persist across
    // uninstalls. Data directories are preserved (step 6).
    if (instance) {
      await this.cleanupConnectorCredentials(instance, serverName);
    }

    // Step 4d — Remove the connection's materialized connector skills. Keyed on
    // serverName so it cleans up even when the instance was already lost.
    // Uses the runtime's resolved workDir (NOT `defaultWorkDir()`) so it
    // targets the same `connector-skills/` store install and load use under a
    // `nimblebrain.json` `workDir`. See `resolvedWorkDir`.
    this.removeBoundSkills(
      serverName,
      instance?.wsId ?? wsId,
      this.resolvedWorkDir ?? defaultWorkDir(),
    );

    // Step 5 — Emit event (data NOT deleted — step 6)
    this.eventSink.emit({
      type: "connector.uninstalled",
      data: { serverName, connectorName: nameOrPath, wsId },
    });
  }

  /**
   * Resolve the `(serverName, instance)` an uninstall targets. Resolves by
   * `(serverName, wsId)` first; falls back to a `connectorName` match within this
   * workspace. Lookups are always workspace-scoped — uninstalling in one
   * workspace must not affect another workspace's instance of the same connector.
   */
  private resolveUninstallTarget(
    nameOrPath: string,
    wsId: string,
  ): { serverName: string; instance: ConnectorInstance | undefined } {
    const serverName = nameOrPath;
    const direct = this.instances.get(`${serverName}|${wsId}`);
    if (direct) return { serverName, instance: direct };
    for (const inst of this.instances.values()) {
      if (inst.wsId === wsId && inst.connectorName === nameOrPath) {
        return { serverName: inst.serverName, instance: inst };
      }
    }
    return { serverName, instance: undefined };
  }

  /**
   * Best-effort teardown of a connector's workspace-scoped credentials on
   * uninstall: the OAuth records, and — for a brokered connector — the
   * provider's upstream connection plus its credential dir. Credentials are
   * config, not data; data dirs are preserved. Every step is guarded so one
   * failure can't sink the others.
   */
  private async cleanupConnectorCredentials(
    instance: ConnectorInstance,
    serverName: string,
  ): Promise<void> {
    // The runtime's resolved workDir, not `defaultWorkDir()` — install and the
    // OAuth callback wrote under `runtime.getWorkDir()`, and the two diverge
    // exactly when an operator sets `workDir` in `nimblebrain.json` without
    // `NB_WORK_DIR`. Clearing the wrong root leaves every credential behind.
    // Same rule as `seedUrlConnectionState`.
    const workDir = this.resolvedWorkDir ?? defaultWorkDir();
    // Drop the OAuth records as defense-in-depth. Uninstall normally follows a
    // `disconnect` (which invalidates "all" including the client record), but a
    // leftover from a partial earlier disconnect shouldn't survive an
    // uninstall. Worst case the keys are already gone; `deleteAll` is a no-op
    // then. A pending `auth_lost` write lands first, so it cannot re-create
    // the flag after the records are gone.
    await this.settleCredentialLossWrites(serverName, instance.wsId);
    try {
      await new McpOAuthRecords({
        owner: { type: "workspace", wsId: instance.wsId },
        serverName,
      }).deleteAll();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `[lifecycle] Failed to clear OAuth state for ${serverName} in ${instance.wsId}: ${msg}\n`,
      );
    }
    await this.cleanupBrokeredState(instance, serverName, workDir);
  }

  /**
   * Tear down a brokered connector's provider-side state on uninstall: the
   * provider revokes its connection (and any upstream grant the broker holds)
   * and drops whatever it keeps locally, then the kernel removes the connector's
   * credential directory to match the OAuth-records posture.
   *
   * Without this, uninstall-without-prior-disconnect — the realistic flow, since
   * users don't disconnect first — would leak local disk state and leave the
   * upstream connection alive at the broker forever, with no revoke path left in
   * the product once the ref naming it is gone. Best-effort: each step is
   * guarded, and `cleanup` never throws by contract.
   */
  private async cleanupBrokeredState(
    instance: ConnectorInstance,
    serverName: string,
    workDir: string,
  ): Promise<void> {
    const brokered = brokeredRef(instance.ref);
    if (!brokered) return;
    const owner: ConnectorOwner = { type: "workspace", wsId: instance.wsId };

    const resolved = this.brokeredProvider(instance.ref, "uninstall");
    if (resolved?.provider.cleanup) {
      try {
        const { lastError } = await resolved.provider.cleanup({ owner, brokered, workDir });
        if (lastError) {
          process.stderr.write(
            `[lifecycle] Failed to revoke the ${brokered.provider} connection for "${serverName}" ` +
              `in ${instance.wsId}: ${lastError}\n`,
          );
        }
      } catch (err) {
        // `cleanup` never throws by contract; guard anyway so a provider bug
        // can't sink the uninstall.
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(
          `[lifecycle] Failed to revoke the ${brokered.provider} connection for "${serverName}" ` +
            `in ${instance.wsId}: ${msg}\n`,
        );
      }
    }

    // The directory rule is the kernel's, so removing it is too — and it runs
    // whether or not a provider was registered to revoke upstream.
    try {
      rmSync(brokeredConnectorDir(workDir, owner, brokered.provider, brokered.connectorId), {
        recursive: true,
        force: true,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `[lifecycle] Failed to clear the ${brokered.provider} credential dir for ${serverName} ` +
          `in ${instance.wsId}: ${msg}\n`,
      );
    }
  }

  // ---- Start / Stop / Restart -------------------------------------------

  /**
   * Start a stopped connector (re-creates the MCP subprocess).
   * Dead connectors must be explicitly restarted with this method.
   */
  async startConnector(serverName: string, wsId: string, registry: ToolRegistry): Promise<void> {
    const instance = this.instances.get(`${serverName}|${wsId}`);
    if (!instance) {
      throw new Error(`No connector instance found for "${serverName}" in workspace "${wsId}"`);
    }

    if (instance.state === "running") return; // already running

    // Cannot auto-transition from dead — must go through explicit restart
    // (this IS the explicit restart entry-point)
    this.transition(instance, "starting");

    const source = registry.getSources().find((s) => s.name === serverName);
    if (source && source instanceof McpSource) {
      await source.start();
      this.transition(instance, "running");
    } else {
      throw new Error(`No McpSource found for "${serverName}" in registry`);
    }
  }

  /**
   * Stop a running connector (kills subprocess, keeps source registered).
   */
  async stopConnector(serverName: string, wsId: string, registry: ToolRegistry): Promise<void> {
    const instance = this.instances.get(`${serverName}|${wsId}`);
    if (!instance) {
      throw new Error(`No connector instance found for "${serverName}" in workspace "${wsId}"`);
    }

    if (instance.state === "stopped" || instance.state === "dead") return;

    const source = registry.getSources().find((s) => s.name === serverName);
    if (source && source instanceof McpSource) {
      await source.stop();
    }

    this.transition(instance, "stopped");
  }

  // ---- State transitions -------------------------------------------------

  /**
   * Update state on a ConnectorInstance. Public so HealthMonitor can
   * report crashed/recovered/dead transitions.
   */
  transition(instance: ConnectorInstance, newState: ConnectionState): void {
    instance.state = newState;
  }

  /**
   * Record a Connection state transition for a URL connector. Owns:
   *   - Updating the named Connection's state on the ConnectorInstance
   *   - Recomputing `ConnectorInstance.state` via `summarizeConnectionState`
   *   - Emitting the `connection.state_changed` SSE event
   *
   * Idempotent on no-op transitions (same state in, same state out — still
   * emits, since callers may rely on the event for "starting reconfirmed"
   * semantics; if that turns out noisy we can dedupe later).
   *
   * Creates the Connection if it doesn't exist yet. This lets the
   * background `start()` path call `recordConnectionStateChange(...,
   * "running")` without the caller having to construct the Connection
   * shape manually — useful for the headless OAuth path where pending_auth
   * is skipped entirely.
   *
   * Workspace-scoped connectors call with `principalId =
   * WORKSPACE_PRINCIPAL_ID`. Step 3 lights up real member ids.
   */
  recordConnectionStateChange(
    serverName: string,
    wsId: string,
    principalId: string,
    newState: ConnectionState,
    opts?: { authorizationUrl?: string; lastError?: string },
  ): void {
    // Release the OAuth-flow coalesce slot on any TERMINAL transition — ABOVE the
    // instance lookup so an instance removed mid-flight (uninstall / re-key) still
    // frees the slot. A headless success resolves the auth-URL promise without
    // rejecting, so `startAuth`'s `flow.catch()` CAS never fires — this terminal
    // transition is the sole slot-release path, so it must run whether or not the
    // instance is still tracked. Gated below the early return, a disappeared instance
    // would wedge a permanently-resolved flow in the slot and every later `startAuth`
    // for this key would short-circuit to it (Reconnect a silent no-op until restart).
    // `starting` / `pending_auth` are NOT terminal (the coalescing windows);
    // `Map.delete` is idempotent. See the `authFlowsInFlight` field comment.
    if (AUTH_FLOW_TERMINAL_STATES.has(newState)) {
      this.authFlowsInFlight.delete(authFlowKey(serverName, wsId, principalId));
    }

    const instance = this.instances.get(`${serverName}|${wsId}`);
    if (!instance) return;
    if (!instance.connections) instance.connections = new Map<string, Connection>();

    const existing = instance.connections.get(principalId);
    const next: Connection = {
      principalId,
      state: newState,
      // Authorization URL is only meaningful while pending_auth — clear it
      // on any other transition so a stale URL can't leak into /initiate.
      authorizationUrl:
        newState === "pending_auth"
          ? (opts?.authorizationUrl ?? existing?.authorizationUrl)
          : undefined,
      lastError: opts?.lastError ?? (newState === "running" ? undefined : existing?.lastError),
    };
    instance.connections.set(principalId, next);

    logTransition(serverName, wsId, existing?.state, next);
    this.persistBrokeredCredentialLoss(instance, existing?.state, newState);

    // Recompute the instance-level summary state, which readers that do not
    // track per-principal connections see.
    instance.state = summarizeConnectionState(instance.connections);

    this.notifyConnectionRunning(serverName, wsId, principalId, newState);

    this.eventSink.emit({
      type: "connection.state_changed",
      data: {
        wsId,
        serverName,
        connectorName: instance.connectorName,
        principalId,
        state: newState,
        ...(next.authorizationUrl ? { authorizationUrl: next.authorizationUrl } : {}),
        ...(next.lastError ? { lastError: next.lastError } : {}),
      },
    });
  }

  /**
   * A workspace source that a failed start left registered has reconnected on
   * a restart (`HealthMonitor`, or an inline recovery). Promote its connection
   * from `dead` to `running`, and leave every other state alone: `running`
   * already says so, and `reauth_required`, `not_authenticated`,
   * `pending_auth` and `stopped` each wait on the user, whom a reconnected
   * transport does not replace. A brokered connection keeps a working
   * transport while its vendor credential is gone, so promoting from
   * `reauth_required` here would undo the revalidator's verdict.
   */
  recordSourceRecovered(serverName: string, wsId: string): void {
    const connection = this.instances
      .get(`${serverName}|${wsId}`)
      ?.connections?.get(WORKSPACE_PRINCIPAL_ID);
    if (connection?.state !== "dead") return;
    this.recordConnectionStateChange(serverName, wsId, WORKSPACE_PRINCIPAL_ID, "running");
  }

  /**
   * Keep a brokered connection's `reauth_required` across a restart. The
   * revalidator's flip is the only record of a broker's lost credential, and the
   * boot seed otherwise reads the broker's local account as connected and seeds
   * `running`. The `auth_lost` flag is set when a live connection enters
   * `reauth_required` and cleared when it leaves for `running` (a Reconnect);
   * disconnect and uninstall clear it themselves. A first record (`from`
   * absent) is the boot seed, which read the flag and has nothing to write.
   *
   * Writes are chained per connection, so a clear never lands before the set it
   * follows. Best-effort: a failed write is logged, and the in-memory state
   * stands for this process.
   */
  private persistBrokeredCredentialLoss(
    instance: ConnectorInstance,
    from: ConnectionState | undefined,
    to: ConnectionState,
  ): void {
    if (from === undefined || from === to || !brokeredRef(instance.ref)) return;
    const owner: ConnectorOwner = { type: "workspace", wsId: instance.wsId };
    let write: (() => Promise<void>) | undefined;
    if (to === "reauth_required") write = () => setMcpOAuthAuthLost(owner, instance.serverName);
    else if (from === "reauth_required" && to === "running") {
      write = () => clearMcpOAuthAuthLost(owner, instance.serverName);
    }
    if (!write) return;
    const key = `${instance.serverName}|${instance.wsId}`;
    const next = (this.credentialLossWrites.get(key) ?? Promise.resolve())
      .then(write)
      .catch((err) => {
        log.warn(
          `[lifecycle] could not persist the credential state of ${instance.serverName} in ${instance.wsId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    this.credentialLossWrites.set(key, next);
    void next.finally(() => {
      if (this.credentialLossWrites.get(key) === next) this.credentialLossWrites.delete(key);
    });
  }

  /** In-flight `auth_lost` writes for brokered connections, keyed `serverName|wsId`. */
  private readonly credentialLossWrites = new Map<string, Promise<void>>();

  /**
   * Wait out a connection's pending `auth_lost` writes. Disconnect and uninstall
   * call it before they clear the flag, so a set still in flight cannot land
   * after the clear and bring the connection back as `reauth_required` on the
   * next boot. The chain never rejects; failures are logged where they occur.
   */
  private async settleCredentialLossWrites(serverName: string, wsId: string): Promise<void> {
    await this.credentialLossWrites.get(`${serverName}|${wsId}`);
  }

  /**
   * Every workspace connection in `reauth_required`: its credential was
   * rejected, and only a user's Reconnect (`startAuth`, or a broker's connect
   * flow) can replace it. The state survives a restart through `auth_lost`, so
   * this answers the same before and after one, whether or not a source is
   * registered for the connection.
   */
  reauthRequiredConnections(): Array<{ serverName: string; wsId: string; principalId: string }> {
    const out: Array<{ serverName: string; wsId: string; principalId: string }> = [];
    for (const inst of this.instances.values()) {
      for (const conn of inst.connections?.values() ?? []) {
        if (conn.state === "reauth_required") {
          out.push({ serverName: inst.serverName, wsId: inst.wsId, principalId: conn.principalId });
        }
      }
    }
    return out;
  }

  /**
   * Initiate (or restart) an OAuth flow for one (connector, principal) tuple.
   *
   * Unified entry point — the route handler calls this for both
   * workspace-scope (`principalId === "_workspace"`) and member-scope
   * connections without branching on scope.
   *
   * Behaviour:
   *  - Idempotent on double-click: if a `pending_auth` URL is already
   *    captured, return it immediately (debounce duplicate authorize
   *    requests).
   *  - Tears down any pre-existing source for this principal (running,
   *    dead, reauth_required, etc.) before constructing a fresh one. This
   *    is what makes Disconnect → Connect work without a process restart:
   *    the stale McpSource (with revoked tokens cached in memory) is
   *    replaced wholesale, not patched.
   *  - Rejects the call if the connection is already `running` — the
   *    caller should disconnect first; this surfaces as a 409-shaped
   *    error at the route layer.
   *
   * Background lifecycle: kicks off `source.start()`. If the provider
   * fires `onInteractiveAuthRequired`, the URL is captured + the
   * promise resolves with it; otherwise (headless / pre-authenticated
   * path) the source connects, transitions to `running`, and the auth
   * URL promise resolves with `null` — a success the route surfaces as
   * "already connected" (#679).
   */
  async startAuth(
    serverName: string,
    wsId: string,
    principalId: string,
    opts: StartAuthOptions,
  ): Promise<{ authorizationUrl: string | null }> {
    // In-flight coalesce: if a startAuth for this key is mid-flight, return
    // its promise. See `authFlowsInFlight` field comment for the race this
    // closes (DCR + verifier.json clobber by a second startAuth that slips
    // past the pending_auth debounce while the first is still in `starting`).
    const key = authFlowKey(serverName, wsId, principalId);
    const existingFlow = this.authFlowsInFlight.get(key);
    if (existingFlow) return existingFlow;

    const flow = this.startAuthInner(serverName, wsId, principalId, opts);
    this.authFlowsInFlight.set(key, flow);
    // Fallback clear for pre-state-record sync failures only (instance not
    // found, wrong principal, missing ref). Successful flows and async
    // failures clear the slot via `recordConnectionStateChange`'s terminal-
    // state branch — see the `authFlowsInFlight` field comment. We must NOT
    // clear on success here: that would re-introduce the very race this
    // closes (slot empty during the user's OAuth window → next inbound call
    // starts a fresh flow → verifier.json clobbered → invalid_code).
    //
    // CAS guards against a later flow that won the race being cleared by an
    // earlier one's catch. Idempotent — Map.delete on a key cleared by the
    // state transition is a no-op.
    flow.catch(() => {
      if (this.authFlowsInFlight.get(key) === flow) {
        this.authFlowsInFlight.delete(key);
      }
    });
    return flow;
  }

  private async startAuthInner(
    serverName: string,
    wsId: string,
    principalId: string,
    opts: StartAuthOptions,
  ): Promise<{ authorizationUrl: string | null }> {
    const instance = this.instances.get(`${serverName}|${wsId}`);
    if (!instance) {
      throw new Error(`[lifecycle] connector "${serverName}" not installed in workspace ${wsId}`);
    }
    if (!instance.ref) {
      throw new Error(`[lifecycle] missing URL ref for "${serverName}" — cannot construct source`);
    }
    // Every URL connector is workspace-scoped, so the only legal principal
    // is `WORKSPACE_PRINCIPAL_ID`.
    if (principalId !== WORKSPACE_PRINCIPAL_ID) {
      throw new Error(
        `[lifecycle] startAuth: principal "${principalId}" is not a workspace principal — ` +
          "install the connector into a workspace, or as a personal connector.",
      );
    }

    // Reuse an existing pending_auth URL if present (debounce double-clicks).
    const existingConn = instance.connections?.get(principalId);
    if (existingConn?.state === "pending_auth" && existingConn.authorizationUrl) {
      return { authorizationUrl: existingConn.authorizationUrl };
    }
    if (existingConn?.state === "running") {
      throw new ConnectorAlreadyConnectedError(serverName);
    }

    // Tear down any stale source for this principal. Necessary after
    // disconnect (tokens revoked but McpSource still alive in memory),
    // after reauth_required, and after dead/crashed states. We construct
    // a fresh provider+source below regardless of prior state.
    await this.teardownConnectionSource(serverName, wsId);

    // Taken after that removal, which supersedes the starts before it.
    const registry = this.workspaceRegistries().get(wsId);
    const start = registry?.beginStart(serverName);
    try {
      return await this.startSignIn(serverName, wsId, principalId, opts, instance, start);
    } finally {
      if (start) registry?.endStart(start);
    }
  }

  /** `startAuth`'s source: built from the instance's ref, registered, and started for a person's sign-in. */
  private async startSignIn(
    serverName: string,
    wsId: string,
    principalId: string,
    opts: StartAuthOptions,
    instance: ConnectorInstance,
    start: SourceStart | undefined,
  ): Promise<{ authorizationUrl: string | null }> {
    // Resolve pre-registered OAuth client config (Track A: oauthClient
    // + scopes + additionalAuthorizationParams). Dereferences the client
    // secret from the workspace credential store when present.
    const ref = instance.ref;
    if (!ref) {
      throw new Error(`[lifecycle] missing URL ref for "${serverName}" — cannot construct source`);
    }
    const staticClient = await resolveStaticOAuthClient({
      ref,
      wsId,
      serverName,
    });

    // Construct provider with our pending-auth callback. The callback
    // fires synchronously inside `redirectToAuthorization` BEFORE the
    // provider throws UnauthorizedError, so it always runs before
    // McpSource.start() returns (or its background promise resolves).
    let capturedAuthUrl: string | undefined;
    // Resolves with the interactive authorization URL, or `null` when the source
    // connected WITHOUT an interactive flow (a provider-minted / pre-authenticated
    // source) — a success the route surfaces as "already connected" (#679).
    let resolveAuthUrl!: (url: string | null) => void;
    let rejectAuthUrl!: (err: Error) => void;
    const authUrlPromise = new Promise<string | null>((res, rej) => {
      resolveAuthUrl = res;
      rejectAuthUrl = rej;
    });
    // Defensive no-op handler — if the caller's race loses to the
    // timeout / pending_auth resolution, the other path's settle won't
    // become an unhandled rejection.
    authUrlPromise.catch(() => {});

    // Cancel the provider's outbound fetches when the 15s race resolves
    // (either branch). Without this, an unresponsive auth server's
    // redirect-probe TCP read keeps running for its full network
    // timeout (often 30–60s) after we've already surfaced the timeout
    // to the caller.
    const providerAbort = new AbortController();

    // Human-readable workspace name for the vendor's consent screen, in
    // place of the opaque wsId. Best-effort — falls back to the id.
    const ownerDisplayName = await resolveWorkspaceDisplayName(opts.workDir, wsId);

    const provider = this.buildWorkspaceOAuthProvider({
      serverName,
      wsId,
      principalId,
      opts,
      ref,
      ownerDisplayName,
      staticClient,
      providerAbort,
      onInteractiveAuthRequired: (url) => {
        capturedAuthUrl = url;
        this.recordConnectionStateChange(serverName, wsId, principalId, "pending_auth", {
          authorizationUrl: url,
        });
        resolveAuthUrl(url);
      },
    });
    const source = new McpSource(
      serverName,
      {
        type: "remote",
        url: new URL(ref.url),
        // Resolved like the boot path, so Reconnect / `/v1/mcp-auth/initiate`
        // builds the same transport a restart would.
        transportConfig: (
          await resolveRefTransport(ref, this.catalogReader(), { kind: "workspace", wsId })
        ).transportConfig,
        resolveTransportConfig: async () =>
          (await resolveRefTransport(ref, this.catalogReader(), { kind: "workspace", wsId }))
            .transportConfig,
        // Honor the per-call flag, same source the OAuth provider above and the
        // startup-time validateConnectorUrl use — not the manager default — so the
        // transport's SSRF guard agrees with what this install was authorized for.
        allowInsecure: opts.allowInsecureRemotes === true,
        authProvider: provider,
        ...(await catalogTransportOptions(ref, { kind: "workspace", wsId })),
      },
      this.eventSink,
      composeConnectorMcpContext(this.resolveConnectorMcpDeps(wsId), serverName),
    );

    // Wire the new source into the workspace registry BEFORE start so
    // any tool call during the flow finds it (and gets a "starting" /
    // "pending_auth" structured error instead of "no source").
    const registry = this.workspaceRegistries().get(wsId);
    // `teardownConnectionSource` above already dropped any prior source under
    // this name, so the name is free and the eviction half of `adoptSource` is
    // not what this call is for. What it IS for is the return value: `false`
    // means a concurrent start (a `tryRecoverSource` landing in the window since
    // the teardown) registered a LIVE source first.
    //
    // That winner routes and serves normally — routing is `sources.get(name)`,
    // and `adoptSource` declines only to a live incumbent. So the cost of
    // ignoring the `false` is narrower than "the connector is broken": this source
    // would leak its transport and provider, and the connection record would
    // bind an object nothing routes to. Stopping it is the fix.
    //
    // The throw is the blunt part and is tracked separately (#825): a user whose
    // connector was just healed by the concurrent recovery is told to retry, and
    // the retry then hits "already connected". The right shape is the one
    // `finalizeUrlSourceStart` uses — stop the loser, don't bind it, don't fail
    // the caller — which needs `adoptSource` to own the behaviour rather than
    // three call sites hand-rolling it.
    //
    // A start superseded since it read the ref gives `false` too, and a retry
    // signs in with the settings that replaced them.
    if (registry && !(await registry.adoptSource(source, start))) {
      await source.stop();
      throw new Error(
        `[lifecycle] startAuth: "${serverName}" in ${wsId} was changed or started by something else; ` +
          "retry the connection",
      );
    }
    this.recordConnectionStateChange(serverName, wsId, principalId, "starting");

    // Arm interactive OAuth for THIS user-initiated start only. The
    // `interactiveAuthAllowed` flag gates whether a start may drive a browser
    // flow vs. fail fast to `reauth_required`; only a user-initiated reconnect
    // (a human is waiting) should arm it. Disarm once this start settles
    // (`.finally` below) so the flag never leaks into a later background start
    // on the same provider: once this fresh source is in the registry,
    // HealthMonitor sweeps it, and a liveness reconnect must never carry a stale
    // armed flag.
    provider.setInteractiveAuthAllowed(true);

    // Background start. The provider's callback resolves `authUrlPromise`
    // when interactive auth is required. If start() succeeds without ever
    // hitting interactive (headless / pre-authenticated), we transition to
    // running and resolve the auth URL promise with `null` — a success the
    // route reports as "already connected" so the UI refreshes state (#679).
    this.startAuthBackground({
      source,
      provider,
      serverName,
      wsId,
      principalId,
      getCapturedAuthUrl: () => capturedAuthUrl,
      resolveAuthUrl,
      rejectAuthUrl,
    });

    // Race the auth URL signal against a hard timeout. 15s is generous —
    // the provider's redirect probe + the SDK's metadata fetch + DCR
    // typically complete in under 5s on a healthy server.
    const TIMEOUT_MS = 15_000;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, rej) => {
      timeoutHandle = setTimeout(
        () => rej(new Error(`[lifecycle] startAuth timed out after ${TIMEOUT_MS}ms`)),
        TIMEOUT_MS,
      );
    });
    try {
      const authorizationUrl = await Promise.race([authUrlPromise, timeout]);
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      // SUCCESS: the interactive flow (or a headless completion) continues
      // in the background `source.start()` — it still has to run the token
      // exchange + reconnect when the user returns from the authorization
      // server. Do NOT abort the provider here; that would cancel a
      // still-pending flow's in-flight fetches mid-dance. The abort below
      // is only for the give-up paths.
      return { authorizationUrl };
    } catch (err) {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      // Timed out, or the background start() rejected before any auth URL
      // (headless / pre-auth failure). Cancel the provider's in-flight
      // fetches so an unresponsive auth server's TCP read doesn't linger
      // for its full network deadline.
      providerAbort.abort();
      throw err;
    }
  }

  /**
   * Construct the workspace-scoped OAuth provider for a `startAuth` flow,
   * wiring the caller's interactive-auth callback and a reauth_required hook
   * for mid-session auth loss. Tokens route through the workspace credential
   * handle; the abort signal cancels in-flight fetches on give-up.
   */
  private buildWorkspaceOAuthProvider(args: {
    serverName: string;
    wsId: string;
    principalId: string;
    opts: StartAuthOptions;
    ref: ConnectorRef;
    ownerDisplayName: string | undefined;
    staticClient: StaticOAuthClient | undefined;
    providerAbort: AbortController;
    onInteractiveAuthRequired: (url: string) => void;
  }): WorkspaceOAuthProvider {
    const {
      serverName,
      wsId,
      principalId,
      opts,
      ref,
      ownerDisplayName,
      staticClient,
      providerAbort,
      onInteractiveAuthRequired,
    } = args;
    return new WorkspaceOAuthProvider({
      clientIdentity: oauthClientIdentity(),
      owner: { type: "workspace", wsId },
      ...(ownerDisplayName ? { ownerDisplayName } : {}),
      serverName,
      // Workspace-scoped tokens route the credential directory through
      // the typed handle.
      workspaceContext: new WorkspaceContext({ wsId, workDir: opts.workDir }),
      callbackUrl: opts.callbackUrl,
      clientMetadataUrl:
        opts.clientMetadataUrl === undefined
          ? mcpClientMetadataUrl()
          : (opts.clientMetadataUrl ?? undefined),
      allowInsecureRemotes: opts.allowInsecureRemotes === true,
      headlessAuthProbe: ref.headlessAuthProbe === true,
      onInteractiveAuthRequired,
      // Mid-session auth loss on this connection (a tool call hit
      // UnauthorizedError because the refresh token was rejected). Flip to
      // reauth_required so the UI offers "Reconnect" instead of silently
      // failing every call. No authorizationUrl — Reconnect re-initiates.
      onAuthLost: () => {
        this.recordConnectionStateChange(serverName, wsId, principalId, "reauth_required");
      },
      ...(staticClient ? { staticClient } : {}),
      ...(ref.scopes ? { scopes: ref.scopes } : {}),
      ...(ref.additionalAuthorizationParams
        ? { additionalAuthorizationParams: ref.additionalAuthorizationParams }
        : {}),
      abortSignal: providerAbort.signal,
    });
  }

  /**
   * Kick off the fire-and-forget `source.start()` for a `startAuth` flow. On
   * success transitions to `running` (and, for the headless / pre-authenticated
   * path with no captured URL, resolves the caller's auth-URL promise with `null`
   * — a success the route reports as "already connected"); on failure logs,
   * transitions to `dead` with the error (`reauth_required` while `auth_lost` is
   * set), and rejects the promise on the pre-auth path. Always disarms interactive auth so a later background reconnect of this
   * long-lived source can't drive a browser flow.
   */
  private startAuthBackground(args: {
    source: McpSource;
    provider: WorkspaceOAuthProvider;
    serverName: string;
    wsId: string;
    principalId: string;
    getCapturedAuthUrl: () => string | undefined;
    resolveAuthUrl: (url: string | null) => void;
    rejectAuthUrl: (err: Error) => void;
  }): void {
    const {
      source,
      provider,
      serverName,
      wsId,
      principalId,
      getCapturedAuthUrl,
      resolveAuthUrl,
      rejectAuthUrl,
    } = args;
    void source
      .start()
      .then(() => {
        this.recordConnectionStateChange(serverName, wsId, principalId, "running");
        if (!getCapturedAuthUrl()) {
          // Connected without ever hitting interactive auth (provider-minted, or
          // valid tokens already on hand). That is a SUCCESS — the source is now
          // `running`. Resolve with no URL so the caller returns "already
          // connected" (the UI refreshes state) instead of a spurious failure. (#679)
          resolveAuthUrl(null);
        }
      })
      .catch(async (err) => {
        // The source was stopped while its sign-in was open (a disconnect, an
        // uninstall). Whoever stopped it records what the connection is now; a
        // `dead` written here would land over that. The provider registers the
        // flow and captures the auth URL in one synchronous step, so the
        // caller's promise is already settled.
        if (err instanceof OAuthFlowAbandonedError) {
          log.info(
            `[lifecycle] startAuth: ${serverName} sign-in abandoned for ${principalId} in ${wsId}`,
          );
          return;
        }
        // An error with an empty `.message` falls back to its `.name`, so the
        // surfaced diagnostic is never blank, which is nearly as useless as
        // swallowing it. (The SDK's `OAuthError` carries the OAuth error code,
        // e.g. `invalid_grant`, as its message.)
        const msg = err instanceof Error ? err.message || err.name : String(err);
        // Always surface the failure, including on the interactive path
        // (capturedAuthUrl set): if the background start() fails AFTER the
        // auth URL was returned — the token exchange or reconnect throws once
        // the user comes back, or the pending flow times out — a swallowed
        // error leaves the connection stuck in `pending_auth` ("Connecting…")
        // forever with no log and no tokens. Log it and move the connection to
        // `dead` or `reauth_required` (+ lastError) so the UI offers a
        // recoverable Reconnect instead of an indefinite spinner.
        log.warn(
          `[lifecycle] startAuth: ${serverName} start failed for ${principalId} in ${wsId}: ${msg}`,
        );
        await this.recordStartAuthFailure(source, serverName, wsId, principalId, {
          lastError: userFacingStartError(err, msg),
        });
        // A sign-in that ended without a code leaves nothing a restart can
        // use: only a person can sign in, and Reconnect builds a fresh source
        // for that. This source's provider holds its one flow for life, so a
        // restart would wait on the settled flow and fail the same way on
        // every HealthMonitor sweep. Stopped, the source is terminal for the
        // monitor and for on-demand reconnects (`isStopped`), and stays
        // registered so a tool call still gets a structured answer.
        if (err instanceof OAuthFlowExpiredError || err instanceof OAuthFlowRefusedError) {
          void source.stop().catch(() => {});
        }
        // `authUrlPromise` already resolved on the interactive path, so a
        // reject there is a no-op; only the headless / pre-auth failure path
        // (no captured URL) still needs the caller's promise rejected.
        if (!getCapturedAuthUrl()) {
          rejectAuthUrl(err instanceof Error ? err : new Error(msg));
        }
      })
      .finally(() => {
        // Disarm interactive auth — subsequent (background) reconnects of this
        // long-lived source must NOT drive a browser flow.
        provider.setInteractiveAuthAllowed(false);
      });
  }

  /**
   * Record a failed `startAuth` start: `dead`, or `reauth_required` while
   * `auth_lost` is set. With the flag set the credential is still the rejected
   * one, so `reauth_required` is the state the boot seed derives from the same
   * flag (a restart does not change it), and the one `HealthMonitor` and
   * `tryRecoverSource` leave to the user. A teardown that lands during the read
   * stops the source and records the connection itself, so nothing is written
   * over it.
   */
  private async recordStartAuthFailure(
    source: McpSource,
    serverName: string,
    wsId: string,
    principalId: string,
    opts: { lastError: string },
  ): Promise<void> {
    const authLost = await hasMcpOAuthAuthLost({ type: "workspace", wsId }, serverName).catch(
      () => false,
    );
    if (source.isStopped()) return;
    this.recordConnectionStateChange(
      serverName,
      wsId,
      principalId,
      authLost ? "reauth_required" : "dead",
      opts,
    );
  }

  /**
   * Disconnect one (connector, principal) tuple. Revokes tokens at the AS
   * (RFC 7009 best-effort), deletes local credentials, tears down the
   * McpSource, and transitions the Connection to `not_authenticated`.
   *
   * Symmetric across workspace-scope and member-scope. After disconnect,
   * a subsequent `startAuth` will construct a fresh source from scratch
   * — no stale state lingers.
   */
  async disconnect(
    serverName: string,
    wsId: string,
    principalId: string,
    opts: { workDir: string; allowInsecureRemotes?: boolean },
  ): Promise<{
    revoked: { access?: boolean; refresh?: boolean };
    deletedLocal: boolean;
    revokeError?: string;
  }> {
    const instance = this.instances.get(`${serverName}|${wsId}`);
    if (!instance) {
      throw new Error(`[lifecycle] connector "${serverName}" not installed in workspace ${wsId}`);
    }
    const ref = instance.ref;
    if (!ref) {
      throw new Error(`[lifecycle] missing URL ref for "${serverName}" — cannot revoke tokens`);
    }
    // Every URL connector is workspace-scoped. The only legal
    // principal is `WORKSPACE_PRINCIPAL_ID`.
    if (principalId !== WORKSPACE_PRINCIPAL_ID) {
      throw new Error(
        `[lifecycle] disconnect: principal "${principalId}" is not a workspace principal — ` +
          "a workspace connector is disconnected as the workspace; disconnect a personal connector from the identity plane.",
      );
    }

    // A brokered connector's credentials are not among our OAuth records —
    // the broker holds them — so disconnect asks the provider to tear its
    // connection down instead. Same `cleanup` arm uninstall uses: revoke the
    // upstream connection (the vendor's OAuth tokens go with it) and drop the
    // provider's local record, so a subsequent Connect can't short-circuit on a
    // stale active account.
    //
    // ONLY for a provider that can re-establish what it just destroyed. A broker
    // that offers no reconnect (`initiate` / `connectApiKey`) would turn
    // disconnect into a one-way door — `createSession` runs on fresh install
    // only, behind the dedupe check, so the connector could never be reconnected,
    // only uninstalled and reinstalled. Those fall through to the generic path
    // below, which drops the local source and records `not_authenticated`
    // without destroying anything upstream; their teardown belongs on uninstall,
    // where reinstall genuinely re-mints the connection.
    //
    // A broker doesn't necessarily differentiate access from refresh — one
    // delete may revoke both at the upstream vendor. Reporting `{ access }` only
    // (not faking `refresh`) keeps the return shape honest about what we know.
    const brokeredTarget = this.brokeredProvider(ref, "disconnect");
    if (brokeredTarget?.provider.cleanup && brokerCanReconnect(brokeredTarget.provider)) {
      const { upstreamDeleted, localDeleted, lastError } = await brokeredTarget.provider.cleanup({
        owner: { type: "workspace", wsId },
        brokered: brokeredTarget.brokered,
        workDir: opts.workDir,
      });
      await this.teardownConnectionSource(serverName, wsId);
      await this.settleCredentialLossWrites(serverName, wsId);
      await clearMcpOAuthAuthLost({ type: "workspace", wsId }, serverName);
      this.recordConnectionStateChange(serverName, wsId, principalId, "not_authenticated", {
        authorizationUrl: undefined,
      });
      const outcome = {
        revoked: { access: upstreamDeleted },
        deletedLocal: localDeleted,
        ...(lastError ? { revokeError: lastError } : {}),
      };
      logDisconnect(serverName, wsId, true, outcome);
      return outcome;
    }

    const revokeAbort = new AbortController();
    const provider = new WorkspaceOAuthProvider({
      clientIdentity: oauthClientIdentity(),
      owner: { type: "workspace", wsId },
      serverName,
      workspaceContext: new WorkspaceContext({ wsId, workDir: opts.workDir }),
      // Resolve through the single source of truth, same as boot-start
      // and `initiate`. Although revocation doesn't run an authorize
      // round-trip, constructing the provider loads client.json
      // and runs the DCR drift check against this `callbackUrl` — a
      // placeholder (the old `http://_/`) never matches the registered
      // redirect_uri, so it spuriously discards the client, mints a new
      // client_id on the next flow, and orphans the refresh token. See
      // src/oauth/mcp-callback-url.ts.
      callbackUrl: mcpAuthCallbackUrl(),
      clientMetadataUrl: mcpClientMetadataUrl(),
      allowInsecureRemotes: opts.allowInsecureRemotes === true,
      abortSignal: revokeAbort.signal,
    });
    const revokeTimeout = setTimeout(() => revokeAbort.abort(), DISCONNECT_REVOKE_TIMEOUT_MS);
    let result: Awaited<ReturnType<WorkspaceOAuthProvider["revokeAndDeleteTokens"]>>;
    try {
      result = await provider.revokeAndDeleteTokens({ connectorUrl: ref.url });
    } finally {
      clearTimeout(revokeTimeout);
    }

    await this.teardownConnectionSource(serverName, wsId);
    // A disconnect is deliberate: whatever broke before it, the connection now
    // rests. Cleared after teardown, so a refresh still in flight on the old
    // source — racing the revoke above — cannot set it again.
    await this.settleCredentialLossWrites(serverName, wsId);
    await clearMcpOAuthAuthLost({ type: "workspace", wsId }, serverName);

    this.recordConnectionStateChange(serverName, wsId, principalId, "not_authenticated", {
      authorizationUrl: undefined,
    });

    const outcome = {
      revoked: result.revoked,
      deletedLocal: result.deletedLocal,
      ...(result.error ? { revokeError: result.error } : {}),
    };
    logDisconnect(serverName, wsId, false, outcome);
    return outcome;
  }

  /**
   * Point an installed connection at a ref whose credentials do not carry
   * over (a replaced pre-registered OAuth client, or a new endpoint, client or
   * scopes from a plugin update) and make it sign in again.
   *
   * Tokens, the PKCE verifier, the DCR registration and any identity were
   * minted for the previous settings, which the vendor will not accept under
   * the new ones (and which must never be sent to another origin), so every
   * OAuth record goes. Nothing is revoked upstream: revocation authenticates as
   * the client that minted the tokens, which may already be replaced. The
   * connection lands in `not_authenticated`, so the next Connect runs
   * `startAuth` with `ref`. One that carries its own credential has no sign-in
   * to wait for: it lands in `dead`, its source gone, until the caller's start
   * or a recovery brings it up.
   *
   * The caller persists `ref` to the workspace record; run before that write,
   * an interruption never leaves the new settings stored beside the old
   * credentials. This updates the copy the live instance reads. With no live
   * instance only the records go. A record that cannot be deleted throws, and
   * the live instance keeps its previous ref, matching what is stored.
   */
  async replaceConnectionRef(serverName: string, wsId: string, ref: ConnectorRef): Promise<void> {
    const instance = this.instances.get(`${serverName}|${wsId}`);
    const previous = instance?.ref;
    if (instance) instance.ref = { ...ref };
    try {
      if (instance) await this.teardownConnectionSource(serverName, wsId);
      await new McpOAuthRecords({ owner: { type: "workspace", wsId }, serverName }).deleteAll();
    } catch (err) {
      if (instance) instance.ref = previous;
      throw err;
    }
    if (!instance) return;
    if (connectorHasStaticAuth(ref)) {
      this.recordConnectionStateChange(serverName, wsId, WORKSPACE_PRINCIPAL_ID, "dead", {
        lastError: "Its connection settings changed, and it has not started on them yet.",
      });
      return;
    }
    this.recordConnectionStateChange(
      serverName,
      wsId,
      WORKSPACE_PRINCIPAL_ID,
      "not_authenticated",
      { authorizationUrl: undefined },
    );
  }

  /**
   * Point the live instance back at `ref`, the one stored, after a
   * {@link replaceConnectionRef} whose caller then failed to store the new
   * ref. Its sign-in stays gone, as the records do. No-op when the connector
   * has no live instance here.
   */
  restoreConnectionRef(serverName: string, wsId: string, ref: ConnectorRef): void {
    const instance = this.instances.get(`${serverName}|${wsId}`);
    if (instance) instance.ref = { ...ref };
  }

  /**
   * Take `ref` as the live instance's copy of what is stored, and read again
   * which catalog entry it is the server of. For a connection whose supplying
   * plugin or that plugin's record changed: its sign-in, state and source stay.
   * An unreadable catalog keeps the last id.
   */
  async adoptStoredRef(serverName: string, wsId: string, ref: ConnectorRef): Promise<void> {
    this.restoreConnectionRef(serverName, wsId, ref);
    const catalogId = await catalogIdFor(ref, { kind: "workspace", wsId });
    const instance = this.instances.get(`${serverName}|${wsId}`);
    if (instance && catalogId) instance.catalogId = catalogId;
  }

  /**
   * Build a running workspace connection's source again, with the credentials
   * it has, so it takes what its catalog entry says now. Nothing to do when no
   * source is registered or starting: the next start reads the entry. One in
   * `reauth_required` is only stopped: nothing but the user's Reconnect leaves
   * that state, and it builds its own source. Returns why it did not start; the
   * source is then kept and retried like any failed start.
   */
  async rebuildConnectionSource(
    serverName: string,
    wsId: string,
    workDir: string,
  ): Promise<string | undefined> {
    const registry = this.workspaceRegistries().get(wsId);
    if (!registry?.hasSource(serverName) && !registry?.isStarting(serverName)) return undefined;
    await this.teardownConnectionSource(serverName, wsId);
    const connections = this.instances.get(`${serverName}|${wsId}`)?.connections;
    if (connections?.get(WORKSPACE_PRINCIPAL_ID)?.state === "reauth_required") return undefined;
    try {
      await this.ensureSourceRegistered(serverName, wsId, workDir);
      return undefined;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.recordInstallStartFailure(serverName, wsId, error);
      return error;
    }
  }

  /**
   * Stop a personal connection's source and keep its credentials, so its next
   * use builds it again from what its catalog entry says now. Returns whether
   * one was running or starting.
   */
  async dropIdentityConnectorSource(userId: string, serverName: string): Promise<boolean> {
    const registry = this.registriesByUser.get(userId);
    if (!registry) return false;
    const ran = registry.hasSource(serverName) || registry.isStarting(serverName);
    try {
      await registry.removeSource(serverName);
    } catch (err) {
      log.warn(
        `[lifecycle] identity source.stop() failed for ${userId}|${serverName}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      const source = registry.getSource(serverName);
      if (source) await registry.discardSource(source);
    }
    return ran;
  }

  /**
   * Stop and unwire the McpSource for one (connector, workspace-principal)
   * tuple. Stops `source.stop()` and removes the source from the
   * workspace registry.
   *
   * Every URL workspace connector binds to a workspace. Personal connectors
   * live on the identity plane and never reach here.
   *
   * Idempotent: silently no-ops if no source is currently wired up.
   *
   * Takes no principal: every caller (`startAuth`, `disconnect`) has already
   * refused one other than `WORKSPACE_PRINCIPAL_ID`.
   */
  private async teardownConnectionSource(serverName: string, wsId: string): Promise<void> {
    // `removeSource` calls `stop()` on the way out, so the registry entry is
    // both the handle and the teardown. There is no second reference to stop.
    // Removed even when none is registered: a start under way is superseded.
    await this.workspaceRegistries().get(wsId)?.removeSource(serverName);
  }

  /**
   * The live `McpSource` behind one workspace connection, or `null`.
   *
   * The registry is where a source lives — this reads it back through the same
   * `(wsId, serverName)` key the connection record carries, so a consumer never
   * holds a reference across a reconnect. `adoptSource` replaces the entry
   * wholesale when a source is re-established (boot self-heal, Reconnect,
   * `tryRecoverSource`), and a reference captured before that points at the
   * stopped predecessor.
   *
   * `null` distinguishes two cases a caller usually wants to treat alike and
   * must not confuse with a bad state: the workspace has no registry (a
   * lifecycle constructed outside `Runtime.start`), or the name resolves to
   * nothing — an install whose eager start failed, an uninstall in flight.
   * Neither is a reason to start anything here; a source's own recovery
   * machinery owns that.
   */
  connectionSource(serverName: string, wsId: string): McpSource | null {
    const source = this.workspaceRegistries().get(wsId)?.getSource(serverName);
    const unwrapped = source instanceof SharedSourceRef ? source.unwrap() : source;
    return unwrapped instanceof McpSource ? unwrapped : null;
  }

  /**
   * Ask a connection's connected service which account it is signed in as,
   * through the tool its catalog entry declares (`AccountLookup`). Null when
   * the connection has no live source in this process, or the tool names no
   * account. Never throws.
   *
   * Asks only a source that is already connected and starts nothing: a
   * connectors listing must not start a cold connector to label it. A
   * personal connector that is authenticated but cold is labelled the first
   * time it is listed after something has used it.
   */
  lookUpAccount(
    owner: ConnectorOwner,
    serverName: string,
    lookup: AccountLookup,
  ): Promise<string | null> {
    const source =
      owner.type === "workspace"
        ? this.connectionSource(serverName, owner.wsId)
        : this.registriesByUser.get(owner.userId)?.getSource(serverName);
    if (!(source instanceof McpSource) || !source.isAlive()) return Promise.resolve(null);
    return this.accountLookups.ask(source, lookup);
  }

  /**
   * The runtime's `wsId` → `ToolRegistry` map, **asked for on every read**.
   * Required so `startAuth` / `disconnect` / `connectionSource` can reach a
   * workspace's sources without callers having to thread the registry through
   * every lifecycle entry point.
   *
   * A registry is added to that map whenever a workspace is provisioned
   * (`Runtime.ensureWorkspaceRegistry`), including long after boot, so what
   * the lifecycle needs is the map the runtime holds *now*. Neither a copy of
   * its contents nor a reference captured at wiring time is that: each is a
   * second thing to keep equal to the first, and a workspace the lifecycle
   * cannot see is one whose connectors are never polled and never torn down.
   *
   * Asking is the same rule `connectionSource` applies one level down —
   * resolve at the point of use and there is nothing to go stale. Unbound
   * until `bindWorkspaceRegistries`: a lifecycle constructed outside
   * `Runtime.start` reads an empty map and answers "no registry" everywhere.
   */
  private workspaceRegistries: () => ReadonlyMap<string, ToolRegistry> = () =>
    NO_WORKSPACE_REGISTRIES;

  /**
   * Map of `userId` → `ToolRegistry` holding that user's started personal
   * connectors — the owner-keyed sibling of `workspaceRegistries`. Reuses the same
   * `ToolRegistry` type and `startConnectorSource` path; only the owner (identity)
   * and credential root (`users/<userId>/...`) differ. Created lazily on first
   * `getIdentityConnectorSource` for a user, per-pod in-memory (same clustering
   * posture as `workspaceRegistries`).
   */
  private readonly registriesByUser = new Map<string, ToolRegistry>();

  /**
   * In-flight identity-connector starts, keyed `${userId}|${serverName}` — the
   * single coordination gate for BOTH the dispatch lazy-start
   * (`getIdentityConnectorSource`) and the interactive Connect
   * (`startIdentityAuth`).
   *
   * Lazy-start is check-then-act (`hasSource` miss → read record → start), so two
   * concurrent first-calls for the same connector would both miss and both spawn a
   * transport — the loser's `addSource` throws (or its transport leaks). This map
   * collapses concurrent first-calls onto one start promise (the sibling of
   * `authFlowsInFlight`); the JS single-thread guarantees the check + set run with
   * no intervening await, so a second caller always observes the entry. Distinct
   * from a spawn-storm cooldown, which is a negative cache for *failed* starts and
   * does NOT dedup concurrent *first* calls.
   *
   * The interactive Connect claims this SAME gate — synchronously, before any
   * await — so a concurrent dispatch JOINS the interactive source instead of
   * building a parallel one over the same credential root (which would clobber
   * `client.json` / `verifier.json` → `invalid_code`), and a concurrent second
   * Connect finds the gate held and fails with `ConnectorBusyError` (a retriable
   * 409 at the route) rather than racing a rival `auth()` chain.
   */
  private readonly identityConnectorStarts = new Map<string, Promise<ToolSource | undefined>>();

  /** Account lookups in flight and recently failed, per source. */
  private readonly accountLookups = new AccountLookups();

  /**
   * The sign-in each interactive Connect handed out, keyed like
   * `identityConnectorStarts`: the authorization URL and the flow `state` in
   * it. Written when the provider hands a URL out and dropped with the start
   * gate, so an entry never outlives the start it belongs to.
   *
   * It is what separates a start that waits on a PERSON from one that is in
   * flight. The gate treats both as held, but only the second is busy: a
   * sign-in can wait for the flow's whole TTL, and its person coming back to
   * click Connect again is asking for that same sign-in.
   */
  private readonly identitySignIns = new Map<string, { url: string; state: string }>();

  /**
   * The authorization URL of a personal connector's sign-in that is still
   * waiting on its person: handed out, and not yet answered by a callback.
   * Once the callback delivers a code the flow leaves the registry and this
   * reads undefined, though the start runs on (the exchange, the reconnect).
   */
  private waitingIdentitySignIn(connectorKey: string): string | undefined {
    const signIn = this.identitySignIns.get(connectorKey);
    return signIn && peekFlowOwner(signIn.state) !== null ? signIn.url : undefined;
  }

  /**
   * Per-`${serverName}|${wsId}` timestamp (epoch ms) of the last
   * best-effort recovery attempt (`tryRecoverSource`). Negative cache: a
   * failed re-spawn stamps the key so the orchestrator hot path doesn't
   * spawn-storm a genuinely broken connector on every tool call; a
   * successful recovery clears it.
   *
   * Per-pod by design, and correct under `replicas > 1` — do NOT move it
   * to a shared store. It guards a per-pod in-memory registry repair: a
   * workspace registry is process-local and its sources are process-bound
   * transports, which never serialize or move between processes.
   * A source missing from this pod's registry says nothing about another
   * pod's, so each pod must heal its own registry on its own evidence. A
   * cluster-shared cooldown would be a bug: one pod's failed heal would
   * suppress another pod's legitimate independent miss. Unlike
   * `ConnectionRevalidator` (a proactive poller against a shared upstream
   * account → needs leader election), this is reactive and idempotent
   * (`hasSource` short-circuit, re-uses persisted OAuth state), touches no
   * shared resource, and fans out to nobody — so it needs no coordination.
   * No TTL sweep: a key for a since-removed connector lingers until process
   * exit (a few bytes, bounded by install × workspace cardinality).
   */
  private readonly recoveryAttempts = new Map<string, number>();
  /** Min interval between `tryRecoverSource` re-spawn attempts per source. */
  private static readonly RECOVERY_COOLDOWN_MS = 30_000;

  /**
   * Bind the lifecycle to the runtime's per-workspace registries. Called once
   * by `Runtime.start` after the workspace connector boot loop has constructed
   * them. Allows `startAuth` (workspace-scope) to add/remove sources without
   * the route handler having to thread a registry argument.
   *
   * Takes an accessor rather than the map so that what the runtime holds and
   * what the lifecycle reads cannot be two different things — see
   * `workspaceRegistries`.
   */
  bindWorkspaceRegistries(resolve: () => ReadonlyMap<string, ToolRegistry>): void {
    this.workspaceRegistries = resolve;
  }

  /**
   * Register placements from a connector's UI metadata in the PlacementRegistry.
   * Scoped to `wsId` so two workspaces installing the same connector get separate
   * nav entries and uninstalling one doesn't wipe the other's.
   *
   * Placements are validated and sanitized first (`sanitizePlacements`): a
   * server's declared chrome is untrusted input even when sourced from the
   * operator catalog, so an invalid placement is dropped individually
   * (fail-closed, per-placement) rather than failing the whole install.
   */
  private registerPlacements(serverName: string, ui: ConnectorUiMeta | null, wsId: string): void {
    if (!this.placementRegistry || !ui) return;

    const safe = sanitizePlacements(ui.placements);
    if (safe.length > 0) {
      this.placementRegistry.register(serverName, safe, wsId);
    }
  }

  /**
   * Side-effect-only "I just installed this connector" notification —
   * registers UI placements with the platform's placement registry and
   * fires the `connector.installed` event so SSE-subscribed clients
   * (e.g. the web shell's sidebar) refresh without a page reload.
   *
   * Separate from `seedInstance` because seedInstance is also called
   * at boot for already-installed connectors, and we don't want boot to
   * fire `connector.installed` events (telemetry would double-count, and
   * no SSE clients exist yet anyway). Install handlers call this
   * explicitly after their seed; the boot path does not.
   *
   * No-op when the instance can't be found — defensive guard for
   * mis-ordered call sites; logs at debug.
   */
  /**
   * Ensure the workspace registry has a running source for
   * `serverName`. No-op if one is already registered. Otherwise,
   * reconstructs the source from the persisted `ConnectorRef` on the
   * `ConnectorInstance` and starts it via `startConnectorSource`.
   *
   * The use case: `disconnect()` calls `teardownConnectionSource`,
   * which removes the source from the registry. On reconnect, the
   * platform records a "running" state — but recording is a state
   * mutation, not a source-lifecycle operation. Without this helper,
   * the registry stays empty and tool calls fail with "source not
   * started" until the next platform restart.
   *
   * The native OAuth reconnect path routes through `startAuth`,
   * which already calls `startConnectorSource` internally. The Composio
   * reconnect path doesn't go through `startAuth` (different OAuth
   * model — the dance happens server-side via Composio's API, not
   * via the MCP SDK's OAuth provider), so it needs this helper.
   *
   * Throws when:
   *   - The workspace has no registry yet (boot ordering bug — should
   *     not happen in production code paths)
   *   - The ConnectorInstance has no URL ref persisted (shouldn't happen
   *     for any path that goes through install)
   *
   * `startConnectorSource` itself can throw on transport / handshake
   * failures; callers should decide whether to swallow or surface.
   */
  async ensureSourceRegistered(serverName: string, wsId: string, workDir: string): Promise<void> {
    const wsRegistry = this.workspaceRegistries().get(wsId);
    if (!wsRegistry) {
      throw new Error(`[lifecycle] no registry for workspace "${wsId}"`);
    }
    if (wsRegistry.hasEstablishedSource(serverName)) return;
    // Deliberately NO pre-remove of a dead entry. `removeSource` calls `stop()`,
    // which sets the durable `stopped` marker — so a recovery attempt made while
    // the endpoint is still down would evict the retained source AND make it
    // terminal to HealthMonitor, leaving the connector worse off than before it was
    // retained and with no path back. The success path evicts instead:
    // `finalizeUrlSourceStart` calls `adoptSource`, which replaces a dead entry
    // with the fresh one.
    const instance = this.instances.get(`${serverName}|${wsId}`);
    const ref = instance?.ref;
    if (!ref) {
      throw new Error(
        `[lifecycle] cannot re-register source "${serverName}" in ${wsId} — no URL ref persisted`,
      );
    }

    await startConnectorSource(ref, wsRegistry, this.eventSink, {
      allowInsecureRemotes: this.allowInsecureRemotes,
      readCatalog: this.catalogReader(),
      workspaceContext: new WorkspaceContext({ wsId, workDir }),
      // Same as every other path that builds a workspace source: a credential
      // rejected on this source must reach the connection record.
      onAuthLost: () => {
        this.recordConnectionStateChange(
          serverName,
          wsId,
          WORKSPACE_PRINCIPAL_ID,
          "reauth_required",
        );
      },
      // Re-thread on reconnect so a Composio OAuth callback doesn't
      // silently drop the connector's host-resources handlers. The
      // composio-auth callback path goes through here.
      connectorMcp: this.resolveConnectorMcpDeps(wsId),
    });
  }

  /**
   * Resolve a user's personal connector to a started `ToolSource`, lazy-starting
   * it on first use. The identity-plane analog of the workspace self-heal:
   *
   *   1. Look in the user's registry — already running ⇒ return it (idempotent).
   *   2. Otherwise read the persisted install record (`connectors.json`) via
   *      `IdentityConnectorStore`. No URL record ⇒ `undefined` (not installed).
   *   3. Start it through the shared `startConnectorSource` path, bound to the
   *      `{type:"user"}` owner so OAuth credentials resolve under
   *      user credential scope, and return it.
   *
   * Per-pod and reactive, like the workspace self-heal — a fresh pod starts the
   * source on its own first call, idempotently (`hasSource` short-circuit).
   * Concurrent first-calls are de-duplicated onto one start (see
   * `identityConnectorStarts`) so a double-dispatch can't double-spawn. No
   * spawn-storm *cooldown* yet — that negative cache for repeatedly-failing
   * starts is separate, and lands with the hot dispatch consumer that wires this
   * in.
   *
   * `startConnectorSource` can throw on transport / handshake failure; callers
   * decide whether to swallow or surface.
   */
  /**
   * Whether a personal connector's source is currently registered (running) in
   * this pod's user registry. A NON-starting probe — it never calls
   * `getIdentityConnectorSource` (which would lazy-start the source), only reads
   * the existing registry. Per-pod truth: a source is warm only after a Connect /
   * dispatch on this pod, so a `false` means "not warm here," not "never
   * authenticated" (cross-pod / persisted connection state is the deferred reauth
   * slice). Used by `list_personal_connectors` so a just-connected connector
   * reflects "running" instead of the resting state.
   *
   * A source whose sign-in still waits on its person is registered and not
   * running: it reads false, so the listing offers Connect (which resumes that
   * sign-in) and does not call it connected.
   */
  isIdentityConnectorRunning(userId: string, serverName: string): boolean {
    if (this.waitingIdentitySignIn(`${userId}|${serverName}`)) return false;
    return this.registriesByUser.get(userId)?.hasSource(serverName) ?? false;
  }

  async getIdentityConnectorSource(
    userId: string,
    serverName: string,
    workDir: string,
  ): Promise<ToolSource | undefined> {
    const registry = this.userRegistry(userId);
    if (registry.hasSource(serverName)) return registry.getSource(serverName);

    // Collapse concurrent first-calls onto one start (check + set run with no
    // intervening await, so a second caller always observes the entry).
    const key = `${userId}|${serverName}`;
    const inFlight = this.identityConnectorStarts.get(key);
    if (inFlight) return inFlight;

    const start = this.startIdentityConnector(userId, serverName, workDir, registry);
    this.identityConnectorStarts.set(key, start);
    try {
      return await start;
    } finally {
      this.identityConnectorStarts.delete(key);
    }
  }

  /** Read the persisted record and start the connector into the user's registry. */
  private async startIdentityConnector(
    userId: string,
    serverName: string,
    workDir: string,
    registry: ToolRegistry,
  ): Promise<ToolSource | undefined> {
    // A start superseded by a change to the connector is made again from what is
    // stored now: the call that asked for it is still waiting.
    for (;;) {
      const start = registry.beginStart(serverName);
      try {
        const ref = await new IdentityConnectorStore({ workDir }).get(userId, serverName);
        if (!ref) return undefined;
        await startConnectorSource(ref, registry, this.eventSink, {
          allowInsecureRemotes: this.allowInsecureRemotes,
          identityOwner: { userId, workDir },
          readCatalog: this.catalogReader(),
          start,
        });
        return registry.getSource(serverName);
      } catch (err) {
        if (!(err instanceof SourceStartSupersededError)) throw err;
      } finally {
        registry.endStart(start);
      }
    }
  }

  /**
   * Sign a personal (identity-plane) connector out and keep it: the identity
   * sibling of `disconnect` (workspace). Stops + drops the source from the user's
   * registry and deletes the identity credentials (the OAuth records always; the
   * brokered credential dir too when it's a brokered connector), then publishes
   * `not_authenticated` to its owner. The install record, every workspace grant,
   * and the per-tool policies stay, so the next Connect signs the same plugin
   * back in where it was on. A credential that could not be deleted throws and
   * publishes nothing: the sign-in is still stored, so the plugin is not signed
   * out.
   *
   * Upstream token revocation is NOT performed here — for a DCR connector the
   * vendor's OAuth grant (RFC 7009) and for a brokered connector the broker-side
   * connection both stay live at the vendor until they expire; we only delete the
   * LOCAL credentials, so the platform forgets them. The workspace `disconnect`
   * and `uninstall` DO revoke upstream — a known asymmetry, and one the seam does
   * not block: `cleanup` takes an owner, so closing it is a call. A user who wants
   * the vendor-side grant gone meanwhile can revoke it in the vendor's own
   * authorized-apps list.
   */
  async signOutIdentityConnector(
    userId: string,
    serverName: string,
    opts: { workDir: string },
  ): Promise<void> {
    const ref = await new IdentityConnectorStore({ workDir: opts.workDir }).get(userId, serverName);
    await this.teardownIdentityConnection(userId, serverName, opts.workDir, ref ?? undefined);
    this.eventSink.emit({
      type: "connection.state_changed",
      data: {
        userId,
        serverName,
        connectorName: serverName,
        principalId: userId,
        state: "not_authenticated",
      },
    });
  }

  /**
   * Full teardown of a personal (identity-plane) connector — the identity sibling
   * of `uninstall` (workspace): its sign-out (`teardownIdentityConnection`), then
   * the install record removed from `IdentityConnectorStore`. Grant revocation is
   * the caller's job (permission store), exactly as `handleUninstall` drops tool
   * permissions after `lifecycle.uninstall`. The teardown is best-effort here, so
   * a credential that could not be deleted is logged and the install-record
   * removal (the user-visible "it's gone") still runs. Upstream revocation is as
   * `signOutIdentityConnector` describes.
   */
  async uninstallIdentityConnector(
    userId: string,
    serverName: string,
    opts: { workDir: string },
  ): Promise<void> {
    const { workDir } = opts;
    const store = new IdentityConnectorStore({ workDir });
    // Read the ref BEFORE removing it — its brokered marker decides whether
    // there is also a provider credential dir to clear.
    const ref = await store.get(userId, serverName);
    try {
      await this.teardownIdentityConnection(userId, serverName, workDir, ref ?? undefined);
    } catch (err) {
      log.warn(`[lifecycle] ${err instanceof Error ? err.message : String(err)}`);
    }
    await store.remove(userId, serverName);
  }

  /**
   * End a personal connector's live connection and forget its credentials:
   * stop + drop the source from the user's registry (if warm), then delete the
   * identity credentials. The OAuth records for every personal connector; the
   * provider's credential dir additionally when `ref` carries a brokered marker.
   * Throws when a credential could not be deleted.
   */
  private async teardownIdentityConnection(
    userId: string,
    serverName: string,
    workDir: string,
    ref: ConnectorRef | undefined,
  ): Promise<void> {
    await this.dropIdentityConnectorSource(userId, serverName);
    await clearIdentityConnectorCredentials(workDir, userId, serverName, brokeredRef(ref));
  }

  /** The user's personal-connector registry, created on first access. */
  private userRegistry(userId: string): ToolRegistry {
    let registry = this.registriesByUser.get(userId);
    if (!registry) {
      registry = new ToolRegistry();
      this.registriesByUser.set(userId, registry);
    }
    return registry;
  }

  /**
   * Begin an INTERACTIVE OAuth flow to connect a personal connector on the
   * caller's identity — the "Connect" click from the profile. Mirrors the
   * workspace `startAuth`, bound to the `{type:"user"}` owner and the
   * `IdentityConnectorStore`. Returns the authorization URL the caller's browser
   * should be sent to.
   *
   * Single-gate concurrency: the interactive start and the dispatch lazy-start
   * (`getIdentityConnectorSource`) coordinate on ONE synchronously-claimed
   * `identityConnectorStarts` gate per `${userId}|${serverName}`, so neither
   * builds a second `{type:"user"}` provider over the same credential root — two
   * concurrent `source.start()`s would each run the SDK's DCR + verifier writes,
   * clobbering `client.json` / `verifier.json` → `invalid_code`. A concurrent
   * dispatch JOINS this source (coalescing onto `sourceReady`); a concurrent
   * second Connect finds the gate held and throws `ConnectorBusyError` (a
   * retriable 409 at the route) rather than racing a rival `auth()` chain.
   *
   * A Connect that arrives while an earlier one's sign-in waits on the person
   * resumes it: the same authorization URL is returned and nothing is started
   * (see `identitySignIns`). Busy is for a start that is in flight, which
   * lasts seconds; a sign-in can wait for the flow's whole TTL.
   *
   * Minimal connection state by design: the returned URL drives the browser and
   * the source runs once the user returns; the rich per-user connection-state
   * model + reauth surfacing are deferred.
   */
  async startIdentityAuth(
    serverName: string,
    userId: string,
    opts: { workDir: string; allowInsecureRemotes?: boolean },
  ): Promise<{ authorizationUrl: string | null }> {
    // Reserved-name guard, matching `startConnectorSource` (which the lazy-start
    // path routes through). This interactive path builds the source directly,
    // so it enforces the same invariant: a source named `nb` would shadow the
    // system-tool namespace. Install already rejects such names, so reaching
    // here means a hand-edited record — fail closed before any wiring.
    validateServerName(serverName);

    const registry = this.userRegistry(userId);
    const connectorKey = `${userId}|${serverName}`;

    // Synchronous check-and-claim of the shared start gate: the check below and
    // the `set` a few lines down run with no intervening await, so a concurrent
    // dispatch or Connect can't interleave between them. If the source already
    // exists, or a start is already in flight either way, we can't run a clean
    // interactive flow — surface a retriable busy error instead of racing a
    // second `auth()` chain that would clobber the shared credential root.
    //
    // A sign-in still waiting on this person is the exception: nothing is in
    // flight, and the same authorization URL carries on the same flow (state,
    // PKCE pair, records). Handing it out again starts nothing, so it races
    // nothing, and it is how someone who closed the provider's tab gets back.
    const waiting = this.waitingIdentitySignIn(connectorKey);
    if (waiting) return { authorizationUrl: waiting };
    if (registry.hasSource(serverName) || this.identityConnectorStarts.has(connectorKey)) {
      throw new ConnectorBusyError(serverName, userId);
    }

    // Claim the gate so a concurrent dispatch JOINS this source (coalescing onto
    // `sourceReady`) instead of starting a parallel one. Resolved with the
    // source the instant it's registered — before the OAuth round-trip — or
    // `undefined` on a pre-registration failure.
    let settleSource!: (s: ToolSource | undefined) => void;
    const sourceReady = new Promise<ToolSource | undefined>((res) => {
      settleSource = res;
    });
    this.identityConnectorStarts.set(connectorKey, sourceReady);
    const clearConnectorGate = (): void => {
      if (this.identityConnectorStarts.get(connectorKey) === sourceReady) {
        this.identityConnectorStarts.delete(connectorKey);
        this.identitySignIns.delete(connectorKey);
      }
    };

    let backgroundStarted = false;
    const start = registry.beginStart(serverName);
    try {
      const ref = await new IdentityConnectorStore({ workDir: opts.workDir }).get(
        userId,
        serverName,
      );
      // The record is read off disk unvalidated: a row without a usable url is
      // refused here, never handed to the transport to parse.
      if (!ref || !isUsableConnectorRef(ref)) {
        throw new Error(`[lifecycle] "${serverName}" is not a personal connector for ${userId}`);
      }

      let capturedAuthUrl: string | undefined;
      // `null` = connected without an interactive flow (already authenticated) —
      // a success the route surfaces as "already connected" (#679).
      let resolveAuthUrl!: (url: string | null) => void;
      let rejectAuthUrl!: (err: Error) => void;
      const authUrlPromise = new Promise<string | null>((res, rej) => {
        resolveAuthUrl = res;
        rejectAuthUrl = rej;
      });
      authUrlPromise.catch(() => {});

      // Cancel the provider's outbound fetches when we give up (timeout) so an
      // unresponsive auth server's redirect-probe / discovery TCP read doesn't
      // linger for its full network deadline — and so the background start fails
      // fast, freeing the gate. Mirrors `startAuthInner`'s abort.
      const providerAbort = new AbortController();

      const provider = await buildUrlOAuthProvider(
        ref,
        serverName,
        undefined, // no workspace context — identity-owned
        {
          identityOwner: { userId, workDir: opts.workDir },
          allowInsecureRemotes: opts.allowInsecureRemotes === true,
          abortSignal: providerAbort.signal,
        },
        (url) => {
          capturedAuthUrl = url;
          // Each hand-out replaces the last: a flow that fell back to the
          // connector's own scope runs on the fallback URL from then on.
          const state = URL.canParse(url) ? new URL(url).searchParams.get("state") : null;
          if (state) this.identitySignIns.set(connectorKey, { url, state });
          resolveAuthUrl(url);
        },
      );
      if (!provider) {
        throw new Error(`[lifecycle] "${serverName}" uses static auth — no interactive OAuth flow`);
      }

      const source = new McpSource(
        serverName,
        {
          type: "remote",
          url: new URL(ref.url),
          transportConfig: (
            await resolveRefTransport(ref, this.catalogReader(), { kind: "person", userId })
          ).transportConfig,
          resolveTransportConfig: async () =>
            (await resolveRefTransport(ref, this.catalogReader(), { kind: "person", userId }))
              .transportConfig,
          allowInsecure: opts.allowInsecureRemotes === true,
          authProvider: provider,
          ...(await catalogTransportOptions(ref, { kind: "person", userId })),
        },
        this.eventSink,
        composeConnectorMcpContext(undefined, serverName),
        // Identity-owned, so it emits its MARKED name. `startConnectorSource` does
        // this from `opts.identityOwner`; this flow hand-rolls its source, so it
        // has to say so itself. Without it the source registered here — the one
        // `getIdentityConnectorSource` returns for the rest of the pod's life,
        // since it never restarts an already-registered source — emits a bare
        // name, indistinguishable from a WORKSPACE source of that name. Only
        // visible until the pod restarts, which is why it survives manual
        // testing.
        personalConnectorWireName(serverName),
      );
      // We hold the start gate and `hasSource` was false at claim time, so this
      // source is OURS to own — add it, start it, and tear it down on failure.
      // Unless the connector changed since its record was read: a retry then
      // signs in with what is stored now.
      if (start.superseded) throw new ConnectorBusyError(serverName, userId);
      registry.addSource(source);
      settleSource(source); // a coalescing dispatch now joins THIS (pending) source

      // Arm interactive OAuth for THIS user-initiated start only.
      provider.setInteractiveAuthAllowed(true);

      // Background start: the provider's callback resolves `authUrlPromise` when
      // interactive auth is required; the token exchange + reconnect complete
      // when the user returns from the authorization server. The gate is freed
      // when this settles — the end of the OAuth window (bounded by the flow
      // registry's 15-min TTL if the user never returns) — NOT when the race
      // below returns.
      backgroundStarted = true;
      void source
        .start()
        .then(() => {
          if (!capturedAuthUrl) {
            // Connected without an interactive flow (already authenticated) — a
            // success. Resolve with no URL so the route reports "already connected"
            // instead of a spurious failure (#679).
            resolveAuthUrl(null);
          }
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message || err.name : String(err);
          // A sign-in abandoned by a stop (the connector was removed while it
          // was open) is not a failed start.
          if (err instanceof OAuthFlowAbandonedError) {
            log.info(
              `[lifecycle] startIdentityAuth: ${serverName} sign-in abandoned for ${userId}`,
            );
          } else {
            log.warn(
              `[lifecycle] startIdentityAuth: ${serverName} start failed for ${userId}: ${msg}`,
            );
          }
          void registry.discardSource(source).catch(() => {});
          rejectAuthUrl(err instanceof Error ? err : new Error(msg));
        })
        .finally(() => {
          clearConnectorGate();
        });

      // Race the auth URL signal against a hard timeout (mirrors `startAuth`).
      const TIMEOUT_MS = 15_000;
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, rej) => {
        timeoutHandle = setTimeout(
          () => rej(new Error(`[lifecycle] startIdentityAuth timed out after ${TIMEOUT_MS}ms`)),
          TIMEOUT_MS,
        );
      });
      try {
        return { authorizationUrl: await Promise.race([authUrlPromise, timeout]) };
      } catch (raceErr) {
        // Give up (timeout): abort the provider's in-flight fetches so the
        // background `source.start()` fails fast — which frees the gate via its
        // `.finally` and unblocks a retry — instead of lingering for the network
        // deadline / flow TTL. Mirrors `startAuthInner`.
        providerAbort.abort();
        throw raceErr;
      } finally {
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      }
    } catch (err) {
      // A pre-start failure (no record, static auth) never reached
      // `source.start()`, so no background handler will free the gate — free it
      // here and unblock any coalescing dispatch with `undefined`. A post-start
      // failure (timeout) aborts above → the background's `.finally` frees the
      // gate, so we don't double-clear here.
      if (!backgroundStarted) {
        settleSource(undefined);
        clearConnectorGate();
      }
      throw err;
    } finally {
      registry.endStart(start);
    }
  }

  /**
   * Best-effort re-registration of an installed-but-missing workspace
   * source, for the orchestrator's hot-path self-heal
   * (`OrchestratorRuntime.recoverWorkspaceSource`). Unlike
   * `ensureSourceRegistered` — which throws and is only safe from a
   * deliberate reconnect flow — this NEVER throws and is safe to call on
   * every tool-call source-miss:
   *
   *   - returns `true` immediately if the source is already registered;
   *   - returns `false` for an unknown instance (connector not installed
   *     here), an instance with no persisted ref, or a recent failed
   *     attempt still inside the cooldown window;
   *   - otherwise re-spawns once from the persisted URL ref, stamps the
   *     attempt, and returns whether the source is now registered.
   *
   * The cooldown is a negative cache: a genuinely-broken connector (bad
   * OAuth, unreachable endpoint) is retried at most once per
   * `RECOVERY_COOLDOWN_MS`, NOT once per tool call, so a self-heal miss
   * can't turn into a spawn storm on the hot path. A recovered remote
   * source that still needs interactive auth comes back registered (in
   * `pending_auth`), which is strictly better than absent: tool calls get
   * a clean "needs reauth" surface and the UI offers Reconnect, instead
   * of `UnknownToolSource` and a vanished connector.
   */
  async tryRecoverSource(serverName: string, wsId: string, workDir: string): Promise<boolean> {
    const wsRegistry = this.workspaceRegistries().get(wsId);
    if (!wsRegistry) return false;
    // Liveness, not membership. A boot-failed source stays REGISTERED so it
    // remains visible and HealthMonitor can heal it — so `hasSource` would say
    // "already fine" for exactly the sources that need this path most, and the
    // app-open recovery that re-spawns them would never fire.
    if (wsRegistry.hasEstablishedSource(serverName)) return true;

    const key = `${serverName}|${wsId}`;

    // Only an installed instance with a persisted ref is recoverable. No
    // instance → the connector isn't installed in this workspace (nothing to
    // recover).
    const instance = this.instances.get(key);
    const ref = instance?.ref;
    if (!ref) return false;

    // A rejected credential is not something a re-spawn can fix: only the
    // user's Reconnect replaces it, and that builds its own source. A source
    // registered here would fail its start and sit registered and down, which
    // is what restarted the `HealthMonitor` bursts after every restart.
    if (instance.connections?.get(WORKSPACE_PRINCIPAL_ID)?.state === "reauth_required") {
      return false;
    }

    const now = Date.now();
    const last = this.recoveryAttempts.get(key);
    if (last !== undefined && now - last < ConnectorLifecycleManager.RECOVERY_COOLDOWN_MS) {
      return false;
    }
    // Stamp BEFORE the await, with no intervening yield: a concurrent miss
    // for the same source observes the stamp and declines rather than
    // double-spawning (the spawn-storm guard). The deliberate trade-off is
    // that an overlapping call returns false mid-recovery instead of
    // awaiting this attempt's outcome — benign, since the caller falls
    // through to `UnknownToolSource` and the agent's retry lands after
    // this attempt settles. Not worth an in-flight-promise dedup for so
    // narrow a window.
    this.recoveryAttempts.set(key, now);

    try {
      await this.ensureSourceRegistered(serverName, wsId, workDir);
    } catch (err) {
      log.warn(
        `[lifecycle] tryRecoverSource: re-register failed for "${serverName}" in ${wsId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return false;
    }

    const recovered = wsRegistry.hasEstablishedSource(serverName);
    if (recovered) {
      this.recoveryAttempts.delete(key);
      log.info(`[lifecycle] tryRecoverSource: re-registered "${serverName}" in ${wsId}`);
    }
    return recovered;
  }

  /**
   * The catalog id of the connector `owner` holds under `serverName`, or
   * undefined when it is custom or not here. A workspace connector's comes
   * from its instance, which exists from install, before any source starts; a
   * personal connector's from its running source. Synchronous: both were
   * decided before the call, when the connector was seeded, its workspace's
   * plugin records last changed, or its source was built.
   */
  connectorCatalogId(owner: ConnectorRecordsOwner, serverName: string): string | undefined {
    if ("workspaceId" in owner) {
      return this.instances.get(`${serverName}|${owner.workspaceId}`)?.catalogId;
    }
    const source = this.registriesByUser.get(owner.userId)?.getSource(serverName);
    return source instanceof McpSource ? source.catalogId : undefined;
  }

  notifyInstalled(serverName: string, wsId: string): void {
    const instance = this.instances.get(`${serverName}|${wsId}`);
    if (!instance) {
      log.debug(
        "mcp",
        `[lifecycle] notifyInstalled: no instance for ${serverName}|${wsId} — skipping`,
      );
      return;
    }
    this.registerPlacements(serverName, instance.ui, wsId);
    this.eventSink.emit({
      type: "connector.installed",
      data: {
        wsId,
        serverName,
        connectorName: instance.connectorName,
        version: instance.version,
        ui: instance.ui,
        placements: instance.ui?.placements ?? null,
      },
    });
  }

  /**
   * Seed instances from the initial connector startup, and from the install path.
   *
   * A seeded connector is not necessarily a running one: a URL connector that was
   * skipped for having no tokens, or that was attempted and failed
   * (`startError`), is seeded too — the state is derived below, not assumed.
   *
   * Every URL connector binds to its workspace explicitly.
   */
  async seedInstance(
    serverName: string,
    connectorName: string,
    ref: ConnectorRef,
    manifestMeta: SeedManifestMeta | undefined,
    wsId: string,
    /** Boot-start failure message for an installed-but-not-running connector.
     *  Set only by the boot seeder; makes the seeded Connection `dead` instead
     *  of the auth-derived state. */
    startError?: string,
  ): Promise<void> {
    // Track A: validate authorize-URL params at the seed boundary.
    // Catches reserved-key collisions (client_id, state, PKCE, scope, etc.)
    // before they break OAuth flows at runtime.
    if (ref.additionalAuthorizationParams) {
      validateAdditionalAuthorizationParams(ref.additionalAuthorizationParams);
    }

    // The connector's catalog identity is decided here, once per seed, so a
    // reinstall or a replacement under the same name is decided afresh.
    const catalogId = await catalogIdFor(ref, { kind: "workspace", wsId });
    this.instances.set(`${serverName}|${wsId}`, {
      ...buildSeededInstance(serverName, connectorName, ref, manifestMeta, wsId),
      ...(catalogId ? { catalogId } : {}),
    });
    await this.seedUrlConnectionState(serverName, wsId, ref, startError);
  }

  /**
   * Derive and record the boot-time Connection state for a seeded URL connector.
   * Outcomes, in priority order:
   *   1. The OAuth provider's interactive callback fired during boot (RT was
   *      persisted but rejected — the SDK fell back to the interactive branch
   *      and the URL was buffered). Record `reauth_required` with the captured
   *      URL so the UI shows a "Reconnect" affordance instead of "Connect".
   *   2. The credential was rejected upstream and nobody has reconnected or
   *      disconnected since (the `auth_lost` flag), and boot either failed or
   *      found no tokens (the SDK deletes them on `invalid_grant`) → record
   *      `reauth_required`. The flag outlives the tokens so a restart keeps a
   *      broken connection apart from one the user disconnected, and it is read
   *      before `startError` because the boot that discovers the rejection
   *      fails with it. A brokered connection carries the flag when the
   *      revalidator found its credential gone; its local account survives
   *      the loss, so the flag alone records `reauth_required`.
   *   3. Boot-start was attempted and threw (`startError`) → record `dead` with
   *      the message. Reconnecting is not the recovery path here (the
   *      credential is fine; the endpoint was unreachable), so this must not
   *      fall through to the auth-derived states below.
   *   4. No persisted auth on disk → record `not_authenticated`. The connector is
   *      silently installed (never connected, or disconnected); the user
   *      discovers it on the Connections page and clicks Connect.
   *   5. Auth present and source.start() succeeded, or has not been attempted
   *      yet → record `running`. An install seeds before it starts, so a start
   *      that then fails corrects this through `recordInstallStartFailure`.
   */
  private async seedUrlConnectionState(
    serverName: string,
    wsId: string,
    ref: ConnectorRef,
    startError?: string,
  ): Promise<void> {
    const pendingAuthUrl = consumePendingAuth(wsId, serverName);
    if (pendingAuthUrl) {
      this.recordConnectionStateChange(serverName, wsId, "_workspace", "reauth_required", {
        authorizationUrl: pendingAuthUrl,
      });
      return;
    }

    // The runtime's resolved workDir, not `defaultWorkDir()` — these probes read
    // credential state that install and the OAuth callback wrote under
    // `runtime.getWorkDir()`, and the two diverge exactly when an operator sets
    // `workDir` in `nimblebrain.json` without `NB_WORK_DIR`. Probing the wrong
    // root finds no tokens and seeds `not_authenticated` for every remote
    // connector at boot, however many are actually connected. See
    // `resolvedWorkDir`.
    const workDir = this.resolvedWorkDir ?? defaultWorkDir();
    const owner = { type: "workspace", wsId } as const;
    // A brokered connector's readiness is its provider's to answer; see below.
    const brokered = brokeredConnectionPresent(this.managedConnectors, ref, wsId, workDir);
    // A connection held in our OAuth records carries `auth_lost` from its
    // provider, and a brokered one from the lifecycle when the revalidator
    // found its credential gone (`persistBrokeredCredentialLoss`). A brokered
    // connection's local account outlives the loss, so the flag alone decides
    // it. Other static-auth connections keep their credential elsewhere.
    const isBrokered = brokeredRef(ref) !== undefined;
    const oauthRecordAuth = !isBrokered && !connectorHasStaticAuth(ref);
    if (
      (isBrokered || oauthRecordAuth) &&
      (await hasMcpOAuthAuthLost(owner, serverName)) &&
      (isBrokered || startError !== undefined || !(await hasMcpOAuthTokens(owner, serverName)))
    ) {
      this.recordConnectionStateChange(serverName, wsId, "_workspace", "reauth_required", {
        ...(startError ? { lastError: startError } : {}),
      });
      return;
    }

    // Boot-start failed. The connector stays installed and its placements stay
    // registered, but the connection is `dead` — the state whose recovery path
    // is "try again", which is what `tryRecoverSource` does on next use.
    if (startError) {
      this.recordConnectionStateChange(serverName, wsId, "_workspace", "dead", {
        lastError: startError,
      });
      return;
    }

    // A brokered connector's readiness is its provider's to answer, and it is
    // asked FIRST (`brokered`, above): a brokered connector carries static transport auth but may still
    // need a per-owner connect, so the generic static-auth check below would
    // seed `running` for an unconnected one and lose its Connect button. A
    // provider with no `hasConnection` has nothing to connect per-owner and
    // falls through. Other static-auth sources (provider / bearer / header)
    // carry their own credential and auto-connect — no interactive Connect step
    // — so they must not seed `not_authenticated` (which the UI renders as a
    // "Connect" button that would spin a bogus OAuth flow). Reaching here means
    // boot-start either succeeded or was never attempted — a failure returned
    // above on `startError` — so `running` is accurate. An install starts after
    // this seed, and its failed start records `dead` (`recordInstallStartFailure`).
    const hasAuth =
      brokered ?? (connectorHasStaticAuth(ref) || (await hasMcpOAuthTokens(owner, serverName)));
    if (!hasAuth) {
      this.recordConnectionStateChange(serverName, wsId, "_workspace", "not_authenticated");
    } else {
      this.recordConnectionStateChange(serverName, wsId, "_workspace", "running");
    }
  }

  /**
   * Record that a start made after seeding failed: an install's eager start,
   * or the start of a connection moved to new settings.
   *
   * The seed records `running` for a connector whose auth is present on the
   * premise that its start succeeded or was never attempted
   * (`seedUrlConnectionState`). An install seeds first and starts after, so a
   * failed start disproves that premise, and the connection becomes `dead` with
   * the reason, the state a failed boot start is seeded in. A connection already
   * `dead` takes the newer reason. One in any other state (awaiting a sign-in,
   * a reconnect) is not expected to start, and its own state already says so.
   * A source the registry holds established means a later start succeeded, so
   * the connection is left as it is.
   */
  recordInstallStartFailure(serverName: string, wsId: string, error: string): void {
    const connection = this.instances
      .get(`${serverName}|${wsId}`)
      ?.connections?.get(WORKSPACE_PRINCIPAL_ID);
    if (connection?.state !== "running" && connection?.state !== "dead") return;
    if (this.workspaceRegistries().get(wsId)?.hasEstablishedSource(serverName)) return;
    this.recordConnectionStateChange(serverName, wsId, WORKSPACE_PRINCIPAL_ID, "dead", {
      lastError: error,
    });
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Remove a personal connector's local credentials: the OAuth records every
 * personal connector has, plus the provider's credential dir when the ref is
 * brokered. Both deletions are attempted even when one fails, and then any
 * failure throws, so a caller never reports credentials gone that are still
 * stored. `force` makes a never-connected connector a no-op.
 */
async function clearIdentityConnectorCredentials(
  workDir: string,
  userId: string,
  serverName: string,
  brokered: BrokeredRef | undefined,
): Promise<void> {
  const owner: ConnectorOwner = { type: "user", userId };
  const failures: string[] = [];
  try {
    await new McpOAuthRecords({ owner, serverName }).deleteAll();
  } catch (err) {
    failures.push(`OAuth records: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (brokered) {
    try {
      rmSync(brokeredConnectorDir(workDir, owner, brokered.provider, brokered.connectorId), {
        recursive: true,
        force: true,
      });
    } catch (err) {
      failures.push(
        `${brokered.provider} dir: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (failures.length > 0) {
    throw new Error(
      `failed to clear identity credentials for ${userId}|${serverName}: ${failures.join("; ")}`,
    );
  }
}

/**
 * Build the `ConnectorInstance` `seedInstance` records.
 *
 * **`state` is hardcoded `"running"` here and corrected afterwards** —
 * `seedUrlConnectionState` is what resolves `dead` / `not_authenticated` /
 * `reauth_required` / `running` and recomputes `instance.state` from the
 * Connection.
 */
function buildSeededInstance(
  serverName: string,
  connectorName: string,
  ref: ConnectorRef,
  manifestMeta: SeedManifestMeta | undefined,
  wsId: string,
): ConnectorInstance {
  return {
    serverName,
    connectorName: manifestMeta?.manifestName ?? connectorName,
    version: manifestMeta?.version ?? "unknown",
    description: manifestMeta?.description,
    state: "running",
    ui: ref.ui ?? manifestMeta?.ui ?? null,
    wsId,
    oauthScope: "workspace",
    // Needed to reconstruct McpSources on-demand (URL, transport config,
    // oauthClient + scopes). Stored as an opaque copy.
    ref: { ...ref },
  };
}

/** A broker can re-establish a connection it tore down: it offers an interactive
 *  `initiate` or an API-key `connectApiKey`. Without either, disconnect would be a
 *  one-way door, which is why only such brokers are disconnectable. */
function brokerCanReconnect(provider: ManagedConnectorProvider): boolean {
  return provider.initiate !== undefined || provider.connectApiKey !== undefined;
}
