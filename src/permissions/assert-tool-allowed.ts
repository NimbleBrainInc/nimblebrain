import { textContent } from "../engine/content-helpers.ts";
import type { ToolResult } from "../engine/types.ts";
import { isDisallowed, type PermissionOwner, type PermissionStore } from "./permission-store.ts";

/**
 * The answer to a call of a tool set to `ask` where no person can approve it: an
 * unattended run, an outside MCP client, a view, REST, an external agent runtime
 * (ADR-0079). Only a chat on the native engine holds the call for a person.
 */
export function approvalRequired(
  serverName: string,
  toolName: string,
  owner: PermissionOwner,
): ToolResult {
  return {
    content: textContent(
      `Tool "${serverName}__${toolName}" needs a person's approval for each call, and can be approved only in a chat. It did not run.`,
    ),
    isError: true,
    structuredContent: {
      error: "approval_required",
      connector: serverName,
      tool: toolName,
      scope: owner.scope,
    },
  };
}

/**
 * The single connector-permission check. Returns the denied `ToolResult` (the
 * structured `tool_permission_denied` envelope) when the `owner` has set the
 * tool's policy to `disallow`, `approval_required` when it is `ask`, otherwise
 * `null` (allow). The chat router holds an `ask` call for a person instead of
 * calling this for it.
 *
 * Every door that dispatches a tool call — the chat engine
 * (`IdentityToolRouter`), the external `/mcp` server, and the REST registry —
 * runs this BEFORE `source.execute`, so a `disallow` is honored uniformly
 * rather than only on the door that happens to route through
 * `ToolRegistry.execute`. `owner` is the policy principal: `{scope:"workspace"}`
 * for a workspace tool, `{scope:"user"}` for an identity-owned personal
 * connector (its owner's policy, the same one the workspace door consults at
 * home). `serverName` is the connector/source prefix; `toolName` is the bare
 * local tool (no source prefix).
 *
 * The connector gate is its sibling, not part of it: a workspace-routed
 * connector tool also passes `Runtime.connectorAdminDenial` (the catalog's
 * `lifecycle` handlers, `./host-only-tools.ts`, and `adminTools`,
 * `./admin-tools.ts`) at each of these doors. The two take different inputs —
 * a policy owner here, membership and the catalog there — and the personal
 * arm, which this gate also serves, has no workspace role to check.
 */
export async function assertToolAllowed(
  permissionStore: PermissionStore,
  owner: PermissionOwner,
  serverName: string,
  toolName: string,
): Promise<ToolResult | null> {
  const policy = await permissionStore.get(owner, serverName, toolName);
  if (policy === "ask") return approvalRequired(serverName, toolName, owner);
  if (!isDisallowed(policy)) return null;
  return {
    content: textContent(
      `Tool "${serverName}__${toolName}" is disabled by policy. Adjust it on the plugin's page under Plugins.`,
    ),
    isError: true,
    structuredContent: {
      error: "tool_permission_denied",
      connector: serverName,
      tool: toolName,
      scope: owner.scope,
    },
  };
}
