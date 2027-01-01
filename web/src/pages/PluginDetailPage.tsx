import { Menu } from "@base-ui/react/menu";
import { Tabs } from "@base-ui/react/tabs";
import { MoreVertical } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import type {
  Plugin,
  PluginApp,
  PluginServer,
  PluginSkill,
} from "../_generated/platform-schemas/plugins";
import {
  getInstalledConnector,
  grantConnector,
  type InstalledConnector,
  listPersonalConnectors,
  listPlugins,
  type PersonalConnector,
  readSkillBody,
  removePersonalConnector,
  revokeConnector,
  setPluginOn,
  signOutPersonalConnector,
  uninstallPlugin,
  updatePlugin,
} from "../api/client";
import {
  ConnectorHeader,
  SwitchAccountHint,
  statusLabel,
} from "../components/connectors/ConnectorHeader";
import { ConnectorIcon } from "../components/connectors/ConnectorIcon";
import { ConnectorSettingsSection } from "../components/connectors/ConnectorSettingsSection";
import { OAuthClientSection } from "../components/connectors/OAuthClientSection";
import {
  PanelHeading,
  personalConnectUrl,
  removeConsequence,
  signOutConsequence,
  startPluginSignIn,
} from "../components/connectors/personal-connector";
import { ToolPermissionsTable } from "../components/connectors/ToolPermissionsTable";
import {
  type PluginRemoval,
  UninstallConnectorDialog,
} from "../components/connectors/UninstallConnectorDialog";
import { WorkspaceSecretsSection } from "../components/connectors/WorkspaceSecretsSection";
import { useNotice } from "../components/notices";
import {
  SECTION_ACTION,
  SECTION_ROW,
  TITLE_ACTION,
  TITLE_ROW,
  TITLE_TEXT,
} from "../components/plugins/list-parts";
import { StopUsingDialog } from "../components/plugins/StopUsingDialog";
import { UsePluginHereDialog } from "../components/plugins/UsePluginHereDialog";
import { Button } from "../components/ui/button";
import { ConfirmDialog } from "../components/ui/confirm-dialog";
import { usePluginUpdates } from "../context/PluginUpdatesContext";
import { useShellContext } from "../context/ShellContext";
import { useWorkspaceContext } from "../context/WorkspaceContext";
import { useEvents } from "../hooks/useEvents";
import { useCanWriteActiveWorkspace } from "../hooks/useScopedRole";
import {
  catalogLine,
  isActionableUpdate,
  keptConnections,
  leavingConnections,
  ownerLine,
  pluginAccount,
  pluginConnected,
  pluginPath,
  reconnectedSignInNote,
  unboundSkills,
  workspacePluginForServer,
} from "../lib/plugins";
import { secretHeaderFieldsFrom } from "../lib/secret-headers";
import { skillLoadsText } from "../lib/skill-display";
import { skillDisplayName } from "../lib/skill-name";
import { cn } from "../lib/utils";
import { toSlug, toWsId } from "../lib/workspace-slug";
import {
  ConnectorSkillsSection,
  SkillReadRow,
  useSkillBodies,
} from "./settings/ConnectorSkillsSection";
import { InlineError } from "./settings/components";

/**
 * One plugin, at `/w/:slug/plugins/:pluginRef`: editorial masthead, a prominent
 * left-rule update notice above the tabs whenever a catalog update is waiting,
 * and focused underline tabs separating incompatible lifecycles (connector
 * settings iframe, workspace apps, read-only skills, and tool permissions — or
 * workspace grants for a person's plugin). A plugin with no server (a skill
 * installed on its own) has no connection to configure: its page is its skills.
 *
 * One column, because this renders in the main area beside the docked chat
 * (`web/DESIGN.md`).
 */
export function PluginDetailPage() {
  const { slug = "", pluginRef = "" } = useParams<{ slug: string; pluginRef: string }>();
  return (
    <div className="h-full overflow-y-auto">
      <div className="max-w-4xl mx-auto px-(--page-gutter) py-6 space-y-6">
        {/* A block, not inline: the column's spacing is a margin on each child, which
            an inline element ignores. */}
        <Link
          to={`/w/${slug}/plugins`}
          className="block w-fit py-1 text-xs text-muted-foreground hover:text-foreground hover:underline"
        >
          ← Plugins
        </Link>
        {/* Keyed by the route: a param-only change reuses the element, and one
            plugin's state must not carry over to the next. */}
        <PluginDetail key={`${slug}/${pluginRef}`} slug={slug} pluginRef={pluginRef} />
      </div>
    </div>
  );
}

type OrphanNotice = { text: string; tone: "error" | "info" };

