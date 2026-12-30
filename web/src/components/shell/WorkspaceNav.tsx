// ---------------------------------------------------------------------------
// WorkspaceNav — the focused workspace's views (the left-nav body).
//
// One workspace at a time, flat: the runtime walls every session to exactly
// one workspace, so the nav shows only that one's views, and the way to see
// another workspace's is to switch to it (WorkspaceSwitcher, above this).
//
// Order: Overview, the identity views (Conversations / Scheduled / Files),
// Plugins (what the agent can do here), Skills (what it is taught), then APPS (People, Tasks, … — the viewer's pinned apps first, then the
// rest; every app, since the sidebar is the only place that lists them). Each
// routes into `/w/<slug>/…`. An app that places several views is one entry; while it
// is open its views list beneath it. The inbox is not here: it is the top
// bar's bell (InboxToggle).
//
// The sidebar lists places to go, so APPS holds only apps: connectors that
// place a view here. A plugin with nothing to open (tools the agent uses) is
// not a place, so it is not in the sidebar; Plugins lists every install, with
// or without a view, and is where one is added. With no apps there is no APPS
// section at all. The identity views' TOOLS still dispatch bare through the
// identity door (see lib/identity-apps); the slug here is the focused
// workspace = view scope, not a tool namespace.
//
// Collapsed (icon rail) renders the same destinations as icon buttons, each
// named by a tooltip. An app with several views opens a menu of them there
// (AppViewsMenu), since the rail cannot list them.
// ---------------------------------------------------------------------------

import { Menu } from "@base-ui/react/menu";
import { Check, GraduationCap, LayoutGrid, Pin, Puzzle } from "lucide-react";
import { useMemo } from "react";
import { Link, NavLink, useLocation } from "react-router-dom";
import { usePluginUpdates } from "../../context/PluginUpdatesContext";
import { useShellContext } from "../../context/ShellContext";
import { useWorkspaceAppIcons } from "../../context/WorkspaceAppIconsContext";
import { useWorkspaceContext, type WorkspaceInfo } from "../../context/WorkspaceContext";
import { resolveIcon } from "../../lib/icons";
import { identityAppRoute, isIdentityApp } from "../../lib/identity-apps";
import type { AppRouteState } from "../../lib/open-app";
import { usePinnedApps } from "../../lib/pinned-apps";
import { cn } from "../../lib/utils";
import {
  appsByConnector,
  orderApps,
  type WorkspaceApp,
  workspaceApps,
} from "../../lib/workspace-apps";
import { toSlug } from "../../lib/workspace-slug";
import { ConnectorIcon } from "../connectors/ConnectorIcon";
import { Tooltip } from "../ui/tooltip";

interface WorkspaceNavProps {
  /** Icon rail: every destination as an icon button with a tooltip. */
  collapsed?: boolean;
}

export function WorkspaceNav({ collapsed = false }: WorkspaceNavProps) {
  const { activeWorkspace } = useWorkspaceContext();
  if (!activeWorkspace) return null;
  return <WorkspaceViews workspace={activeWorkspace} collapsed={collapsed} />;
}

