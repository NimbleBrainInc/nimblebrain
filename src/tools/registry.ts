import { log } from "../observability/log.ts";
import { assertToolAllowed } from "../permissions/assert-tool-allowed.ts";
import type { PermissionStore } from "../permissions/permission-store.ts";
import { textContent } from "../run/content-helpers.ts";
import {
  isModelVisible,
  type ToolCall,
  type ToolResult,
  type ToolRouter,
  type ToolSchema,
} from "../run/types.ts";
import { splitInnerToolName } from "../util/tool-name.ts";
import type { McpSource } from "./mcp-source.ts";
import { rankToolSearchResults } from "./search-ranking.ts";
import type { ServerNotification } from "./server-notifications.ts";
import type { Tool, ToolExecuteOptions, ToolSource } from "./types.ts";
import { toToolSchema } from "./types.ts";

/**
 * Structural check for "looks like an McpSource task-aware surface".
 *
 * The `/mcp` door needs a source that exposes the per-phase task methods so
 * it can route `tasks/get` and `tasks/cancel` back to the originating
 * McpSource (`mcp-modern-tasks.ts`). We probe by shape
 * rather than `instanceof` to stay friendly to `SharedSourceRef`-wrapped
 * sources and to test doubles.
 */
export function isTaskAwareSource(
  source: ToolSource,
): source is ToolSource &
  Pick<McpSource, "startToolAsTask" | "awaitToolTaskResult" | "getTaskStatus" | "cancelTask"> {
  const s = source as Partial<McpSource>;
  return (
    typeof s.startToolAsTask === "function" &&
    typeof s.awaitToolTaskResult === "function" &&
    typeof s.getTaskStatus === "function" &&
    typeof s.cancelTask === "function"
  );
}

/**
 * Non-stoppable reference wrapper for shared ToolSource objects.
 * When protected sources (e.g., default connectors, system tools) are added to
 * per-workspace registries, this wrapper prevents workspace cleanup from
 * stopping the underlying shared process.
 */
export class SharedSourceRef implements ToolSource {
  constructor(private readonly inner: ToolSource) {}
  get name(): string {
    return this.inner.name;
  }
  async start(): Promise<void> {
    // No-op — lifecycle owned by the original source
  }
  async stop(): Promise<void> {
    // No-op — prevents workspace registry cleanup from killing the shared process
  }
  tools(): Promise<Tool[]> {
    return this.inner.tools();
  }
  execute(
    toolName: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
    options?: ToolExecuteOptions,
  ): Promise<ToolResult> {
    return this.inner.execute(toolName, input, signal, options);
  }
  /** Forward readiness subscriptions to the shared underlying source so a
   *  per-workspace registry wrapping it still learns when its tools change. */
  subscribeToolsChanged(listener: () => void): () => void {
    return this.inner.subscribeToolsChanged?.(listener) ?? (() => {});
  }
  /** Unwrap to the underlying source — used by task-aware dispatch. */
  unwrap(): ToolSource {
    return this.inner;
  }
}

/**
 * Aggregates multiple ToolSources into a single ToolRouter.
 * Routes execute() calls by prefix: "sourceName__toolName".
 */
/**
 * The access decision for one call (`Runtime.toolCallDenial`), bound by the
 * Runtime to a workspace and the ambient caller: a kernel tool's
 * `permission_denied` refusal, a connector's `host_only_tool` or
 * `workspace_admin_required` refusal, or `null`.
 */
export type ConnectorAdminDenial = (
  serverName: string,
  toolName: string,
  input: Record<string, unknown>,
) => Promise<ToolResult | null>;

/**
 * One start of a source, from before its settings are read until it is
 * registered or gives up (`ToolRegistry.beginStart`). Removing the source
 * supersedes it: what it read may no longer hold, so it is never registered.
 */
export interface SourceStart {
  readonly name: string;
  readonly superseded: boolean;
}

