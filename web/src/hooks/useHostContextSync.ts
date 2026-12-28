import { useEffect, useRef } from "react";
import type { BridgeHandle } from "../bridge/bridge";
import {
  buildHostContext,
  type ConnectorForHostContext,
  type UploadLimits,
  type WorkspaceForHostContext,
} from "../bridge/host-extensions";
import type { ThemeMode } from "../bridge/theme";
import type { DeliveryOffer } from "../lib/delivery-offers";

/**
 * Send `ui/notifications/host-context-changed` to an app view's mounted
 * iframes whenever what the host context carries changes: the theme, the
 * workspace, the connector's manage flag and allowed tools, the upload limits,
 * the deliveries offered (only to a mount that passes them).
 *
 * An app iframe stays mounted across all of these, and the `ui/initialize`
 * handshake is read once, so this notification is the only way a change
 * reaches an app that has already connected. Every mount point (`SlotRenderer`,
 * `InlineAppView`) sends it through here, so each pushes the same payload on
 * the same triggers.
 *
 * `getBridges` is read when a change fires, never as a dependency, so a caller
 * can hand over a fresh closure on every render. A bridge still mid-handshake
 * holds the push and delivers it once the app has initialized.
 */
export function useHostContextSync(
  getBridges: () => Iterable<BridgeHandle>,
  mode: ThemeMode,
  workspace: WorkspaceForHostContext,
  connector: ConnectorForHostContext,
  uploads: UploadLimits | undefined,
  deliveries?: readonly DeliveryOffer[],
): void {
  const getBridgesRef = useRef(getBridges);
  getBridgesRef.current = getBridges;
  // The connector's fields by value: a caller rebuilds the object (and its
  // `allowedTools` array) on every render, so identity would push on each one.
  const canManage = connector?.canManage;
  const allowedKey = connector?.allowedTools ? JSON.stringify(connector.allowedTools) : undefined;
  const deliveriesKey = deliveries ? JSON.stringify(deliveries) : undefined;

  useEffect(() => {
    const allowedTools =
      allowedKey === undefined ? undefined : (JSON.parse(allowedKey) as string[]);
    const offers =
      deliveriesKey === undefined ? undefined : (JSON.parse(deliveriesKey) as DeliveryOffer[]);
    const ctx = buildHostContext(mode, workspace, { canManage, allowedTools }, uploads, offers);
    for (const bridge of getBridgesRef.current()) bridge.setHostContext(ctx);
  }, [mode, workspace, canManage, allowedKey, uploads, deliveriesKey]);
}
