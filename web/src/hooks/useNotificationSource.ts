import { useCallback } from "react";
import { useShellContext } from "../context/ShellContext";
import { useWorkspaceAppIcons } from "../context/WorkspaceAppIconsContext";

/** How a notification's source reads to a person. */
export interface NotificationSource {
  name: string;
  iconUrl?: string;
}

/**
 * Name the app behind a notification's `source`: its connector's display name,
 * else the label its screen has in the sidebar (a built-in app such as `tasks`,
 * shown as Scheduled, is no connector), else the source itself.
 */
export function useNotificationSource(): (source: string) => NotificationSource {
  const { connectors } = useWorkspaceAppIcons();
  const shell = useShellContext();
  return useCallback(
    (source) => {
      const app = connectors?.installed.find((c) => c.serverName === source);
      if (app) return { name: app.displayName ?? source, iconUrl: app.iconUrl };
      const placed = shell?.forSlot("sidebar").find((p) => p.serverName === source && p.label);
      return { name: placed?.label ?? source };
    },
    [connectors, shell],
  );
}
