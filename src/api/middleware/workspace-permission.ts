import type { UserIdentity } from "../../identity/provider.ts";
import { can } from "../../workspace/authz.ts";
import {
  WORKSPACE_PERMISSION_ALLOWS,
  type WorkspacePermission,
} from "../../workspace/permissions.ts";
import { type AppContext, apiError } from "../types.ts";

/**
 * The `403` for a route whose act needs `permission` in workspace `wsId`, or
 * `null` when the caller's role there holds it (ADR-0092).
 *
 * For a route that is not a tool call and so passes no tool door. It runs
 * after `requireWorkspace`, which has already answered a caller with no seat
 * as not found, so what is left to refuse here is a seat whose role does not
 * hold the permission. The answer says what the permission allows and names
 * no role, as a tool door's refusal does.
 */
export async function workspacePermissionRefusal(
  ctx: AppContext,
  identity: Pick<UserIdentity, "id"> | null | undefined,
  wsId: string,
  permission: WorkspacePermission,
): Promise<Response | null> {
  const ws = await ctx.workspaceStore.get(wsId);
  if (can(identity, ws, permission).allowed) return null;
  return apiError(
    403,
    "permission_denied",
    `This needs permission to ${WORKSPACE_PERMISSION_ALLOWS[permission]} (\`${permission}\`).`,
    { requires: [permission] },
  );
}