function WorkspaceViews({
  workspace,
  collapsed,
}: {
  workspace: WorkspaceInfo;
  collapsed: boolean;
}) {
  const shell = useShellContext();
  const { iconFor, connectors } = useWorkspaceAppIcons();
  const { workspaceId: updatesWorkspaceId, updates } = usePluginUpdates();
  const slug = toSlug(workspace.id);
  const pluginUpdates = updatesWorkspaceId === workspace.id ? updates : [];

  // Identity views (Conversations / Scheduled / Files): the bare-"sidebar"
  // placements that are identity-owned, priority-ordered.
  const identityViews = useMemo(() => {
    const placements = shell?.forSlot("sidebar") ?? [];
    return placements
      .filter((p) => p.slot === "sidebar" && isIdentityApp(p.serverName))
      .sort((a, b) => a.priority - b.priority);
  }, [shell]);

  // The workspace's own apps (People, Tasks, …). Gate on the shell's
  // placements actually reflecting THIS workspace — the shell lags a switch,
  // so without the gate a switch would briefly paint the previous workspace's
  // apps.
  const ready = shell != null && shell.shellWorkspaceId === workspace.id;
  const { pinned, toggle: togglePin } = usePinnedApps(workspace.id);
  const apps = useMemo(
    () =>
      ready && shell
        ? orderApps(appsByConnector(workspaceApps(shell.forSlot("sidebar"))), pinned)
        : [],
    [ready, shell, pinned],
  );

  // A connector's display name (its catalog title), from the same installed list.
  const nameFor = (serverName: string) =>
    connectors?.workspaceId === workspace.id
      ? connectors.installed.find((c) => c.serverName === serverName)?.displayName
      : undefined;

  return (
    <div
      className={cn("flex flex-col gap-px", collapsed ? "items-center px-3" : "px-2")}
      data-testid="sidebar-workspace-nav"
      data-tour="nav"
      data-workspace-id={workspace.id}
      data-collapsed={collapsed ? "true" : "false"}
    >
      <ViewLink to={`/w/${slug}/`} icon={LayoutGrid} label="Overview" end collapsed={collapsed} />
      {identityViews.map((p) => (
        <ViewLink
          key={p.resourceUri}
          to={identityAppRoute(p.serverName, slug)}
          icon={resolveIcon(p.icon)}
          label={p.label ?? p.serverName}
          end
          collapsed={collapsed}
        />
      ))}
      <ViewLink
        to={`/w/${slug}/plugins`}
        icon={Puzzle}
        label="Plugins"
        collapsed={collapsed}
        updateCount={pluginUpdates.length}
        updateNames={pluginUpdates.map((p) => p.displayName)}
      />
      <ViewLink
        to={`/w/${slug}/skills`}
        icon={GraduationCap}
        label="Skills"
        collapsed={collapsed}
      />

      {apps.length > 0 &&
        (collapsed ? (
          <div aria-hidden="true" className="my-1.5 h-px w-6 bg-sidebar-border" />
        ) : (
          <div className="pt-3 pr-1 pb-1 pl-2 text-2xs font-bold tracking-[0.08em] uppercase">
            Apps
          </div>
        ))}
      {apps.map((app) => (
        <AppEntry
          key={app.serverName}
          app={app}
          slug={slug}
          name={nameFor(app.serverName)}
          iconUrl={iconFor(app.serverName)}
          collapsed={collapsed}
          pinned={pinned.includes(app.serverName)}
          onTogglePin={() => togglePin(app.serverName)}
        />
      ))}
    </div>
  );
}

const rowClass = (isActive: boolean, collapsed: boolean) =>
  cn(
    "relative flex items-center rounded-sm text-sm transition-colors",
    collapsed ? "size-9 justify-center" : "gap-2.5 px-2 min-h-8",
    isActive
      ? "bg-sidebar-active font-medium text-sidebar-active-foreground"
      : "font-normal hover:bg-sidebar-foreground/5 hover:text-foreground",
  );

function formatUpdateSummary(count: number, names: readonly string[]): string | undefined {
  if (count <= 0) return undefined;
  const noun = count === 1 ? "update" : "updates";
  if (names.length === 0) return `${count} ${noun} available`;
  const shown = names.slice(0, 3).join(", ");
  const extra = names.length > 3 ? ` +${names.length - 3}` : "";
  return `${count} ${noun} available: ${shown}${extra}`;
}

function UpdateIndicator({
  collapsed,
  count,
  summary,
}: {
  collapsed: boolean;
  count: number;
  summary: string;
}) {
  if (collapsed) {
    return (
      <span
        aria-hidden="true"
        data-testid="sidebar-plugins-updates-dot"
        className="absolute top-1.5 right-1.5 size-2 rounded-full border border-sidebar bg-primary"
      />
    );
  }
  return (
    <>
      <span
        aria-hidden="true"
        data-testid="sidebar-plugins-updates"
        className="shrink-0 font-mono text-2xs font-medium text-primary tabular-nums"
      >
        {count}↑
      </span>
      <span className="sr-only">, {summary}</span>
    </>
  );
}

// A workspace view with a lucide icon.
function ViewLink({
  to,
  icon: Icon,
  label,
  end,
  collapsed,
  updateCount = 0,
  updateNames = [],
}: {
  to: string;
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  end?: boolean;
  collapsed: boolean;
  updateCount?: number;
  updateNames?: readonly string[];
}) {
  const updateSummary = formatUpdateSummary(updateCount, updateNames);
  const tooltipLabel = collapsed
    ? updateSummary
      ? `${label} — ${updateSummary}`
      : label
    : (updateSummary ?? label);
  const link = (
    <NavLink
      to={to}
      end={end}
      aria-label={collapsed ? tooltipLabel : undefined}
      data-testid="sidebar-workspace-view"
      className={({ isActive }) => rowClass(isActive, collapsed)}
    >
      <Icon className="size-4 shrink-0" />
      {!collapsed && <span className="flex-1 truncate">{label}</span>}
      {updateSummary && (
        <UpdateIndicator collapsed={collapsed} count={updateCount} summary={updateSummary} />
      )}
    </NavLink>
  );
  // Expanded controls with a visible label get a tooltip ONLY for status the
  // label cannot show (`DESIGN.md` § Tooltips).
  if (!collapsed && !updateSummary) return link;
  return (
    <Tooltip label={tooltipLabel} side="right">
      {link}
    </Tooltip>
  );
}

