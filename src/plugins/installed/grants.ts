/**
 * Whether a personal plugin acts in a workspace (ADR-0069). One rule, read by
 * the plugin listing and by the skill pool of every run, so what a page says is
 * on is what loads.
 */

import { serverNameFromRef } from "../../connectors/runtime/paths.ts";
import type { ConnectorRef } from "../../connectors/runtime/types.ts";
import type { ConnectorGrants, PluginGrants } from "../../permissions/permission-store.ts";
import { connectionOf, type InstalledPluginRecord } from "./record.ts";

/**
 * On in `wsId` when every connection it has is granted there, or, with no
 * connection, when the plugin itself is. A connection's grant is the
 * connection's, so two plugins that share their only one are on together.
 */
export function personalPluginGranted(
  wsId: string,
  /** The workspaces each of its installed connections is granted to. */
  connections: ReadonlyArray<readonly string[]>,
  /** The workspaces its address is granted to. */
  plugin: readonly string[] | undefined,
): boolean {
  if (connections.length === 0) return plugin?.includes(wsId) === true;
  return connections.every((granted) => granted.includes(wsId));
}

/** What a person has installed and granted, as their records hold it. */
export interface PersonalPluginFacts {
  records: readonly InstalledPluginRecord[];
  connectors: readonly ConnectorRef[];
  grants: { connectors: ConnectorGrants; plugins: PluginGrants };
}

/** Whether the plugin `record` installed is on in `wsId`. */
export function recordGrantedIn(
  record: InstalledPluginRecord,
  facts: Omit<PersonalPluginFacts, "records">,
  wsId: string,
): boolean {
  const installed = new Set(facts.connectors.map(serverNameFromRef));
  const connections = record.connectors.map(connectionOf).filter((name) => installed.has(name));
  return personalPluginGranted(
    wsId,
    connections.map((name) => facts.grants.connectors[name] ?? []),
    facts.grants.plugins[record.address],
  );
}

/** The addresses of a person's plugins that are on in `wsId`. */
export function personalPluginsOnIn(facts: PersonalPluginFacts, wsId: string): Set<string> {
  return new Set(
    facts.records.filter((r) => recordGrantedIn(r, facts, wsId)).map((r) => r.address),
  );
}