export class ToolRegistry implements ToolRouter {
  private sources = new Map<string, ToolSource>();
  /** Starts under way, by source name, each able to be superseded (`removeSource`). */
  private starts = new Map<string, Set<{ name: string; superseded: boolean }>>();
  /** Workspace this registry serves (set by Runtime when constructing per-workspace). */
  private wsId: string | null = null;
  /** Permission store for tool-level policy enforcement (set by Runtime). */
  private permissionStore: PermissionStore | null = null;
  /**
   * Fired when this registry's enumerable tool set may have changed — a
   * source added/removed, or an existing source's tools transitioning
   * (subprocess (re)connect, native `tools/list_changed`). The Runtime wires
   * this to the cross-workspace tool-list aggregator's per-workspace
   * invalidation so a memoized union refreshes reactively. Null for
   * registries with no consumer (tests, CLI flows).
   */
  private invalidationListener: (() => void) | null = null;
  /**
   * The connector gate (`lifecycle` handlers, `adminTools`), run beside
   * `assertToolAllowed`.
   * The Runtime binds it to this workspace and the ambient caller; null for
   * registries built outside it.
   */
  private adminDenial: ConnectorAdminDenial | null = null;
  /** Per-source unsubscribe handles for readiness subscriptions, so
   *  `removeSource` can detach the listener it attached in `addSource`. */
  private toolsChangedUnsubs = new Map<string, () => void>();
  /**
   * Fired with a source's name and a notification its server sent, for the
   * notifications a host relays to the server's views. A workspace registry
   * wires this to its relay (see `createWorkspaceRegistry`); null for
   * registries with no consumer.
   */
  private serverNotificationListener:
    | ((sourceName: string, notification: ServerNotification) => void)
    | null = null;
  /** Per-source unsubscribe handles for server-notification subscriptions. */
  private serverNotificationUnsubs = new Map<string, () => void>();
  /** Names of the sources added `shared` (see `addSource`), which `removeSource` leaves alone. */
  private sharedSources = new Set<string>();

  /**
   * Configure permission enforcement context. Called once when the
   * registry is built per-workspace. Without this context, permission
   * checks short-circuit to "allow" — for tests / CLI flows that don't
   * route through the platform's per-workspace registries.
   */
  setPermissionContext(
    wsId: string,
    permissionStore: PermissionStore,
    adminDenial?: ConnectorAdminDenial,
  ): void {
    this.wsId = wsId;
    this.permissionStore = permissionStore;
    this.adminDenial = adminDenial ?? null;
  }

  /**
   * Wire the invalidation listener (typically
   * `() => aggregator.invalidateWorkspace(wsId)`). Set by the Runtime AFTER
   * boot population so the boot-time `addSource` storm doesn't fire
   * invalidations before any union is cached; post-boot mutations and
   * source-readiness transitions then invalidate reactively. Idempotent.
   */
  setInvalidationListener(listener: () => void): void {
    this.invalidationListener = listener;
  }

  private fireInvalidation(): void {
    this.invalidationListener?.();
  }

  /**
   * Wire the server-notification listener. Read at the moment a notification
   * arrives, not captured at `addSource`, so it covers sources added before it
   * was set. Idempotent.
   */
  setServerNotificationListener(
    listener: (sourceName: string, notification: ServerNotification) => void,
  ): void {
    this.serverNotificationListener = listener;
  }

