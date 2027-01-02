/**
 * The installed-plugin record (ADR-0077): one per install per owner, saying
 * exactly what the install produced. Uninstall removes what it lists, update
 * replaces it, and nothing finds a plugin's parts again by opening an archive.
 *
 * It is stored beside the owner's connectors, under the same persistence:
 * `workspace.json#plugins` for a workspace (`WorkspaceStore`), and
 * `users/<id>/connectors.json#plugins` for a person (`IdentityConnectorStore`).
 * Both are read-modify-write with an atomic rename under the owner's record
 * chain (`serializePerWorkspace`, `serializePerPerson`), the one every
 * connector write to that file takes, and both keep install order, which
 * decides who supplies a shared connection next (`supplierOf`).
 */

import type { CatalogOwner } from "../../connectors/catalog/binding.ts";
import type { ServerDetail } from "../../connectors/catalog/server-detail.ts";
import { slugifyServerName } from "../../connectors/runtime/paths.ts";
import type { ConnectorRef } from "../../connectors/runtime/types.ts";
import { IdentityConnectorStore } from "../../identity/connector-store.ts";
import { serializePerWorkspace } from "../../workspace/serialize.ts";
import type { WorkspaceStore } from "../../workspace/workspace-store.ts";
import type { ConversationStarter } from "../extension.ts";

/** Who a plugin is installed for (ADR-0069): a workspace, or one person. */
export type PluginOwner = CatalogOwner;

/** Whether two owners are the same workspace or the same person. */
export function sameOwner(a: PluginOwner, b: PluginOwner): boolean {
  if (a.kind === "workspace") return b.kind === "workspace" && a.wsId === b.wsId;
  return b.kind === "person" && a.userId === b.userId;
}

/** One server a plugin names, and the connection it uses. */
export interface InstalledPluginConnector {
  /** The server's key in the plugin. */
  key: string;
  /** Its registry name (`com.notion/mcp`): the connection is `slugifyServerName(name)`. */
  name: string;
  /**
   * The server's record as the verified artifact carried it. A connection two
   * plugins name reads the record of its supplier (`supplierOf`).
   */
  server: ServerDetail;
}

/** One managed skill a plugin produced. */
export interface InstalledPluginSkill {
  /** The name it was materialized under: its `SKILL.md` name, which is its folder's. */
  name: string;
  /** The server key it binds to, when it names one: it is then that connection's skill. */
  server?: string;
  /** sha256 (hex) of the `SKILL.md` it was materialized from. */
  sha: string;
}

export interface InstalledPluginRecord {
  /** `name@catalog`, the address it was installed by. */
  address: string;
  /** The digest of the artifact fetched (`sha256:<hex>`): what this install is pinned to. */
  digest: string;
  /** The listing entry's type: a plugin, or a bare connector or skill packaged as one. */
  type: string;
  installedAt: string;
  /** When an update last replaced what it owns. */
  updatedAt?: string;
  connectors: InstalledPluginConnector[];
  skills: InstalledPluginSkill[];
  /** What a host offers someone who has the plugin and does not know what to ask. */
  starters: ConversationStarter[];
  /**
   * A `required` catalog lists it (ADR-0076), so it is in every workspace: no
   * person uninstalls it, and the required reconcile removes it when its
   * catalog no longer lists it. A workspace's records only.
   */
  required?: true;
  /**
   * The workspaces its owner turned it on in (ADR-0069), for a person's plugin
   * with no connection to grant (`personalPluginGranted`). It is part of the
   * install, so it goes with it: nothing can grant a plugin that is not
   * installed, and no grant outlives one. Written only by
   * `IdentityConnectorStore`, which keeps it when an update replaces the record.
   */
  grantedIn?: string[];
}

/** A plugin's name in its catalog: its address before `@`. */
export function pluginNameOf(address: string): string {
  const at = address.lastIndexOf("@");
  return at > 0 ? address.slice(0, at) : address;
}

/** A connector's lifecycle key, from its registry name. */
export function connectionOf(connector: Pick<InstalledPluginConnector, "name">): string {
  return slugifyServerName(connector.name);
}

/**
 * `record`'s connector for connection `serverName`. By connection, as every
 * comparison between records is: two registry names can share one.
 */
export function connectorFor<R extends Pick<InstalledPluginRecord, "connectors">>(
  record: R,
  serverName: string,
): R["connectors"][number] | undefined {
  return record.connectors.find((c) => connectionOf(c) === serverName);
}

/**
 * The plugin whose server record a connection runs on (ADR-0077, *Several
 * catalogs side by side*), of `records` in install order: the one the
 * connection says supplies it. A connection that names none, or one that is
 * gone, is supplied by the plugin that created it, else by the first that
 * names its server. Undefined when none names it.
 */
export function supplierOf<
  R extends Pick<InstalledPluginRecord, "address"> & {
    connectors: ReadonlyArray<Pick<InstalledPluginConnector, "name">>;
  },
