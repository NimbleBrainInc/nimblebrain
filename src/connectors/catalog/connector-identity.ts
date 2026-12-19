/**
 * A connector's catalog identity: the catalog id of the entry an installed
 * connector is, or `undefined` for a custom one (added by URL, under a name
 * someone chose). Identified telemetry names a connector by it, and the usage
 * ledger stamps it on a connector's lines, so both say the same thing about
 * the same call.
 *
 * The runtime supplies the resolver (`runtime.ts`, over `telemetryCatalogId`);
 * this module holds the one cache both readers share and the rule for whose
 * records a tool source is in. It reads no connector records itself.
 */

import {
  isPersonalConnectorName,
  personalConnectorServerName,
} from "../../tools/identity-sources.ts";

/** Whose connector records hold a connector: a workspace's, or one person's own plugins. */
export type ConnectorRecordsOwner = { workspaceId: string } | { userId: string };

/**
 * A connector's catalog id, or `undefined` when it is not from the catalog.
 * May reject; {@link ConnectorIdentity.resolve} reads a rejection as custom.
 */
export type ConnectorCatalogResolver = (
  owner: ConnectorRecordsOwner,
  serverName: string,
) => Promise<string | undefined>;

/** Resolves connectors to their catalog ids, once per (owner, server name). */
export interface ConnectorIdentity {
  /**
   * The connector's catalog id, or `undefined` when it is custom. Never
   * rejects: a failed lookup is custom, and stays cached as custom.
   */
  resolve(owner: ConnectorRecordsOwner, serverName: string): Promise<string | undefined>;
  /**
   * The settled answer when one is cached (`{ id }`, `id` undefined for a
   * custom connector), or `undefined` while it is unknown or still resolving.
   */
  peek(owner: ConnectorRecordsOwner, serverName: string): { id: string | undefined } | undefined;
  /** Drop the cached answer, so the next lookup resolves afresh (a reinstall). */
  forget(owner: ConnectorRecordsOwner, serverName: string): void;
}

function keyOf(owner: ConnectorRecordsOwner, serverName: string): string {
  return "workspaceId" in owner
    ? `ws:${owner.workspaceId}|${serverName}`
    : `user:${owner.userId}|${serverName}`;
}

/** A connector identity over `resolver`; with none, every connector is custom. */
export function createConnectorIdentity(
  resolver: ConnectorCatalogResolver = async () => undefined,
): ConnectorIdentity {
  const cache = new Map<
    string,
    { promise: Promise<string | undefined>; settled?: { id: string | undefined } }
  >();
  return {
    resolve(owner, serverName) {
      const key = keyOf(owner, serverName);
      let held = cache.get(key);
      if (!held) {
        const entry: {
          promise: Promise<string | undefined>;
          settled?: { id: string | undefined };
        } = {
          promise: Promise.resolve()
            .then(() => resolver(owner, serverName))
            .then(
              (found) => found,
              () => undefined,
            )
            .then((id) => {
              entry.settled = { id };
              return id;
            }),
        };
        held = entry;
        cache.set(key, held);
      }
      return held.promise;
    },
    peek(owner, serverName) {
      return cache.get(keyOf(owner, serverName))?.settled;
    },
    forget(owner, serverName) {
      cache.delete(keyOf(owner, serverName));
    },
  };
}

/**
 * Whose records a tool source is in, and its server name there: a `my_`
 * source is the calling person's own plugin, any other the workspace's.
 * `undefined` owner when the call names no such person or workspace.
 */
export function connectorSourceOwner(
  source: string,
  who: { userId?: string | null; workspaceId?: string | null },
): { owner: ConnectorRecordsOwner | undefined; serverName: string } {
  if (isPersonalConnectorName(source)) {
    return {
      owner: who.userId ? { userId: who.userId } : undefined,
      serverName: personalConnectorServerName(source),
    };
  }
  return {
    owner: who.workspaceId ? { workspaceId: who.workspaceId } : undefined,
    serverName: source,
  };
}