  /**
   * Add a source. `shared` marks one that belongs to every workspace registry
   * at once (platform sources, the system source): its server's notifications
   * name no workspace, so they are not relayed from here. A `SharedSourceRef`
   * is shared by construction and carries no notification seam to subscribe to.
   *
   * A shared source is also one this registry does not own: its owner (the
   * runtime) starts and stops it, and `removeSource` leaves it registered and
   * running, so a workspace's uninstall never stops a shared app.
   */
  addSource(source: ToolSource, options?: { shared?: boolean }): void {
    if (this.sources.has(source.name)) {
      throw new Error(`Source "${source.name}" is already registered`);
    }
    this.sources.set(source.name, source);
    if (options?.shared) this.sharedSources.add(source.name);
    // Bridge the source's own readiness transitions (subprocess (re)connect,
    // native `tools/list_changed`) to this registry's invalidation listener.
    // Crucially this covers paths that do NOT re-enter `addSource` — a
    // HealthMonitor restart reuses the same source object, and a deferred /
    // pending-auth start completes long after the source was registered.
    const unsub = source.subscribeToolsChanged?.(() => this.fireInvalidation());
    if (unsub) this.toolsChangedUnsubs.set(source.name, unsub);
    if (!options?.shared) {
      const unsubNotifications = source.subscribeServerNotifications?.((notification) =>
        this.serverNotificationListener?.(source.name, notification),
      );
      if (unsubNotifications) this.serverNotificationUnsubs.set(source.name, unsubNotifications);
    }
    // The membership change itself is also an invalidation trigger.
    this.fireInvalidation();
  }

  /**
   * Say that a source named `name` is being started. Taken before the start
   * reads its settings, so a removal from then on supersedes it, whatever it
   * read. Ended with `endStart`, whatever happens.
   */
  beginStart(name: string): SourceStart {
    const start = { name, superseded: false };
    const under = this.starts.get(name) ?? new Set();
    this.starts.set(name, under.add(start));
    return start;
  }

  endStart(start: SourceStart): void {
    const under = this.starts.get(start.name);
    under?.delete(start);
    if (under?.size === 0) this.starts.delete(start.name);
  }

  /** Whether a start of `name` is under way and may still register. */
  isStarting(name: string): boolean {
    return this.starts.has(name);
  }

  /**
   * Remove a source this registry owns and stop it, and supersede every start of
   * it under way, registered or not: one that finishes later would bring back a
   * source built from settings that are gone. A shared source is left
   * registered and running: it sits in every workspace registry at once, and
   * stopping it here would stop it for all of them (see `addSource`).
   */
  async removeSource(name: string): Promise<void> {
    if (this.sharedSources.has(name)) return;
    for (const start of this.starts.get(name) ?? []) start.superseded = true;
    this.starts.delete(name);
    await this.evict(name);
  }

  /** Supersede every start under way, for a registry that is going away. */
  supersedeStarts(): void {
    for (const under of this.starts.values()) for (const start of under) start.superseded = true;
    this.starts.clear();
  }

  /** Remove `source` if it still holds its name. A start's own cleanup: it supersedes no other. */
  async discardSource(source: ToolSource): Promise<void> {
    if (this.sources.get(source.name) === source) await this.evict(source.name);
  }

  private async evict(name: string): Promise<void> {
    const source = this.sources.get(name);
    if (!source || this.sharedSources.has(name)) return;
    this.toolsChangedUnsubs.get(name)?.();
    this.toolsChangedUnsubs.delete(name);
    this.serverNotificationUnsubs.get(name)?.();
    this.serverNotificationUnsubs.delete(name);
    await source.stop();
    // A source registered while this one stopped is another's to remove.
    if (this.sources.get(name) !== source) return;
    this.sources.delete(name);
    this.fireInvalidation();
  }

  async availableTools(): Promise<ToolSchema[]> {
    // Sources are listed concurrently: a stale remote source's listing may
    // wait on a re-fetch (McpSource.tools), and those waits overlap rather than
    // add up. Output keeps source order.
    const perSource = await Promise.all(
      [...this.sources.values()].map(async (source) => {
        // Per-source error containment. A connector in `starting` /
        // `pending_auth` / `dead` state has no connected client and
        // throws `"<name>" not started` from McpSource.tools(). Without
        // this guard, ONE stuck connector's enumeration error rejects
        // the whole call and every chat turn fails — exactly the
        // platform-level outage shape we don't want from one bad
        // workspace source. Surface the failure in the source's own
        // status (Configure page renders it from ConnectorInstance.state)
        // and leave the chat usable.
        try {
          return (await source.tools()).map(toToolSchema);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log.warn(
            `[registry] availableTools: skipping source "${source.name}" — ${msg}. ` +
              `The connector's own state surface (Connectors page) reflects this; the chat list ` +
              `omits its tools until the source recovers.`,
          );
          return [];
        }
      }),
    );
    return perSource.flat();
  }

