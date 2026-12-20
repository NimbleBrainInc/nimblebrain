/**
 * The field types the kernel's event catalog (`events.ts`) carries that other
 * layers also use: a connection's state, a connector's placements, why an
 * unattended call ended, why a secret failed to open, which server
 * notifications are relayed. They live here, in the vocabulary every layer may
 * import, so the catalog imports nothing above it; their users import them
 * from here.
 */

import type {
  NotificationMethod,
  ResourceListChangedNotification,
} from "@modelcontextprotocol/client";

/**
 * State machine for a single Connection. A Connection is one
 * (connector, principal) tuple — the operational unit that owns an MCP
 * Client + Transport + auth provider.
 *
 * Transitions:
 *   (init)              → not_authenticated   (URL connector installed, no tokens)
 *   (init)              → starting            (URL connector has persisted tokens; attempting boot)
 *   (init)              → dead                (URL connector installed; boot-start attempted and failed)
 *   (init)              → reauth_required     (the `auth_lost` flag is set: the credential was
 *                                              rejected before this boot, or on it)
 *   not_authenticated   → pending_auth        (user clicked Connect; OAuth flow in progress)
 *   reauth_required     → pending_auth        (user clicked Reconnect after RT failure)
 *   pending_auth        → running             (callback succeeded; tokens stored)
 *   pending_auth        → dead                (callback failed or 15s timeout)
 *   pending_auth        → reauth_required     (callback failed while `auth_lost` is set)
 *   starting            → running             (boot succeeded with persisted tokens)
 *   starting            → reauth_required     (boot failed; refresh token rejected)
 *   starting            → dead                (other transport / network failure)
 *   running             → reauth_required     (refresh failed mid-session, or the revalidator
 *                                              found a broker's credential gone)
 *   running             → crashed             (transport error; HealthMonitor may recover)
 *   running             → not_authenticated   (user clicked Disconnect)
 *   crashed             → running             (HealthMonitor recovered)
 *   crashed             → dead                (give up after retries)
 *   *                   → stopped             (explicit uninstall — connector removed)
 *
 * UI contract:
 *   - `not_authenticated`: a resting state, not an error — never connected, or
 *     signed out on purpose. Neutral "Not signed in", "Connect" button.
 *   - `pending_auth`: silent during normal flow (browser is being redirected). If we render anything, "Connecting…" + spinner.
 *   - `running`: green pill, "Sign out" in its menu.
 *   - `reauth_required`: amber pill "Reconnection needed", "Reconnect" button.
 *   - `dead`: red pill "Failed", "Reconnect" button.
 *   - `starting` / `crashed` / `stopped`: transient or end states; surfaced as needed.
 *
 * No global banner — surface state on the Connections page card and inline
 * in chat when a tool call hits an unauthenticated connector.
 */
export type ConnectionState =
  | "starting"
  | "running"
  | "crashed"
  | "dead"
  | "stopped"
  /**
   * URL connector is installed but no tokens exist for this principal. Initial
   * state for a freshly-installed URL connector, and the resting state after
   * `disconnect` (Sign out). UI shows a neutral "Not signed in" with "Connect" — clicking
   * initiates the OAuth flow (transitioning to `pending_auth`).
   */
  | "not_authenticated"
  /**
   * URL connector is actively in an OAuth flow. The user (or agent) clicked
   * Connect; we've captured an authorization URL and are awaiting the
   * browser callback. Tools are unavailable until the callback completes
   * (transitions to `running`) or fails (transitions to `dead`).
   */
  | "pending_auth"
  /**
   * URL connector was previously `running` but its refresh token failed (rotated,
   * revoked, or AS rejected). Tools that need this connection will fail until
   * the user reconnects. UI shows "Reconnect" — clicking initiates a fresh
   * OAuth flow (transitioning to `pending_auth`).
   *
   * Distinct from `not_authenticated` so the UI can surface a stronger
   * affordance ("your previously-working connection broke") and from
   * `dead` so the UI knows reconnection is the recovery path. The distinction
   * survives a restart through the `auth_lost` OAuth record
   * (`src/tools/mcp-oauth-records.ts`). Only the user's Reconnect leaves it:
   * `HealthMonitor` and `tryRecoverSource` do not restart such a connection,
   * and `nb_connector_reauth_required` counts it.
   */
  | "reauth_required";

