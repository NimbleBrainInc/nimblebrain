import type { ConnectedAccountIdentity } from "../connectors/providers/managed-provider.ts";
import type { PlacementDeclaration, PlacementEntry } from "../connectors/runtime/types.ts";
import type {
  Plugin,
  PluginAccount,
  PluginApp,
  PluginServerStatus,
  PluginSkill,
  PluginsListOutput,
} from "../platform/schemas/plugins.ts";
import {
  boundConnectorOf,
  connectionOf,
  type InstalledPluginRecord,
  type InstalledPluginSkill,
  isUpdate,
  pluginNameOf,
} from "../plugins/installed/record.ts";
import { managedPoolSkillName, managedSkillPlugin } from "../skills/managed-skills.ts";

/**
 * The plugin listing (`manage_connectors` `list_plugins`), read from the
 * installed-plugin records (ADR-0077): each record of the workspace is a
 * workspace plugin and each record of the caller's is a person's plugin,
 * granted here or not (ADR-0069), with the connections it lists that are
 * installed and the skills it owns. A record lists as a plugin whether or not
 * it has a connection, since a catalog may list a skill on its own. A
 * connector no record names (one added by URL, or a catalog install adoption
 * left plain) is listed as a plugin of its own, with one server. Nothing opens
 * an archive.
 *
 * Pure: the handler reads the facts through the code paths the other actions
 * use (`list_installed`, `list_personal_connectors`, `list_bound_skills`, the
 * owners' skill pools, the placement registry) and this shapes them.
 */

/** What the listing needs of one connector, from `list_installed` or `list_personal_connectors`. */
export interface ConnectorFacts {
  serverName: string;
  displayName: string;
  /** What the connector does: its catalog entry's description. */
  description?: string | null;
  iconUrl?: string;
  status: PluginServerStatus;
  statusReason?: string;
  /** The account the connection is signed in as, when its sign-in recorded one. */
  identity?: ConnectedAccountIdentity;
}

/** A personal connector, with the workspaces its owner granted it to. */
export interface PersonalConnectorFacts extends ConnectorFacts {
  grantedWorkspaces: readonly string[];
  /**
   * The views its server places (the catalog's host block for it, else the
   * one its install stored), sanitized. Not registered in any workspace's
   * placements: a personal connector is never composed into a workspace.
   */
  placements?: readonly PlacementDeclaration[];
}

/** A skill bound to a connection, as its owner's store holds it (a workspace's: `list_bound_skills`). */
export interface BoundSkillFacts {
  server: string;
  name: string;
  description?: string;
  /** An overlay's provenance source: `plugin:<address>:<skill>` for a managed one. */
  source?: string;
}

/** An unbound managed skill as its owner's skill pool holds it. */
export interface PoolSkillFacts {
  /** The name it loads under: `managedPoolSkillName(address, skill)`. */
  name: string;
  description?: string;
}

/** How a listing entry shows an installed plugin, by its address, when its catalog still lists it. */
export interface PluginDisplay {
  displayName: string;
  description?: string;
  iconUrl?: string;
}

export interface PluginListingFacts {
  wsId: string;
  workspace: readonly ConnectorFacts[];
  personal: readonly PersonalConnectorFacts[];
  /** The workspace's installed-plugin records, in install order. */
  workspaceRecords?: readonly InstalledPluginRecord[];
  /** The caller's installed-plugin records, in install order. */
  personalRecords?: readonly InstalledPluginRecord[];
  /** Display fields by plugin address, from the catalogs' listings. */
  displays?: ReadonlyMap<string, PluginDisplay>;
  /** The addresses of installed plugins their catalog no longer offers. */
  notOffered?: ReadonlySet<string>;
  /**
   * The digest each installed plugin's catalog lists it at now, by address;
   * absent for one whose listing could not be read or names no digest.
   */
  listedDigests?: ReadonlyMap<string, string>;
  overlays: readonly BoundSkillFacts[];
  /** The caller's own plugins' bound skills, from the caller's store. */
  personalOverlays?: readonly BoundSkillFacts[];
  published: readonly BoundSkillFacts[];
  /** The workspace's unbound managed skills, from its pool. */
  workspacePool?: readonly PoolSkillFacts[];
  /** The caller's unbound managed skills, from their pool. */
  personalPool?: readonly PoolSkillFacts[];
  /** The workspace's placements (`PlacementRegistry.forWorkspace`). */
  placements: readonly PlacementEntry[];
}

