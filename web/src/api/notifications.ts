// ---------------------------------------------------------------------------
// The inbox and its settings, as the shell calls them.
//
// There is no REST route for notifications and there is not meant to be: a
// paginated JSON read meets none of the four conditions the runtime requires of
// a new `/v1/...` endpoint, and the workspace-scoped `tools/call` route already
// names the workspace in its path. Everything here is a `tools/call` through
// the same door the agent and any external MCP client use.
//
// The wrappers exist so the response types are imported once, from the
// generated schema tree, rather than re-declared at each call site.
// ---------------------------------------------------------------------------

import type {
  NotificationsListInput,
  NotificationsListOutput,
  NotificationsMarkReadMatching,
  NotificationsMarkReadOutput,
  NotificationsSendTestInput,
  NotificationsSendTestOutput,
  NotificationsSetRoutesInput,
  NotificationsSetSourceLevelInput,
  // Imported as well as re-exported below, and both are load-bearing: the
  // local binding types the return values here, and `export type … from`
  // creates no local name.
  NotificationsSettingsOutput,
} from "../_generated/platform-schemas/notifications";
import { callTool } from "./client";
import { parseToolResult } from "./tool-result";

export type {
  DeliveryOutcome,
  DeliveryRecord,
  NotificationDeliverTarget,
  NotificationLevel,
  NotificationRouteDisabled,
  NotificationRouteInput,
  NotificationRouteMatch,
  NotificationRouteView,
  NotificationSourceView,
  NotificationsListInput,
  NotificationsMarkReadMatching,
  NotificationsSendTestOutput,
  NotificationsSettingsOutput,
  NotificationView,
} from "../_generated/platform-schemas/notifications";

export async function listNotifications(
  args: NotificationsListInput = {},
  workspaceId?: string,
): Promise<NotificationsListOutput> {
  return parseToolResult<NotificationsListOutput>(
    await callTool("notifications", "list", args, { workspaceId }),
  );
}

export async function markNotificationsRead(
  ids: string[],
  workspaceId?: string,
): Promise<NotificationsMarkReadOutput> {
  return parseToolResult<NotificationsMarkReadOutput>(
    await callTool("notifications", "mark_read", { ids }, { workspaceId }),
  );
}

/** Mark every unread item these filters match, on any page, up to `through`. */
export async function markMatchingNotificationsRead(
  matching: NotificationsMarkReadMatching,
  workspaceId?: string,
): Promise<NotificationsMarkReadOutput> {
  return parseToolResult<NotificationsMarkReadOutput>(
    await callTool("notifications", "mark_read", { matching }, { workspaceId }),
  );
}

export async function readNotificationSettings(
  workspaceId?: string,
): Promise<NotificationsSettingsOutput> {
  return parseToolResult<NotificationsSettingsOutput>(
    await callTool("notifications", "settings", {}, { workspaceId }),
  );
}

/**
 * Raise or lower one source's ceiling. Returns the whole settings surface, not
 * the one field: the write is a read-modify-write on the workspace record, so
 * what it hands back is what is now stored — nothing here reconstructs state
 * from an optimistic guess.
 */
export async function setNotificationSourceLevel(
  args: NotificationsSetSourceLevelInput,
  workspaceId?: string,
): Promise<NotificationsSettingsOutput> {
  return parseToolResult<NotificationsSettingsOutput>(
    await callTool("notifications", "set_source_level", args, { workspaceId }),
  );
}

/** Replace the workspace's routes. `createdBy` is stamped server-side. */
export async function setNotificationRoutes(
  args: NotificationsSetRoutesInput,
  workspaceId?: string,
): Promise<NotificationsSettingsOutput> {
  return parseToolResult<NotificationsSettingsOutput>(
    await callTool("notifications", "set_routes", args, { workspaceId }),
  );
}

/**
 * Send a test notification through one route.
 *
 * Writes a real inbox item and dispatches only the named route, so what comes
 * back is the ledger a real notification of that shape would have produced —
 * including `matched: false` and the reason, for a route whose source ceiling
 * sits below the level it asks for.
 */
export async function sendTestNotification(
  args: NotificationsSendTestInput,
): Promise<NotificationsSendTestOutput> {
  return parseToolResult<NotificationsSendTestOutput>(
    await callTool("notifications", "send_test", args),
  );
}