// One app. With a single view it is that view's link. With several it is a row
// that opens the first view, and while any of its views is on screen they list
// beneath it: the views are the app's own navigation, so they appear when the
// app is in use and stay out of the nav otherwise. The open view carries the
// highlight and `aria-current`; the app row only reads as open.
function AppEntry({
  app,
  slug,
  name,
  iconUrl,
  collapsed,
  pinned,
  onTogglePin,
}: {
  app: WorkspaceApp;
  slug: string;
  /** The connector's display name; until the installed list lands, the first view's label. */
  name?: string;
  iconUrl?: string;
  collapsed: boolean;
  pinned: boolean;
  onTogglePin: () => void;
}) {
  const { pathname } = useLocation();
  const [first] = app.views;
  if (!first) return null;
  const to = (view: WorkspaceApp["views"][number]) => `/w/${slug}/app/${view.route}`;
  // Choosing a view opens it at its home, including the view already on screen: the route
  // does not change then, so only the target (its own address) tells the app to go home.
  const home = (view: WorkspaceApp["views"][number]): AppRouteState => ({
    appTarget: view.resourceUri,
  });
  const viewLabel = (view: WorkspaceApp["views"][number]) => view.label ?? view.route ?? "App";
  if (app.views.length === 1) {
    return (
      <AppLink
        to={to(first)}
        state={home(first)}
        label={viewLabel(first)}
        iconUrl={iconUrl}
        serverName={app.serverName}
        collapsed={collapsed}
        pinned={pinned}
        onTogglePin={onTogglePin}
      />
    );
  }
  const open = app.views.some((view) => pathname === to(view));
  if (collapsed) {
    return (
      <AppViewsMenu
        label={name ?? viewLabel(first)}
        iconUrl={iconUrl}
        serverName={app.serverName}
        open={open}
        views={app.views.map((view) => ({
          key: view.resourceUri,
          to: to(view),
          state: home(view),
          label: viewLabel(view),
        }))}
      />
    );
  }
  return (
    <>
      <AppLink
        to={to(first)}
        state={home(first)}
        label={name ?? viewLabel(first)}
        iconUrl={iconUrl}
        serverName={app.serverName}
        collapsed={collapsed}
        open={open}
        pinned={pinned}
        onTogglePin={onTogglePin}
      />
      {open && (
        <div className="flex flex-col gap-px" data-testid="sidebar-workspace-app-views">
          {app.views.map((view) => (
            <NavLink
              key={view.resourceUri}
              to={to(view)}
              state={home(view)}
              end
              data-testid="sidebar-workspace-app-view"
              className={({ isActive }) => cn(rowClass(isActive, false), "pl-[2.125rem]")}
            >
              <span className="flex-1 truncate">{viewLabel(view)}</span>
            </NavLink>
          ))}
        </div>
      )}
    </>
  );
}

