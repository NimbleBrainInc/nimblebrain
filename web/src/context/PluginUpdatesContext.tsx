import { createContext, useContext } from "react";
import type { Plugin } from "../_generated/platform-schemas/plugins";

export interface PluginUpdatesValue {
  /** The workspace id `updates` was read for. */
  workspaceId?: string;
  /** Plugins in this workspace with a catalog update the current viewer may apply. */
  updates: readonly Plugin[];
  /** Re-read the active workspace's plugin listing (e.g. right after applying an update). */
  refresh: () => void;
}

const NOOP = () => {};
const EMPTY: readonly Plugin[] = [];

// Default is empty so consumers rendered outside the provider (e.g. unit tests)
// degrade cleanly without pulling in `api/client` or SSE subscriptions.
export const PluginUpdatesContext = createContext<PluginUpdatesValue>({
  updates: EMPTY,
  refresh: NOOP,
});

export function usePluginUpdates(): PluginUpdatesValue {
  return useContext(PluginUpdatesContext);
}