  async execute(call: ToolCall, signal?: AbortSignal): Promise<ToolResult> {
    const {
      sourcePrefix: prefix,
      bareToolName: localName,
      hasSeparator,
    } = splitInnerToolName(call.name);
    if (!hasSeparator) {
      // Auto-search for matching tools to help the LLM recover
      const suggestions = await this.searchTools(call.name);
      const hint =
        suggestions.length > 0
          ? `\n\nDid you mean one of these?\n${suggestions.map((s) => `- ${s.name}: ${s.description}`).join("\n")}`
          : "";
      return {
        content: textContent(
          `Invalid tool name "${call.name}". Tool names must use the format "source__tool" (e.g., "synapse-crm__create_contact").${hint}\n\nUse nb__search to discover available tools.`,
        ),
        isError: true,
      };
    }

    const source = this.sources.get(prefix);
    if (!source) {
      const available = [...this.sources.keys()].join(", ");
      return {
        content: textContent(
          `Unknown source "${prefix}". Available sources: ${available || "none"}. Use nb__search to discover available tools.`,
        ),
        isError: true,
      };
    }

    // Permission gate: when configured, consult the shared workspace
    // connector-permission check — the same one the chat engine and /mcp
    // doors run, so a `disallow` is denied identically on every door.
    if (this.permissionStore && this.wsId) {
      const denied = await assertToolAllowed(
        this.permissionStore,
        { scope: "workspace", wsId: this.wsId },
        prefix,
        localName,
      );
      if (denied) return denied;
    }
    if (this.adminDenial) {
      const denied = await this.adminDenial(prefix, localName, call.input);
      if (denied) return denied;
    }

    return source.execute(localName, call.input, signal);
  }

  /**
   * Search all tools by natural-language terms over name + description.
   *
   * Tools not visible to the model are excluded. This feeds the invalid-name
   * recovery hint, which writes matched names and descriptions straight into
   * the model's context, and a tool without `"model"` in its `ui.visibility`
   * must never be handed to the model, on any surface. Same exclusion
   * `nb__search` applies to its own results.
   */
  private async searchTools(query: string): Promise<Array<{ name: string; description: string }>> {
    const all = (await this.availableTools()).filter(isModelVisible);
    return rankToolSearchResults(all, query)
      .slice(0, 5)
      .map((t) => ({ name: t.name, description: t.description }));
  }

  /** Get all registered source names. */
  sourceNames(): string[] {
    return [...this.sources.keys()];
  }

  /** Check if a source is registered. */
  hasSource(name: string): boolean {
    return this.sources.has(name);
  }

  /**
   * Registered AND able to serve.
   *
   * The distinction matters wherever presence is used to decide "do we need to
   * recover this?". A source can be registered and down — a boot start that
   * failed keeps its entry so the connector stays visible and HealthMonitor can
   * heal it — and for those, presence is exactly the wrong answer: treating it
   * as available lets a dead source suppress the recovery that would fix it.
   *
   * Probed by shape rather than `instanceof`, matching `isTaskAwareSource`
   * above, so test doubles behave without importing the class. A source that
   * exposes no liveness at all is in-process and always live — note that means a
   * wrapper which does not forward `isAlive` reads live regardless of what it
   * wraps, which is the pre-existing answer `hasSource` gave and not a new claim.
   *
   * Private: the only caller is `adoptSource`. Callers outside want
   * {@link hasEstablishedSource} — "is this source real", not "can it serve this
   * instant" — and offering both publicly is how the wrong one gets picked.
   */
  private hasLiveSource(name: string): boolean {
    const source = this.sources.get(name);
    if (!source) return false;
    const isAlive = (source as Partial<McpSource>).isAlive;
    return typeof isAlive === "function" ? isAlive.call(source) : true;
  }

