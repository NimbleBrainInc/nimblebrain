/**
 * What a kernel tool needs of its caller (ADR-0092).
 *
 * Every tool the kernel serves in-process states what a call to it needs, in a
 * field of its own (`KernelTool.requires`). `readOnlyHint` is an ordering
 * hint and decides nothing. A tool with one act gives one answer. A tool with
 * several gives one per action, and an action whose answer turns on its
 * arguments or on what the handler finds gives one per case, named for what
 * the handler tells apart. The handler picks the case and asks; the table
 * lists every answer, so adding an action or a case means deciding what it
 * needs.
 *
 * Pure: no I/O. Callers fetch the workspace and pass it in.
 */

import type { UserIdentity } from "../identity/provider.ts";
import { ORG_ADMIN_ROLES } from "../identity/types.ts";
import {
  can,
  canManageWorkspaceMembers,
  canReadWorkspaceMembers,
  isSeated,
} from "../workspace/authz.ts";
import type { WorkspacePermission } from "../workspace/permissions.ts";
import type { Workspace } from "../workspace/types.ts";

/**
 * What one act needs.
 *
 *  - `caller`: nothing beyond the door. Where the act touches anything, it is
 *    the caller's own (their profile, their personal connectors, their skills).
 *  - `seat`: a seat in the workspace the act is about.
 *  - a workspace permission: the caller's role there holds it.
 *  - `org-admin`: org governance (users, model configuration, a workspace's
 *    existence).
 *  - `org-admin-or-seat`, `org-admin-or-manage`: a workspace's roster and its
 *    name are governed at org scope too, so an org admin needs no seat for
 *    them.
 *  - `nobody`: no caller may. The thing is the host's or a plugin's to change.
 */
export type KernelRequirement =
  | "caller"
  | "seat"
  | WorkspacePermission
  | "org-admin"
  | "org-admin-or-seat"
  | "org-admin-or-manage"
  | "nobody";

/** One answer, or one per case the handler tells apart. */
export type RequirementCases =
  | KernelRequirement
  | { readonly [caseName: string]: KernelRequirement };

/** A tool's requirement: one answer, one per case, or one per action. */
export type ToolRequirements = RequirementCases | { readonly [action: string]: RequirementCases };

/** One row of a tool's requirements: where it sits in the table, and the answer. */
export interface RequirementRow {
  /** The action and case, joined by `/`; empty for a tool with one answer. */
  path: string;
  requirement: KernelRequirement;
}

/** Every answer a tool's `requires` holds, one row each, in table order. */
export function requirementRows(requires: ToolRequirements, prefix = ""): RequirementRow[] {
  if (typeof requires === "string") return [{ path: prefix, requirement: requires }];
  return Object.entries(requires).flatMap(([key, value]) =>
    requirementRows(value, prefix === "" ? key : `${prefix}/${key}`),
  );
}

/**
 * Whether `identity` meets `requirement` in `ws`.
 *
 * `caller` is met by anyone: what the act may touch is the caller's own, and
 * the handler holds that line. The two org-or-workspace answers are the roster
 * rules in `src/workspace/authz.ts`, which need a workspace that exists;
 * `org-admin` alone needs none.
 */
export function meets(
  requirement: KernelRequirement,
  identity: Pick<UserIdentity, "id" | "orgRole"> | null | undefined,
  ws: Workspace | null | undefined,
): boolean {
  switch (requirement) {
    case "caller":
      return true;
    case "nobody":
      return false;
    case "seat":
      return isSeated(identity, ws);
    case "org-admin":
      return identity != null && ORG_ADMIN_ROLES.has(identity.orgRole);
    case "org-admin-or-seat":
      return canReadWorkspaceMembers(identity, ws).allowed;
    case "org-admin-or-manage":
      return canManageWorkspaceMembers(identity, ws).allowed;
    default:
      return can(identity, ws, requirement).allowed;
  }
}
