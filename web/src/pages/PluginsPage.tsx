import { Check, Plus } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, Navigate, useNavigate, useParams, useSearchParams } from "react-router-dom";
import type { Plugin, PluginsListOutput } from "../_generated/platform-schemas/plugins";
import {
  listPersonalConnectors,
  listPlugins,
  type PersonalConnector,
  updatePlugin,
} from "../api/client";
import { ConnectorIcon } from "../components/connectors/ConnectorIcon";
import { connectorStatusSummary } from "../components/connectors/ConnectorList";
import { startPluginSignIn } from "../components/connectors/personal-connector";
import {
  type ConnectedTarget,
  type ReturnedConnector,
  useConnectedNotice,
} from "../components/connectors/useConnectedNotice";
import { useNotice } from "../components/notices";
import {
  HEADER_ACTION,
  HEADER_ACTION_LABEL,
  ListEmpty,
  ListPageHeader,
  ROW_LINK,
  RowChevron,
  SegmentBar,
} from "../components/plugins/list-parts";
import { Button } from "../components/ui/button";
import { usePluginUpdates } from "../context/PluginUpdatesContext";
import { useWorkspaceContext } from "../context/WorkspaceContext";
import { useEvents } from "../hooks/useEvents";
import { useCanWriteActiveWorkspace } from "../hooks/useScopedRole";
import {
  type AttentionStep,
  attentionLabel,
  buildPluginsModel,
  defaultSegment,
  pluginAttention,
  type Segment,
} from "../lib/plugin-lists";
import {
  browsePluginsPath,
  isActionableUpdate,
  pluginAccount,
  pluginConnected,
  pluginPath,
  reconnectedSignInNote,
} from "../lib/plugins";
import { cn } from "../lib/utils";
import { toWsId } from "../lib/workspace-slug";
import { EmptyState, InlineError } from "./settings/components";

/**
 * Plugins — the plugins installed for this workspace's agent. Adding one is
 * its own page, Browse plugins (`PluginsBrowsePage`); skills are on Skills.
 *
 * Organized into calm hairline groups that appear only when relevant:
 * - **Updates waiting**: catalog updates the viewer may apply, with inline
 *   Update and batch Update all controls.
 * - **Needs attention**: plugins with auth, setup, or startup problems needing
 *   the viewer's action.
 * - **Installed**: healthy, up-to-date plugins (no extra group header when it
 *   is the only section on screen).
 *
 * One column, because this renders in the main area beside the docked chat
 * (`web/DESIGN.md`).
 */
export function PluginsPage() {
  const { slug = "" } = useParams<{ slug: string }>();
  const wsId = toWsId(slug);
  const navigate = useNavigate();
  const [params] = useSearchParams();

  // Browse was a tab of this page; its address still lands there.
  if (params.get("tab") === "browse") {
    const rest = new URLSearchParams(params);
    rest.delete("tab");
    const query = rest.toString();
    return <Navigate to={`${browsePluginsPath(slug)}${query ? `?${query}` : ""}`} replace />;
  }

  return (
    <div className="h-full overflow-y-auto">
      <div className="max-w-4xl mx-auto px-(--page-gutter) py-6 space-y-5">
        <ListPageHeader
          title="Plugins"
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={HEADER_ACTION}
              aria-label="Browse plugins"
              onClick={() => navigate(browsePluginsPath(slug))}
              data-testid="plugins-browse"
            >
              <Plus aria-hidden />
              <span className={HEADER_ACTION_LABEL}>Browse plugins</span>
            </Button>
          }
        />
        <InstalledPlugins key={wsId} wsId={wsId} slug={slug} />
      </div>
    </div>
  );
}

interface BatchUpdateFailure {
  name: string;
  reason: string;
}

