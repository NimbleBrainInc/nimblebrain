/**
 * Workspace-scoped write authorization — the single source of truth.
 *
 * STRICT policy: a workspace-scoped write is allowed iff the operator is an
 * authenticated user who is a member of the target workspace with the
 * `admin` member role. Org role (`orgRole`) grants NO bypass — an org
 * admin who is not a workspace admin member cannot write workspace
 * content. This mirrors the existing skills behavior and the HTTP
 * `requireWorkspace` middleware, which already requires membership.
 *
 * Governance is the exception, decided by `canManageWorkspaceMembers` below:
 * who may reach a workspace, and what it is called, are org concerns, so an
 * org admin governs them without being a member. Reading the roster is open
 * to every member (`canReadWorkspaceMembers`).
 *
 * Every rule here is one question, `can`: does this person's seat in this
 * workspace carry a role that holds the permission (ADR-0092). The named
 * helpers below ask it for the permission their callers mean and keep the
 * wording those callers show.
 *
 * Pure (no I/O): callers fetch the `Workspace` and pass it in. The
 * structured `WorkspaceWriteDecision` lets each call site adapt to its own
 * return convention (`PermissionDecision`, `ToolResult`, or `boolean`).
 */

import type { UserIdentity } from "../identity/provider.ts";
import { ORG_ADMIN_ROLES } from "../identity/types.ts";
import { baseRoleHolds, baseRoleOfSeat, type Permission } from "./permissions.ts";
import type { Workspace, WorkspaceMember } from "./types.ts";

/** Outcome of a workspace-scoped write authorization check. */
export type WorkspaceWriteDecision = { allowed: true } | { allowed: false; reason: string };

/** Why `can` refused. Each caller words its own message from this. */
export type AccessRefusal =
  | "unauthenticated"
  | "no_workspace"
  | "not_member"
  | "missing_permission";

/** Outcome of `can`. */
export type AccessDecision = { allowed: true } | { allowed: false; refusal: AccessRefusal };

/**
 * Whether the role on a seat holds `permission`. A role the kernel does not
 * know holds nothing.
 *
 * For rules about a roster itself, such as keeping someone on it who can
 * manage it. A rule about what a person may do asks `can`.
 */
export function seatHolds(seat: Pick<WorkspaceMember, "role">, permission: Permission): boolean {
  const role = baseRoleOfSeat(seat.role);
  return role !== null && baseRoleHolds(role, permission);
}

/**
 * The seat `identity` holds in `ws`, or why there is none. The lookup `can`
 * and `holdsKnownRole` share, so both refuse the same callers the same way.
 *
 * Fails closed on a malformed workspace record: a non-array `members` is read
 * as no members, so the caller is not a member, rather than a throw.
 */
function seatOf(
  identity: Pick<UserIdentity, "id"> | null | undefined,
  ws: Workspace | null | undefined,
): WorkspaceMember | { refusal: Exclude<AccessRefusal, "missing_permission"> } {
  if (!identity) return { refusal: "unauthenticated" };
  if (!ws) return { refusal: "no_workspace" };
  if (!Array.isArray(ws.members)) return { refusal: "not_member" };
  return ws.members.find((m) => m.userId === identity.id) ?? { refusal: "not_member" };
}

/**
 * Decide whether `identity` holds `permission` in `ws`: they are seated
 * there, and the role on their seat holds it.
 *
 * `orgRole` is never consulted. What the org role governs in a workspace, its
 * roster and its name, is decided by `canManageWorkspaceMembers`.
 */
export function can(
  identity: Pick<UserIdentity, "id"> | null | undefined,
  ws: Workspace | null | undefined,
  permission: Permission,
): AccessDecision {
  const seat = seatOf(identity, ws);
  if ("refusal" in seat) return { allowed: false, refusal: seat.refusal };
  if (!seatHolds(seat, permission)) return { allowed: false, refusal: "missing_permission" };
  return { allowed: true };
}