export function projectPlugins(facts: PluginListingFacts): PluginsListOutput {
  const workspace = grouped(facts.workspace, facts.workspaceRecords ?? [], facts.displays);
  const workspacePlugins = workspace.map(
    (g): Plugin => ({
      id: g.record
        ? `workspace:plugin:${g.record.address}`
        : `workspace:${g.connectors[0]?.serverName}`,
      ...g.display,
      ...recordFlags(g, facts),
      owner: { kind: "workspace" },
      granted: true,
      servers: g.connectors.map(serverOf),
      skills: [
        // A record says which skills its plugin owns, so a connection two
        // plugins share lists a bound skill under its owner alone. A
        // connector no record names has only what its store holds.
        ...(g.record
          ? ownedSkills(
              g.record,
              { overlays: facts.overlays, pool: facts.workspacePool },
              new Set(g.connectors.map((c) => c.serverName)),
            )
          : g.connectors.flatMap((c) => boundSkills("overlay", c.serverName, facts.overlays))),
        ...g.connectors.flatMap((c) => boundSkills("published", c.serverName, facts.published)),
      ],
      apps: g.connectors.flatMap((c) => appsOf(c, facts)),
    }),
  );
  // A personal connector's skills and views are its owner's, never the
  // workspace's: the workspace's overlays, published skills and placements
  // are keyed by its own connectors, whose server name a personal one may
  // share. A person's plugin lists the skills its record names that reach
  // here: an unbound one loads from its owner's pool in every workspace they
  // are in, granted here or not, and a bound one goes where its connection's
  // tools go, so it is listed where that connection is granted. Its apps come
  // from its own placements, and only where it is granted, since a view of a
  // plugin that does not act here cannot render here. A person's plugin acts
  // here when every connection it has here is granted.
  const personal = grouped(facts.personal, facts.personalRecords ?? [], facts.displays);
  const personalPlugins = personal.map((g): Plugin => {
    const granted = g.connectors.every((c) => c.grantedWorkspaces.includes(facts.wsId));
    return {
      id: g.record ? `person:plugin:${g.record.address}` : `person:${g.connectors[0]?.serverName}`,
      ...g.display,
      ...recordFlags(g, facts),
      owner: { kind: "person" },
      granted,
      servers: g.connectors.map(serverOf),
      skills: g.record
        ? ownedSkills(
            g.record,
            { overlays: facts.personalOverlays ?? [], pool: facts.personalPool },
            grantedHere(g.connectors, facts.wsId),
          )
        : [],
      apps: granted ? g.connectors.flatMap(personalAppsOf) : [],
    };
  });
  return { wsId: facts.wsId, plugins: [...workspacePlugins, ...personalPlugins] };
}

/**
 * What a plugin's record and its catalog say about it: its address, and
 * whether it is required, no longer offered, or has an update.
 */
function recordFlags(
  g: Group<ConnectorFacts>,
  facts: Pick<PluginListingFacts, "notOffered" | "listedDigests">,
): Pick<Plugin, "address" | "required" | "noLongerOffered" | "updateAvailable"> {
  const record = g.record;
  if (!record) return {};
  const listed = { digest: facts.listedDigests?.get(record.address) };
  return {
    address: record.address,
    ...(record.required ? { required: true } : {}),
    ...(facts.notOffered?.has(record.address) ? { noLongerOffered: true } : {}),
    ...(isUpdate(record, listed) ? { updateAvailable: true } : {}),
  };
}

/** One listed plugin: a record and its connections here, or one connector no record names. */
interface Group<C extends ConnectorFacts> {
  record?: InstalledPluginRecord;
  connectors: C[];
  display: Pick<Plugin, "displayName" | "description" | "iconUrl">;
}

/**
 * Each record in install order, with the installed connections it names, then
 * each connector no record names on its own. A connection two plugins share is
 * listed under both. A record lists whatever it names: one with no connection
 * here (a skill on its own) is a plugin with no server.
 */
function grouped<C extends ConnectorFacts>(
  connectors: readonly C[],
  records: readonly InstalledPluginRecord[],
  displays: ReadonlyMap<string, PluginDisplay> | undefined,
): Group<C>[] {
  const claimed = new Set<string>();
  const groups: Group<C>[] = [];
  for (const record of records) {
    const names = record.connectors.map(connectionOf);
    const mine = connectors.filter((c) => names.includes(c.serverName));
    for (const c of mine) claimed.add(c.serverName);
    groups.push({
      record,
      connectors: mine,
      display: recordDisplay(record, mine, displays?.get(record.address)),
    });
  }
  for (const c of connectors) {
    if (!claimed.has(c.serverName)) groups.push({ connectors: [c], display: displayOf(c) });
  }
  return groups;
}

/**
 * How a record's plugin shows. One connection is the plugin to the person, so
 * it shows as itself; several show as the catalog's entry, else as the first.
 * With no connection the entry is all there is, and a plugin no catalog lists
 * now is named by its address.
 */
function recordDisplay(
  record: InstalledPluginRecord,
  mine: readonly ConnectorFacts[],
  listed: PluginDisplay | undefined,
): Group<ConnectorFacts>["display"] {
  const first = mine[0];
  if (!first) return displayOf(listed ?? { displayName: pluginNameOf(record.address) });
  return displayOf(mine.length === 1 || !listed ? first : listed);
}

function displayOf(c: ConnectorFacts | PluginDisplay): Group<ConnectorFacts>["display"] {
  return {
    displayName: c.displayName,
    ...(c.description ? { description: c.description } : {}),
    ...(c.iconUrl ? { iconUrl: c.iconUrl } : {}),
  };
}

