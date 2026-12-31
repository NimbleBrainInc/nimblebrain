import type { Plugin, PluginSkill } from "../_generated/platform-schemas/plugins";
import type { AuthoredSkill } from "./authored-skills";
import { isActionableUpdate, pluginAccount } from "./plugins";
import { skillDisplayName } from "./skill-name";

/**
 * The models behind the two tabs of Plugins, Connectors and Skills: what each
 * lists in a segment, filtered by a search. Pure, so the arrangement is tested
 * without rendering it.
 *
 * Both tabs split by whose an item is (ADR-0069 and the skill tiers).
 * **Workspace** is what acts for everyone here: the workspace's plugins, its
 * skills and the org's. **Personal** is the viewer's own: their plugins,
 * whether or not they are on here, and their skills.
 */
export type Segment = "workspace" | "personal";

/**
 * The action a plugin's row asks of the viewer, when it asks one:
 *
 * - `connect`: on here and never signed in. Signing in clears it.
 * - `reconnect`: its sign-in expired.
 * - `open`: it failed or needs setup, which its page explains and fixes.
 *
 * A workspace plugin's sign-in is its admin's to do, so it asks a member
 * nothing. Connecting or starting asks nothing either: it is settling. A
 * person's plugin not on here offers Use here instead, which is a choice, not
 * something that needs the viewer.
 */
export type AttentionStep = "connect" | "reconnect" | "open";

export function pluginAttention(
  plugin: Plugin,
  { canManage }: { canManage: boolean },
): AttentionStep | null {
  if (plugin.owner.kind === "person" && !plugin.granted) return null;
  const statuses = plugin.servers.map((s) => s.status);
  if (statuses.some((s) => s === "failed" || s === "needs_setup")) return "open";
  const mayConnect = plugin.owner.kind === "person" || canManage;
  if (!mayConnect) return null;
  if (statuses.includes("not_connected")) return "connect";
  if (statuses.includes("needs_auth")) return "reconnect";
  return null;
}

/** What is wrong, as a row says it when its action is offered elsewhere. */
export function attentionLabel(plugin: Plugin): string | undefined {
  const statuses = plugin.servers.map((s) => s.status);
  if (statuses.includes("failed")) return "Failed to start";
  if (statuses.includes("needs_setup")) return "Needs setup";
  if (statuses.includes("not_connected")) return "Not signed in";
  if (statuses.includes("needs_auth")) return "Sign-in expired";
  return undefined;
}

/**
 * The segment a page opens on until the viewer picks one: Workspace, unless
 * only Personal has anything, or `preferPersonal` (a sign-in just returned to
 * one of the viewer's own).
 */
export function defaultSegment(
  counts: Record<Segment, number> | null,
  preferPersonal = false,
): Segment {
  if (preferPersonal) return "personal";
  return counts && counts.workspace === 0 && counts.personal > 0 ? "personal" : "workspace";
}

export function pluginSegment(plugin: Plugin): Segment {
  return plugin.owner.kind === "workspace" ? "workspace" : "personal";
}

export function skillSegment(skill: AuthoredSkill): Segment {
  return skill.scope === "user" ? "personal" : "workspace";
}

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" });

