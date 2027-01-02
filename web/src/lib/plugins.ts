import type { Plugin, PluginSkill } from "../_generated/platform-schemas/plugins";
import type { KeptConnectionChanges } from "../api/client";
import type { Notice } from "../components/notices";

/**
 * A plugin's page, `/w/<slug>/plugins/<ref>`. The ref is the listing's `id`,
 * URL-encoded: the id is unique within the listing and stable across calls, and
 * the page finds the plugin by comparing ids, never by reading one's parts.
 */
export function pluginPath(slug: string, plugin: Pick<Plugin, "id">): string {
  return `/w/${slug}/plugins/${encodeURIComponent(plugin.id)}`;
}

/**
 * The workspace plugin that holds a workspace connector, by its server name: a
 * server name does not name its plugin, so it is found in the listing.
 */
export function workspacePluginForServer(
  plugins: readonly Plugin[],
  serverName: string,
): Plugin | undefined {
  return plugins.find(
    (p) => p.owner.kind === "workspace" && p.servers.some((s) => s.serverName === serverName),
  );
}

/** The account the plugin signs in as: the first of its servers that records one. */
export function pluginAccount(plugin: Plugin): string | undefined {
  for (const server of plugin.servers) {
    const account = server.account?.email ?? server.account?.name;
    if (account) return account;
  }
  return undefined;
}

/**
 * The plugin's skills bound to none of its servers. Each loads as its owner's
 * own skills do; a server's skills are read on that server's Skills tab.
 */
export function unboundSkills(plugin: Plugin): PluginSkill[] {
  return plugin.skills.filter((s) => !s.serverName);
}

/** Whose account the plugin acts as. */
export function ownerLine(plugin: Plugin): string {
  return plugin.owner.kind === "person" ? "Uses your account" : "Uses the workspace's account";
}

/**
 * What the plugin's catalog says about it, when that is worth a line: a
 * required plugin cannot be removed here, one its catalog no longer offers
 * stays installed but gets no updates, and one its catalog lists in a newer
 * form runs as installed until someone updates it. Null otherwise.
 */
export function catalogLine(plugin: Plugin): string | null {
  if (plugin.required) return "Required in every workspace; it cannot be removed here";
  if (plugin.noLongerOffered) return "No longer offered by its catalog; it stays installed";
  if (plugin.updateAvailable) {
    return "Its catalog has an update; it runs as installed until it is updated";
  }
  return null;
}

/**
 * Whether a plugin has a catalog update that the current viewer may apply.
 * Workspace plugin updates require workspace write permission (`canManage`);
 * personal plugins belong to the viewer. Required plugins are reconciled by
 * their catalog and never offer a manual Update control.
 */
export function isActionableUpdate(plugin: Plugin, canManage: boolean): boolean {
  if (!plugin.updateAvailable || plugin.required || !plugin.address) return false;
  return plugin.owner.kind === "person" || canManage;
}

/**
 * Follow-up copy for an update notice when `update_plugin` reconfigured one or
 * more connections and cleared their tokens so the user knows to sign in again.
 */
export function reconnectedSignInNote(reconnected?: readonly string[]): string | undefined {
  if (!reconnected || reconnected.length === 0) return undefined;
  return `${reconnected.join(", ")} ${reconnected.length === 1 ? "uses" : "use"} updated connection settings — sign in again to reconnect.`;
}

/**
 * The notice a removal raises when a connection it left in place needs the
 * person: to sign in again, or to fix what could not be applied. Null when it
 * left nothing to do.
 */
export function removalNotice(displayName: string, changes: KeptConnectionChanges): Notice | null {
  const signIn = reconnectedSignInNote(changes.reconnectedConnectors);
  const description = [signIn, changes.warning].filter(Boolean).join(" ");
  return description
    ? { level: "warning", title: `${displayName} was removed`, description }
    : null;
}

/** The connections removing a plugin leaves in place, and the sentence that says so. */
export interface KeptConnections {
  serverNames: string[];
  /** The plugin has no connection that goes with it. */
  all: boolean;
  note: string;
}

/**
 * The plugin's connections another plugin of the same owner also uses, which
 * removing it keeps; null when there is none. The other plugin is named by its
 * address: two plugins with one connection both show as that connection, so
 * their display names are the same.
 */
