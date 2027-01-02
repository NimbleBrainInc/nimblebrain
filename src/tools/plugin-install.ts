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
 * in again when they differ (`handOver`). A skill
 * of the same name both bound to it is written again as the other plugin's. The record goes last, so an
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
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ListedEntry } from "../catalogs/listing.ts";
import type { CatalogPolicy } from "../config/catalogs.ts";
import { projectServerDetailToCatalogListing } from "../connectors/catalog/projection.ts";
import type { ServerDetail } from "../connectors/catalog/server-detail.ts";
import type { CatalogListing } from "../connectors/catalog/types.ts";
import { serverNameFromRef } from "../connectors/runtime/paths.ts";
import type { ConnectorRef } from "../connectors/runtime/types.ts";
import { IdentityConnectorStore } from "../identity/connector-store.ts";
import { log } from "../observability/log.ts";
import {
  ArtifactError,
  type ArtifactSelection,
  obtainArtifact,
  type PluginContents,
  readArtifact,
} from "../plugins/installed/artifact.ts";
import { recordGrantedIn } from "../plugins/installed/grants.ts";
import {
  boundConnectorOf,
  connectionOf,
  connectorFor,
  type InstalledPluginRecord,
  type InstalledPluginSkill,
  isUpdate,
  type PluginOwner,
  supplierOf,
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
   * `installedBy`; `alreadyInstalled` when it was connected. With `supply`, an
   * existing connection is put on that record (`reconnected` when it has to be
   * signed in to again).
   */
  connect(
    owner: PluginOwner,
    listing: CatalogListing,
    opts: { installedBy: string; supply?: Supply },
  ): Promise<ToolResult>;
  /**
   * Put the owner's existing connection on `supply`'s record, for the plugin
   * that supplies it from now on. Creates nothing and asks no install
   * permission: the server is connected and its plugin installed.
   */
  supply(owner: PluginOwner, supply: Supply): Promise<Supplied>;
  /** Remove one connection, as the connector's own uninstall does. */
  disconnect(owner: PluginOwner, serverName: string): Promise<ToolResult>;
}

/** A plugin's server record, to put an existing connection on. */
export interface Supply {
  /** The plugin. */
  address: string;
  server: ServerDetail;
  /** The record the connection is on until now, when one is known. */
  previous?: ServerDetail;
}