>(
  ref: Pick<ConnectorRef, "serverName" | "suppliedBy" | "installedBy">,
  records: readonly R[],
): R | undefined {
  const naming = records.filter((r) =>
    r.connectors.some((c) => connectionOf(c) === ref.serverName),
  );
  return (
    naming.find((r) => r.address === ref.suppliedBy) ??
    naming.find((r) => r.address === ref.installedBy) ??
    naming[0]
  );
}

/** What one owner has stored: its connectors, and the plugins that name them. */
export interface OwnerInstalls {
  connectors: ConnectorRef[];
  plugins: readonly InstalledPluginRecord[];
}

/**
 * Every server record an owner's plugins carry, with each connection's
 * supplier before the other plugins that name it (`supplierOf`), since the
 * connector list takes the first record of a server. `pending` are the records
 * an install or update is connecting with: an update's stand in for the stored
 * ones of the same plugin, and an install's follow them all.
 */
export function serverRecordsOf(
  { connectors, plugins }: OwnerInstalls,
  pending: ReadonlyArray<{ address: string; detail: ServerDetail }>,
): Array<{ address: string; detail: ServerDetail }> {
  const details = new Map<string, ServerDetail[]>(
    plugins.map((p) => [p.address, p.connectors.map((c) => c.server)]),
  );
  for (const { address } of pending) details.set(address, []);
  for (const { address, detail } of pending) details.get(address)?.push(detail);
  const records = [...details].map(([address, servers]) => ({ address, connectors: servers }));
  const suppliers = new Map(
    connectors.map((ref) => [ref.serverName, supplierOf(ref, records)?.address]),
  );
  const all = records.flatMap((r) =>
    r.connectors.map((detail) => ({ address: r.address, detail })),
  );
  const supplies = (e: (typeof all)[number]) => suppliers.get(connectionOf(e.detail)) === e.address;
  return [...all.filter(supplies), ...all.filter((e) => !supplies(e))];
}

/**
 * The connector a record's skill is bound to: the one whose key the skill
 * names. None for a skill that names no server, or a key its plugin has no
 * server for; that skill is unbound and loads from its owner's skill pool.
 */
export function boundConnectorOf(
  record: Pick<InstalledPluginRecord, "connectors">,
  skill: Pick<InstalledPluginSkill, "server">,
): InstalledPluginConnector | undefined {
  return skill.server ? record.connectors.find((c) => c.key === skill.server) : undefined;
}

/**
 * Whether a listing entry is an update to an installed record (ADR-0077,
 * "Updates"): it names a digest, and not the one the record is pinned to. An
 * entry naming no digest cannot be installed, so it is never an update.
 */
export function isUpdate(
  record: Pick<InstalledPluginRecord, "digest">,
  listed: { digest?: string | undefined },
): boolean {
  return listed.digest !== undefined && listed.digest !== record.digest;
}

/** The records of one owner, read and written beside that owner's connectors. */
export interface PluginRecordStore {
  list(owner: PluginOwner): Promise<InstalledPluginRecord[]>;
  get(owner: PluginOwner, address: string): Promise<InstalledPluginRecord | null>;
  /** Replace the record of the same address in place, else append it. */
  put(owner: PluginOwner, record: InstalledPluginRecord): Promise<void>;
  remove(owner: PluginOwner, address: string): Promise<boolean>;
}

export function createPluginRecordStore(deps: {
  workspaces: WorkspaceStore;
  workDir: string;
}): PluginRecordStore {
  const identity = new IdentityConnectorStore({ workDir: deps.workDir });

  const list = async (owner: PluginOwner): Promise<InstalledPluginRecord[]> => {
    if (owner.kind === "person") return identity.listPlugins(owner.userId);
    return (await deps.workspaces.get(owner.wsId))?.plugins ?? [];
  };

  return {
    list,
    get: async (owner, address) => (await list(owner)).find((r) => r.address === address) ?? null,
    put: async (owner, record) => {
      if (owner.kind === "person") return identity.putPlugin(owner.userId, record);
      await serializePerWorkspace(owner.wsId, async () => {
        const ws = await deps.workspaces.get(owner.wsId);
        if (!ws) throw new Error(`Workspace "${owner.wsId}" not found.`);
        const plugins = [...(ws.plugins ?? [])];
        const i = plugins.findIndex((p) => p.address === record.address);
        if (i >= 0) plugins[i] = record;
        else plugins.push(record);
        await deps.workspaces.update(owner.wsId, { plugins });
      });
    },
    remove: async (owner, address) => {
      if (owner.kind === "person") return identity.removePlugin(owner.userId, address);
      return serializePerWorkspace(owner.wsId, async () => {
        const plugins = (await deps.workspaces.get(owner.wsId))?.plugins ?? [];
        const next = plugins.filter((p) => p.address !== address);
        if (next.length === plugins.length) return false;
        await deps.workspaces.update(owner.wsId, { plugins: next });
        return true;
      });
    },
  };
}