function PluginDetail({ slug, pluginRef }: { slug: string; pluginRef: string }) {
  const wsId = toWsId(slug);
  const navigate = useNavigate();
  const [plugin, setPlugin] = useState<Plugin | null | undefined>(undefined);
  // The whole listing: a skill's tool patterns are named by the plugins they reach.
  const [plugins, setPlugins] = useState<readonly Plugin[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Set only when an uninstall succeeded and a credential outlived it — either
  // stranded by a failed delete or kept for a sibling that still resolves it.
  // Held above the missing-plugin branch so a lifecycle refresh removing the
  // plugin from the listing never unmounts this notice before the user sees it.
  const [orphanNotice, setOrphanNotice] = useState<OrphanNotice | null>(null);
  const { refresh: refreshSidebarUpdates } = usePluginUpdates();
  const reqRef = useRef(0);

  const refresh = useCallback(
    async (signal?: { cancelled: boolean }) => {
      const seq = ++reqRef.current;
      try {
        const listing = await listPlugins(wsId);
        if (signal?.cancelled || seq !== reqRef.current) return;
        setPlugin(listing.plugins.find((p) => p.id === pluginRef) ?? null);
        setPlugins(listing.plugins);
        setLoadError(null);
      } catch (err) {
        if (signal?.cancelled || seq !== reqRef.current) return;
        setLoadError(err instanceof Error ? err.message : String(err));
      }
    },
    [wsId, pluginRef],
  );

  useEffect(() => {
    const signal = { cancelled: false };
    void refresh(signal);
    return () => {
      signal.cancelled = true;
    };
  }, [refresh]);

  // A sign-in finishing elsewhere changes the plugin's status and account; a
  // grant or lifecycle event changed from another tab or the chat changes what
  // is on here.
  useEvents({
    onConnectionStateChanged: () => void refresh(),
    onConnectorGrantChanged: () => void refresh(),
    onConnectorLifecycleChanged: () => void refresh(),
    onPlacementsChanged: ({ wsId: changedWs }) => {
      if (changedWs === wsId) void refresh();
    },
  });

  if (orphanNotice) {
    return (
      <p
        className={
          orphanNotice.tone === "error"
            ? "text-sm text-destructive"
            : "text-sm text-muted-foreground"
        }
      >
        {orphanNotice.text}
      </p>
    );
  }
  if (loadError && plugin === undefined) {
    return <InlineError message={`Unable to load this plugin: ${loadError}. Reload to retry.`} />;
  }
  if (plugin === undefined) return <p className="text-sm text-muted-foreground">Loading…</p>;
  if (plugin === null) {
    return <p className="text-sm">This plugin is not installed in this workspace.</p>;
  }
  if (plugin.servers.length === 0) {
    return (
      <SkillsPlugin plugin={plugin} plugins={plugins} slug={slug} wsId={wsId} onChanged={refresh} />
    );
  }
  return plugin.owner.kind === "workspace" ? (
    <WorkspacePlugin
      plugin={plugin}
      plugins={plugins}
      slug={slug}
      wsId={wsId}
      onChanged={() => void refresh()}
      onRemoved={(notice) => {
        // A plugin whose connections all stay emits no lifecycle event, so
        // nothing else refreshes the sidebar's update count.
        refreshSidebarUpdates();
        // A clean uninstall leaves nothing to configure, so the page goes with
        // it. A key that outlived the connector is the one thing left to say,
        // so that case stays put and says so.
        if (notice) setOrphanNotice(notice);
        else navigate(`/w/${slug}/plugins`);
      }}
    />
  ) : (
    <PersonalPlugin
      plugin={plugin}
      plugins={plugins}
      slug={slug}
      wsId={wsId}
      onChanged={() => void refresh()}
    />
  );
}

// ── Shared detail primitives ────────────────────────────────────────

interface TabDef<T extends string> {
  id: T;
  label: string;
  count?: number;
}

/** Clean underline tabs — hairline bottom border with a 2px primary active rule. */
function PluginTabList<T extends string>({
  tabs,
  ariaLabel,
}: {
  tabs: readonly TabDef<T>[];
  ariaLabel: string;
}) {
  if (tabs.length === 0) return null;
  return (
    <Tabs.List
      aria-label={ariaLabel}
      className="flex items-center gap-6 overflow-x-auto border-b border-border/60"
      data-testid="plugin-tabs"
    >
      {tabs.map((tab) => (
        <Tabs.Tab
          key={tab.id}
          value={tab.id}
          data-tab={tab.id}
          className={cn(
            "-mb-px inline-flex shrink-0 items-center gap-1.5 border-b-2 border-transparent pb-2.5 text-sm font-medium text-muted-foreground transition-colors whitespace-nowrap hover:text-foreground",
            "aria-selected:border-primary aria-selected:text-foreground",
          )}
        >
          <span>{tab.label}</span>
          {tab.count !== undefined && (
            <span className="text-xs font-normal text-muted-foreground tabular-nums">
              {tab.count}
            </span>
          )}
        </Tabs.Tab>
      ))}
    </Tabs.List>
  );
}

/**
 * Prominent editorial left-rule notice sitting above the tabs whenever a
 * catalog update is waiting. Never renders for `required` plugins.
 */
function UpdateNoticeBand({
  plugin,
  workspaceName,
  wsId,
  canManage,
  onUpdated,
}: {
  plugin: Plugin;
  workspaceName: string;
  wsId: string;
  canManage: boolean;
  onUpdated: () => void;
}) {
  const notify = useNotice();
  const { refresh: refreshSidebarUpdates } = usePluginUpdates();
  const [busy, setBusy] = useState(false);

  if (!plugin.updateAvailable || plugin.required || !plugin.address) return null;
  const address = plugin.address;
  const canApply = isActionableUpdate(plugin, canManage);

  const apply = async () => {
    setBusy(true);
    try {
      const res = await updatePlugin(address, plugin.owner.kind, wsId);
      notify({
        level: "success",
        title: `${plugin.displayName} is updated`,
        description: reconnectedSignInNote(res.reconnectedConnectors),
      });
      onUpdated();
      refreshSidebarUpdates();
    } catch (err) {
      notify({
        level: "error",
        title: `Couldn't update ${plugin.displayName}`,
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      aria-label="Update available"
      data-testid="plugin-update-banner"
      className="border-l-2 border-primary pl-4 py-0.5 space-y-2.5"
    >
      <div className="space-y-1">
        <h2 className="text-sm font-semibold text-foreground">Update available</h2>
        <p
          className="max-w-[60ch] text-xs leading-relaxed text-muted-foreground"
          data-testid="plugin-catalog"
        >
          {plugin.owner.kind === "workspace"
            ? `Its catalog has an update for everyone in ${workspaceName}. It runs as installed until updated; if connection settings change, you may need to sign in again.`
            : `Its catalog has an update for your ${plugin.displayName} plugin. It runs as installed until updated; if connection settings change, you may need to sign in again.`}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        {canApply ? (
          <Button
            type="button"
            size="sm"
            disabled={busy}
            data-testid="plugin-update"
            onClick={() => void apply()}
          >
            {busy ? "Updating…" : "Update"}
          </Button>
        ) : (
          <span className="text-xs text-muted-foreground">
            Ask a workspace admin to apply this update.
          </span>
        )}
      </div>
    </section>
  );
}

/** Clean two-column hairline grid of sidebar destinations placed by a plugin. */
function PluginAppsTab({
  apps,
  pluginName,
  workspaceName,
  slug,
}: {
  apps: readonly PluginApp[];
  pluginName: string;
  workspaceName: string;
  slug: string;
}) {
  return (
    <section className="space-y-3" data-testid="plugin-apps">
      <p className="text-xs text-muted-foreground">
        Sidebar destinations placed by {pluginName} in {workspaceName}.
      </p>
      <div className="grid grid-cols-1 border-t border-border/60 @min-[34rem]/main:grid-cols-2 @min-[34rem]/main:gap-x-7">
        {apps.map((app) => (
          <div
            key={app.resourceUri}
            className="flex items-center justify-between gap-3 border-b border-border/60 py-2.5 text-sm"
          >
            {app.route ? (
              <Link
                to={`/w/${slug}/app/${app.route}`}
                className="group flex min-w-0 flex-1 items-center justify-between gap-3"
              >
                <span className="min-w-0 truncate text-foreground transition-colors group-hover:text-primary">
                  {app.label}
                </span>
                <span
                  aria-hidden="true"
                  className="shrink-0 text-xs text-muted-foreground group-hover:text-foreground"
                >
                  Open
                </span>
              </Link>
            ) : (
              <>
                <span className="min-w-0 truncate text-foreground">{app.label}</span>
                <span className="shrink-0 text-xs text-muted-foreground">In chat</span>
              </>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

/**
 * An unbound skill's row: when it loads, as the Skills list says it (a tool
 * pattern is named by the plugin it reaches among `plugins`), and beneath its
 * body the name it is listed under and its tool patterns.
 */
function ownSkillRow(
  skill: PluginSkill,
  plugins: readonly Plugin[],
): Parameters<typeof SkillReadRow>[0]["row"] {
  const details: string[] = [];
  if (skill.loadsAs) details.push(`listed as ${skill.loadsAs}`);
  if (skill.toolAffinity?.length) details.push(`tools ${skill.toolAffinity.join(", ")}`);
  return {
    name: skill.name,
    description: skill.description,
    // The listing leaves `loading` out for a plugin that is off here.
    loads: skill.loading
      ? (skillLoadsText(skill, plugins, { includeDefault: true }) ?? "")
      : "Off here",
    details,
  };
}

/**
 * The plugin's skills bound to none of its servers, read-only. Each loads as
 * its owner's own skills do, so its row says when in the words the Skills list
 * uses, from what the listing reports of it, and opens to its body. A server's
 * skills are on that server's Skills tab.
 */
function PluginOwnSkills({
  plugin,
  plugins,
  wsId,
}: {
  plugin: Plugin;
  plugins: readonly Plugin[];
  wsId: string;
}) {
  const skills = useMemo(() => unboundSkills(plugin), [plugin]);
  const { openKey, body, toggle } = useSkillBodies(
    skills,
    (skill) => skill.name,
    // Only a row with an id opens, so the read always has one.
    (skill) => readSkillBody(wsId, skill.id ?? ""),
  );
  if (skills.length === 0) return null;
  return (
    <section className="space-y-3" data-testid="plugin-own-skills">
      <PanelHeading
        title="Skills"
        hint={
          plugin.owner.kind === "person"
            ? `These load only in workspaces where ${plugin.displayName} is on. They are read-only: an update replaces them.`
            : "These load like the workspace's own skills. They are read-only: an update replaces them."
        }
      />
      <ul className="border-t border-border/60 divide-y divide-border/60">
        {skills.map((skill) =>
          skill.id ? (
            <SkillReadRow
              key={skill.name}
              testId="plugin-own-skill"
              row={ownSkillRow(skill, plugins)}
              expanded={openKey === skill.name}
              body={openKey === skill.name ? body : undefined}
              onToggle={() => toggle(skill.name)}
            />
          ) : (
            // Its file is not in its owner's pool, so there is nothing to read
            // and nothing loads: the record's name is all the listing gives.
            <li
              key={skill.name}
              className="py-2.5 text-sm text-foreground"
              data-testid="plugin-own-skill"
              data-skill-name={skill.name}
            >
              {skillDisplayName(skill.name)}
            </li>
          ),
        )}
      </ul>
    </section>
  );
}

/**
 * A plugin with no server: skills installed from a catalog on their own. There
 * is no connection to sign in or configure, so the page is its name, its
 * skills, its update, and Remove (by its address) for whoever may change its
 * owner: the person, or a workspace admin. A required one is not removed. A
 * person's own is turned on here and off again at once, with no confirm: it
 * brings no account the agent would act as.
 */
function SkillsPlugin({
  plugin,
  plugins,
  slug,
  wsId,
  onChanged,
}: {
  plugin: Plugin;
  plugins: readonly Plugin[];
  slug: string;
  wsId: string;
  onChanged: () => Promise<void>;
}) {
  const navigate = useNavigate();
  const { workspaces } = useWorkspaceContext();
  const { refresh: refreshSidebarUpdates } = usePluginUpdates();
  const canWriteWorkspace = useCanWriteActiveWorkspace();
  const notify = useNotice();
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  // The state a change in flight is moving to, shown until it lands or fails.
  const [pending, setPending] = useState<boolean | null>(null);
  const mine = plugin.owner.kind === "person";
  const canManage = mine || canWriteWorkspace;
  const workspaceName = workspaces.find((w) => w.id === wsId)?.name ?? "this workspace";
  const name = plugin.displayName;
  const address = plugin.address;
  const removable = canManage && !!address && !plugin.required;

  const turn = async (on: boolean) => {
    if (!address) return;
    setPending(on);
    try {
      await setPluginOn(address, wsId, on);
      notify({ level: "success", title: `${name} is ${on ? "on" : "off"} in ${workspaceName}` });
    } catch (err) {
      notify({
        level: "error",
        title: `Couldn't turn ${name} ${on ? "on" : "off"} in ${workspaceName}`,
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      await onChanged();
      setPending(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className={removable ? TITLE_ROW : "flex items-start gap-4"}>
        <ConnectorIcon
          name={name}
          iconUrl={plugin.iconUrl}
          className="mt-0.5 h-11 w-11 rounded-sm text-base"
        />
        <div className={removable ? TITLE_TEXT : "min-w-0 flex-1"}>
          <h1 className="text-2xl font-semibold tracking-tight leading-tight">{name}</h1>
          <p className="mt-1 text-xs text-muted-foreground" data-testid="plugin-owner">
            {mine
              ? "Skills for you, where you turn them on"
              : `Skills for everyone in ${workspaceName}`}
          </p>
          {plugin.description && (
            <p className="mt-2 max-w-[58ch] text-sm text-muted-foreground leading-relaxed">
              {plugin.description}
            </p>
          )}
        </div>
        {removable && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={TITLE_ACTION}
            data-testid="plugin-remove"
            onClick={() => setConfirmingRemove(true)}
          >
            Remove…
          </Button>
        )}
      </div>

      <UpdateNoticeBand
        plugin={plugin}
        workspaceName={workspaceName}
        wsId={wsId}
        canManage={canManage}
        onUpdated={() => void onChanged()}
      />

      {mine && address && (
        <HereSection
          name={name}
          workspaceName={workspaceName}
          on={pending ?? plugin.granted}
          changing={pending !== null}
          connected
          ready
          onUse={() => void turn(true)}
          onStop={() => void turn(false)}
        />
      )}

      <PluginOwnSkills plugin={plugin} plugins={plugins} wsId={wsId} />

      <PluginColophon plugin={plugin} />

      {address && (
        <ConfirmDialog
          open={confirmingRemove}
          onOpenChange={setConfirmingRemove}
          title={`Remove ${name}?`}
          description={
            mine
              ? "Removes its skills from your account, in every workspace."
              : `Removes its skills for everyone in ${workspaceName}.`
          }
          confirmLabel="Remove"
          pendingLabel="Removing…"
          destructive
          onConfirm={async () => {
            await uninstallPlugin(address, plugin.owner.kind, wsId);
            // No connector goes with it, so no lifecycle event refreshes the
            // sidebar's update count.
            refreshSidebarUpdates();
            navigate(`/w/${slug}/plugins`);
          }}
        />
      )}
    </div>
  );
}

/** Quiet bottom provenance line for address and required / retired catalog flags. */
function PluginColophon({ plugin }: { plugin: Plugin }) {
  const statusLine = plugin.required || plugin.noLongerOffered ? catalogLine(plugin) : null;
  if (!plugin.address && !statusLine) return null;
  return (
    <footer className="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-t border-border/60 pt-4 text-xs text-muted-foreground">
      {plugin.address && <span className="font-mono text-2xs">{plugin.address}</span>}
      {statusLine && <span data-testid="plugin-catalog">{statusLine}</span>}
    </footer>
  );
}

/**
 * Stop a removal that would take a connection its confirmation does not say
 * goes. Removing the other plugin that used it emits no event, so a page open
 * in another tab can still say that it stays. `onStale` reads the new listing.
 */
async function checkLeaving(
  plugin: Plugin,
  shown: readonly string[],
  wsId: string,
  onStale: () => void,
): Promise<void> {
  const { plugins } = await listPlugins(wsId);
  const now = plugins.find((p) => p.id === plugin.id);
  if (!now || leavingConnections(now, plugins).every((name) => shown.includes(name))) return;
  onStale();
  throw new Error("What this removes has changed. Read it again, then confirm.");
}

// ── A workspace's plugin ────────────────────────────────────────────

type WorkspaceTab = "settings" | "apps" | "skills" | "permissions";

function WorkspacePlugin({
  plugin,
  plugins,
  slug,
  wsId,
  onChanged,
  onRemoved,
}: {
  plugin: Plugin;
  plugins: readonly Plugin[];
  slug: string;
  wsId: string;
  onChanged: () => void;
  onRemoved: (notice?: OrphanNotice) => void;
}) {
  // Edit gates ride on workspace-admin *membership*, matching the server's
  // `canWriteWorkspaceScoped`.
  const canManage = useCanWriteActiveWorkspace();
  const { workspaces } = useWorkspaceContext();
  const workspaceName = workspaces.find((w) => w.id === wsId)?.name ?? "this workspace";
  const leaving = leavingConnections(plugin, plugins);
  const removal: PluginRemoval | undefined = plugin.address
    ? {
        address: plugin.address,
        displayName: plugin.displayName,
        wsId,
        leaving,
        kept: keptConnections(plugin, plugins),
        check: () => checkLeaving(plugin, leaving, wsId, onChanged),
      }
    : undefined;
  // An update reconfigures the connection, so each connector reads itself again.
  const [generation, setGeneration] = useState(0);

  const handleUpdated = () => {
    setGeneration((g) => g + 1);
    onChanged();
  };

  return (
    <div className="space-y-12">
      {plugin.servers.map((server, i) => (
        <WorkspaceConnector
          key={`${server.serverName}:${generation}`}
          plugin={plugin}
          serverName={server.serverName}
          isPrimary={i === 0}
          canManage={canManage}
          wsId={wsId}
          slug={slug}
          workspaceName={workspaceName}
          hasSkills={plugin.skills.some((s) => s.serverName === server.serverName)}
          removable={plugin.required !== true}
          removal={removal}
          onUpdated={handleUpdated}
          onRemoved={onRemoved}
        />
      ))}
      <PluginOwnSkills plugin={plugin} plugins={plugins} wsId={wsId} />
      <PluginColophon plugin={plugin} />
    </div>
  );
}

function hasOAuthClientConfig(installed: InstalledConnector): boolean {
  const cat = installed.catalog;
  return Boolean(cat?.auth === "static" && installed.workspaceOAuthClient && cat.oauthClientSetup);
}

function hasWorkspaceSecretConfig(installed: InstalledConnector): boolean {
  const cat = installed.catalog;
  return cat?.auth === "provider" && secretHeaderFieldsFrom(cat.secretHeaders).length > 0;
}

function buildWorkspaceTabs(opts: {
  hasSettingsTab: boolean;
  appCount: number;
  skillCount: number;
  toolCount: number;
}): TabDef<WorkspaceTab>[] {
  return [
    ...(opts.hasSettingsTab ? [{ id: "settings" as const, label: "Settings" }] : []),
    ...(opts.appCount > 0 ? [{ id: "apps" as const, label: "Apps", count: opts.appCount }] : []),
    ...(opts.skillCount > 0
      ? [{ id: "skills" as const, label: "Skills", count: opts.skillCount }]
      : []),
    {
      id: "permissions" as const,
      label: "Permissions",
      ...(opts.toolCount > 0 ? { count: opts.toolCount } : {}),
    },
  ];
}

function WorkspaceTabPanels({
  hasSettingsTab,
  installed,
  canManage,
  onRefresh,
  apps,
  pluginName,
  workspaceName,
  wsId,
  slug,
  hasSkills,
  keepPermissionsMounted,
}: {
  hasSettingsTab: boolean;
  installed: InstalledConnector;
  canManage: boolean;
  onRefresh: () => void;
  apps: readonly PluginApp[];
  pluginName: string;
  workspaceName: string;
  wsId: string;
  slug: string;
  hasSkills: boolean;
  keepPermissionsMounted: boolean;
}) {
  return (
    <>
      {hasSettingsTab && (
        // Keep the settings panel mounted while another tab is active so a
        // settings app iframe never loses unsaved input or re-handshakes on return.
        <Tabs.Panel value="settings" keepMounted className="focus-visible:outline-none">
          <div className="space-y-6 divide-y divide-border/60 [&>*]:pt-6 [&>*:first-child]:pt-0">
            <OAuthClientSection installed={installed} canManage={canManage} onChanged={onRefresh} />
            <WorkspaceSecretsSection installed={installed} canManage={canManage} />
            <ConnectorSettingsSection
              serverName={installed.serverName}
              canManage={canManage}
              allowedTools={installed.allowedTools}
              hideVisualHeading
            />
          </div>
        </Tabs.Panel>
      )}
      {apps.length > 0 && (
        <Tabs.Panel value="apps" className="focus-visible:outline-none">
          <PluginAppsTab
            apps={apps}
            pluginName={pluginName}
            workspaceName={workspaceName}
            slug={slug}
          />
        </Tabs.Panel>
      )}
      {hasSkills && (
        <Tabs.Panel value="skills" className="focus-visible:outline-none">
          <ConnectorSkillsSection workspaceId={wsId} servers={[installed.serverName]} hideHeading />
        </Tabs.Panel>
      )}
      {/* Keep mounted once activated so an in-flight permission write or error
          survives switching away and back, without fetching tools before the
          tab is first opened. */}
      <Tabs.Panel
        value="permissions"
        keepMounted={keepPermissionsMounted}
        className="focus-visible:outline-none"
      >
        {installed.status === "ready" || installed.toolCount > 0 ? (
          <ToolPermissionsTable
            serverName={installed.serverName}
            scope="workspace"
            canManage={canManage}
          />
        ) : (
          <p className="text-sm text-muted-foreground">
            Tools appear here once {installed.displayName} is connected.
          </p>
        )}
      </Tabs.Panel>
    </>
  );
}

function WorkspaceConnectorView({
  plugin,
  installed,
  isPrimary,
  canManage,
  wsId,
  slug,
  workspaceName,
  hasSkills,
  hasSettingsPlacement,
  removable,
  removal,
  error,
  onRefresh,
  onUpdated,
  onRemoved,
}: {
  plugin: Plugin;
  installed: InstalledConnector;
  isPrimary: boolean;
  canManage: boolean;
  wsId: string;
  slug: string;
  workspaceName: string;
  hasSkills: boolean;
  hasSettingsPlacement: boolean;
  removable: boolean;
  removal: PluginRemoval | undefined;
  error: string | null;
  onRefresh: () => void;
  onUpdated: () => void;
  onRemoved: (notice?: OrphanNotice) => void;
}) {
  const [confirmingUninstall, setConfirmingUninstall] = useState(false);
  const [chosenTab, setChosenTab] = useState<WorkspaceTab | null>(null);
  const [permissionsOpened, setPermissionsOpened] = useState(false);

  const apps = isPrimary
    ? plugin.apps
    : plugin.apps.filter((a) => a.serverName === installed.serverName);
  const skillCount = hasSkills
    ? plugin.skills.filter((s) => s.serverName === installed.serverName).length
    : 0;
  const hasSettingsTab =
    hasSettingsPlacement || hasOAuthClientConfig(installed) || hasWorkspaceSecretConfig(installed);
  const tabs = buildWorkspaceTabs({
    hasSettingsTab,
    appCount: apps.length,
    skillCount,
    toolCount: installed.toolCount,
  });
  const activeTab: WorkspaceTab =
    chosenTab && tabs.some((t) => t.id === chosenTab) ? chosenTab : (tabs[0]?.id ?? "permissions");
  const keepPermissionsMounted = permissionsOpened || activeTab === "permissions";
  const firstRoutableApp = isPrimary ? apps.find((a) => a.route) : undefined;

  useEffect(() => {
    if (activeTab === "permissions") setPermissionsOpened(true);
  }, [activeTab]);

  return (
    <div className="space-y-6">
      <ConnectorHeader
        installed={installed}
        canManage={canManage}
        onChanged={onRefresh}
        onUninstall={() => setConfirmingUninstall(true)}
        removable={removable}
        meta={
          isPrimary ? (
            <p className="mt-1 text-xs text-muted-foreground" data-testid="plugin-owner">
              {ownerLine(plugin)}
            </p>
          ) : undefined
        }
        actions={
          firstRoutableApp?.route ? (
            <Link
              to={`/w/${slug}/app/${firstRoutableApp.route}`}
              className="inline-flex h-8 items-center rounded-sm border border-border px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-foreground/5"
            >
              Open app
            </Link>
          ) : undefined
        }
      />

      {isPrimary && (
        <UpdateNoticeBand
          plugin={plugin}
          workspaceName={workspaceName}
          wsId={wsId}
          canManage={canManage}
          onUpdated={onUpdated}
        />
      )}

      {error && <p className="text-xs text-destructive">{error}</p>}

      <Tabs.Root
        value={activeTab}
        onValueChange={(value) => setChosenTab(value as WorkspaceTab)}
        className="space-y-5"
      >
        <PluginTabList tabs={tabs} ariaLabel={`${installed.displayName} sections`} />
        <WorkspaceTabPanels
          hasSettingsTab={hasSettingsTab}
          installed={installed}
          canManage={canManage}
          onRefresh={onRefresh}
          apps={apps}
          pluginName={plugin.displayName}
          workspaceName={workspaceName}
          wsId={wsId}
          slug={slug}
          hasSkills={hasSkills}
          keepPermissionsMounted={keepPermissionsMounted}
        />
      </Tabs.Root>

      {canManage && (
        <UninstallConnectorDialog
          installed={installed}
          plugin={removal}
          open={confirmingUninstall}
          onOpenChange={setConfirmingUninstall}
          onUninstalled={(notice) => {
            setConfirmingUninstall(false);
            onRemoved(notice);
          }}
        />
      )}
    </div>
  );
}

function WorkspaceConnector({
  plugin,
  serverName,
  isPrimary,
  canManage,
  wsId,
  slug,
  workspaceName,
  hasSkills,
  removable,
  removal,
  onUpdated,
  onRemoved,
}: {
  plugin: Plugin;
  serverName: string;
  isPrimary: boolean;
  canManage: boolean;
  wsId: string;
  slug: string;
  workspaceName: string;
  hasSkills: boolean;
  removable: boolean;
  removal: PluginRemoval | undefined;
  onUpdated: () => void;
  onRemoved: (notice?: OrphanNotice) => void;
}) {
  const shell = useShellContext();
  const [installed, setInstalled] = useState<InstalledConnector | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // `installed.allowedTools` is decided for the viewer's role, so a role change
  // re-reads the entry.
  const viewerRole = useWorkspaceContext().activeWorkspace?.userRole;
  // A sign-in or lifecycle event refreshes the plugin listing without remounting
  // this connector, so a status transition re-reads the installed entry in place.
  const listingStatus = plugin.servers.find((s) => s.serverName === serverName)?.status;
  const reqRef = useRef(0);

  const refresh = useCallback(
    async (signal?: { cancelled: boolean }) => {
      const seq = ++reqRef.current;
      setError(null);
      try {
        const res = await getInstalledConnector(serverName);
        if (signal?.cancelled || seq !== reqRef.current) return;
        setInstalled(res.installed);
        setLoading(false);
      } catch (err) {
        if (signal?.cancelled || seq !== reqRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      }
    },
    [serverName],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: `viewerRole` and `listingStatus` are triggers, not inputs — the server reads both itself
  useEffect(() => {
    const signal = { cancelled: false };
    void refresh(signal);
    return () => {
      signal.cancelled = true;
    };
  }, [refresh, viewerRole, listingStatus]);

  const hasSettingsPlacement = useMemo(() => {
    if (!shell || shell.shellWorkspaceId !== wsId) return false;
    return shell
      .forSlot("settings")
      .some((p) => p.slot === "settings" && p.serverName === serverName);
  }, [shell, wsId, serverName]);

  if (loading) return <div className="text-sm text-muted-foreground">Loading…</div>;
  if (!installed) {
    return error ? (
      <InlineError message={error} />
    ) : (
      <p className="text-sm">Connector &ldquo;{serverName}&rdquo; is not installed.</p>
    );
  }

  return (
    <WorkspaceConnectorView
      plugin={plugin}
      installed={installed}
      isPrimary={isPrimary}
      canManage={canManage}
      wsId={wsId}
      slug={slug}
      workspaceName={workspaceName}
      hasSkills={hasSkills}
      hasSettingsPlacement={hasSettingsPlacement}
      removable={removable}
      removal={removal}
      error={error}
      onRefresh={() => void refresh()}
      onUpdated={onUpdated}
      onRemoved={onRemoved}
    />
  );
}

// ── A person's plugin ───────────────────────────────────────────────

type PersonalTab = "workspaces" | "apps" | "permissions";

/** What removing a person's plugin does, and which connections it leaves. */
function personalRemoveText(plugin: Plugin, plugins: readonly Plugin[], grants: number): string {
  const kept = keptConnections(plugin, plugins);
  if (!kept) return removeConsequence(grants);
  return kept.all && plugin.address
    ? `Removes ${plugin.address} from your account. ${kept.note}`
    : `${removeConsequence(grants)} ${kept.note}`;
}

/**
 * Remove a person's plugin by its address, which takes everything its record
 * lists. A connector no plugin installed has no address and goes by its name.
 */
async function removePersonalPlugin(
  plugin: Plugin,
  plugins: readonly Plugin[],
  wsId: string,
  onStale: () => void,
): Promise<void> {
  if (plugin.address) {
    await checkLeaving(plugin, leavingConnections(plugin, plugins), wsId, onStale);
    await uninstallPlugin(plugin.address, "person", wsId);
    return;
  }
  for (const { serverName } of plugin.servers) await removePersonalConnector(serverName);
}

function PersonalPlugin({
  plugin,
  plugins,
  slug,
  wsId,
  onChanged,
}: {
  plugin: Plugin;
  plugins: readonly Plugin[];
  slug: string;
  wsId: string;
  onChanged: () => void;
}) {
  const navigate = useNavigate();
  const { workspaces } = useWorkspaceContext();
  const { refresh: refreshSidebarUpdates } = usePluginUpdates();
  const [connectors, setConnectors] = useState<PersonalConnector[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const notify = useNotice();
  // `connect:<serverName>` while a sign-in starts.
  const [busy, setBusy] = useState<string | null>(null);
  // The state each workspace whose grant is changing is moving to, shown until
  // the change lands or fails.
  const [pending, setPending] = useState<Record<string, boolean>>({});
  // The workspace a Use or a Stop using is being confirmed for.
  const [using, setUsing] = useState<WorkspaceRef | null>(null);
  const [stopping, setStopping] = useState<WorkspaceRef | null>(null);
  const [confirmingSignOut, setConfirmingSignOut] = useState(false);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [chosenTab, setChosenTab] = useState<PersonalTab | null>(null);
  const [permissionsOpened, setPermissionsOpened] = useState(false);

  const loadConnectors = useCallback(async () => {
    try {
      setConnectors((await listPersonalConnectors()).connectors);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void loadConnectors();
  }, [loadConnectors]);
  // The Workspaces list reads each grant from the connector records.
  useEvents({ onConnectorGrantChanged: () => void loadConnectors() });

  const serverNames = plugin.servers.map((s) => s.serverName);
  const mine = (connectors ?? []).filter((c) => serverNames.includes(c.serverName));
  // A plugin is used in a workspace where its servers are granted; Use here and
  // Stop grant and revoke every one of them.
  const grantedIds = [...new Set(mine.flatMap((c) => c.grantedWorkspaces))];
  const workspaceName = workspaces.find((w) => w.id === wsId)?.name ?? "this workspace";
  const here: WorkspaceRef = { id: wsId, name: workspaceName };
  // Every workspace the person belongs to, this one first, then any it is
  // granted to that the list does not hold, so each grant can still be revoked.
  const rows: WorkspaceRef[] = [
    here,
    ...workspaces.filter((w) => w.id !== wsId).map((w) => ({ id: w.id, name: w.name })),
    ...grantedIds
      .filter((id) => id !== wsId && !workspaces.some((w) => w.id === id))
      .map((id) => ({ id, name: id })),
  ];
  // On where every connection is granted, as the listing decides it for this one.
  const isOn = (id: string) =>
    pending[id] ??
    (id === wsId
      ? plugin.granted
      : mine.length > 0 && mine.every((c) => c.grantedWorkspaces.includes(id)));
  // Some connections granted and not all: the agent can use those, and the
  // plugin's own skills do not load. It can be turned fully on, or off.
  const isPartlyOn = (id: string) => !(id in pending) && !isOn(id) && grantedIds.includes(id);
  const name = plugin.displayName;
  const connected = pluginConnected(plugin);
  // Sign out has something to end while any of its servers holds an account.
  const signedIn = plugin.servers.some((s) => s.status === "ready");

  const setGrant = async (targetWsId: string, grant: boolean) => {
    for (const server of serverNames) {
      await (grant ? grantConnector : revokeConnector)(server, targetWsId);
    }
    await loadConnectors();
    onChanged();
  };

  // Shows the new state at once and says when it lands; a failure puts the
  // row back as it was and says why.
  const change = async (ws: WorkspaceRef, on: boolean) => {
    setError(null);
    setPending((p) => ({ ...p, [ws.id]: on }));
    try {
      await setGrant(ws.id, on);
      notify({
        level: "success",
        title: `${name} is ${on ? "on" : "off"} in ${ws.name}`,
        description:
          on && !connected ? `Sign in to ${name} so your agent can use it there.` : undefined,
      });
    } catch (err) {
      notify({
        level: "error",
        title: `Couldn't turn ${name} ${on ? "on" : "off"} in ${ws.name}`,
        description: err instanceof Error ? err.message : String(err),
      });
      await loadConnectors();
      onChanged();
    } finally {
      setPending(({ [ws.id]: _, ...rest }) => rest);
    }
  };

  // The connector record says which route Connect takes (Composio keys on its
  // connector id, DCR on the server name), so Connect waits for it.
  const connectorFor = (server: PluginServer) =>
    mine.find((c) => c.serverName === server.serverName);

  const connect = async (connector: PersonalConnector) => {
    setError(null);
    setBusy(`connect:${connector.serverName}`);
    try {
      const url = await personalConnectUrl(
        {
          auth: connector.auth,
          serverName: connector.serverName,
          connectorId: connector.connectorId,
        },
        wsId,
      );
      // The redirect leaves the page, so the button stays busy until it does.
      if (url) {
        window.location.assign(url);
        return;
      }
      // Connected without an interactive flow: read the new state in place.
      onChanged();
      setBusy(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(null);
    }
  };

  const tabs: TabDef<PersonalTab>[] = [
    { id: "workspaces", label: "Workspaces", count: rows.length },
    ...(plugin.apps.length > 0
      ? [{ id: "apps" as const, label: "Apps", count: plugin.apps.length }]
      : []),
    { id: "permissions", label: "Permissions" },
  ];
  const activeTab: PersonalTab =
    chosenTab && tabs.some((t) => t.id === chosenTab) ? chosenTab : "workspaces";
  const keepPermissionsMounted = permissionsOpened || activeTab === "permissions";

  useEffect(() => {
    if (activeTab === "permissions") setPermissionsOpened(true);
  }, [activeTab]);

  return (
    <div className="space-y-6">
      <section className="space-y-5">
        <div className="flex items-start gap-4">
          <ConnectorIcon
            name={name}
            iconUrl={plugin.iconUrl}
            className="mt-0.5 h-11 w-11 rounded-sm text-base"
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-3">
              <h1 className="text-2xl font-semibold tracking-tight leading-tight">{name}</h1>
              <PersonalStatus plugin={plugin} />
            </div>
            <p className="mt-1 text-xs text-muted-foreground" data-testid="plugin-owner">
              {ownerLine(plugin)}
            </p>
            {plugin.description && (
              <p className="mt-2 max-w-[58ch] text-sm text-muted-foreground leading-relaxed">
                {plugin.description}
              </p>
            )}
          </div>
          <PersonalMenu
            name={name}
            signedIn={signedIn}
            onSignOut={() => setConfirmingSignOut(true)}
            onRemove={() => setConfirmingRemove(true)}
          />
        </div>

        {plugin.servers
          .filter((s) => s.status !== "ready")
          .map((server) => {
            const connector = connectorFor(server);
            return (
              <div
                key={server.serverName}
                className={cn(
                  SECTION_ROW,
                  "rounded-sm border border-border/60 bg-muted/20 px-4 py-3",
                )}
              >
                <div className="min-w-0">
                  <div className="text-sm font-medium">{statusLabel(server.status)}</div>
                  {server.statusReason && (
                    <div className="mt-0.5 text-xs text-muted-foreground">
                      {server.statusReason}
                    </div>
                  )}
                </div>
                <Button
                  type="button"
                  size="sm"
                  className={cn("shrink-0", SECTION_ACTION)}
                  disabled={!connector || busy === `connect:${server.serverName}`}
                  onClick={() => connector && void connect(connector)}
                >
                  {busy === `connect:${server.serverName}` ? "Connecting…" : "Connect"}
                </Button>
              </div>
            );
          })}
      </section>

      <UpdateNoticeBand
        plugin={plugin}
        workspaceName={workspaceName}
        wsId={wsId}
        canManage
        onUpdated={() => {
          void loadConnectors();
          onChanged();
        }}
      />

      {error && <InlineError message={error} />}

      <Tabs.Root
        value={activeTab}
        onValueChange={(value) => setChosenTab(value as PersonalTab)}
        className="space-y-5"
      >
        <PluginTabList tabs={tabs} ariaLabel={`${name} sections`} />

        <Tabs.Panel value="workspaces" className="focus-visible:outline-none">
          <div className="space-y-6">
            <HereSection
              name={name}
              workspaceName={workspaceName}
              on={isOn(wsId)}
              partly={isPartlyOn(wsId)}
              changing={wsId in pending}
              connected={connected}
              // Signing in follows the connector's record, so Use here waits for it.
              ready={connected || connectors !== null}
              onUse={() => {
                setError(null);
                setUsing(here);
              }}
              onStop={() => setStopping(here)}
            />

            <section className="space-y-3" data-testid="plugin-workspaces">
              <PanelHeading
                title="Workspaces"
                hint={`Your agent can use ${name} only in workspaces where you turn it on.`}
              />
              {connectors === null ? (
                <p className="text-xs text-muted-foreground">Loading…</p>
              ) : (
                <ul className="border-t border-border/60">
                  {rows.map((ws) => (
                    <WorkspaceRow
                      key={ws.id}
                      pluginName={name}
                      workspace={ws}
                      current={ws.id === wsId}
                      on={isOn(ws.id)}
                      partly={isPartlyOn(ws.id)}
                      changing={ws.id in pending}
                      connected={connected}
                      onUse={() => {
                        setError(null);
                        setUsing(ws);
                      }}
                      onStop={() => setStopping(ws)}
                    />
                  ))}
                </ul>
              )}
            </section>
          </div>
        </Tabs.Panel>

        {plugin.apps.length > 0 && (
          <Tabs.Panel value="apps" className="focus-visible:outline-none">
            <PluginAppsTab
              apps={plugin.apps}
              pluginName={name}
              workspaceName={workspaceName}
              slug={slug}
            />
          </Tabs.Panel>
        )}

        {/* Keep mounted once activated so an in-flight permission write or error
            survives switching away and back, without fetching tools before the
            tab is first opened. */}
        <Tabs.Panel
          value="permissions"
          keepMounted={keepPermissionsMounted}
          className="focus-visible:outline-none"
        >
          <div className="space-y-6">
            {plugin.servers.map((server) =>
              server.status === "ready" ? (
                <ToolPermissionsTable
                  key={server.serverName}
                  serverName={server.serverName}
                  scope="identity"
                  canManage
                />
              ) : (
                <p key={server.serverName} className="text-sm text-muted-foreground">
                  Connect {name} to see its tools.
                </p>
              ),
            )}
          </div>
        </Tabs.Panel>
      </Tabs.Root>

      <PluginOwnSkills plugin={plugin} plugins={plugins} wsId={wsId} />

      <PluginColophon plugin={plugin} />

      <UsePluginHereDialog
        plugin={using ? plugin : null}
        workspaceName={using?.name ?? ""}
        here={using?.id === wsId}
        onClose={() => setUsing(null)}
        onConfirm={async () => {
          if (!using) return;
          // On here with no account behind it: turn it on, then sign in. The
          // redirect leaves the page, so the dialog stays as it is until it
          // does, and a failure stays in it.
          if (using.id === wsId && !connected) {
            await setGrant(wsId, true);
            if ((await startPluginSignIn(plugin, mine, { workspaceId: wsId })) === "redirected") {
              return;
            }
            setUsing(null);
            return;
          }
          setUsing(null);
          void change(using, true);
        }}
      />
      <StopUsingDialog
        open={stopping !== null}
        onOpenChange={(open) => !open && setStopping(null)}
        pluginName={name}
        workspaceName={stopping?.name ?? ""}
        here={stopping?.id === wsId}
        onConfirm={() => {
          if (!stopping) return;
          setStopping(null);
          void change(stopping, false);
        }}
      />
      <ConfirmDialog
        open={confirmingSignOut}
        onOpenChange={setConfirmingSignOut}
        title={`Sign out of ${name}?`}
        description={signOutConsequence(name)}
        confirmLabel="Sign out"
        pendingLabel="Signing out…"
        onConfirm={async () => {
          for (const server of serverNames) await signOutPersonalConnector(server);
          setConfirmingSignOut(false);
          // It stays, now asking to be signed in: read the new state in place.
          await loadConnectors();
          onChanged();
        }}
      >
        <SwitchAccountHint name={name} />
      </ConfirmDialog>
      <ConfirmDialog
        open={confirmingRemove}
        onOpenChange={setConfirmingRemove}
        title={`Remove ${name}?`}
        description={personalRemoveText(plugin, plugins, grantedIds.length)}
        confirmLabel="Remove"
        pendingLabel="Removing…"
        destructive
        onConfirm={async () => {
          await removePersonalPlugin(plugin, plugins, wsId, onChanged);
          setConfirmingRemove(false);
          // Removing an ungranted personal plugin emits no workspace grant or
          // lifecycle event, so refresh the sidebar update count before leaving.
          refreshSidebarUpdates();
          // It is gone from the account, so there is nothing left to show here.
          navigate(`/w/${slug}/plugins`);
        }}
      />
    </div>
  );
}

/** The ⋯ menu for a person's plugin: Sign out (when signed in) and Remove. */
function PersonalMenu({
  name,
  signedIn,
  onSignOut,
  onRemove,
}: {
  name: string;
  signedIn: boolean;
  onSignOut: () => void;
  onRemove: () => void;
}) {
  const itemClass =
    "flex w-full cursor-default items-center px-3 py-1.5 text-sm outline-none data-[highlighted]:bg-foreground/10";
  return (
    <Menu.Root>
      <Menu.Trigger
        aria-label={`${name} options`}
        className="shrink-0 rounded-sm p-1.5 text-muted-foreground hover:bg-foreground/5 hover:text-foreground data-[popup-open]:bg-foreground/10"
      >
        <MoreVertical className="h-4 w-4" aria-hidden />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner align="end" sideOffset={4} className="z-50">
          <Menu.Popup className="min-w-44 rounded-sm border bg-popover py-1 text-popover-foreground shadow-md outline-none">
            {signedIn && (
              <>
                <Menu.Item className={itemClass} onClick={onSignOut}>
                  Sign out
                </Menu.Item>
                <Menu.Separator className="my-1 h-px bg-border/60" />
              </>
            )}
            <Menu.Item className={`${itemClass} text-destructive`} onClick={onRemove}>
              Remove…
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

/** Whether a person's plugin is on in the workspace the page is in, and the change that flips it. */
function HereSection({
  name,
  workspaceName,
  on,
  partly = false,
  changing,
  connected,
  ready,
  onUse,
  onStop,
}: {
  name: string;
  workspaceName: string;
  on: boolean;
  /** Off, with some of its connections on. */
  partly?: boolean;
  /** A change to this workspace's grant is in flight; `on` is where it is going. */
  changing: boolean;
  connected: boolean;
  /** Use here can start: the plugin is signed in, or its record is loaded. */
  ready: boolean;
  onUse: () => void;
  onStop: () => void;
}) {
  return (
    <section className={SECTION_ROW} data-testid="plugin-here">
      <PanelHeading
        title="In this workspace"
        hint={
          partly
            ? `Partly on: your agent can use only some of ${name}'s connections in ${workspaceName}.`
            : !on
              ? `Your agent can't use ${name} in ${workspaceName} until you turn it on.`
              : connected
                ? "On here. Only you can use it; other members can't."
                : `On here. Connect to sign in to ${name} so your agent can use it.`
        }
      />
      {on ? (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {connected && (
            <span className="px-2 text-xs text-muted-foreground" data-testid="plugin-in-use">
              In use here
            </span>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={SECTION_ACTION}
            disabled={changing}
            onClick={onStop}
          >
            {changing ? "Turning on…" : "Stop using here"}
          </Button>
        </div>
      ) : (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {partly && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={SECTION_ACTION}
              onClick={onStop}
            >
              Stop using here
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            className={cn("shrink-0", SECTION_ACTION)}
            disabled={!ready || changing}
            onClick={onUse}
          >
            {changing ? "Stopping…" : "Use here"}
          </Button>
        </div>
      )}
    </section>
  );
}

interface WorkspaceRef {
  id: string;
  name: string;
}

/**
 * One workspace on a person's plugin's page: whether the plugin is on there,
 * and the change that flips it, each confirmed first.
 */
function WorkspaceRow({
  pluginName,
  workspace,
  current,
  on,
  partly,
  changing,
  connected,
  onUse,
  onStop,
}: {
  pluginName: string;
  workspace: WorkspaceRef;
  /** The workspace the page is in. */
  current: boolean;
  on: boolean;
  /** Off, with some of its connections on. */
  partly: boolean;
  /** A change to this workspace's grant is in flight. */
  changing: boolean;
  connected: boolean;
  onUse: () => void;
  onStop: () => void;
}) {
  // While a change is in flight the row already shows where it is going, and
  // its disabled action says it is on the way.
  const state = on ? (connected ? "On" : "On · Not signed in") : partly ? "Partly on" : "Off";
  return (
    <li
      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border/60 py-2.5 last:border-b-0 last:pb-0"
      data-testid="plugin-workspace-row"
      data-on={on}
    >
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <Link
            to={`/w/${toSlug(workspace.id)}/plugins`}
            className="truncate text-sm underline-offset-4 hover:underline"
          >
            {workspace.name}
          </Link>
          {current && (
            <span className="text-xs text-muted-foreground" data-testid="plugin-workspace-current">
              This workspace
            </span>
          )}
        </div>
        <div className="mt-0.5 text-xs text-muted-foreground" data-testid="plugin-workspace-state">
          {state}
        </div>
      </div>
      <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5">
        {(on || partly) && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="shrink-0 @max-[40rem]/main:min-h-11"
            disabled={changing}
            onClick={onStop}
            aria-label={`Stop using ${pluginName} in ${workspace.name}`}
          >
            {changing ? "Turning on…" : "Stop using"}
          </Button>
        )}
        {!on && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-w-full shrink-0 @max-[40rem]/main:min-h-11"
            disabled={changing}
            onClick={onUse}
            aria-label={`Use ${pluginName} in ${workspace.name}`}
          >
            <span className="truncate">{changing ? "Stopping…" : `Use in ${workspace.name}`}</span>
          </Button>
        )}
      </div>
    </li>
  );
}

/** What is true of a person's plugin now, beside its name. */
function PersonalStatus({ plugin }: { plugin: Plugin }) {
  const ready = plugin.servers.every((s) => s.status === "ready");
  const account = pluginAccount(plugin);
  const notReady = plugin.servers.find((s) => s.status !== "ready");
  const label = ready
    ? account
      ? `Connected as ${account}`
      : "Connected"
    : statusLabel(notReady?.status ?? "not_connected");
  return (
    <span
      className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
      data-testid="plugin-status"
    >
      <span
        aria-hidden
        className={cn(
          "h-2 w-2 shrink-0 rounded-full",
          ready ? "bg-success" : "bg-muted-foreground/50",
        )}
      />
      {label}
    </span>
  );
}

// ── The settings page's old address ─────────────────────────────────

/**
 * `/w/:slug/settings/connectors/:serverName`, where a workspace connector was
 * configured before Plugins. It sends a bookmark on to the plugin that holds
 * that connector, found in the listing by its server, or to Plugins when no
 * workspace plugin does.
 */
export function ConnectorPageRedirect() {
  const { slug = "", serverName = "" } = useParams<{ slug: string; serverName: string }>();
  const [target, setTarget] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const fallback = `/w/${slug}/plugins`;
    listPlugins(toWsId(slug))
      .then(({ plugins }) => {
        if (cancelled) return;
        const plugin = workspacePluginForServer(plugins, serverName);
        setTarget(plugin ? pluginPath(slug, plugin) : fallback);
      })
      .catch(() => {
        if (!cancelled) setTarget(fallback);
      });
    return () => {
      cancelled = true;
    };
  }, [slug, serverName]);

  if (!target) return <p className="text-sm text-muted-foreground">Loading…</p>;
  return <Navigate to={target} replace />;
}
