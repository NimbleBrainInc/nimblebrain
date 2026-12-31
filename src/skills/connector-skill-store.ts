/**
 * Connector-skill candidate store.
 *
 * Curated connector overlays are materialized into a workspace-local
 * `connector-skills/<server>/<skill>.md` store that is a SIBLING of the
 * authored `skills/` tree — deliberately separate so the authored-skill loader
 * (`loadConversationSkills`) never picks them up and they can never enter the
 * system prompt / Layer-3. They are CANDIDATES for the engine's
 * surface-once-into-history hook: loaded into a dedicated pool, matched by
 * tool-affinity at call time, and surfaced into the conversation history once.
 *
 * This module owns the storage convention (path, materialize, load, remove).
 * The lifecycle hooks (install/uninstall) call materialize/remove; the runtime
 * calls the loader per turn and hands the pool to the engine.
 */

import { type Dirent, existsSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { log } from "../observability/log.ts";
import type { ConnectorSkillCandidate } from "../run/types.ts";
import { connectorToolAffinity } from "./connector-skills.ts";
import { parseFrontmatter } from "./frontmatter.ts";
import { parseSkillFile, parseSkillParts } from "./loader.ts";
import type { Skill, SkillManifest } from "./types.ts";
import { writeSkill } from "./writer.ts";

/** Workspace subdirectory (sibling of `skills/`) holding materialized overlays. */
export const CONNECTOR_SKILLS_SUBDIR = "connector-skills";

/**
 * Scope label connector overlays carry on the engine candidate + provenance.
 * Distinct from the authored `SkillScope` union by design — connector overlays
 * are never an authored skill scope.
 */
export const CONNECTOR_SKILL_SCOPE = "connector";

export interface MaterializedConnectorSkill {
  /** Absolute path to the written skill file. */
  path: string;
  /** Skill name (file basename, sans `.md`) — matches the overlay's manifest name. */
  skillName: string;
}

/**
 * Materialize a curated overlay into `<connectorSkillsDir>/<serverName>/<skill>.md`.
 *
 * The overlay's own frontmatter supplies `name` + `description` + body, and
 * optionally `metadata.nimblebrain.tool-affinity` as bare tool names or globs;
 * the block needs no `loading-strategy` ({@link normalizeOverlayBlock}).
 * The runtime fields are (re)stamped here so a materialized overlay always
 * loads as a connector candidate:
 *   - `loading-strategy: dynamic`, `status: active`
 *   - `tool-affinity`: the declared patterns prefixed `<serverName>__` (bound to
 *     THIS install's namespace), or `["<serverName>__*"]` when none is declared
 *     — see `connectorToolAffinity`
 *   - `provenance: { origin: "connector", source }`
 *
 * Returns the written path + name, or `null` when the overlay body can't be
 * parsed (invalid frontmatter) — the caller treats that as non-fatal.
 */
export function materializeConnectorSkill(args: {
  connectorSkillsDir: string;
  serverName: string;
  /** The raw fetched SKILL.md (frontmatter + body). */
  overlayBody: string;
  /** Provenance source ref, e.g. `plugin:gmail@nimblebrain:gmail`. */
  source: string;
  /** ISO timestamp, injected for deterministic tests. */
  now: string;
}): MaterializedConnectorSkill | null {
  const serverDir = join(args.connectorSkillsDir, args.serverName);
  const { data, content } = parseFrontmatter(args.overlayBody);
  const parsed = parseSkillParts(
    normalizeOverlayBlock(data),
    content,
    join(serverDir, "overlay.md"),
    { cap: false },
  );
  if (!parsed) return null;
  // An empty body has nothing to surface. Treat it as "no overlay" (like an
  // unparseable one) — symmetric with the event store dropping an empty
  // `connector.skill.injected`. Materializing it would let the engine emit on
  // every matching call (the store drops each, so no dedup marker is ever
  // written), re-emitting forever.
  if (!parsed.body.trim()) return null;

  const skillName = parsed.manifest.name;
  const manifest: SkillManifest = {
    name: skillName,
    description: parsed.manifest.description,
    loadingStrategy: "dynamic",
    priority: parsed.manifest.priority,
    status: "active",
    toolAffinity: connectorToolAffinity(args.serverName, parsed.manifest.toolAffinity),
    ...(parsed.manifest.allowedTools ? { allowedTools: parsed.manifest.allowedTools } : {}),
    ...(parsed.manifest.version ? { version: parsed.manifest.version } : {}),
    provenance: {
      origin: "connector",
      source: args.source,
      createdAt: args.now,
      updatedAt: args.now,
    },
  };

  writeSkill(serverDir, skillName, manifest, parsed.body);
  return { path: join(serverDir, `${skillName}.md`), skillName };
}

/**
 * Normalize an overlay's `metadata.nimblebrain` block for the skill schema: fill
 * `loading-strategy` when the block omits it, and drop `server`.
 *
 * The schema requires `loading-strategy` of any skill that declares the block,
 * because for an authored skill it is the author's statement of how the skill
 * loads. An overlay's author has no such statement to make: materialize stamps
 * `dynamic` whatever the overlay says, and the block exists only to carry
 * `tool-affinity` and the binding. `server` is that binding (ADR-0068: a skill
 * names the plugin server it guides); install has already consumed it to choose
 * this connector, and the materialized copy is bound by its tool-affinity, so it
 * is not part of the manifest. Requiring or refusing either field would reject
 * an overlay over what its author governs, and a rejected overlay is no overlay.
 * Returns a copy; the parsed frontmatter is not mutated.
 */
function normalizeOverlayBlock(data: Record<string, unknown>): Record<string, unknown> {
  const metadata = data.metadata;
  if (!isRecord(metadata)) return data;
  const nb = metadata.nimblebrain;
  if (!isRecord(nb)) return data;
  const { server: _binding, ...rest } = nb;
  return {
    ...data,
    metadata: { ...metadata, nimblebrain: { "loading-strategy": "dynamic", ...rest } },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Read every materialized overlay under `connectorSkillsDir` into the engine's
 * candidate shape. Each `<server>/` subdir contributes its `*.md` overlays;
 * tool-affinity comes from the file (stamped at materialize) and falls back to
 * `<server>__*`. Returns `[]` when the dir doesn't exist. A file that fails to
 * parse is skipped (one bad file never drops the pool).
 */
export function readConnectorSkillCandidates(
  connectorSkillsDir: string,
): ConnectorSkillCandidate[] {
  if (!existsSync(connectorSkillsDir)) return [];
  const out: ConnectorSkillCandidate[] = [];
  for (const { serverName, skill } of iterConnectorOverlays(connectorSkillsDir)) {
    // Skip empty-body overlays — nothing to surface, and emitting on them
    // would never dedup (the store drops the empty event). Defense for any
    // empty file that predates the materialize-time guard.
    if (!skill.body.trim()) continue;
    out.push(candidateOf(skill, boundAffinity(serverName, skill.manifest.toolAffinity)));
  }
  return out;
}

/**
 * A person's materialized overlays as candidates for one of that person's
 * runs: those of `granted` alone (the person's connections the run's workspace
 * is granted), each in the wire form its connection's tools carry in a run.
 *
 * A bound skill is guidance for one connection's tools, so it goes where those
 * tools go. A person's connection reaches a run only as a personal connector,
 * under a marker that sets its tools apart from a workspace connection of the
 * same server name; `wire` puts a bare name in that form. It is applied to
 * each pattern of the skill's tool-affinity, so only the person's own
 * connection's tools deliver the skill. A pattern outside its server's
 * namespace binds nothing here.
 *
 * The candidate's name is {@link personalConnectorSkillName}: the store's own
 * key for the file, a connection and a skill name. One name is one delivery,
 * one catalog line and one mute, so two of a person's connections whose skills
 * share a name stay two skills, and neither is the workspace's overlay of the
 * same skill.
 */
export function readPersonalConnectorSkillCandidates(
  connectorSkillsDir: string,
  granted: readonly string[],
  wire: (name: string) => string,
): ConnectorSkillCandidate[] {
  if (granted.length === 0 || !existsSync(connectorSkillsDir)) return [];
  const out: ConnectorSkillCandidate[] = [];
  // Only the granted connections' files are read: an ungranted one's reach no run.
  for (const { serverName, skill } of iterConnectorOverlays(connectorSkillsDir, new Set(granted))) {
    if (!skill.body.trim()) continue;
    const affinity = boundAffinity(serverName, skill.manifest.toolAffinity)
      .filter((pattern) => pattern.startsWith(`${serverName}__`))
      .map(wire);
    out.push({
      ...candidateOf(skill, affinity),
      name: personalConnectorSkillName(wire(serverName), skill.manifest.name),
    });
  }
  return out;
}

/**
 * The name a run gives a personal connection's bound skill:
 * `<wire source>:<skill>`, as in `my_gmail:drafting`. The wire source is the
 * connection's own name under the personal marker, which no on-disk skill name
 * and no workspace source can carry, and neither half holds a `:`.
 */
export function personalConnectorSkillName(wireSource: string, skillName: string): string {
  return `${wireSource}:${skillName}`;
}

/** One materialized overlay as a candidate bound to `toolAffinity`. */
function candidateOf(skill: Skill, toolAffinity: string[]): ConnectorSkillCandidate {
  return {
    name: skill.manifest.name,
    ...(skill.manifest.description ? { description: skill.manifest.description } : {}),
    body: skill.body,
    scope: CONNECTOR_SKILL_SCOPE,
    toolAffinity,
    priority: skill.manifest.priority,
  };
}

/**
 * Remove every materialized overlay for `serverName` and the (now-empty) server
 * dir. No-op when the dir is absent. Best-effort: a non-empty dir after file
 * removal (an unexpected stray entry) is left in place rather than throwing.
 */
export function removeConnectorSkillsForServer(
  connectorSkillsDir: string,
  serverName: string,
): void {
  const serverDir = join(connectorSkillsDir, serverName);
  if (!existsSync(serverDir)) return;
  for (const entry of safeReadDir(serverDir)) {
    if (entry.isFile()) unlinkSync(join(serverDir, entry.name));
  }
  try {
    rmdirSync(serverDir);
  } catch {
    // Non-empty (stray subdir) — leave it; the candidate loader only reads files.
  }
}

/** One materialized overlay, as surfaced by `manage_connectors list_bound_skills`. */
export interface ConnectorOverlayInfo {
  /** Bound server (the install's tool-namespace prefix). */
  server: string;
  /** Skill name (file basename). */
  name: string;
  /** Overlay description from frontmatter, when present. */
  description?: string;
  /** Provenance source ref, e.g. `plugin:gmail@nimblebrain:gmail`. */
  source?: string;
  /** The tool patterns the overlay is bound to, under the server's namespace. */
  toolAffinity: string[];
  /** Absolute path to the materialized file. */
  path: string;
}

/**
 * Enumerate every materialized overlay under `connectorSkillsDir` with its
 * provenance, for the `list_bound_skills` surface. Returns `[]` for a missing
 * dir; a file that fails to parse is skipped.
 */
export function listConnectorOverlays(connectorSkillsDir: string): ConnectorOverlayInfo[] {
  if (!existsSync(connectorSkillsDir)) return [];
  const out: ConnectorOverlayInfo[] = [];
  for (const { serverName, path, skill } of iterConnectorOverlays(connectorSkillsDir)) {
    out.push({
      server: serverName,
      name: skill.manifest.name,
      ...(skill.manifest.description ? { description: skill.manifest.description } : {}),
      ...(skill.manifest.provenance?.source ? { source: skill.manifest.provenance.source } : {}),
      toolAffinity: boundAffinity(serverName, skill.manifest.toolAffinity),
      path,
    });
  }
  return out;
}

/**
 * A materialized overlay's tool-affinity: the one stamped at materialize (an
 * empty list for an overlay bound to no tool), or `<server>__*` for a file that
 * carries none.
 */
function boundAffinity(serverName: string, stamped: string[] | undefined): string[] {
  return stamped ?? [`${serverName}__*`];
}

function safeReadDir(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** True when a dir entry is a regular `*.md` file (case-insensitive). */
function isMarkdownFile(entry: Dirent): boolean {
  return entry.isFile() && entry.name.toLowerCase().endsWith(".md");
}

/**
 * One overlay file, or null when it cannot be read as a skill. A file that
 * throws while parsing (frontmatter that is not YAML) is skipped like one that
 * parses to nothing, so one bad file never fails a run or a listing.
 */
function readOverlay(path: string): Skill | null {
  try {
    return parseSkillFile(path, { cap: false });
  } catch (err) {
    log.warn(
      `[skill] unreadable overlay ${path} — skipped: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/**
 * Yield each parseable `<server>/<skill>.md` overlay under `connectorSkillsDir`,
 * of the servers in `only` when given.
 */
function* iterConnectorOverlays(connectorSkillsDir: string, only?: ReadonlySet<string>) {
  for (const server of safeReadDir(connectorSkillsDir)) {
    if (!server.isDirectory() || (only && !only.has(server.name))) continue;
    const serverDir = join(connectorSkillsDir, server.name);
    for (const entry of safeReadDir(serverDir)) {
      if (!isMarkdownFile(entry)) continue;
      const path = join(serverDir, entry.name);
      const skill = readOverlay(path);
      if (!skill) continue;
      yield { serverName: server.name, path, skill };
    }
  }
}
