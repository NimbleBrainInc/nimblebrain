import { useEffect, useRef } from "react";
import { onReconnect, subscribe } from "../api/events-client";
import type {
  ConfigChangedEvent,
  ConnectionStateChangedEvent,
  ConnectorGrantChangedEvent,
  ConversationTitleEvent,
  NotificationCreatedEvent,
  NotificationDeliveredEvent,
  NotificationDeliveryFailedEvent,
  NotificationReadEvent,
  PlacementsChangedEvent,
  ServerNotificationEvent,
} from "../types";

export interface UseEventsOptions {
  /** Called when the runtime relays an app server's own notification. */
  onServerNotification?: (event: ServerNotificationEvent) => void;
  /** Called when a config.changed SSE event is received. */
  onConfigChanged?: (event: ConfigChangedEvent) => void;
  /** Called when an auto-generated conversation title arrives. */
  onConversationTitle?: (event: ConversationTitleEvent) => void;
  /** Called when a per-Connection state transition fires (URL connectors). */
  onConnectionStateChanged?: (event: ConnectionStateChangedEvent) => void;
  /**
   * Called on connector install / uninstall. Both events affect the shell
   * (placements appear / disappear), so consumers typically wire this
   * to a shell refetch. The two events share a callback because the
   * downstream action is the same.
   */
  onConnectorLifecycleChanged?: () => void;
  /**
   * Called when a workspace's UI placements changed outside a connector install
   * or uninstall (a catalog refresh or an installed plugin's record change).
   */
  onPlacementsChanged?: (event: PlacementsChangedEvent) => void;
  /**
   * Called when this identity turned one of its personal plugins on or off in
   * a workspace (from any tab). The plugin set is unchanged, only whether the
   * person's plugin is on in `wsId`, so it is its own signal: consumers that
   * show grant state (plugin lists, request cards) refetch; the shell's
   * placements, which are the workspace's alone, do not depend on it.
   */
  onConnectorGrantChanged?: (event: ConnectorGrantChangedEvent) => void;
  /**
   * Called when a connector's notification lands in a workspace inbox this
   * identity can see. The frame is a summary; consumers refetch the list
   * rather than rendering from it.
   */
  onNotificationCreated?: (event: NotificationCreatedEvent) => void;
  /**
   * Called when items in a workspace inbox this identity can see were marked
   * read, by anyone: read state is shared across the workspace.
   */
  onNotificationRead?: (event: NotificationReadEvent) => void;
  /**
   * Called when a route target for a notification reached a terminal outcome —
   * delivered, or given up on. Both wire to the same refetch as
   * `onNotificationCreated`: the change is on an item already in the list, and
   * the list is where the ledger lives.
   */
  onNotificationDelivery?: (
    event: NotificationDeliveredEvent | NotificationDeliveryFailedEvent,
  ) => void;
  /**
   * Called after every successful reconnection (NOT the initial
   * connect). The workspace stream has no `Last-Event-Id` replay, so
   * during the disconnect gap consumers can miss `connector.installed` /
   * `config.changed` / state-change events and silently drift out of
   * sync. Consumers wire this to a refetch of whatever state they
   * derive from those events (typically the shell + workspace config).
   */
  onReconnect?: () => void;
}

/**
 * Subscribe to the workspace-level SSE event stream.
 *
 * Transport ownership lives in the singleton at `api/events-client.ts`.
 * This hook is a thin subscriber: any number of components can call
 * `useEvents` and they all share **one** `/v1/events` connection per
 * tab. The previous shape opened a fresh `connectEvents()` per hook
 * instance, which silently held 2-3 duplicate connections per tab once
 * `App` + `WorkspaceAppIconsProvider` (+ optionally `ConnectorList`)
 * each mounted it.
 *
 * The singleton reads the current token per (re)connect, and `/v1/events`
 * is identity-scoped server-side, so the hook takes neither.
 */
export function useEvents(options?: UseEventsOptions): void {
  const onServerNotificationRef = useRef(options?.onServerNotification);
  onServerNotificationRef.current = options?.onServerNotification;
  const onConfigChangedRef = useRef(options?.onConfigChanged);
  onConfigChangedRef.current = options?.onConfigChanged;
  const onConversationTitleRef = useRef(options?.onConversationTitle);
  onConversationTitleRef.current = options?.onConversationTitle;
  const onConnectionStateChangedRef = useRef(options?.onConnectionStateChanged);
  onConnectionStateChangedRef.current = options?.onConnectionStateChanged;
  const onConnectorLifecycleChangedRef = useRef(options?.onConnectorLifecycleChanged);
  onConnectorLifecycleChangedRef.current = options?.onConnectorLifecycleChanged;
  const onPlacementsChangedRef = useRef(options?.onPlacementsChanged);
  onPlacementsChangedRef.current = options?.onPlacementsChanged;
  const onConnectorGrantChangedRef = useRef(options?.onConnectorGrantChanged);
  onConnectorGrantChangedRef.current = options?.onConnectorGrantChanged;
  const onNotificationCreatedRef = useRef(options?.onNotificationCreated);
  onNotificationCreatedRef.current = options?.onNotificationCreated;
  const onNotificationReadRef = useRef(options?.onNotificationRead);
  onNotificationReadRef.current = options?.onNotificationRead;
  const onNotificationDeliveryRef = useRef(options?.onNotificationDelivery);
  onNotificationDeliveryRef.current = options?.onNotificationDelivery;
  const onReconnectRef = useRef(options?.onReconnect);
  onReconnectRef.current = options?.onReconnect;

  useEffect(() => {
    // One subscription per event type. Each handler dispatches through
    // a ref so consumers can re-render freely without churning the
    // subscriptions (the underlying connection persists for tab life).
    const unsubs: Array<() => void> = [];

    unsubs.push(
      subscribe("server.notification", (data) => {
        onServerNotificationRef.current?.(data);
      }),
    );
    unsubs.push(
      subscribe("config.changed", (data) => {
        onConfigChangedRef.current?.(data);
      }),
    );
    unsubs.push(
      subscribe("conversation.title", (data) => {
        onConversationTitleRef.current?.(data);
      }),
    );
    unsubs.push(
      subscribe("connection.state_changed", (data) => {
        onConnectionStateChangedRef.current?.(data);
      }),
    );
    unsubs.push(
      subscribe("connector.installed", () => {
        onConnectorLifecycleChangedRef.current?.();
      }),
    );
    unsubs.push(
      subscribe("connector.uninstalled", () => {
        onConnectorLifecycleChangedRef.current?.();
      }),
    );
    unsubs.push(
      subscribe("placements.changed", (data) => {
        onPlacementsChangedRef.current?.(data);
      }),
    );
    unsubs.push(
      subscribe("connector.grant_changed", (data) => {
        onConnectorGrantChangedRef.current?.(data);
      }),
    );
    unsubs.push(
      subscribe("notification.created", (data) => {
        onNotificationCreatedRef.current?.(data);
      }),
    );
    unsubs.push(
      subscribe("notification.read", (data) => {
        onNotificationReadRef.current?.(data);
      }),
    );
    unsubs.push(
      subscribe("notification.delivered", (data) => {
        onNotificationDeliveryRef.current?.(data);
      }),
    );
    unsubs.push(
      subscribe("notification.delivery_failed", (data) => {
        onNotificationDeliveryRef.current?.(data);
      }),
    );
    unsubs.push(
      onReconnect(() => {
        onReconnectRef.current?.();
      }),
    );

    return () => {
      for (const u of unsubs) u();
    };
  }, []);
}
