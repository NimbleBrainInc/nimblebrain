// ---------------------------------------------------------------------------
// Actions registry (>) — the palette's command set.
//
// Each ActionDef is a static command with an availability predicate (role,
// focused-workspace presence) and a run closure that receives both the
// imperative run-context and the read-only source-context (the latter for
// building workspace-scoped routes). The actions source filters by
// availability, scores against the query, and projects survivors into
// CommandItems.
//
// The registry shape leaves room for apps/sources to contribute actions later
// without touching the matcher or container.
// ---------------------------------------------------------------------------

import { roleAtLeast } from "../../hooks/useScopedRole";
import { DOCS_URL } from "../../lib/docs";
import type { CommandRunContext, CommandSourceContext } from "./types";

export interface ActionDef {
  id: string;
  title: string;
  keywords?: string[];
  /** lucide-react icon name. */
  icon: string;
  /** Hidden when this returns false (e.g. org-admin-only, needs focused ws). */
  available?: (ctx: CommandSourceContext) => boolean;
  run: (run: CommandRunContext, ctx: CommandSourceContext) => void;
}

const hasWorkspace = (ctx: CommandSourceContext): boolean => Boolean(ctx.activeWorkspaceSlug);
// Reach, not writes — this hides a link to a surface `RouteGuard` admits at the
// same minimum, so the two must resolve the role the same way or the palette
// offers a destination the guard bounces. `useScopedRole` owns the mapping from
// the raw `OrgRole` (`admin` / `member`); those are a separate
// vocabulary and never belong in a gate.
const isOrgAdmin = (ctx: CommandSourceContext): boolean =>
  roleAtLeast(ctx.scopedRole ?? "none", "org_admin");

export const ACTIONS: ActionDef[] = [
  {
    id: "go-home",
    title: "Go to overview",
    keywords: ["home", "overview", "dashboard"],
    icon: "Home",
    run: (run) => {
      run.navigate("/");
      run.closePalette();
    },
  },
  {
    id: "toggle-chat",
    title: "Open / close chat",
    keywords: ["chat", "assistant", "panel"],
    icon: "MessageSquare",
    // Chat only exists inside a workspace, on an instance that offers it.
    available: (ctx) => ctx.isWorkspaceRoute === true && ctx.chatEnabled === true,
    run: (run) => {
      run.toggleChat();
      run.closePalette();
    },
  },
  {
    id: "toggle-sidebar",
    title: "Toggle sidebar",
    keywords: ["sidebar", "collapse", "expand"],
    icon: "PanelLeft",
    run: (run) => {
      run.toggleSidebar();
      run.closePalette();
    },
  },
  {
    id: "toggle-theme",
    title: "Toggle theme (light / dark)",
    keywords: ["theme", "dark", "light", "appearance"],
    icon: "SunMoon",
    run: (run) => {
      run.toggleTheme();
      run.closePalette();
    },
  },
  {
    id: "keyboard-shortcuts",
    title: "Keyboard shortcuts",
    keywords: ["shortcuts", "keys", "help"],
    icon: "Keyboard",
    run: (run) => {
      run.openKeyboardShortcuts();
      run.closePalette();
    },
  },
  {
    id: "documentation",
    title: "Open documentation",
    keywords: ["docs", "documentation", "help", "guide", "manual"],
    icon: "BookOpen",
    run: (run) => {
      run.openExternal(DOCS_URL);
      run.closePalette();
    },
  },
  {
    id: "workspace-settings",
    title: "Workspace settings",
    keywords: ["settings", "workspace", "preferences"],
    icon: "Settings",
    available: hasWorkspace,
    run: (run, ctx) => {
      run.navigate(`/w/${ctx.activeWorkspaceSlug}/settings`);
      run.closePalette();
    },
  },
  {
    id: "plugins",
    title: "Plugins",
    keywords: ["plugins", "connectors", "integrations", "mcp", "tools"],
    icon: "Puzzle",
    available: hasWorkspace,
    run: (run, ctx) => {
      run.navigate(`/w/${ctx.activeWorkspaceSlug}/plugins`);
      run.closePalette();
    },
  },
  {
    id: "browse-plugins",
    title: "Browse plugins",
    keywords: ["add", "install", "plugins", "connectors", "directory", "catalog", "apps"],
    icon: "Plus",
    available: hasWorkspace,
    run: (run, ctx) => {
      run.navigate(`/w/${ctx.activeWorkspaceSlug}/plugins/browse`);
      run.closePalette();
    },
  },
  {
    id: "skills",
    title: "Skills",
    keywords: ["skills", "instructions", "guidance", "teach", "prompts"],
    icon: "GraduationCap",
    available: hasWorkspace,
    run: (run, ctx) => {
      run.navigate(`/w/${ctx.activeWorkspaceSlug}/plugins/skills`);
      run.closePalette();
    },
  },
  {
    id: "new-skill",
    title: "New skill",
    keywords: ["new", "write", "create", "add", "skill", "teach"],
    icon: "Plus",
    available: hasWorkspace,
    run: (run, ctx) => {
      run.navigate(`/w/${ctx.activeWorkspaceSlug}/plugins/skills/new`);
      run.closePalette();
    },
  },
  {
    id: "org-settings",
    title: "Organization settings",
    keywords: ["org", "organization", "admin", "settings"],
    icon: "Building2",
    available: isOrgAdmin,
    run: (run) => {
      run.navigate("/org");
      run.closePalette();
    },
  },
  {
    id: "logout",
    title: "Log out",
    keywords: ["logout", "sign out", "log off"],
    icon: "LogOut",
    run: (run) => {
      run.closePalette();
      run.logout();
    },
  },
];