export function keptConnections(
  plugin: Plugin,
  plugins: readonly Plugin[],
): KeptConnections | null {
  const others = plugins.filter((p) => p.id !== plugin.id && p.owner.kind === plugin.owner.kind);
  const uses = (p: Plugin, serverName: string) =>
    p.servers.some((s) => s.serverName === serverName);
  const serverNames = plugin.servers
    .map((s) => s.serverName)
    .filter((name) => others.some((p) => uses(p, name)));
  if (serverNames.length === 0) return null;
  const users = others
    .filter((p) => serverNames.some((name) => uses(p, name)))
    .map((p) => p.address ?? p.displayName);
  const all = serverNames.length === plugin.servers.length;
  const what = all
    ? serverNames.length === 1
      ? "Its connection stays"
      : "Its connections stay"
    : `${serverNames.join(", ")} ${serverNames.length === 1 ? "stays" : "stay"}`;
  const because = `${users.join(" and ")} ${users.length === 1 ? "uses" : "use"}`;
  return {
    serverNames,
    all,
    note: `${what}, because ${because} ${serverNames.length === 1 ? "it" : "them"} too.`,
  };
}

/** The plugin's connections that go with it: those `keptConnections` does not keep. */
export function leavingConnections(plugin: Plugin, plugins: readonly Plugin[]): string[] {
  const kept = keptConnections(plugin, plugins)?.serverNames ?? [];
  return plugin.servers.map((s) => s.serverName).filter((name) => !kept.includes(name));
}

/** A skill's scope as it appears in its page's URL: the tiers a person authors in. */
export type AuthoredSkillScope = "workspace" | "user" | "org";

/** The workspace's Plugins page, `/w/<slug>/plugins`: its Connectors tab. */
export function pluginsPath(slug: string): string {
  return `/w/${slug}/plugins`;
}

/** The plugin directory, `/w/<slug>/plugins/browse`. */
export function browsePluginsPath(slug: string): string {
  return `/w/${slug}/plugins/browse`;
}

/**
 * One directory entry's page, `/w/<slug>/plugins/browse/<catalog id>`. A catalog
 * id is the registry's reverse-DNS name and carries a `/` (`com.notion/mcp`), so
 * it is the route's splat: each segment is encoded and the slashes stay.
 */
export function browsePluginPath(slug: string, catalogId: string): string {
  const id = catalogId.split("/").map(encodeURIComponent).join("/");
  return `${browsePluginsPath(slug)}/${id}`;
}

/**
 * The Skills tab of Plugins, `/w/<slug>/plugins/skills`. No plugin's page can
 * hold this address: a listing's `id` always carries its owner before a `:`.
 */
export function skillsPath(slug: string): string {
  return `/w/${slug}/plugins/skills`;
}

/**
 * A skill's page, `/w/<slug>/plugins/skills/<scope>/<name>`. A scope and a name address
 * one authored skill: names are unique within a tier, and the same name in two
 * tiers is two skills.
 */
export function skillPath(slug: string, scope: AuthoredSkillScope, name: string): string {
  return `${skillsPath(slug)}/${scope}/${encodeURIComponent(name)}`;
}

/** Where a new skill is written, `/w/<slug>/plugins/skills/new`. */
export function newSkillPath(slug: string): string {
  return `${skillsPath(slug)}/new`;
}

/** Whether every server of the plugin is signed in and running. */
export function pluginConnected(plugin: Plugin): boolean {
  return plugin.servers.every((s) => s.status === "ready");
}

/**
 * The one thing a person's plugin asks of its owner in a workspace, which its
 * primary action does:
 *
 * - `use_here`: not on here. Use here turns it on, then signs in when it is not
 *   connected (`pluginConnected`), so it never lands on with no account behind it.
 * - `connect`: on here, not signed in. Connect signs in.
 * - `in_use`: on here and signed in. Nothing to do, so the row offers nothing;
 *   Stop using here is on its page.
 */
export type PluginNextStep = "use_here" | "connect" | "in_use";

export function pluginNextStep(plugin: Plugin): PluginNextStep {
  if (!plugin.granted) return "use_here";
  return pluginConnected(plugin) ? "in_use" : "connect";
}
