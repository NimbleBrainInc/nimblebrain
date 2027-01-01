/**
 * Installing, uninstalling and updating a catalog item (ADR-0077): the one
 * install path for a plugin, a bare connector and a bare skill, and the
 * installed-plugin record that says what each produced.
 *
 * **Install** of `name@catalog`, in the ADR's order:
 *
 * 1. the entry, from the cached listing (`CatalogListings`);
 * 2. its artifact, fetched or taken inline and verified against `digest`
 *    (`obtainArtifact`, cached by digest);
 * 3. its manifest, validated, a `stdio` server refused (`readArtifact`);
 * 4. each server's record from the artifact, connected through the connector
 *    install path that exists for every catalog install (`ConnectorOps.connect`:
 *    the OAuth, DCR, static-client and broker flows unchanged), the connection
 *    marked with the plugin's address (`ConnectorRef.installedBy`). A server
 *    this owner already has connected by a plugin is reused, never connected
 *    twice;
 * 5. its skills, materialized as managed skills;
 * 6. its conversation starters, kept on the record;
 * 7. the record, written last.
 *
 * **Crash-safe by idempotence.** Every step before the record converges when
 * run again: a connection the plugin created is reused, a skill's file is
 * rewritten in place. So an install that stops between steps leaves no record,
 * and installing again finishes it and writes the record; nothing is
 * half-owned.
 *
 * **One lifecycle operation per owner at a time.** Install, uninstall and
 * update each read the owner's records to decide what to connect, keep or
 * remove, so two overlapping ones would decide on a stale read; they run in
 * turn per owner (`oneAtATime`). Each record and connector write also holds
 * the owner's record chain (`src/workspace/serialize.ts`), shared with every
 * other writer of that file.
 *
 * **Uninstall** removes exactly what the record lists: each connection no
 * other plugin of the owner names, and the managed skills. A connection
 * another plugin names stays, and its server record is then that plugin's
 * (the first remaining in the owner's install order): when this plugin
 * supplied it, the connection moves to that record's settings first, and signs
 * in again when they differ (`handOver`). The record goes last, so an
 * uninstall that stops can be run again.
 *
 * **Update** is an admin's act when the listing's digest differs from the
 * record's: the new artifact is fetched and verified, what the plugin owns is
 * replaced, and the record is rewritten. Nothing updates on its own. A
 * connection whose server record this plugin supplies follows the new record:
 * when its endpoint, auth client or scopes change, the connection is rewritten
 * and signs in again, since its credentials belong to the old settings. A
 * connection another plugin supplies is left as that plugin's record says.
 *
 * **Required.** An item of a `required` catalog installed into a workspace is
 * marked `required` on its record, whoever installed it. A person's uninstall
 * of it is refused; only the required reconcile (`plugin-required.ts`), which
 * keeps every workspace's required items present, removes it. A person cannot
 * install one for themselves: it is already in every workspace they are in.
 *
 * A connector its owner added is never a plugin's: it carries no
 * `installedBy`, gets no record, and a plugin whose server would land on it is
 * refused rather than adopting it, even at the same URL. Uninstall never
 * removes one.
 */

import { createHash } from "node:crypto";
import { join } from "node:path";
import type { ListedEntry } from "../catalogs/listing.ts";
import type { CatalogPolicy } from "../config/catalogs.ts";
import { projectServerDetailToCatalogListing } from "../connectors/catalog/projection.ts";
import type { ServerDetail } from "../connectors/catalog/server-detail.ts";
import type { CatalogListing } from "../connectors/catalog/types.ts";
import { catalogIdFor } from "../connectors/runtime/in-band-auth-errors.ts";
import { serverNameFromRef } from "../connectors/runtime/paths.ts";
import type { ConnectorRef } from "../connectors/runtime/types.ts";
import { IdentityConnectorStore } from "../identity/connector-store.ts";
import { log } from "../observability/log.ts";
import {
  ArtifactError,
  obtainArtifact,
  type PluginContents,
  readArtifact,
} from "../plugins/installed/artifact.ts";
import { recordGrantedIn } from "../plugins/installed/grants.ts";
import {
  boundConnectorOf,
  connectionOf,
  type InstalledPluginRecord,
  type InstalledPluginSkill,
  isUpdate,
  type PluginOwner,
} from "../plugins/installed/record.ts";
import { textContent } from "../run/content-helpers.ts";
import type { ToolResult } from "../run/types.ts";
import type { Runtime } from "../runtime/runtime.ts";
import {
  managedSkillRoots,
  materializeManagedSkill,
  removeManagedSkill,
} from "../skills/managed-skills.ts";
import { keyedChain } from "../workspace/serialize.ts";
import { setPersonalGrant } from "./personal-grants.ts";

