import type { InstalledConnector } from "../api/client";

/**
 * One delivery a connector in the workspace offers a scheduled task's results,
 * as the task page receives it (the `deliveries` host-context key). `tool` is
 * the name a task's `deliver` and `allowedTools` take; `connector` the name a
 * person knows the connector by.
 */
export interface DeliveryOffer {
  /** `<serverName>/<offer id>`: unique in the workspace. */
  id: string;
  connector: string;
  label: string;
  description?: string;
  tool: string;
  input?: Record<string, unknown>;
}

/**
 * The deliveries the workspace's installed connectors offer the viewer, from
 * the installed list the shell already holds (`list_installed`, whose `catalog`
 * entry carries each connector's checked offers). An offer is listed only when
 * the viewer may call its tool now (`allowedTools`, empty while the connector
 * is not running), and its tool is qualified here with the connector's own
 * server name, so an offer never names another connector's tool.
 */
export function offeredDeliveries(installed: readonly InstalledConnector[]): DeliveryOffer[] {
  return installed.flatMap((c) =>
    (c.catalog?.deliveries ?? [])
      .filter((offer) => c.allowedTools.includes(offer.tool))
      .map(
        (offer): DeliveryOffer => ({
          id: `${c.serverName}/${offer.id}`,
          connector: c.displayName,
          label: offer.label,
          ...(offer.description ? { description: offer.description } : {}),
          tool: `${c.serverName}__${offer.tool}`,
          ...(offer.input ? { input: offer.input } : {}),
        }),
      ),
  );
}