// On the icon rail, an app with several views. The rail has no room to list
// them beneath the icon, so the icon opens a menu of them to its right, headed
// by the app's name: without it, only the app's first view would be reachable
// from the rail. A click, not a hover, opens it, because the rail is the only
// sidebar on a tablet, where nothing hovers. The view on screen is marked in
// the menu, and the icon is marked while any of its views is open.
function AppViewsMenu({
  label,
  serverName,
  iconUrl,
  open,
  views,
}: {
  label: string;
  serverName: string;
  iconUrl?: string;
  open: boolean;
  views: { key: string; to: string; state: AppRouteState; label: string }[];
}) {
  const { pathname } = useLocation();
  return (
    <Menu.Root>
      <Tooltip label={label} side="right">
        <Menu.Trigger
          aria-label={label}
          data-testid="sidebar-workspace-app"
          data-app-route={serverName}
          data-is-active={open ? "true" : "false"}
          aria-current={open ? "page" : undefined}
          className={cn(rowClass(open, true), "data-[popup-open]:bg-sidebar-foreground/10")}
        >
          <ConnectorIcon name={label} iconUrl={iconUrl} className="size-4 rounded-xs text-3xs" />
        </Menu.Trigger>
      </Tooltip>
      <Menu.Portal>
        {/* Clears the rail's edge: the icon sits 14px in from it. */}
        <Menu.Positioner side="right" align="start" sideOffset={18} className="z-50">
          <Menu.Popup
            data-testid="sidebar-workspace-app-menu"
            className="min-w-48 rounded-sm border bg-popover py-1 text-popover-foreground shadow-md outline-none"
          >
            <Menu.Group>
              <Menu.GroupLabel className="flex items-center gap-2 px-3 pt-1.5 pb-1 text-xs font-medium text-muted-foreground">
                <ConnectorIcon
                  name={label}
                  iconUrl={iconUrl}
                  className="size-3.5 rounded-xs text-3xs"
                />
                <span className="truncate">{label}</span>
              </Menu.GroupLabel>
              {views.map((view) => {
                const current = pathname === view.to;
                return (
                  <Menu.LinkItem
                    key={view.key}
                    closeOnClick
                    render={<Link to={view.to} state={view.state} />}
                    aria-current={current ? "page" : undefined}
                    data-testid="sidebar-workspace-app-menu-view"
                    className={cn(
                      "flex w-full cursor-default items-center px-3 py-1.5 text-sm outline-none data-[highlighted]:bg-foreground/10",
                      current && "font-medium text-foreground",
                    )}
                  >
                    <span className="flex-1 truncate">{view.label}</span>
                    {current && <Check aria-hidden="true" className="size-3.5" />}
                  </Menu.LinkItem>
                );
              })}
            </Menu.Group>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

// A workspace app with a brand icon (letter-avatar fallback). Exact-match
// active: app routes are leaf paths, so the URL maps to one placement (a
// `startsWith` would mis-light `crm` when viewing a sibling `crm-archive`).
// `open` is set by an app whose views list beneath it: the row then reads as
// open rather than current, because the current page is one of its views.
// Expanded, the pin toggle is a sibling of the link, laid over its right edge
// (an interactive control cannot nest in a link).
// The rail has no room for it; pinned apps still lead there.
function AppLink({
  to,
  state,
  label,
  serverName,
  iconUrl,
  collapsed,
  open,
  pinned,
  onTogglePin,
}: {
  to: string;
  /** The router state the link carries: the view's own address, so choosing it opens it at its home. */
  state: AppRouteState;
  label: string;
  serverName: string;
  iconUrl?: string;
  collapsed: boolean;
  open?: boolean;
  pinned: boolean;
  onTogglePin: () => void;
}) {
  const exact = useLocation().pathname === to;
  // Collapsed, the views are not listed, so the app's icon is what marks the page.
  const isActive = open === undefined ? exact : open && collapsed;
  const link = (
    <Link
      to={to}
      state={state}
      aria-label={collapsed ? label : undefined}
      data-testid="sidebar-workspace-app"
      data-app-route={serverName}
      data-is-active={isActive ? "true" : "false"}
      aria-current={isActive ? "page" : undefined}
      className={cn(
        rowClass(isActive, collapsed),
        !collapsed && "pr-7",
        open && "font-medium text-foreground",
      )}
    >
      <ConnectorIcon name={label} iconUrl={iconUrl} className="size-4 rounded-xs text-3xs" />
      {!collapsed && <span className="flex-1 truncate">{label}</span>}
    </Link>
  );
  if (collapsed) {
    return (
      <Tooltip label={label} side="right">
        {link}
      </Tooltip>
    );
  }
  return (
    <div className="group/app relative">
      {link}
      <Tooltip label={pinned ? "Unpin" : "Pin to top"} side="right">
        <button
          type="button"
          onClick={onTogglePin}
          aria-label={pinned ? `Unpin ${label}` : `Pin ${label} to the top`}
          aria-pressed={pinned}
          data-testid="sidebar-workspace-app-pin"
          data-app-route={serverName}
          className={cn(
            "absolute top-1/2 right-1 -translate-y-1/2 rounded-xs p-1 transition-opacity",
            "hover:bg-sidebar-foreground/10 hover:text-foreground",
            "focus-visible:opacity-100 group-hover/app:opacity-100 [@media(pointer:coarse)]:opacity-100",
            pinned ? "opacity-60" : "opacity-0",
          )}
        >
          <Pin className={cn("size-3", pinned && "fill-current")} aria-hidden="true" />
        </button>
      </Tooltip>
    </div>
  );
}