/** The acts on a plugin that are admitted one by one. */
export type PluginAct = "install" | "update" | "uninstall";

/** What plugin install needs from the connector install path, for one owner. */
export interface ConnectorOps {
  /** Null when the caller may take `act` on a plugin of `owner`, else the refusal. */
  admit(owner: PluginOwner, act: PluginAct): Promise<ToolResult | null>;
  /** The owner's connection named `serverName`, when it has one. */
  existing(owner: PluginOwner, serverName: string): Promise<ConnectorRef | null>;
  /**
   * Connect one server from its record's projection, marking a new connection
   * `installedBy`; `alreadyInstalled` when it was connected. With
   * `reconfigure`, an existing connection is moved to the projection's
   * connection settings (`reconnected` when it was); `previous` is the
   * server's listing as the plugin's current record projects it.
   */
  connect(
    owner: PluginOwner,
    listing: CatalogListing,
    opts: { installedBy: string; reconfigure: boolean; previous?: CatalogListing },
  ): Promise<ToolResult>;
  /**
   * Move the owner's existing connection to the settings `listing` projects,
   * for the plugin whose record now supplies it. Creates nothing and asks no
   * install permission: the server is connected and its plugin installed.
   * `previous` is the server's listing as the outgoing record projects it.
   */
  resupply(
    owner: PluginOwner,
    listing: CatalogListing,
    previous: CatalogListing | null,
  ): Promise<Resupplied>;
  /** Remove one connection, as the connector's own uninstall does. */
  disconnect(owner: PluginOwner, serverName: string): Promise<ToolResult>;
}

/** What moving a connection to another plugin's settings did. */
export interface Resupplied {
  /** Its settings changed and its sign-in is gone, so a person signs in again. */
  reconnected: boolean;
  /** Why the settings could not be applied; the connection is as it was. */
  refused?: string;
  /**
   * Start a connection nobody signs in to on its new settings, returning a
   * warning when it does not start. Run once the outgoing record is gone: until
   * then the connector list still answers with that record.
   */
  start?: () => Promise<string | undefined>;
}

export interface PluginInstallContext {
  runtime: Runtime;
  ops: ConnectorOps;
  /** Injectable fetch for the artifact; tests pass a fixture. */
  fetchImpl?: typeof fetch;
}

function err(code: string, message: string): ToolResult {
  return {
    content: textContent(message),
    structuredContent: { error: code, message },
    isError: true,
  };
}

function ownerFields(owner: PluginOwner): Record<string, unknown> {
  return owner.kind === "workspace"
    ? { scope: "workspace", wsId: owner.wsId }
    : { scope: "identity" };
}

/**
 * Re-derive live workspace connector UI placements after a plugin record
 * changes, so `instance.ui`, `PlacementRegistry`, and open web shells
 * (`placements.changed`) reflect the new record immediately without a restart.
 * The catalog id usage is recorded under follows it too: a connection kept
 * across two spellings of its server's name now belongs to the other one.
 */