/** A search's words, lowercased; none for an empty search. */
function searchTerms(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

function matches(haystack: string, terms: string[]): boolean {
  const text = haystack.toLowerCase();
  return terms.every((t) => text.includes(t));
}

/** Words a plugin is found by: its name, description, servers, and the account it signs in as. */
function pluginText(plugin: Plugin): string {
  return [
    plugin.displayName,
    plugin.description,
    ...plugin.servers.map((s) => s.serverName),
    pluginAccount(plugin),
  ]
    .filter(Boolean)
    .join(" ");
}

export interface PluginsModel {
  /** How many plugins each segment holds, before the search. */
  counts: Record<Segment, number>;
  /** How many actionable catalog updates each segment holds, before the search. */
  segmentUpdates: Record<Segment, number>;
  /**
   * Matching plugins in the segment with a catalog update the viewer may apply
   * (excluding any already surfaced under `attention`, where the update is
   * offered inline beside the attention action), sorted by name.
   */
  updates: Plugin[];
  /** Matching plugins in the segment that need attention, sorted by name. */
  attention: Plugin[];
  /** Remaining matching plugins in the segment, granted first then by name. */
  installed: Plugin[];
}

export function buildPluginsModel(
  plugins: readonly Plugin[],
  opts: { segment: Segment; query: string; canManage: boolean },
): PluginsModel {
  const terms = searchTerms(opts.query);
  const attentionMap = new Map(plugins.map((p) => [p.id, pluginAttention(p, opts)]));
  const needs = (p: Plugin) => attentionMap.get(p.id) !== null;
  const updatable = (p: Plugin) => !needs(p) && isActionableUpdate(p, opts.canManage);

  const counts: Record<Segment, number> = { workspace: 0, personal: 0 };
  const segmentUpdates: Record<Segment, number> = { workspace: 0, personal: 0 };
  for (const p of plugins) {
    const seg = pluginSegment(p);
    counts[seg] += 1;
    if (isActionableUpdate(p, opts.canManage)) segmentUpdates[seg] += 1;
  }

  const inSegment = plugins.filter((p) => pluginSegment(p) === opts.segment);
  const matching = inSegment.filter((p) => matches(pluginText(p), terms));

  const attention = matching.filter(needs).sort((a, b) => byName(a.displayName, b.displayName));
  const updates = matching.filter(updatable).sort((a, b) => byName(a.displayName, b.displayName));
  const installed = matching
    .filter((p) => !needs(p) && !updatable(p))
    .sort(
      (a, b) => Number(!a.granted) - Number(!b.granted) || byName(a.displayName, b.displayName),
    );

  return {
    counts,
    segmentUpdates,
    updates,
    attention,
    installed,
  };
}

/** A skill that came with a plugin, as the Skills tab lists it. */
export interface PluginSkillRow {
  skill: PluginSkill;
  plugin: Plugin;
}

export interface SkillsModel {
  /**
   * How many skills each segment lists, before the search: the authored ones
   * and the ones its plugins bring here.
   */
  counts: Record<Segment, number>;
  /** The segment's authored skills that match the search, by name. */
  rows: AuthoredSkill[];
  /**
   * Skills that came with the segment's plugins and match the search, by
   * name. The listing gives a plugin only the skills that reach this
   * workspace (a skill bound to a connection where that connection is on, one
   * bound to none wherever its owner is), so none is filtered here.
   */
  fromPlugins: PluginSkillRow[];
}

export function buildSkillsModel(
  skills: readonly AuthoredSkill[],
  plugins: readonly Plugin[],
  opts: { segment: Segment; query: string },
): SkillsModel {
  const terms = searchTerms(opts.query);
  const brought = plugins.flatMap((plugin) => plugin.skills.map((skill) => ({ skill, plugin })));
  const counts: Record<Segment, number> = { workspace: 0, personal: 0 };
  for (const s of skills) counts[skillSegment(s)] += 1;
  for (const { plugin } of brought) counts[pluginSegment(plugin)] += 1;

  const rows = skills
    .filter((s) => skillSegment(s) === opts.segment)
    .filter((s) => matches(`${s.name} ${skillDisplayName(s.name)} ${s.description ?? ""}`, terms))
    .sort((a, b) => byName(a.name, b.name));
  const fromPlugins = brought
    .filter(({ plugin }) => pluginSegment(plugin) === opts.segment)
    .filter(({ skill, plugin }) =>
      matches(
        `${skill.name} ${skillDisplayName(skill.name)} ${skill.description ?? ""} ${plugin.displayName}`,
        terms,
      ),
    )
    .sort((a, b) => byName(a.skill.name, b.skill.name));
  return { counts, rows, fromPlugins };
}
