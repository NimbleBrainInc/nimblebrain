/**
 * A connector's catalog identity: the catalog id of the entry an installed
 * connector is, or `undefined` for a custom one (added by URL, under a name
 * someone chose). Identified telemetry names a connector by it, and the usage
 * ledger stamps it on a connector's lines, so both say the same thing about
 * the same call.
 *
 * It is decided once, when the connector is seeded or its source is built, by
 * the binding every other catalog grant uses (`bindCatalogEntry`, through
 * `in-band-auth-errors.ts`), and held there: on a workspace connector's
 * lifecycle instance, and on a personal connector's source. A reinstall seeds a
 * new instance and builds a new source, so it is decided afresh. Readers look it up synchronously
 * ({@link ConnectorCatalogIds}); nothing here reads connector records.
 */

import {
  isPersonalConnectorName,
  personalConnectorServerName,
} from "../../tools/identity-sources.ts";

/** Whose connector records hold a connector: a workspace's, or one person's own plugins. */
export type ConnectorRecordsOwner = { workspaceId: string } | { userId: string };

/**
 * The catalog id of the connector `owner` holds under `serverName`, or
 * `undefined` when it is custom or not installed. Synchronous: it reads the
 * identity decided when the connector was seeded or started.
 */
export type ConnectorCatalogIds = (
  owner: ConnectorRecordsOwner,
  serverName: string,
) => string | undefined;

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

/** The catalog id of the connector a tool source names, for the call's user and workspace. */
export function sourceCatalogId(
  catalogIds: ConnectorCatalogIds | undefined,
  source: string,
  who: { userId?: string | null; workspaceId?: string | null },
): string | undefined {
  if (!catalogIds) return undefined;
  const { owner, serverName } = connectorSourceOwner(source, who);
  return owner ? catalogIds(owner, serverName) : undefined;
}