async function reconcileWorkspaceUi(runtime: Runtime, owner: PluginOwner): Promise<void> {
  if (owner.kind !== "workspace") return;
  try {
    for (const instance of runtime.getLifecycle().getInstances()) {
      if (instance.wsId !== owner.wsId || !instance.ref?.installedBy) continue;
      // None also means the catalog could not be read, so the last id stays.
      const catalogId = await catalogIdFor(instance.ref, owner);
      if (catalogId) instance.catalogId = catalogId;
    }
    await runtime.reconcileCatalogUi(owner.wsId);
  } catch (err) {
    log.warn("[plugins] workspace UI reconcile failed", {
      wsId: owner.wsId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** The policy of the configured catalog named `catalog`, or null when none is configured. */
export function catalogPolicy(runtime: Runtime, catalog: string): CatalogPolicy | null {
  return (
    runtime
      .getCatalogListings()
      .catalogs()
      .find((c) => c.name === catalog)?.policy ?? null
  );
}

/** Whether `entry` installs into `owner` as a required item. */
function requiredFor(runtime: Runtime, owner: PluginOwner, entry: ListedEntry): boolean {
  return owner.kind === "workspace" && catalogPolicy(runtime, entry.catalog) === "required";
}

/** The listing entry at `address`, from the catalogs' cached listings. */
export async function findListedEntry(
  runtime: Runtime,
  address: string,
): Promise<ListedEntry | null> {
  for (const snapshot of await runtime.getCatalogListings().snapshots()) {
    const entry = snapshot.entries.find((e) => e.address === address);
    if (entry) return entry;
  }
  return null;
}

/** The verified contents of `entry`'s artifact, or the refusal. */
async function fetchContents(
  ctx: PluginInstallContext,
  entry: ListedEntry,
): Promise<{ contents: PluginContents; digest: string } | ToolResult> {
  try {
    const { bytes, digest } = await obtainArtifact(entry, {
      cacheDir: join(ctx.runtime.getWorkDir(), "cache", "plugins"),
      ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
    });
    return { contents: readArtifact(entry, bytes), digest };
  } catch (e) {
    if (e instanceof ArtifactError) return err(e.code, e.message);
    throw e;
  }
}

/**
 * Why this plugin may not use the owner's connection for `listing`'s server,
 * or null when it may: there is none, it is one a plugin created and an
 * installed plugin names (a shared server), or this plugin created it (an
 * install that stopped before its record). A connection no plugin created is
 * the owner's own, whatever its URL, and adopting it would let an uninstall
 * remove what they made.
 */
async function conflict(
  ctx: PluginInstallContext,
  owner: PluginOwner,
  address: string,
  records: InstalledPluginRecord[],
  listing: CatalogListing,
): Promise<string | null> {
  const serverName = connectionOf({ name: listing.id });
  const existing = await ctx.ops.existing(owner, serverName);
  if (!existing) return null;
  if (!existing.installedBy) {
    return `a connector named "${serverName}" was added here by hand (at ${existing.url}), and a plugin never takes over a connector it did not create; remove it first to install this plugin's server`;
  }
  if (existing.installedBy === address) return null;
  if (records.some((r) => r.connectors.some((c) => connectionOf(c) === serverName))) return null;
  return `a connector named "${serverName}" was left by an unfinished install of ${existing.installedBy}; install that plugin again, or remove the connector first`;
}

/** Connect every server of `contents`; the first refusal stops the install. */
async function connectAll(
  ctx: PluginInstallContext,
  owner: PluginOwner,
  address: string,
  contents: PluginContents,
  records: InstalledPluginRecord[],
  reconfigure: (name: string) => { reconfigure: boolean; previous?: CatalogListing } = () => ({
    reconfigure: false,
  }),
): Promise<{ connected: Connected[] } | ToolResult> {
  const listings: Array<{ listing: CatalogListing; name: string }> = [];
  for (const server of contents.servers) {
    const listing = projectServerDetailToCatalogListing(server.detail);
    if (!listing)
      return err("INVALID", `${address}: its server "${server.key}" is not installable`);
    const why = await conflict(ctx, owner, address, records, listing);
    if (why) return err("SERVER_CONFLICT", `${address} cannot be installed: ${why}.`);
    listings.push({ listing, name: server.name });
  }
  const pending = contents.servers.map((s) => ({ address, detail: s.detail }));
  return ctx.runtime.withPendingServerRecords(owner, pending, async () => {
    const connected: Connected[] = [];
    for (const { listing, name } of listings) {
      const result = await ctx.ops.connect(owner, listing, {
        installedBy: address,
        ...reconfigure(name),
      });
      if (result.isError) return result;
      const sc = (result.structuredContent ?? {}) as Record<string, unknown>;
      connected.push({
        serverName: String(sc.serverName ?? connectionOf({ name: listing.id })),
        alreadyInstalled: sc.alreadyInstalled === true,
        reconnected: sc.reconnected === true,
        ...(typeof sc.warning === "string" ? { warning: sc.warning } : {}),
        ...(typeof sc.notice === "string" ? { notice: sc.notice } : {}),
      });
    }
    return { connected };
  });
}

interface Connected {
  serverName: string;
  alreadyInstalled: boolean;
  /** An update moved it to new connection settings; it signs in again. */
  reconnected: boolean;
  warning?: string;
  /** The connector's own words about what is now happening (its `on_ready`). */
  notice?: string;
}

const lifecycles = keyedChain();

/**
 * Run one install, uninstall, update or adoption of `owner`'s plugins at a
 * time: each decides from the owner's records.
 */
export function oneAtATime<T>(owner: PluginOwner, task: () => Promise<T>): Promise<T> {
  const key = owner.kind === "workspace" ? `workspace:${owner.wsId}` : `person:${owner.userId}`;
  return lifecycles.run(key, task);
}

/** Materialize `contents`' skills as managed skills of `owner`. */
export function materializeSkills(
  workDir: string,
  owner: PluginOwner,
  address: string,
  contents: PluginContents,
): InstalledPluginSkill[] {
  const roots = managedSkillRoots(workDir, owner);
  const now = new Date().toISOString();
  const out: InstalledPluginSkill[] = [];
  for (const skill of contents.skills) {
    const server = skill.server ? contents.servers.find((s) => s.key === skill.server) : undefined;
    const written = materializeManagedSkill({
      roots,
      address,
      skill: skill.name,
      body: skill.body,
      ...(server ? { serverName: connectionOf(server) } : {}),
      now,
    });
    if (!written) {
      log.warn(`[plugins] ${address}: skill "${skill.name}" does not parse and was not installed`);
      continue;
    }
    out.push({
      name: written.name,
      ...(skill.server ? { server: skill.server } : {}),
      sha: createHash("sha256").update(skill.body).digest("hex"),
    });
  }
  return out;
}

/** End every grant a person's plugin has by its address. */
async function endPluginGrants(
  runtime: Runtime,
  owner: PluginOwner,
  address: string,
): Promise<void> {
  if (owner.kind !== "person") return;
  const store = new IdentityConnectorStore({ workDir: runtime.getWorkDir() });
  const record = (await store.listPlugins(owner.userId)).find((p) => p.address === address);
  for (const wsId of record?.grantedIn ?? []) {
    await setPersonalGrant(runtime, owner.userId, { address }, wsId, false);
  }
}

/**
 * Before an update releases the last connections of a person's plugin, grant it
 * by its address where they have it on, since the address alone says so once
 * they are gone. While they are installed the address decides nothing, so this
 * turns nothing on. A plugin that has no connection already is left as it is.
 *
 * Its owner may turn it off at any point: a connection revoked before a grant is
 * written fails `stillOn`, and one revoked after takes the grant with it
 * (`handleRevokeConnector`).
 */
async function carryGrantsToAddress(
  runtime: Runtime,
  owner: PluginOwner,
  record: InstalledPluginRecord,
): Promise<void> {
  if (owner.kind !== "person") return;
  const { userId } = owner;
  const { address } = record;
  const { connectors } = new IdentityConnectorStore({ workDir: runtime.getWorkDir() }).readNow(
    userId,
  );
  const installed = new Set(connectors.map(serverNameFromRef));
  if (!record.connectors.some((c) => installed.has(connectionOf(c)))) return;
  const grantsNow = () => runtime.getPermissionStore().grantsNow(userId);
  const stillOn = (wsId: string) =>
    recordGrantedIn(record, { connectors, grants: grantsNow() }, wsId);

  await endPluginGrants(runtime, owner, address);
  for (const wsId of new Set(Object.values(grantsNow()).flat())) {
    if (!stillOn(wsId)) continue;
    await setPersonalGrant(runtime, userId, { address }, wsId, true, () => stillOn(wsId));
  }
}

/** Remove the managed skills `record` lists. */
function removeSkills(runtime: Runtime, owner: PluginOwner, record: InstalledPluginRecord): void {
  const roots = managedSkillRoots(runtime.getWorkDir(), owner);
  for (const skill of record.skills) {
    const connector = boundConnectorOf(record, skill);
    try {
      removeManagedSkill({
        roots,
        address: record.address,
        name: skill.name,
        ...(connector ? { serverName: connectionOf(connector) } : {}),
      });
    } catch (e) {
      log.warn(`[plugins] ${record.address}: skill "${skill.name}" could not be removed: ${e}`);
    }
  }
}

function recordOf(
  entry: ListedEntry,
  digest: string,
  contents: PluginContents,
  skills: InstalledPluginSkill[],
  times: { installedAt: string; updatedAt?: string; required: boolean },
): InstalledPluginRecord {
  const { installedAt, updatedAt, required } = times;
  return {
    address: entry.address,
    digest,
    type: entry.type,
    installedAt,
    ...(updatedAt ? { updatedAt } : {}),
    connectors: contents.servers.map((s) => ({ key: s.key, name: s.name, server: s.detail })),
    skills,
    starters: contents.starters,
    ...(required ? { required: true as const } : {}),
  };
}

/** Install the item at `address` for `owner`. */
export function installPlugin(
  ctx: PluginInstallContext,
  owner: PluginOwner,
  address: string,
): Promise<ToolResult> {
  return oneAtATime(owner, () => installPluginNow(ctx, owner, address));
}

async function installPluginNow(
  ctx: PluginInstallContext,
  owner: PluginOwner,
  address: string,
): Promise<ToolResult> {
  const refused = await ctx.ops.admit(owner, "install");
  if (refused) return refused;
  const entry = await findListedEntry(ctx.runtime, address);
  if (!entry) {
    return err("NOT_IN_CATALOG", `"${address}" is not listed by any of this instance's catalogs.`);
  }
  if (owner.kind === "person" && catalogPolicy(ctx.runtime, entry.catalog) === "required") {
    return err(
      "REQUIRED",
      `${address} is required by this instance, so it is installed in every workspace already; it is not installed for one person.`,
    );
  }
  const store = ctx.runtime.getPluginRecords();
  const records = await store.list(owner);
  const prior = records.find((r) => r.address === address);
  if (prior && isUpdate(prior, entry)) {
    return err(
      "UPDATE_AVAILABLE",
      `${address} is installed at ${prior.digest}, and its catalog now lists ${entry.digest}. Update it with update_plugin.`,
    );
  }

  const fetched = await fetchContents(ctx, entry);
  if ("isError" in fetched) return fetched;
  const { contents, digest } = fetched;

  const connected = await connectAll(ctx, owner, address, contents, records);
  if ("isError" in connected) return connected;
  // Converge first, then write the record: a rerun of a stopped install lands here again.
  const skills = materializeSkills(ctx.runtime.getWorkDir(), owner, address, contents);
  const record = recordOf(entry, digest, contents, skills, {
    installedAt: prior?.installedAt ?? new Date().toISOString(),
    required: requiredFor(ctx.runtime, owner, entry),
  });
  await store.put(owner, record);
  await reconcileWorkspaceUi(ctx.runtime, owner);

  const alreadyInstalled = !!prior && connected.connected.every((c) => c.alreadyInstalled);
  return installedResult(owner, address, digest, connected.connected, skills, alreadyInstalled);
}

function installedResult(
  owner: PluginOwner,
  address: string,
  digest: string,
  connected: Array<{ serverName: string; warning?: string; notice?: string }>,
  skills: InstalledPluginSkill[],
  alreadyInstalled: boolean,
): ToolResult {
  const serverNames = connected.map((c) => c.serverName);
  const joined = (pick: (c: (typeof connected)[number]) => string | undefined) =>
    connected.map(pick).filter(Boolean).join(" ");
  const warning = joined((c) => c.warning);
  const notice = joined((c) => c.notice);
  const what = [
    serverNames.length > 0 ? `${serverNames.length} connector(s)` : "",
    skills.length > 0 ? `${skills.length} skill(s)` : "",
  ]
    .filter(Boolean)
    .join(" and ");
  const connect = serverNames.length > 0 ? " Connect it to authenticate." : "";
  return {
    content: textContent(
      `${alreadyInstalled ? "Already installed" : "Installed"} ${address}${what ? ` (${what})` : ""}.${connect}${notice ? ` ${notice}` : ""}${warning ? ` ${warning}` : ""}`,
    ),
    structuredContent: {
      ok: true,
      alreadyInstalled,
      address,
      ...(serverNames[0] ? { serverName: serverNames[0] } : {}),
      serverNames,
      skills: skills.map((s) => s.name),
      digest,
      ...ownerFields(owner),
      ...(warning ? { warning } : {}),
      ...(notice ? { notice } : {}),
    },
    isError: false,
  };
}

/** What handing connections over did, and what is left to do once the record is gone. */
interface HandOver {
  /** The connections that moved to new settings and need a new sign-in. */
  reconnected: string[];
  /** Start what moved and needs no sign-in, and give every warning, joined. */
  finish: () => Promise<string>;
}

/**
 * `record`'s connector for connection `serverName`. By connection, as every
 * comparison between records is: two registry names can share one.
 */
function connectorFor(
  record: InstalledPluginRecord,
  serverName: string,
): InstalledPluginRecord["connectors"][number] | undefined {
  return record.connectors.find((c) => connectionOf(c) === serverName);
}

/** Whether one of `records` uses connection `serverName`. */
function usesConnection(records: readonly InstalledPluginRecord[], serverName: string): boolean {
  return records.some((r) => connectorFor(r, serverName) !== undefined);
}

/**
 * The next plugin to supply the connection to server `name` once `record` no
 * longer does, with its server record; null when `record` did not supply it,
 * no other plugin names it, or no plugin created it (`createdBy`), which makes
 * it its owner's.
 */
function nextSupplier(
  record: InstalledPluginRecord,
  name: string,
  records: InstalledPluginRecord[],
  createdBy: string | undefined,
): { address: string; server: ServerDetail } | null {
  if (!createdBy) return null;
  const naming = records.flatMap((r) => {
    const server = connectorFor(r, connectionOf({ name }))?.server;
    return server ? [{ address: r.address, server }] : [];
  });
  const supplied = naming[0]?.address === record.address || createdBy === record.address;
  return (supplied && naming.find((n) => n.address !== record.address)) || null;
}

/**
 * Before `record` stops naming the servers `names`, move each connection it
 * supplied to the settings of the next plugin that names it, in install order
 * (ADR-0077, *Several catalogs side by side*). It supplied a connection when
 * it is the first record naming it, or the plugin that created it: a plugin
 * installed earlier can come to name a server later, by an update that leaves
 * the connection alone.
 *
 * Run before the record changes, so a stopped run does it again; a connection
 * already at the next plugin's settings is left signed in. Settings that
 * cannot be applied never stop the removal: the connection stays as it was,
 * and the warning says how to fix it.
 */
async function handOver(
  ctx: PluginInstallContext,
  owner: PluginOwner,
  record: InstalledPluginRecord,
  names: string[],
  records: InstalledPluginRecord[],
): Promise<HandOver> {
  const reconnected: string[] = [];
  const warnings: string[] = [];
  const starts: Array<() => Promise<string | undefined>> = [];
  for (const { name, server } of record.connectors.filter((c) => names.includes(c.name))) {
    const serverName = connectionOf({ name });
    const createdBy = (await ctx.ops.existing(owner, serverName))?.installedBy;
    const next = nextSupplier(record, name, records, createdBy);
    if (!next) continue;
    const listing = projectServerDetailToCatalogListing(next.server);
    const previous = projectServerDetailToCatalogListing(server);
    const moved: Resupplied = listing
      ? await ctx.ops.resupply(owner, listing, previous)
      : { reconnected: false, refused: "its server record is not installable." };
    if (moved.reconnected) reconnected.push(serverName);
    if (moved.start) starts.push(moved.start);
    if (moved.refused) {
      // Logged too: a removal the required reconcile makes has nobody to read its result.
      log.warn("[plugins] a shared connection keeps the removed plugin's settings", {
        ...ownerFields(owner),
        ...(owner.kind === "person" ? { userId: owner.userId } : {}),
        serverName,
        from: record.address,
        to: next.address,
        reason: moved.refused,
      });
      warnings.push(
        `${serverName} keeps the settings ${record.address} gave it, because those of ${next.address} could not be applied: ${moved.refused} Remove ${next.address} and install it again to use its settings.`,
      );
    }
  }
  return {
    reconnected,
    finish: async () => {
      for (const start of starts) {
        const warning = await start();
        if (warning) warnings.push(warning);
      }
      return warnings.join(" ");
    },
  };
}

/** Remove one connection this record lists unless `others` name it; reports what happened. */
async function releaseConnections(
  ctx: PluginInstallContext,
  owner: PluginOwner,
  names: string[],
  others: InstalledPluginRecord[],
): Promise<{ removed: string[]; kept: string[]; reports: ToolResult[] } | ToolResult> {
  const removed: string[] = [];
  const kept: string[] = [];
  const reports: ToolResult[] = [];
  for (const name of names) {
    const serverName = connectionOf({ name });
    if (usesConnection(others, serverName)) {
      kept.push(serverName);
      continue;
    }
    // A connection no plugin created is its owner's, whatever record names it.
    if (!(await ctx.ops.existing(owner, serverName))?.installedBy) continue;
    const result = await ctx.ops.disconnect(owner, serverName);
    if (result.isError) return result;
    removed.push(serverName);
    reports.push(result);
  }
  return { removed, kept, reports };
}

/** The fields every connection removal reports about itself, not about what it removed. */
const REMOVAL_IDENTITY_FIELDS = new Set(["ok", "scope", "serverName", "wsId"]);

/**
 * What removing each connection reported, merged into one: the secrets it
 * deleted, failed to delete or kept, and the grants it revoked, which the
 * uninstall notice reads. Lists are joined, counts summed, anything else is
 * the first removal's.
 */
function removalReport(reports: readonly ToolResult[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const report of reports) {
    for (const [key, value] of Object.entries(report.structuredContent ?? {})) {
      if (!REMOVAL_IDENTITY_FIELDS.has(key)) out[key] = mergeField(out[key], value, key in out);
    }
  }
  return out;
}

function mergeField(prior: unknown, value: unknown, present: boolean): unknown {
  if (Array.isArray(value)) return [...(Array.isArray(prior) ? prior : []), ...value];
  if (typeof value === "number") return (typeof prior === "number" ? prior : 0) + value;
  return present ? prior : value;
}

function reportText(report: ToolResult): string {
  return report.content
    .map((c) => (c.type === "text" ? c.text : ""))
    .filter(Boolean)
    .join(" ");
}

/**
 * Uninstall the plugin at `address` from `owner`. A required item is removed
 * only by the required reconcile (`asReconcile`), never at a person's request.
 */
export function uninstallPlugin(
  ctx: PluginInstallContext,
  owner: PluginOwner,
  address: string,
  opts: { asReconcile?: boolean } = {},
): Promise<ToolResult> {
  return oneAtATime(owner, () => uninstallPluginNow(ctx, owner, address, opts));
}

async function uninstallPluginNow(
  ctx: PluginInstallContext,
  owner: PluginOwner,
  address: string,
  opts: { asReconcile?: boolean },
): Promise<ToolResult> {
  const refused = await ctx.ops.admit(owner, "uninstall");
  if (refused) return refused;
  const store = ctx.runtime.getPluginRecords();
  const records = await store.list(owner);
  const record = records.find((r) => r.address === address);
  if (!record) return err("NOT_INSTALLED", `${address} is not installed here.`);
  if (record.required && !opts.asReconcile) {
    return err(
      "REQUIRED",
      `${address} is required in every workspace by this instance's operator, so it cannot be uninstalled. Its catalog decides whether it stays.`,
    );
  }
  const others = records.filter((r) => r !== record);

  const names = record.connectors.map((c) => c.name);

  const handed = await handOver(ctx, owner, record, names, records);
  removeSkills(ctx.runtime, owner, record);
  const released = await releaseConnections(ctx, owner, names, others);
  if ("isError" in released) return released;
  await store.remove(owner, address);
  const warning = await handed.finish();
  await reconcileWorkspaceUi(ctx.runtime, owner);

  const parts = [`Uninstalled ${address}.`, ...released.reports.map(reportText)];
  if (released.kept.length > 0) {
    parts.push(`Kept ${released.kept.join(", ")}: another installed plugin uses it.`);
  }
  parts.push(reconnectedNote(handed.reconnected), warning);
  return {
    content: textContent(parts.filter(Boolean).join(" ")),
    structuredContent: {
      ...removalReport(released.reports),
      ok: true,
      address,
      removedConnectors: released.removed,
      keptConnectors: released.kept,
      reconnectedConnectors: handed.reconnected,
      ...(warning ? { warning } : {}),
      removedSkills: record.skills.map((s) => s.name),
      ...ownerFields(owner),
    },
    isError: false,
  };
}

/** Update the plugin at `address` for `owner` to what its catalog lists now. */
export function updatePlugin(
  ctx: PluginInstallContext,
  owner: PluginOwner,
  address: string,
): Promise<ToolResult> {
  return oneAtATime(owner, () => updatePluginNow(ctx, owner, address));
}

async function updatePluginNow(
  ctx: PluginInstallContext,
  owner: PluginOwner,
  address: string,
): Promise<ToolResult> {
  const refused = await ctx.ops.admit(owner, "update");
  if (refused) return refused;
  const store = ctx.runtime.getPluginRecords();
  const records = await store.list(owner);
  const record = records.find((r) => r.address === address);
  if (!record) return err("NOT_INSTALLED", `${address} is not installed here.`);
  const entry = await findListedEntry(ctx.runtime, address);
  if (!entry) {
    return err(
      "NOT_OFFERED",
      `${address} is no longer offered by its catalog; it stays installed at ${record.digest}.`,
    );
  }
  if (entry.digest === record.digest) {
    return {
      content: textContent(`${address} is up to date.`),
      structuredContent: {
        ok: true,
        address,
        updated: false,
        digest: record.digest,
        ...ownerFields(owner),
      },
      isError: false,
    };
  }

  const fetched = await fetchContents(ctx, entry);
  if ("isError" in fetched) return fetched;
  const { contents, digest } = fetched;
  const others = records.filter((r) => r !== record);

  // A server's record is its first supplier's in install order: this plugin
  // moves a connection only where that is itself (or nobody yet). Its current
  // record says what the connection was set up from until the new one lands.
  const suppliesIt = (name: string) => {
    const serverName = connectionOf({ name });
    const supplier = records.find((r) => connectorFor(r, serverName));
    if (supplier && supplier !== record) return { reconfigure: false };
    const was = connectorFor(record, serverName);
    const previous = was ? projectServerDetailToCatalogListing(was.server) : null;
    return { reconfigure: true, ...(previous ? { previous } : {}) };
  };
  const connected = await connectAll(ctx, owner, address, contents, records, suppliesIt);
  if ("isError" in connected) return connected;
  const dropped = record.connectors
    .map((c) => c.name)
    .filter((name) => !contents.servers.some((s) => connectionOf(s) === connectionOf({ name })));
  // An update ends no grant (ADR-0069), and the release ends a dropped connection's.
  if (contents.servers.length === 0) await carryGrantsToAddress(ctx.runtime, owner, record);
  const handed = await handOver(ctx, owner, record, dropped, records);
  removeSkills(ctx.runtime, owner, record);
  const released = await releaseConnections(ctx, owner, dropped, others);
  if ("isError" in released) return released;
  const skills = materializeSkills(ctx.runtime.getWorkDir(), owner, address, contents);
  await store.put(
    owner,
    recordOf(entry, digest, contents, skills, {
      installedAt: record.installedAt,
      updatedAt: new Date().toISOString(),
      required: requiredFor(ctx.runtime, owner, entry),
    }),
  );
  const warning = await handed.finish();
  const reconnected = [
    ...connected.connected.filter((c) => c.reconnected).map((c) => c.serverName),
    ...handed.reconnected,
  ];
  // With a connection, only its owner's grant of that turns the plugin on.
  if (contents.servers.length > 0) await endPluginGrants(ctx.runtime, owner, address);
  await reconcileWorkspaceUi(ctx.runtime, owner);
  return {
    content: textContent(
      [`Updated ${address} to ${digest}.`, reconnectedNote(reconnected), warning]
        .filter(Boolean)
        .join(" "),
    ),
    structuredContent: {
      ok: true,
      address,
      updated: true,
      from: record.digest,
      digest,
      removedConnectors: released.removed,
      reconnectedConnectors: reconnected,
      serverNames: connected.connected.map((c) => c.serverName),
      skills: skills.map((s) => s.name),
      ...(warning ? { warning } : {}),
      ...ownerFields(owner),
    },
    isError: false,
  };
}

function reconnectedNote(moved: string[]): string {
  return moved.length > 0
    ? `${moved.join(", ")} now connect with updated settings; connect again to sign in.`
    : "";
}
