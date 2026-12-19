/**
 * The A2UI MCP extension (`org.a2ui/ui`), client side: the claim.
 *
 * A server offers a layout to a client that says it draws one, and writes it in
 * a catalog the client names. The host draws layouts with one renderer of its
 * own (`src/platform/views/`), so the claim is that renderer's catalogs and
 * nothing else. Which view a call has is `src/engine/call-view.ts`.
 */

import { A2UI_EXTENSION_ID } from "../engine/call-view.ts";
import { VIEW_CATALOG_IDS } from "../platform/views/catalogs.ts";

/** The A2UI protocol version the renderer speaks, the key of its capabilities. */
export const A2UI_PROTOCOL_VERSION = "1.0";

/** The client's declaration: the catalogs the host's renderer draws, by protocol version. */
export function a2uiClientExtension(): Record<
  string,
  { rendererCapabilities: Record<string, { supportedCatalogIds: string[] }> }
> {
  return {
    [A2UI_EXTENSION_ID]: {
      rendererCapabilities: {
        [A2UI_PROTOCOL_VERSION]: { supportedCatalogIds: [...VIEW_CATALOG_IDS] },
      },
    },
  };
}