function serverOf(c: ConnectorFacts): Plugin["servers"][number] {
  return {
    serverName: c.serverName,
    status: c.status,
    ...(c.statusReason ? { statusReason: c.statusReason } : {}),
    account: accountOf(c.identity),
  };
}

/** The display fields of a recorded identity, and nothing else it may carry. */
export function accountOf(identity: ConnectedAccountIdentity | undefined): PluginAccount | null {
  if (!identity) return null;
  const account: PluginAccount = {};
  if (typeof identity.email === "string" && identity.email) account.email = identity.email;
  if (typeof identity.name === "string" && identity.name) account.name = identity.name;
  return account.email || account.name ? account : null;
}

/** The skills of one kind bound to a workspace connection. */
function boundSkills(
  kind: "overlay" | "published",
  serverName: string,
  skills: readonly BoundSkillFacts[],
): PluginSkill[] {
  return skills
    .filter((s) => s.server === serverName)
    .map(
      (s): PluginSkill => ({
        name: s.name,
        ...(s.description ? { description: s.description } : {}),
        kind,
        serverName,
      }),
    );
}

/** An owner's materialized skills, where a listed skill's description is read. */
interface OwnerSkillFacts {
  /** The owner's bound skills, by connection. */
  overlays: readonly BoundSkillFacts[];
  /** The owner's unbound managed skills. */
  pool: readonly PoolSkillFacts[] | undefined;
}

/**
 * The skills a record names, in its order: its connection's overlay for a
 * bound one, else an unbound skill. The record says each is the plugin's. A
 * bound skill is listed only for a connection in `reaches`, the ones whose
 * tools deliver it here: a workspace's installed connections, or a person's
 * that are granted here. Otherwise nothing delivers it, and the plugin lists
 * no server to name it by. Its description is read from the overlay this
 * plugin materialized in its owner's store. A connection holds one file per
 * skill name, so a file another plugin wrote under the same name is that
 * plugin's and describes nothing here.
 */
function ownedSkills(
  record: InstalledPluginRecord,
  owner: OwnerSkillFacts,
  reaches: ReadonlySet<string>,
): PluginSkill[] {
  return record.skills.flatMap((skill): PluginSkill[] => {
    const connector = boundConnectorOf(record, skill);
    if (!connector) return [unboundSkill(record, skill, owner.pool)];
    const serverName = connectionOf(connector);
    if (!reaches.has(serverName)) return [];
    const description = owner.overlays.find(
      (o) =>
        o.server === serverName &&
        o.name === skill.name &&
        managedSkillPlugin(o.source) === record.address,
    )?.description;
    return [
      {
        name: skill.name,
        ...(description ? { description } : {}),
        kind: "overlay",
        serverName,
      },
    ];
  });
}

/** The personal connections their owner granted to workspace `wsId`. */
function grantedHere(connectors: readonly PersonalConnectorFacts[], wsId: string): Set<string> {
  return new Set(
    connectors.filter((c) => c.grantedWorkspaces.includes(wsId)).map((c) => c.serverName),
  );
}

function unboundSkill(
  record: InstalledPluginRecord,
  skill: InstalledPluginSkill,
  pool: readonly PoolSkillFacts[] | undefined,
): PluginSkill {
  const name = managedPoolSkillName(record.address, skill.name);
  const description = pool?.find((s) => s.name === name)?.description;
  return { name: skill.name, ...(description ? { description } : {}), kind: "unbound" };
}

/**
 * The views a connector places among the workspace's apps: its `sidebar.<group>`
 * placements, which the shell lists as apps (`workspaceApps` in
 * `web/src/lib/workspace-apps.ts`). Bare `sidebar` is core nav and
 * `sidebar.bottom` the utility tray; neither is an app.
 */
function appsOf(c: ConnectorFacts, facts: PluginListingFacts): PluginApp[] {
  return facts.placements
    .filter((p) => p.serverName === c.serverName && p.wsId === facts.wsId && isAppSlot(p.slot))
    .sort((a, b) => a.priority - b.priority)
    .map(
      (p): PluginApp => ({
        label: p.label || c.displayName,
        serverName: p.serverName,
        resourceUri: p.resourceUri,
        ...(p.route ? { route: p.route } : {}),
      }),
    );
}

/** Whether a placement's slot lists it as an app: `sidebar.<group>`, not core nav or the tray. */
function isAppSlot(slot: string): boolean {
  return slot.startsWith("sidebar.") && !slot.startsWith("sidebar.bottom");
}

/**
 * The views a granted personal connector's server places, by the same slot rule
 * as a workspace connector's. No `route`: a route opens through the workspace's
 * placement registry, which never holds a personal connector's views, so the
 * view is named here and opens where a tool result places it.
 */
function personalAppsOf(c: PersonalConnectorFacts): PluginApp[] {
  return (c.placements ?? [])
    .filter((p) => isAppSlot(p.slot))
    .sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100))
    .map(
      (p): PluginApp => ({
        label: p.label || c.displayName,
        serverName: c.serverName,
        resourceUri: p.resourceUri,
      }),
    );
}