/** What putting a connection on a record did. */
export interface Supplied {
  /** Its sign-in is gone, or no longer enough, so a person signs in again. */
  reconnected: boolean;
  /** Why the record could not be applied; the connection is as it was. */
  refused?: string;
  /** As `refused`, where no setup would change it: a broker holds one side. */
  blocked?: string;
  /** Why it did not start again. */
  warning?: string;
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
 */
async function reconcileWorkspaceUi(runtime: Runtime, owner: PluginOwner): Promise<void> {
  if (owner.kind !== "workspace") return;
  try {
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
  entry: ArtifactSelection,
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

/**
 * Connect every server of `contents`; the first refusal stops the install. Run
 * inside `withPendingServerRecords`: the connect path reads each server from the
 * connector list, and the plugin's record is not written yet.
 */
async function connectAll(
  ctx: PluginInstallContext,
  owner: PluginOwner,
  address: string,
  contents: PluginContents,
  records: InstalledPluginRecord[],
  supplyOf: (server: ServerDetail) => Promise<Supply | undefined> = async () => undefined,
): Promise<{ connected: Connected[] } | ToolResult> {
  const listings: Array<{ listing: CatalogListing; server: ServerDetail }> = [];
  for (const server of contents.servers) {
    const listing = projectServerDetailToCatalogListing(server.detail);
    if (!listing)
      return err("INVALID", `${address}: its server "${server.key}" is not installable`);
    const why = await conflict(ctx, owner, address, records, listing);
    if (why) return err("SERVER_CONFLICT", `${address} cannot be installed: ${why}.`);
    listings.push({ listing, server: server.detail });
  }
  const connected: Connected[] = [];
  for (const { listing, server } of listings) {
    const supply = await supplyOf(server);
    const result = await ctx.ops.connect(owner, listing, {
      installedBy: address,
      ...(supply ? { supply } : {}),
    });
    if (result.isError) return result;
    connected.push(connectedBy(result, connectionOf({ name: listing.id })));
  }
  return { connected };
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

/** What connecting `serverName` reported. */
function connectedBy(result: ToolResult, serverName: string): Connected {
  const sc = (result.structuredContent ?? {}) as Record<string, unknown>;
  return {
    serverName: String(sc.serverName ?? serverName),
    alreadyInstalled: sc.alreadyInstalled === true,
    reconnected: sc.reconnected === true,
    ...(typeof sc.warning === "string" ? { warning: sc.warning } : {}),
    ...(typeof sc.notice === "string" ? { notice: sc.notice } : {}),
  };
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

/**
 * After `record`'s skills are removed, write again each one another plugin also
 * binds to the same connection under the same name: the two share one file, held
 * by whichever was written last. It comes from the artifact at that plugin's own
 * digest: the cached copy, else the listed one while it is still that digest.
 * One that cannot be read is logged, and the uninstall goes on.
 */
async function restoreSharedSkills(
  ctx: PluginInstallContext,
  owner: PluginOwner,
  record: InstalledPluginRecord,
  others: readonly InstalledPluginRecord[],
): Promise<void> {
  const workDir = ctx.runtime.getWorkDir();
  const { connectorSkills } = managedSkillRoots(workDir, owner);
  const fileOf = (r: InstalledPluginRecord, skill: InstalledPluginSkill): string | null => {
    const connector = boundConnectorOf(r, skill);
    return connector ? join(connectorSkills, connectionOf(connector), `${skill.name}.md`) : null;
  };
  for (const removed of record.skills) {
    const file = fileOf(record, removed);
    if (!file || existsSync(file)) continue;
    const other = others.findLast((r) => r.skills.some((s) => fileOf(r, s) === file));
    const skill = other?.skills.find((s) => fileOf(other, s) === file);
    if (!other || !skill) continue;
    const { address, type, digest } = other;
    try {
      const listed = await findListedEntry(ctx.runtime, address);
      const read = await fetchContents(
        ctx,
        listed?.digest === digest ? listed : { address, name: address, type, digest },
      );
      if ("isError" in read) throw new Error(reportText(read));
      materializeSkills(workDir, owner, address, {
        ...read.contents,
        skills: read.contents.skills.filter(
          (s) =>
            s.server === skill.server &&
            createHash("sha256").update(s.body).digest("hex") === skill.sha,
        ),
      });
    } catch (e) {
      log.warn(`[plugins] ${address}: skill "${skill.name}" could not be restored: ${e}`);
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

  const connected = await ctx.runtime.withPendingServerRecords(
    owner,
    contents.servers.map((s) => ({ address, detail: s.detail })),
    () => connectAll(ctx, owner, address, contents, records),
  );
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

/**
 * What the next plugin to supply connection `ref` puts it on once `record` no
 * longer names it, or null when nobody has to: `record` does not supply it, no
 * other plugin names it, or no plugin created it, which makes it its owner's.
 */
function nextSupply(
  ref: ConnectorRef | null,
  record: InstalledPluginRecord,
  records: InstalledPluginRecord[],
): Supply | null {
  if (!ref?.installedBy || supplierOf(ref, records) !== record) return null;
  const next = records.find((r) => r !== record && connectorFor(r, ref.serverName));
  const server = next && connectorFor(next, ref.serverName)?.server;
  if (!server) return null;
  const previous = connectorFor(record, ref.serverName)?.server;
  return { address: next.address, server, ...(previous ? { previous } : {}) };
}

/** What handing connections over did. */
interface HandOver {
  /** The connections a person has to sign in to again. */
  reconnected: string[];
  warnings: string[];
}

/**
 * Before `record` stops naming the servers `names`, put each connection it
 * supplies on the next plugin that names it, in install order (ADR-0077,
 * *Several catalogs side by side*). The connection names its new supplier from
 * then on, so a stopped run that is run again finds nothing left to hand over.
 *
 * A record that cannot be applied never stops the removal: the connection stays
 * as it was, and the warning says how to fix it.
 */
async function handOver(
  ctx: PluginInstallContext,
  owner: PluginOwner,
  record: InstalledPluginRecord,
  names: string[],
  records: InstalledPluginRecord[],
): Promise<HandOver> {
  const out: HandOver = { reconnected: [], warnings: [] };
  for (const name of names) {
    const serverName = connectionOf({ name });
    const ref = await ctx.ops.existing(owner, serverName);
    const next = nextSupply(ref, record, records);
    if (!next) continue;
    const supplied = await ctx.ops.supply(owner, next);
    if (supplied.reconnected) out.reconnected.push(serverName);
    if (supplied.warning) out.warnings.push(supplied.warning);
    const reason = supplied.refused ?? supplied.blocked;
    if (reason) {
      out.warnings.push(keepsSettings(owner, serverName, record.address, next.address, reason));
    }
  }
  return out;
}

/** Say that a connection stays on the removed plugin's settings, and log it. */
function keepsSettings(
  owner: PluginOwner,
  serverName: string,
  from: string,
  to: string,
  reason: string,
): string {
  // Logged too: a removal the required reconcile makes has nobody to read its result.
  log.warn("[plugins] a shared connection keeps the removed plugin's settings", {
    ...ownerFields(owner),
    ...(owner.kind === "person" ? { userId: owner.userId } : {}),
    serverName,
    from,
    to,
    reason,
  });
  return `${serverName} keeps the settings ${from} gave it, because those of ${to} could not be applied: ${reason} Remove ${to} and install it again to use its settings.`;
}

/** Whether one of `records` uses connection `serverName`. */
function usesConnection(records: readonly InstalledPluginRecord[], serverName: string): boolean {
  return records.some((r) => connectorFor(r, serverName) !== undefined);
}

/** Of the connections `names`, those removing them takes: installed by a plugin, and used by none of `others`. */
async function departingConnections(
  ctx: PluginInstallContext,
  owner: PluginOwner,
  names: readonly string[],
  others: readonly InstalledPluginRecord[],
): Promise<string[]> {
  const departing: string[] = [];
  for (const name of names) {
    const serverName = connectionOf({ name });
    if (usesConnection(others, serverName)) continue;
    if ((await ctx.ops.existing(owner, serverName))?.installedBy) departing.push(serverName);
  }
  return departing;
}

/** Remove each connection this record lists unless `others` use it; reports what happened. */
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

export interface UninstallOptions {
  /** The required reconcile's own removal, which a required item allows. */
  asReconcile?: boolean;
  /**
   * The connections the caller was told would go. When the removal would take
   * any other, it is refused with nothing removed. It is checked here, inside
   * the owner's lifecycle lock, because another removal can end a sharing
   * between any read a caller makes and this one. Absent, nothing is checked.
   */
  confirmed?: readonly string[];
}

/**
 * Uninstall the plugin at `address` from `owner`. A required item is removed
 * only by the required reconcile (`asReconcile`), never at a person's request.
 */
export function uninstallPlugin(
  ctx: PluginInstallContext,
  owner: PluginOwner,
  address: string,
  opts: UninstallOptions = {},
): Promise<ToolResult> {
  return oneAtATime(owner, () => uninstallPluginNow(ctx, owner, address, opts));
}

async function uninstallPluginNow(
  ctx: PluginInstallContext,
  owner: PluginOwner,
  address: string,
  opts: UninstallOptions,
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

  const { confirmed } = opts;
  if (confirmed) {
    const departing = await departingConnections(ctx, owner, names, others);
    const unconfirmed = departing.filter((serverName) => !confirmed.includes(serverName));
    if (unconfirmed.length > 0) {
      return err(
        "REMOVAL_CHANGED",
        `Nothing was removed. Removing ${address} would now also remove ${unconfirmed.join(", ")}, which no other plugin uses any more. Check what it removes, then confirm again.`,
      );
    }
  }

  const handed = await handOver(ctx, owner, record, names, records);
  removeSkills(ctx.runtime, owner, record);
  await restoreSharedSkills(ctx, owner, record, others);
  const released = await releaseConnections(ctx, owner, names, others);
  if ("isError" in released) return released;
  await store.remove(owner, address);
  const warning = handed.warnings.join(" ");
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

  // This plugin moves a connection only where it supplies it, or nobody does yet.
  const supplyOf = async (server: ServerDetail): Promise<Supply | undefined> => {
    const serverName = connectionOf(server);
    const ref = await ctx.ops.existing(owner, serverName);
    const supplier = ref && supplierOf(ref, records);
    if (supplier && supplier !== record) return undefined;
    const previous = connectorFor(record, serverName)?.server;
    return { address, server, ...(previous ? { previous } : {}) };
  };
  const dropped = record.connectors.filter(
    (c) => !contents.servers.some((s) => connectionOf(s) === connectionOf(c)),
  );
  const names = dropped.map((c) => c.name);
  // Read in place of the stored record until the new one is written: a source
  // started before then on the stored one would keep its settings. A dropped
  // server stays listed, since removing its connection may read its record.
  const pending = [...contents.servers.map((s) => s.detail), ...dropped.map((c) => c.server)];
  const applied = await ctx.runtime.withPendingServerRecords(
    owner,
    pending.map((detail) => ({ address, detail })),
    async () => {
      const all = await connectAll(ctx, owner, address, contents, records, supplyOf);
      if ("isError" in all) return all;
      // An update ends no grant (ADR-0069), and the release ends a dropped connection's.
      if (contents.servers.length === 0) await carryGrantsToAddress(ctx.runtime, owner, record);
      const handed = await handOver(ctx, owner, record, names, records);
      removeSkills(ctx.runtime, owner, record);
      const released = await releaseConnections(ctx, owner, names, others);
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
      return { connected: all.connected, handed, released, skills };
    },
  );
  if ("isError" in applied) return applied;
  const { connected, handed, released, skills } = applied;
  handed.warnings.push(...connected.flatMap((c) => c.warning ?? []));
  const warning = handed.warnings.join(" ");
  const reconnected = [
    ...connected.filter((c) => c.reconnected).map((c) => c.serverName),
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
      serverNames: connected.map((c) => c.serverName),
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
