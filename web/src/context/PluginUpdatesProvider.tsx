import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Plugin } from "../_generated/platform-schemas/plugins";
import { listPlugins } from "../api/client";
import { useEvents } from "../hooks/useEvents";
import { canWriteWorkspace } from "../hooks/useScopedRole";
import { isActionableUpdate } from "../lib/plugins";
import { PluginUpdatesContext, type PluginUpdatesValue } from "./PluginUpdatesContext";

interface UpdatesState {
  workspaceId: string;
  plugins: readonly Plugin[];
}

/**
 * Tracks actionable plugin updates for the focused workspace so the sidebar's
 * `Plugins` item surfaces pending catalog updates without nagging members who
 * cannot apply workspace-scoped updates.
 *
 * Refetches on workspace switch, viewer role change, connector lifecycle or
 * placement changes, personal grant changes, SSE reconnect, and explicit
 * `refresh()` calls after an update is applied in the UI.
 */
export function PluginUpdatesProvider({
  workspaceId,
  viewerRole,
  children,
}: {
  workspaceId?: string;
  viewerRole?: "admin" | "member";
  children: ReactNode;
}) {
  const [state, setState] = useState<UpdatesState | undefined>(undefined);
  const reqRef = useRef(0);
  const workspaceRef = useRef(workspaceId);
  workspaceRef.current = workspaceId;

  const fetchFor = useCallback(async (wsId: string) => {
    const seq = ++reqRef.current;
    try {
      const { plugins } = await listPlugins(wsId);
      if (seq !== reqRef.current) return;
      setState({ workspaceId: wsId, plugins });
    } catch {
      // Ambient indicator: never block navigation if the listing cannot be read.
    }
  }, []);

  const refresh = useCallback(() => {
    const wsId = workspaceRef.current;
    if (wsId) void fetchFor(wsId);
  }, [fetchFor]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `viewerRole` changes which updates are actionable and triggers a fresh check
  useEffect(() => {
    if (!workspaceId) return;
    void fetchFor(workspaceId);
  }, [workspaceId, viewerRole, fetchFor]);

  useEvents({
    onConnectorLifecycleChanged: refresh,
    onPlacementsChanged: ({ wsId }) => {
      if (wsId === workspaceRef.current) refresh();
    },
    onConnectorGrantChanged: refresh,
    onReconnect: refresh,
  });

  const canManage = canWriteWorkspace(viewerRole);
  const value = useMemo<PluginUpdatesValue>(() => {
    const updates =
      state && state.workspaceId === workspaceId
        ? state.plugins.filter((p) => isActionableUpdate(p, canManage))
        : [];
    return {
      workspaceId: state?.workspaceId,
      updates,
      refresh,
    };
  }, [state, workspaceId, canManage, refresh]);

  return <PluginUpdatesContext.Provider value={value}>{children}</PluginUpdatesContext.Provider>;
}