/**
 * Whether `identity` is seated in `ws` with a role the kernel knows: the
 * first two conditions of `can`, with no permission named.
 *
 * What starting or continuing a chat asks. No permission would draw a line
 * there, since every role the kernel knows would hold it, but a chat spends,
 * so a seat whose role holds nothing starts none.
 */
export function holdsKnownRole(
  identity: Pick<UserIdentity, "id"> | null | undefined,
  ws: Workspace | null | undefined,
): AccessDecision {
  const seat = seatOf(identity, ws);
  if ("refusal" in seat) return { allowed: false, refusal: seat.refusal };
  if (baseRoleOfSeat(seat.role) === null) return { allowed: false, refusal: "missing_permission" };
  return { allowed: true };
}

/**
 * Decide whether `identity` may perform a workspace-scoped write in `ws`.
 *
 * Allowed only when the user holds `workspace:manage` there, which of the
 * roles a seat stores is `admin`. `orgRole` is deliberately never consulted:
 * there is no org-admin bypass for workspace-scoped writes.
 */
export function canWriteWorkspaceScoped(
  identity: Pick<UserIdentity, "id"> | null | undefined,
  ws: Workspace | null | undefined,
): WorkspaceWriteDecision {
  const decision = can(identity, ws, "workspace:manage");
  if (decision.allowed) return decision;
  switch (decision.refusal) {
    case "unauthenticated":
      return { allowed: false, reason: "Not authenticated" };
    case "no_workspace":
      return { allowed: false, reason: "Workspace not found" };
    case "not_member":
      return { allowed: false, reason: `Not a member of workspace "${ws?.id}"` };
    case "missing_permission":
      return {
        allowed: false,
        reason: `Workspace-scope writes require workspace admin in "${ws?.id}"`,
      };
  }
}

/**
 * Decide whether `identity` may manage `ws`'s membership (list, add, remove,
 * and change the role of its members) and rename it.
 *
 * A workspace's name, like its roster, is governance rather than content, so
 * one rule decides both. Its connector list stays with org admins
 * (`manage_workspaces update` with `connectors`).
 *
 * Membership is access governance, not workspace content, so it is decided at
 * org scope as well as workspace scope: an org admin may manage the
 * members of any workspace, as they may create or delete it, and a workspace
 * admin member may manage their own. Content writes stay with
 * `canWriteWorkspaceScoped`; an org admin who wants to write content seats
 * themselves as a member first, which shows in the roster and in the
 * member-change log.
 */
export function canManageWorkspaceMembers(
  identity: Pick<UserIdentity, "id" | "orgRole"> | null | undefined,
  ws: Workspace | null | undefined,
): WorkspaceWriteDecision {
  if (identity && ws && ORG_ADMIN_ROLES.has(identity.orgRole)) {
    return { allowed: true };
  }
  return canWriteWorkspaceScoped(identity, ws);
}

/** Whether `identity` has a seat in `ws`, whatever role is on it. */
export function isSeated(
  identity: Pick<UserIdentity, "id"> | null | undefined,
  ws: Workspace | null | undefined,
): boolean {
  if (!identity || !ws || !Array.isArray(ws.members)) return false;
  return ws.members.some((m) => m.userId === identity.id);
}

/**
 * Decide whether `identity` may read `ws`'s roster: who its members are and
 * their roles.
 *
 * Any member may, as they share the workspace with everyone on it, and so may
 * an org admin, who may manage it. Changing the roster stays with
 * `canManageWorkspaceMembers`.
 */
export function canReadWorkspaceMembers(
  identity: Pick<UserIdentity, "id" | "orgRole"> | null | undefined,
  ws: Workspace | null | undefined,
): WorkspaceWriteDecision {
  if (!identity) return { allowed: false, reason: "Not authenticated" };
  if (!ws) return { allowed: false, reason: "Workspace not found" };
  if (ORG_ADMIN_ROLES.has(identity.orgRole)) return { allowed: true };
  if (isSeated(identity, ws)) return { allowed: true };
  return { allowed: false, reason: `Not a member of workspace "${ws.id}"` };
}