  /**
   * Registered and ESTABLISHED — it has connected at least once, even if its
   * transport is down right now.
   *
   * The distinction `hasLiveSource` cannot make. `isAlive()` is false for two
   * states that want opposite handling:
   *
   *   - **never connected** — a boot start that failed. There is nothing to
   *     reconnect to; the source needs a full re-spawn, and until it gets one it
   *     is not usable and should not be offered.
   *   - **connected, transport since dropped** — an idle close, a network blip,
   *     a server rolling. The codebase treats this as routine (see
   *     `HealthMonitor.resetBackoffIfRecovered`): `reconnectOnDemand` and the
   *     next sweep heal it IN PLACE. Tearing it down and re-spawning instead is
   *     destructive — it `stop()`s a working source to build a replacement
   *     that has to connect from scratch.
   *
   * `uptime()` separates them: `startedAt` is set only on a successful connect
   * and never reset, so `uptime() === null` is exactly "never connected".
   *
   * This is the question callers have: "is this source real / should I recover
   * it". The narrower "can it serve a request this instant" is `hasLiveSource`,
   * which is private precisely so that choice does not have to be made at every
   * call site. A source with no liveness concept is in-process and always
   * established.
   */
  hasEstablishedSource(name: string): boolean {
    const source = this.sources.get(name);
    if (!source) return false;
    const s = source as Partial<McpSource>;
    if (typeof s.isAlive !== "function") return true;
    if (s.isAlive()) return true;
    return typeof s.uptime === "function" ? s.uptime() !== null : true;
  }

  /**
   * Register a freshly-built source under its name, evicting a DEAD entry that
   * squats it. Returns true when `source` ends up registered.
   *
   * The canonical form for every "I built a new source, put it in" path, and it
   * exists because a source can now be registered *and* dead: the boot loop
   * retains a failed URL connector so it stays visible and healable. The obvious
   * `if (!hasSource(n)) addSource(s)` silently drops the fresh source in exactly
   * that case and leaves the corpse routing every call — the connector then reads
   * healthy (its connection record says running) and serves nothing.
   *
   * A LIVE entry wins: concurrent starts must not tear down a working source.
   * Evicting via `removeSource` rather than swapping the map entry is
   * deliberate — it calls `stop()`, which sets the durable `stopped` marker, and
   * that is what makes `HealthMonitor` treat the orphan as terminal instead of
   * reviving it with a stale provider (whose failed refresh would delete the
   * on-disk credentials the fresh flow shares).
   */
  async adoptSource(source: ToolSource, start?: SourceStart): Promise<boolean> {
    if (start?.superseded) return false;
    if (this.hasLiveSource(source.name)) return this.sources.get(source.name) === source;
    await this.evict(source.name);
    // The eviction waits for a stop, and either may have happened meanwhile.
    if (start?.superseded || this.sources.has(source.name)) return false;
    this.addSource(source);
    return true;
  }

  /** Look up a single source by name. Returns undefined when absent. */
  getSource(name: string): ToolSource | undefined {
    return this.sources.get(name);
  }

  /** Get all registered sources. */
  getSources(): ToolSource[] {
    return [...this.sources.values()];
  }

  /**
   * Look up the task-aware (McpSource-shaped) source by name, unwrapping
   * `SharedSourceRef` if necessary.
   *
   * Returns `null` if the name doesn't resolve to a source, or if the
   * underlying source doesn't implement the split task API. Used by the
   * `/mcp` endpoint (Task 002) to route `tasks/{get,result,cancel}` back
   * to the originating McpSource.
   */
  findTaskAwareSource(
    name: string,
  ):
    | (ToolSource &
        Pick<McpSource, "startToolAsTask" | "awaitToolTaskResult" | "getTaskStatus" | "cancelTask">)
    | null {
    const source = this.sources.get(name);
    if (!source) return null;
    const unwrapped = source instanceof SharedSourceRef ? source.unwrap() : source;
    return isTaskAwareSource(unwrapped) ? unwrapped : null;
  }
}