/**
 * Declaration of a UI placement in the shell layout.
 *
 * Sidebar slot convention:
 *   "sidebar" (priority < 10)  → ungrouped core nav (Conversations, Files, Tasks)
 *   "sidebar" (priority >= 10) → grouped under "general"
 *   "sidebar.<group>"          → named group with label (e.g., "sidebar.apps" → "Apps")
 *   "sidebar.bottom"           → pinned to bottom zone
 *   "main"                     → app route (page content, not a nav item)
 *   "settings"                 → the component rendered on the connector's settings page.
 *                                Claims no navigation. The host renders the first by
 *                                priority; `route` and `label` are ignored.
 */
export interface PlacementDeclaration {
  /** Which slot this UI fills (e.g., "sidebar", "sidebar.apps", "sidebar.bottom", "main", "settings"). */
  slot: string;
  /** ui:// resource URI served by this MCP server. */
  resourceUri: string;
  /** Display priority within the slot (lower = higher). Default: 100. For sidebar: 0-9 = ungrouped core nav, 10+ = grouped. */
  priority?: number;
  /** Human-readable label (for sidebar items, tabs, etc.). */
  label?: string;
  /** Lucide icon name, shown on a `sidebar.bottom` entry. A connector's other sidebar entries show its catalog `icons`. */
  icon?: string;
  /** Route path. Registers as /app/<path> (or "/" for Home). Works in sidebar and main slots. */
  route?: string;
}

/** UI metadata stored on a connector entry (from the catalog's host block). */
export interface ConnectorUiMeta {
  placements?: PlacementDeclaration[];
}

/**
 * Why, for every outcome but `ok`.
 *
 * The `denied` set is "a gate refused": the principal may not do this, and
 * retrying changes nothing until configuration does. The `error` set is "the
 * call did not complete": a source that is down or absent, a tool that failed,
 * a bound that was hit — all of which a caller may reasonably retry.
 * `unknown_tool_source` sits on the error side deliberately, because it also
 * means "installed but transiently absent" (see `resolveWorkspaceSource`).
 */
export type UnattendedDispatchClassification =
  // skipped
  | "owner_not_member"
  // denied
  | "tool_not_allowed"
  | "invalid_tool_name"
  | "workspace_access_denied"
  | "connector_grant_denied"
  | "tool_permission_denied"
  | "workspace_admin_required"
  | "host_only_tool"
  // error
  | "unknown_tool_source"
  | "unknown_identity_source"
  | "tool_error"
  | "timeout"
  | "result_too_large";

/** Why an open failed. The backend turns this into an audit event and an error. */
export type CredentialSealFailure =
  | "malformed" // does not match the grammar at all
  | "unknown_kid" // sealed under a key this ring does not hold
  | "auth_failed"; // right key, wrong bytes — tampering, or a truncated write

/**
 * Every way a stored secret can fail to become a usable value, as one closed
 * set — the codec's three, plus the two only the store can see. It is what the
 * audit line carries, so a query over the log can group by cause without
 * parsing prose.
 */
export type SealFailureReason =
  | CredentialSealFailure
  | "no_sealer"
  | "plaintext_refused"
  | "reseal_skipped";

/** `notifications/resources/list_changed`, typed from the SDK so a spec rename fails the build. */
export const RESOURCES_LIST_CHANGED: ResourceListChangedNotification["method"] =
  "notifications/resources/list_changed";

/**
 * The server notifications a host relays to that server's views, each a spec
 * method the SDK parses against its own schema before the handler runs. This
 * is the one home for the list: `McpSource` registers a handler per entry, and
 * the bridge advertises a capability per entry.
 *
 * `tools/list_changed` and `prompts/list_changed` are also forwardable under
 * MCP Apps, but only behind capabilities this host does not advertise, so they
 * are not listed. Adding one here is the whole change on the runtime side.
 */
export const RELAYED_SERVER_NOTIFICATIONS = [
  RESOURCES_LIST_CHANGED,
] as const satisfies readonly NotificationMethod[];

export type RelayedServerNotificationMethod = (typeof RELAYED_SERVER_NOTIFICATIONS)[number];