async function runBatchPluginUpdates(
  targets: readonly Plugin[],
  wsId: string,
  onProgress: (id: string) => void,
): Promise<{
  succeeded: number;
  failed: BatchUpdateFailure[];
  reconnected: string[];
}> {
  let succeeded = 0;
  const failed: BatchUpdateFailure[] = [];
  const reconnected: string[] = [];
  for (const p of targets) {
    if (!p.address) continue;
    onProgress(p.id);
    try {
      const res = await updatePlugin(p.address, p.owner.kind, wsId);
      succeeded += 1;
      if (res.reconnectedConnectors?.length) {
        reconnected.push(...res.reconnectedConnectors);
      }
    } catch (err) {
      failed.push({
        name: p.displayName,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { succeeded, failed, reconnected };
}

function batchUpdateDescription(
  succeeded: number,
  failed: readonly BatchUpdateFailure[],
  reconnected: readonly string[],
): string | undefined {
  const parts: string[] = [];
  if (failed.length > 0) {
    parts.push(failed.map((f) => `${f.name}: ${f.reason}`).join("; "));
    if (succeeded > 0) {
      parts.push(`${succeeded} other ${succeeded === 1 ? "update" : "updates"} succeeded.`);
    }
  }
  const signIn = reconnectedSignInNote(reconnected);
  if (signIn) parts.push(signIn);
  return parts.length > 0 ? parts.join(" ") : undefined;
}

function PluginsGroups({
  slug,
  segment,
  canManage,
  updates,
  attention,
  installed,
  updatingId,
  updatingAll,
  busyId,
  recordsLoaded,
  justConnected,
  onUpdateOne,
  onUpdateAll,
  onConnectPersonal,
  onOpenPlugin,
}: {
  slug: string;
  segment: Segment;
  canManage: boolean;
  updates: readonly Plugin[];
  attention: readonly Plugin[];
  installed: readonly Plugin[];
  updatingId: string | null;
  updatingAll: boolean;
  busyId: string | null;
  recordsLoaded: boolean;
  justConnected: ConnectedTarget | null;
  onUpdateOne: (plugin: Plugin) => void;
  onUpdateAll: (targets: readonly Plugin[]) => void;
  onConnectPersonal: (plugin: Plugin) => void;
  onOpenPlugin: (plugin: Plugin) => void;
}) {
  const hasGroups = updates.length > 0 || attention.length > 0;
  const updatableTargets = [
    ...updates,
    ...attention.filter((p) => isActionableUpdate(p, canManage)),
  ];
  const updateAllButton = updatableTargets.length > 1 && (
    <button
      type="button"
      disabled={updatingAll || updatingId !== null}
      onClick={() => onUpdateAll(updatableTargets)}
      data-testid="plugins-update-all"
      className="text-xs font-medium text-primary underline-offset-4 hover:underline disabled:opacity-50"
    >
      {updatingAll
        ? "Updating…"
        : updates.length > 0 && updatableTargets.length > updates.length
          ? `Update all (${updatableTargets.length})`
          : "Update all"}
    </button>
  );

  return (
    <div className="space-y-6" data-testid="plugin-list" data-segment={segment}>
      {updates.length > 0 && (
        <section data-testid="plugins-updates-group" aria-label="Updates waiting">
          <div className="flex items-baseline justify-between gap-3 border-b border-primary pb-2">
            <h2 className="text-xs font-semibold text-primary">
              Updates waiting ({updates.length})
            </h2>
            {updateAllButton}
          </div>
          {updates.map((plugin) => (
            <UpdateRow
              key={plugin.id}
              plugin={plugin}
              to={pluginPath(slug, plugin)}
              state={rowState(plugin)}
              fresh={isJustConnected(justConnected, plugin)}
              busy={updatingId === plugin.id}
              disabled={updatingAll || updatingId !== null}
              onUpdate={() => onUpdateOne(plugin)}
            />
          ))}
        </section>
      )}

      {attention.length > 0 && (
        <section data-testid="plugins-attention-group" aria-label="Needs attention">
          <div className="flex items-baseline justify-between gap-3 border-b border-warning pb-2">
            <h2 className="text-xs font-semibold text-warning">
              Needs attention ({attention.length})
            </h2>
            {updates.length === 0 && updateAllButton}
          </div>
          {attention.map((plugin) => {
            const step = pluginAttention(plugin, { canManage });
            const fromList = step !== null && step !== "open" && plugin.owner.kind === "person";
            return (
              <AttentionRow
                key={plugin.id}
                plugin={plugin}
                to={pluginPath(slug, plugin)}
                step={step}
                busy={busyId === plugin.id}
                disabled={fromList && (busyId === plugin.id || !recordsLoaded)}
                hasUpdate={isActionableUpdate(plugin, canManage)}
                updating={updatingId === plugin.id}
                updateDisabled={updatingAll || updatingId !== null}
                onUpdate={() => onUpdateOne(plugin)}
                onAction={() => (fromList ? onConnectPersonal(plugin) : onOpenPlugin(plugin))}
              />
            );
          })}
        </section>
      )}

      {installed.length > 0 && (
        <section data-testid="plugins-installed-group" aria-label="Installed">
          {hasGroups ? (
            <div className="border-b border-border/60 pb-2">
              <h2 className="text-xs font-semibold text-foreground">
                Installed ({installed.length})
              </h2>
            </div>
          ) : (
            <div className="border-t border-border/60" />
          )}
          {installed.map((plugin) => (
            <PluginRow
              key={plugin.id}
              plugin={plugin}
              to={pluginPath(slug, plugin)}
              state={rowState(plugin)}
              fresh={isJustConnected(justConnected, plugin)}
            />
          ))}
        </section>
      )}
    </div>
  );
}

function InstalledPlugins({ wsId, slug }: { wsId: string; slug: string }) {
  const navigate = useNavigate();
  const notify = useNotice();
  const { refresh: refreshSidebarUpdates } = usePluginUpdates();
  const { workspaces } = useWorkspaceContext();
  const workspaceName = workspaces.find((w) => w.id === wsId)?.name ?? "this workspace";
  // Workspace writes ride on workspace-admin membership (`web/AGENTS.md`).
  const canManage = useCanWriteActiveWorkspace();
  const [listing, setListing] = useState<PluginsListOutput | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [updatingAll, setUpdatingAll] = useState(false);
  const [chosenSegment, setChosenSegment] = useState<Segment | null>(null);
  const [query, setQuery] = useState("");
  const [connectors, setConnectors] = useState<PersonalConnector[] | null>(null);

  const reqRef = useRef(0);

  const refresh = useCallback(
    async (signal?: { cancelled: boolean }) => {
      const seq = ++reqRef.current;
      try {
        const next = await listPlugins(wsId);
        if (signal?.cancelled || seq !== reqRef.current) return;
        setListing(next);
        setLoadError(null);
      } catch (err) {
        if (signal?.cancelled || seq !== reqRef.current) return;
        setLoadError(err instanceof Error ? err.message : String(err));
      }
    },
    [wsId],
  );

  useEffect(() => {
    const signal = { cancelled: false };
    void refresh(signal);
    return () => {
      signal.cancelled = true;
    };
  }, [refresh]);

  const loadConnectors = useCallback(async (signal?: { cancelled: boolean }) => {
    try {
      const { connectors: mine } = await listPersonalConnectors();
      if (!signal?.cancelled) setConnectors(mine);
    } catch (err) {
      if (!signal?.cancelled) setActionError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    const signal = { cancelled: false };
    void loadConnectors(signal);
    return () => {
      signal.cancelled = true;
    };
  }, [loadConnectors]);

  useEvents({
    onConnectionStateChanged: () => void refresh(),
    onConnectorGrantChanged: () => {
      void refresh();
      void loadConnectors();
    },
    onConnectorLifecycleChanged: () => void refresh(),
    onPlacementsChanged: ({ wsId: changedWs }) => {
      if (changedWs === wsId) void refresh();
    },
  });

  const plugins = listing && listing.wsId === wsId ? listing.plugins : null;
  const rereadSilently = useCallback(() => void refresh(), [refresh]);
  const returned = useMemo(() => plugins?.flatMap(toReturnedConnectors) ?? null, [plugins]);
  const justConnected = useConnectedNotice(returned, rereadSilently);

  const counts = useMemo(
    () =>
      plugins
        ? buildPluginsModel(plugins, { segment: "workspace", query: "", canManage }).counts
        : null,
    [plugins, canManage],
  );
  const segment: Segment =
    chosenSegment ?? defaultSegment(counts, justConnected?.owner === "person");

  const model = useMemo(
    () => (plugins ? buildPluginsModel(plugins, { segment, query, canManage }) : null),
    [plugins, segment, query, canManage],
  );

  const connectHere = async (plugin: Plugin) => {
    setActionError(null);
    setBusyId(plugin.id);
    try {
      const signedIn = await startPluginSignIn(plugin, connectors ?? [], { workspaceId: wsId });
      if (signedIn === "redirected") return;
      await refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
    setBusyId(null);
  };

  const applyOneUpdate = async (plugin: Plugin) => {
    if (!plugin.address || updatingId || updatingAll) return;
    setActionError(null);
    setUpdatingId(plugin.id);
    try {
      const res = await updatePlugin(plugin.address, plugin.owner.kind, wsId);
      notify({
        level: "success",
        title: `${plugin.displayName} is updated`,
        description: reconnectedSignInNote(res.reconnectedConnectors),
      });
      await refresh();
      refreshSidebarUpdates();
    } catch (err) {
      notify({
        level: "error",
        title: `Couldn't update ${plugin.displayName}`,
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setUpdatingId(null);
    }
  };

  const applyAllUpdates = async (targets: readonly Plugin[]) => {
    if (targets.length === 0 || updatingId || updatingAll) return;
    setActionError(null);
    setUpdatingAll(true);
    try {
      const { succeeded, failed, reconnected } = await runBatchPluginUpdates(
        targets,
        wsId,
        setUpdatingId,
      );
      if (failed.length > 0) {
        notify({
          level: "error",
          title: `Couldn't update ${failed.map((f) => f.name).join(", ")}`,
          description: batchUpdateDescription(succeeded, failed, reconnected),
        });
      } else if (succeeded > 0) {
        notify({
          level: "success",
          title: `Updated ${succeeded} ${succeeded === 1 ? "plugin" : "plugins"}`,
          description: reconnectedSignInNote(reconnected),
        });
      }
      await refresh();
      refreshSidebarUpdates();
    } finally {
      setUpdatingId(null);
      setUpdatingAll(false);
    }
  };

  if (loadError && !plugins) {
    return <InlineError message={`Unable to load plugins: ${loadError}. Reload to retry.`} />;
  }
  if (!model || !plugins) return <p className="text-sm text-muted-foreground">Loading…</p>;

  const totalShown = model.updates.length + model.attention.length + model.installed.length;

  return (
    <div className="space-y-5">
      <SegmentBar
        segment={segment}
        onSegment={setChosenSegment}
        counts={model.counts}
        updateDots={model.segmentUpdates}
        query={query}
        onQuery={setQuery}
        searchLabel="Search plugins"
      />

      {actionError && <InlineError message={actionError} />}

      {plugins.length === 0 ? (
        <EmptyState message="No plugins here yet. Browse plugins to give your agent tools." />
      ) : totalShown === 0 ? (
        <ListEmpty>{emptyMessage(query, segment, workspaceName)}</ListEmpty>
      ) : (
        <PluginsGroups
          slug={slug}
          segment={segment}
          canManage={canManage}
          updates={model.updates}
          attention={model.attention}
          installed={model.installed}
          updatingId={updatingId}
          updatingAll={updatingAll}
          busyId={busyId}
          recordsLoaded={connectors !== null}
          justConnected={justConnected}
          onUpdateOne={(p) => void applyOneUpdate(p)}
          onUpdateAll={(list) => void applyAllUpdates(list)}
          onConnectPersonal={(p) => void connectHere(p)}
          onOpenPlugin={(p) => navigate(pluginPath(slug, p))}
        />
      )}
    </div>
  );
}

/**
 * One row under Updates waiting: links to the plugin's page, preserves its
 * state (Off here, Connected just now, account), and offers an inline Update
 * button positioned above the stretched link.
 */
function UpdateRow({
  plugin,
  to,
  state,
  fresh,
  busy,
  disabled,
  onUpdate,
}: {
  plugin: Plugin;
  to: string;
  state: React.ReactNode;
  fresh: boolean;
  busy: boolean;
  disabled: boolean;
  onUpdate: () => void;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const descriptionId = useId();
  useEffect(() => {
    if (fresh) rowRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [fresh]);
  const muted = plugin.owner.kind === "person" && !plugin.granted;
  return (
    <div
      ref={rowRef}
      className="relative flex min-h-11 items-center gap-3 border-b border-border/60 py-2.5"
      data-testid="plugin-row"
      data-plugin-id={plugin.id}
    >
      <ConnectorIcon
        name={plugin.displayName}
        iconUrl={plugin.iconUrl}
        className={cn("h-7 w-7 shrink-0 rounded text-xs", muted && "opacity-60")}
      />
      <div className="flex min-w-0 flex-1 flex-col" data-testid="row-text">
        <Link
          to={to}
          data-row-link
          aria-describedby={descriptionId}
          className={cn("min-w-0 truncate text-sm font-medium", ROW_LINK)}
        >
          {plugin.displayName}
        </Link>
        <span
          id={descriptionId}
          className="truncate text-xs text-muted-foreground"
          data-testid="plugin-description"
        >
          New version available in catalog
          {plugin.description ? ` · ${plugin.description}` : ""}
        </span>
      </div>
      {fresh ? (
        <span className="flex shrink-0 items-center gap-1.5 text-xs font-medium text-success">
          <Check className="h-3.5 w-3.5" aria-hidden />
          <span>Connected just now</span>
        </span>
      ) : (
        state && <div className="flex min-w-0 max-w-[35%] shrink justify-end">{state}</div>
      )}
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={disabled}
        onClick={onUpdate}
        data-testid="plugin-row-update"
        className="relative z-10 shrink-0 @max-[40rem]/main:min-h-11"
      >
        {busy ? "Updating…" : "Update"}
      </Button>
    </div>
  );
}

const ATTENTION_ACTION_LABEL: Record<AttentionStep, string> = {
  connect: "Connect",
  reconnect: "Reconnect",
  open: "Open",
};

/**
 * One row under Needs attention: links to the plugin's page, says what is
 * wrong, and offers the inline step (`Connect` / `Reconnect` / `Open`) plus an
 * inline `Update` cue and action when an actionable update is also waiting.
 */
function AttentionRow({
  plugin,
  to,
  step,
  busy,
  disabled,
  hasUpdate,
  updating,
  updateDisabled,
  onUpdate,
  onAction,
}: {
  plugin: Plugin;
  to: string;
  step: AttentionStep | null;
  busy: boolean;
  disabled: boolean;
  hasUpdate: boolean;
  updating: boolean;
  updateDisabled: boolean;
  onUpdate: () => void;
  onAction: () => void;
}) {
  const descriptionId = useId();
  const label = attentionLabel(plugin);
  const showDetail = Boolean(label || hasUpdate);

  return (
    <div
      className="relative flex min-h-11 items-center gap-3 border-b border-border/60 py-2.5"
      data-testid="plugin-row"
      data-plugin-id={plugin.id}
    >
      <ConnectorIcon
        name={plugin.displayName}
        iconUrl={plugin.iconUrl}
        className="h-7 w-7 shrink-0 rounded text-xs"
      />
      <div className="flex min-w-0 flex-1 flex-col" data-testid="row-text">
        <Link
          to={to}
          data-row-link
          aria-describedby={showDetail ? descriptionId : undefined}
          className={cn("min-w-0 truncate text-sm font-medium", ROW_LINK)}
        >
          {plugin.displayName}
        </Link>
        {showDetail && (
          <span id={descriptionId} className="truncate text-xs">
            {label && (
              <span className="text-warning" data-testid="plugin-attention">
                {label}
              </span>
            )}
            {hasUpdate && (
              <span className="text-primary" data-testid="plugin-update-cue">
                {label ? " · " : ""}Update available
              </span>
            )}
          </span>
        )}
      </div>
      {(hasUpdate || step) && (
        <div className="relative z-10 flex shrink-0 items-center gap-2">
          {hasUpdate && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={updateDisabled}
              onClick={onUpdate}
              data-testid="plugin-row-update"
              className="@max-[40rem]/main:min-h-11"
            >
              {updating ? "Updating…" : "Update"}
            </Button>
          )}
          {step && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled}
              onClick={onAction}
              data-testid={`plugin-${step}`}
              className="@max-[40rem]/main:min-h-11"
            >
              {busy ? "Connecting…" : ATTENTION_ACTION_LABEL[step]}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * What an installed or updatable row says on its right, in words.
 */
function rowState(plugin: Plugin): React.ReactNode {
  if (plugin.owner.kind === "person" && !plugin.granted) {
    return (
      <span className="truncate text-xs text-muted-foreground" data-testid="plugin-state">
        Off here
      </span>
    );
  }
  return stateWords(plugin);
}

function isJustConnected(target: ConnectedTarget | null, plugin: Plugin): boolean {
  return (
    target !== null &&
    pluginConnected(plugin) &&
    target.owner === plugin.owner.kind &&
    plugin.servers.some((s) => s.serverName === target.serverName)
  );
}

function emptyMessage(query: string, segment: Segment, workspaceName: string): string {
  const q = query.trim();
  if (q) return `No plugins match "${q}".`;
  return segment === "workspace"
    ? `${workspaceName} has no plugins for everyone yet.`
    : "You have no plugins of your own yet. Browse plugins and choose Just me to add one.";
}

/**
 * One installed plugin, as one link to its page: icon, name (plus subtle
 * Required / No longer offered marker) over description, state on the right,
 * and a decorative ›.
 */
function PluginRow({
  plugin,
  to,
  state,
  fresh,
}: {
  plugin: Plugin;
  to: string;
  state: React.ReactNode;
  fresh: boolean;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const descriptionId = useId();
  useEffect(() => {
    if (fresh) rowRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [fresh]);
  const muted = plugin.owner.kind === "person" && !plugin.granted;

  return (
    <div
      ref={rowRef}
      className="relative flex min-h-11 items-center gap-3 border-b border-border/60 py-2.5 last:border-b-0"
      data-testid="plugin-row"
      data-plugin-id={plugin.id}
    >
      <ConnectorIcon
        name={plugin.displayName}
        iconUrl={plugin.iconUrl}
        className={cn("h-7 w-7 shrink-0 rounded text-xs", muted && "opacity-60")}
      />
      <div className="flex min-w-0 flex-1 flex-col" data-testid="row-text">
        <div className="flex min-w-0 items-baseline gap-2">
          <Link
            to={to}
            data-row-link
            aria-describedby={plugin.description ? descriptionId : undefined}
            className={cn("min-w-0 truncate text-sm font-medium", ROW_LINK)}
          >
            {plugin.displayName}
          </Link>
          {plugin.required && (
            <span className="shrink-0 text-xs text-muted-foreground">Required</span>
          )}
          {plugin.noLongerOffered && (
            <span className="shrink-0 text-xs text-muted-foreground">No longer offered</span>
          )}
        </div>
        {plugin.description && (
          <span
            id={descriptionId}
            className="truncate text-xs text-muted-foreground"
            data-testid="plugin-description"
          >
            {plugin.description}
          </span>
        )}
      </div>
      {fresh ? (
        <span className="flex shrink-0 items-center gap-1.5 text-xs font-medium text-success">
          <Check className="h-3.5 w-3.5" aria-hidden />
          <span>Connected just now</span>
        </span>
      ) : (
        state && <div className="flex min-w-0 max-w-[45%] shrink justify-end">{state}</div>
      )}
      <RowChevron />
    </div>
  );
}

function stateWords(plugin: Plugin): React.ReactNode {
  // No server: nothing connects, so the row says what the plugin brings.
  if (plugin.servers.length === 0) {
    const count = plugin.skills.length;
    return (
      <span className="truncate text-xs text-muted-foreground" data-testid="plugin-state">
        {count === 1 ? "1 skill" : `${count} skills`}
      </span>
    );
  }
  const notReady = plugin.servers.find((s) => s.status !== "ready");
  const status = notReady ? connectorStatusSummary(notReady.status) : null;
  if (status) {
    return (
      <span
        className={cn("flex min-w-0 items-center gap-1.5 text-xs", status.tone)}
        data-testid="plugin-status"
      >
        {status.dot && (
          <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", status.dotColor)} />
        )}
        <span className="truncate">{status.label}</span>
      </span>
    );
  }
  if (notReady) return null;
  const account = pluginAccount(plugin);
  const person = plugin.owner.kind === "person";
  return (
    <span className="truncate text-xs text-muted-foreground" data-testid="plugin-state">
      {account ? <span data-testid="plugin-account">{account}</span> : !person && "Connected"}
      {person && (account ? " · on here" : "On here")}
    </span>
  );
}

function toReturnedConnectors(plugin: Plugin): ReturnedConnector[] {
  return plugin.servers.map((server) => ({
    serverName: server.serverName,
    displayName: plugin.displayName,
    owner: plugin.owner.kind,
    state:
      server.status === "ready" ? "connected" : server.status === "failed" ? "failed" : "pending",
  }));
}
