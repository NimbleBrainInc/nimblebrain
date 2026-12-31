// ---------------------------------------------------------------------------
// Plugin attribution — which plugin a tool call or a loaded skill came from.
//
// Pure lookups over a workspace's plugin listing (`listPlugins`). A miss is an
// answer, not an error: kernel and identity tools (`nb`, `conversations`,
// `files`, `skills`, …) are in no plugin, a connector removed since the call
// ran is no longer listed, and a filesystem skill belongs to no plugin. Each
// renders as it did before attribution existed: unlabeled.
// ---------------------------------------------------------------------------

import { PERSONAL_CONNECTOR_PREFIX } from "../_generated/personal-connector-prefix.ts";
import type { Plugin, PluginSkill } from "../_generated/platform-schemas/plugins";
import {
  appNameFromToolName,
  isPersonalConnectorAppName,
  personalConnectorServerName,
} from "./namespaced-tool";
import { personalPluginNamed, requestPluginArg } from "./plugin-request";

/**
 * The plugin a wire tool name's source belongs to.
 *
 * The source segment decides the door (CONTEXT.md, "tool namespacing"): a bare
 * source is a workspace connector, a `my_`-marked one the caller's personal
 * connector of that server name. Both kinds may share a server name, so the
 * owner kind is part of the match.
 */
export function pluginForTool(toolName: string, plugins: readonly Plugin[]): Plugin | undefined {
  const source = appNameFromToolName(toolName);
  if (!source) return undefined;
  const personal = isPersonalConnectorAppName(source);
  const serverName = personal ? personalConnectorServerName(source) : source;
  const kind = personal ? "person" : "workspace";
  return plugins.find(
    (p) => p.owner.kind === kind && p.servers.some((s) => s.serverName === serverName),
  );
}

/**
 * Manifest-name prefix of a skill a connector publishes, as the skill catalog
 * and `nb__use_skill` name it: `connector:<server>:<name>`. Mirrors
 * `CONNECTOR_SKILL_NAME_PREFIX` in `src/skills/connector-skills.ts`.
 */
const CONNECTOR_SKILL_NAME_PREFIX = "connector:";

/** A skill as the timeline knows it: a ledger row, or a skill-loading call's `name`. */
export interface SkillRef {
  /** The skill's name: bare, or the catalog's `connector:<server>:<name>` form. */
  name: string;
  /** The skill's file, when the reference says which loaded (the ledger does). */
  id?: string;
  /** The server that published it, when the reference says so (the ledger does). */
  connector?: string;
}

/**
 * The plugin that brings the skill loaded under `name`: the one whose listing
 * gives that name as a skill's `loadsAs`, which is how a skill bound to none of
 * its plugin's servers loads. The name is the server's own and names its
 * plugin, so no authored skill can carry it.
 *
 * The name carries no owner, so a plugin installed both for the workspace and
 * by the viewer lists it twice. A reference that says which file loaded (`id`,
 * which the listing gives each skill) is matched by that file and nothing
 * else: a file no listed plugin brings now came with one since removed, and is
 * unlabeled like any other miss. A reference with no file is the viewer's own
 * copy, since a person's skill loads in place of a workspace's of the same
 * name.
 */
export function pluginForLoadedName(
  name: string,
  plugins: readonly Plugin[],
  id?: string,
): Plugin | undefined {
  const brings = (p: Plugin, file?: string) =>
    p.skills.some(
      (s) => s.loadsAs !== undefined && s.loadsAs === name && (file === undefined || s.id === file),
    );
  if (id !== undefined) return plugins.find((p) => brings(p, id));
  const matches = plugins.filter((p) => brings(p));
  return matches.find((p) => p.owner.kind === "person") ?? matches[0];
}

/**
 * The plugin a skill comes with (`plugins[].skills[]`), or undefined for a
 * skill that belongs to none (an authored one).
 *
 * A published skill is identified by its server and name together, because
 * connectors conventionally name guidance for its job (`usage`) and collide.
 * A skill bound to no server is identified by the name the listing says it
 * loads under (`pluginForLoadedName`). Any other bare name with no server can
 * only be a workspace plugin's curated overlay, which the catalog names
 * plainly. The caller's own plugin's overlay is named
 * `my_<server>:<name>`, its connection's wire source and its own name
 * (`personalConnectorSkillName` in `src/skills/connector-skill-store.ts`), so
 * the owner kind is part of the match, as it is for a tool.
 */
export function pluginForSkill(ref: SkillRef, plugins: readonly Plugin[]): Plugin | undefined {
  const byLoadedName = pluginForLoadedName(ref.name, plugins, ref.id);
  if (byLoadedName) return byLoadedName;
  const matches = skillMatcher(ref);
  return plugins.find((p) => p.skills.some((s) => matches(p, s)));
}

