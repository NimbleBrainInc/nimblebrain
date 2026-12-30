/**
 * Permissions, and the base roles that hold them (ADR-0092).
 *
 * An action needs a permission, and a role is a named set of permissions. This
 * file is the one place that says which role holds what. Every check asks
 * whether a role holds a permission (`can` in `./authz.ts`) and none compares a
 * role's name, so a role added here needs no change at a check.
 *
 * Pure: no I/O and no imports from the layers above.
 */

import type { WorkspaceRole } from "./types.ts";

/** The workspace's own permissions, which the kernel defines. */
export const WORKSPACE_PERMISSIONS = [
  /** Create, change and run your own unattended work. */
  "workspace:automate",
  /** Install a connector the installation's catalogs offer. */
  "workspace:install",
  /** Sign an account in to an installed connector that has none. */
  "workspace:connect",
  /** Bring your own personal plugin into the workspace, and use it there. */
  "workspace:own-connectors",
  /**
   * Everything else that changes the workspace: its connectors once installed,
   * tool policy, secrets and OAuth clients, record sources, workspace skills,
   * the roster, the name, webhooks and notification routes.
   */
  "workspace:manage",
] as const;

export type WorkspacePermission = (typeof WORKSPACE_PERMISSIONS)[number];

/**
 * What each workspace permission lets its holder do, in the words a refusal
 * uses after "permission to". A refusal names the permission by what it
 * allows and never names a role, so it stays true when roles change.
 */
export const WORKSPACE_PERMISSION_ALLOWS: Readonly<Record<WorkspacePermission, string>> = {
  "workspace:automate": "create and run unattended work in this workspace",
  "workspace:install": "install connectors in this workspace",
  "workspace:connect": "sign an account in to a connector in this workspace",
  "workspace:own-connectors": "use your own connectors in this workspace",
  "workspace:manage": "manage this workspace",
};

/** The permissions every app has without declaring them. */
export const APP_BASE_PERMISSIONS = ["read", "write", "manage"] as const;

export type AppBasePermission = (typeof APP_BASE_PERMISSIONS)[number];

/**
 * A permission an app owns, on one app.
 *
 * `permission` is one of the app's three base permissions, or an area the app
 * names for itself. `app` is the connector's server name, which is how the
 * kernel already tells one connector's tools from another's.
 */
export interface AppPermission {
  app: string;
  permission: string;
}

export type Permission = WorkspacePermission | AppPermission;

/** The roles the kernel defines. A person holds one in a workspace. */
export const BASE_ROLES = ["admin", "member", "client", "read-only"] as const;

export type BaseRole = (typeof BASE_ROLES)[number];

/**
 * What one base role holds. An app permission is held as a rule over every
 * app, so a connector installed later is covered with nothing to update.
 */
interface BaseRoleHolds {
  workspace: "all" | ReadonlySet<WorkspacePermission>;
  everyApp: "all" | ReadonlySet<AppBasePermission>;
}

const HOLDS: Record<BaseRole, BaseRoleHolds> = {
  admin: { workspace: "all", everyApp: "all" },
  member: {
    workspace: new Set(["workspace:automate", "workspace:connect", "workspace:own-connectors"]),
    everyApp: new Set(["read", "write"]),
  },
  client: {
    workspace: new Set(["workspace:install", "workspace:connect"]),
    everyApp: new Set(["read"]),
  },
  "read-only": { workspace: new Set(), everyApp: new Set(["read"]) },
};

const WORKSPACE_PERMISSION_SET: ReadonlySet<string> = new Set(WORKSPACE_PERMISSIONS);
const APP_BASE_PERMISSION_SET: ReadonlySet<string> = new Set(APP_BASE_PERMISSIONS);

function isWorkspacePermission(value: string): value is WorkspacePermission {
  return WORKSPACE_PERMISSION_SET.has(value);
}

function isAppBasePermission(value: string): value is AppBasePermission {
  return APP_BASE_PERMISSION_SET.has(value);
}

/**
 * Whether `value` has the shape of a permission. The type says so at every
 * call the compiler checks; this holds the same line for a value that reaches
 * the table some other way, so a missing permission refuses. An app
 * permission names an app and a permission, so an empty string is neither.
 */
function isPermission(value: unknown): value is Permission {
  if (typeof value === "string") return true;
  if (typeof value !== "object" || value === null) return false;
  const { app, permission } = value as Partial<AppPermission>;
  if (typeof app !== "string" || typeof permission !== "string") return false;
  return app.length > 0 && permission.length > 0;
}

/**
 * Whether `role` holds `permission`.
 *
 * A role outside the table holds nothing, and a value that is not a
 * permission is held by no role. A workspace permission the kernel does not
 * define is held by no role, Admin included, so a mistyped name refuses. An area an app names for itself is held by a role that holds
 * everything on every app, and by no other base.
 */
export function baseRoleHolds(role: BaseRole, permission: Permission): boolean {
  if (!Object.hasOwn(HOLDS, role)) return false;
  if (!isPermission(permission)) return false;
  const holds = HOLDS[role];
  if (typeof permission === "string") {
    if (!isWorkspacePermission(permission)) return false;
    return holds.workspace === "all" || holds.workspace.has(permission);
  }
  if (holds.everyApp === "all") return true;
  return isAppBasePermission(permission.permission) && holds.everyApp.has(permission.permission);
}

/**
 * The base role each role stored on a seat names. The two roles a seat can
 * store are the two it has always stored; Client and Read-only are defined
 * above and no seat names them.
 */
const SEAT_ROLES: Record<WorkspaceRole, BaseRole> = {
  admin: "admin",
  member: "member",
};

/** Whether `value` is a role a seat may store. */
export function isSeatRole(value: unknown): value is WorkspaceRole {
  return typeof value === "string" && Object.hasOwn(SEAT_ROLES, value);
}

/**
 * The base role a seat's stored role names, or `null` for a value the kernel
 * does not know. An unknown role holds nothing.
 *
 * Takes `unknown` because the value is read from `workspace.json`, so its
 * declared type is a claim about the bytes, not a guarantee.
 */
export function baseRoleOfSeat(role: unknown): BaseRole | null {
  return isSeatRole(role) ? SEAT_ROLES[role] : null;
}
