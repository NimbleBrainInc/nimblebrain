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
 * Every door asks the statement before the handler runs (`refusedAtDoor`,
 * through `Runtime.toolCallDenial`), for the part a door can know.
 *
 * Pure: no I/O. Callers fetch the workspace and pass it in.
 */

import type { UserIdentity } from "../identity/provider.ts";
import { ORG_ADMIN_ROLES } from "../identity/types.ts";
import { textContent } from "../run/content-helpers.ts";
import { gateRefusal } from "../run/gate-refusal.ts";
import type { ToolResult } from "../run/types.ts";
import {
  can,
  canManageWorkspaceMembers,
  canReadWorkspaceMembers,
  isSeated,
} from "../workspace/authz.ts";
import { WORKSPACE_PERMISSION_ALLOWS, type WorkspacePermission } from "../workspace/permissions.ts";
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

/**
 * Who a door knows is calling. A chat or a request carries the person's org
 * role; a run made for someone by id alone (an unattended run, a listing for a
 * router) does not, and an absent role is unknown, not `member`.
 */
export type DoorCaller = Pick<UserIdentity, "id"> & Partial<Pick<UserIdentity, "orgRole">>;

/**
 * The rows a call can come under: every row of a tool with one answer or with
 * cases, and the rows of the action the call names for a tool that answers per
 * action. `action` is given only for a tool whose input takes one
 * (`kernelToolAnswersPerAction`): a table of cases has the same shape, and an
 * argument that happens to spell a case does not pick it. A call that names no
 * action the table holds comes under every row, so narrowing never admits a
 * call the whole table would refuse.
 */
function rowsForCall(requires: ToolRequirements, action: string | undefined): RequirementRow[] {
  if (typeof requires === "string") return requirementRows(requires);
  const named = action !== undefined && Object.hasOwn(requires, action) ? requires[action] : null;
  return requirementRows(named ?? requires);
}

/**
 * What a door refuses before a tool's handler runs, as the requirements the
 * call could have met, or `null` when the call goes on to its handler.
 *
 * A door knows who is calling, which workspace the call is made in, and, for
 * a tool that takes an `action`, the action it names. That decides:
 *
 *  - a tool with one answer, in the workspace the call is made in, since a
 *    tool with one answer acts there. `seat` is the workspace wall every door
 *    already holds, so it is not asked a second time;
 *  - `org-admin` and `nobody`, wherever they appear, since neither turns on a
 *    workspace. `org-admin` is decided only for a caller whose org role the
 *    door knows.
 *
 * It does not decide a row of a table that is decided in a workspace: the
 * handler finds which workspace the act is about (an argument, a path, the
 * connector's owner) and asks there. So a call is refused here only when no
 * row it could come under can be met, and the handler stays the one that asks
 * the row the call does come under.
 */
export function refusedAtDoor(
  requires: ToolRequirements,
  caller: DoorCaller | null | undefined,
  ws: Workspace | null | undefined,
  action?: string,
): KernelRequirement[] | null {
  const rows = rowsForCall(requires, action);
  const oneAnswer = typeof requires === "string";
  if (rows.some((row) => passesDoor(row.requirement, caller, ws, oneAnswer))) return null;
  return [...new Set(rows.map((row) => row.requirement))];
}

/** Whether one row lets a call past the door: met, or the handler's to ask. */
function passesDoor(
  requirement: KernelRequirement,
  caller: DoorCaller | null | undefined,
  ws: Workspace | null | undefined,
  oneAnswer: boolean,
): boolean {
  if (requirement === "caller" || requirement === "seat") return true;
  if (requirement === "nobody" || caller == null) return false;
  const orgRole = caller.orgRole;
  if (requirement === "org-admin") return orgRole === undefined || ORG_ADMIN_ROLES.has(orgRole);
  // A row of a table is asked by the handler, in the workspace it finds.
  if (!oneAnswer) return true;
  if (orgRole === undefined) {
    // An org admin's clause cannot be ruled out, so the handler asks.
    if (requirement === "org-admin-or-seat" || requirement === "org-admin-or-manage") return true;
    return can(caller, ws, requirement).allowed;
  }
  return meets(requirement, { id: caller.id, orgRole }, ws);
}

/** A requirement in the words a refusal uses, after "needs". */
function requirementInWords(requirement: KernelRequirement): string {
  switch (requirement) {
    case "caller":
      return "a signed-in caller";
    case "nobody":
      return "the host, and no caller may make this call";
    case "seat":
      return "a seat in this workspace";
    case "org-admin":
      return "an org admin";
    case "org-admin-or-seat":
      return "an org admin or a seat in the workspace";
    case "org-admin-or-manage":
      return `an org admin, or permission to ${WORKSPACE_PERMISSION_ALLOWS["workspace:manage"]} (\`workspace:manage\`)`;
    default:
      return `permission to ${WORKSPACE_PERMISSION_ALLOWS[requirement]} (\`${requirement}\`)`;
  }
}

/** The refusal a door answers for a kernel tool call it does not admit. */
export function kernelToolDenial(
  serverName: string,
  toolName: string,
  unmet: readonly KernelRequirement[],
): ToolResult {
  const needs = unmet.map(requirementInWords).join("; or ");
  return gateRefusal({
    content: textContent(`"${serverName}__${toolName}" needs ${needs}.`),
    isError: true,
    structuredContent: {
      error: "permission_denied",
      tool: `${serverName}__${toolName}`,
      requires: [...unmet],
    },
  });
}
