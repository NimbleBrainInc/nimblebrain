import { useCallback } from "react";
import { useShellContext } from "../context/ShellContext";
import { useWorkspaceAppIcons } from "../context/WorkspaceAppIconsContext";
import { appDisplayName } from "../lib/app-name";

/** How a notification's source reads to a person. */
export interface NotificationSource {
  name: string;
  iconUrl?: string;
}

/** Name the app behind a notification's `source` by the shell's one rule (`appDisplayName`). */
export function useNotificationSource(): (source: string) => NotificationSource {
  const { connectors } = useWorkspaceAppIcons();
  const forSlot = useShellContext()?.forSlot;
  return useCallback(
    (source) => ({
      name: appDisplayName(source, connectors?.installed, forSlot?.("sidebar") ?? []),
      iconUrl: connectors?.installed.find((c) => c.serverName === source)?.iconUrl,
    }),
    [connectors, forSlot],
  );
}