/** Whether a plugin's skill is the one `ref` names, by the form `ref` takes. */
function skillMatcher(ref: SkillRef): (plugin: Plugin, skill: PluginSkill) => boolean {
  // A reference that names its server is to a workspace connection's skill: a
  // person's connection of the same server name is listed under `my_` only.
  if (ref.connector) {
    return (p, s) =>
      p.owner.kind === "workspace" && s.serverName === ref.connector && s.name === ref.name;
  }
  if (ref.name.startsWith(CONNECTOR_SKILL_NAME_PREFIX)) {
    return (p, s) =>
      p.owner.kind === "workspace" &&
      s.serverName !== undefined &&
      ref.name === `${CONNECTOR_SKILL_NAME_PREFIX}${s.serverName}:${s.name}`;
  }
  const own = personalOverlay(ref.name);
  if (own) {
    return (p, s) =>
      p.owner.kind === "person" &&
      s.kind === "overlay" &&
      s.serverName === own.server &&
      s.name === own.name;
  }
  return (p, s) => p.owner.kind === "workspace" && s.kind === "overlay" && s.name === ref.name;
}

/** The server and skill a `my_<server>:<name>` overlay name holds, or null for any other name. */
function personalOverlay(name: string): { server: string; name: string } | null {
  if (!name.startsWith(PERSONAL_CONNECTOR_PREFIX)) return null;
  const rest = name.slice(PERSONAL_CONNECTOR_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0 || sep === rest.length - 1) return null;
  return { server: rest.slice(0, sep), name: rest.slice(sep + 1) };
}

/**
 * Tools whose call puts a skill into the conversation, and the input naming it:
 * `nb__use_skill` loads one from the catalog; `skills__activate` un-mutes one,
 * so it composes again.
 */
const SKILL_NAMING_INPUT: Readonly<Record<string, string>> = {
  nb__use_skill: "name",
  skills__activate: "id",
};

/** The skill a call loads or activates, as its input names it, or undefined for any other call. */
export function skillNamedByCall(call: {
  name: string;
  input?: Record<string, unknown>;
}): string | undefined {
  const key = SKILL_NAMING_INPUT[call.name];
  const name = key ? call.input?.[key] : undefined;
  return typeof name === "string" && name ? name : undefined;
}

/**
 * The plugin a tool call is attributed to: the plugin the tool comes from; for
 * a call that loads or activates a skill (a kernel tool), the plugin that skill
 * comes with; for a plugin request, the caller's plugin it asks for.
 */
export function pluginForCall(
  call: { name: string; input?: Record<string, unknown> },
  plugins: readonly Plugin[],
): Plugin | undefined {
  // A plugin request (a kernel tool) is attributed to the plugin it asks for.
  const requested = requestPluginArg(call);
  if (requested) return personalPluginNamed(plugins, requested);
  if (call.name in SKILL_NAMING_INPUT) {
    const name = skillNamedByCall(call);
    return name ? pluginForSkill({ name }, plugins) : undefined;
  }
  return pluginForTool(call.name, plugins);
}

/**
 * The one plugin every call in a group is attributed to, or undefined when any
 * call has none or they differ. A group label names a plugin only when it is
 * true of the whole group.
 */
export function sharedPlugin(
  calls: ReadonlyArray<{ name: string; input?: Record<string, unknown> }>,
  plugins: readonly Plugin[],
): Plugin | undefined {
  let shared: Plugin | undefined;
  for (const call of calls) {
    const plugin = pluginForCall(call, plugins);
    if (!plugin || (shared && shared.id !== plugin.id)) return undefined;
    shared = plugin;
  }
  return shared;
}

/**
 * The plugins whose tools a `toolAffinity` pattern can match, in listing order.
 *
 * A pattern is a wire tool name in which `*` matches anything (the runtime's
 * `toolNameMatchesPattern`). Its source segment (before `__`, or the whole
 * pattern when it has none and carries a `*`) is matched against each plugin's
 * wire sources: a workspace plugin's server name, a personal plugin's `my_`
 * marked one. A source of only `*` reaches every connector and the kernel's
 * tools alike, so it names no plugin; nor does a bare tool name with no source.
 */
export function pluginsForToolPattern(pattern: string, plugins: readonly Plugin[]): Plugin[] {
  const sep = pattern.indexOf("__");
  const source = sep >= 0 ? pattern.slice(0, sep) : pattern.includes("*") ? pattern : "";
  if (!source || /^\*+$/.test(source)) return [];
  const regex = new RegExp(`^${source.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
  return plugins.filter((p) =>
    p.servers.some((s) =>
      regex.test(
        p.owner.kind === "person" ? `${PERSONAL_CONNECTOR_PREFIX}${s.serverName}` : s.serverName,
      ),
    ),
  );
}
