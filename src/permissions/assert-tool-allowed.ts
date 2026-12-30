import { textContent } from "../run/content-helpers.ts";
import { gateRefusal } from "../run/gate-refusal.ts";
import type { ToolResult } from "../run/types.ts";
import { isDisallowed, type PermissionOwner, type PermissionStore } from "./permission-store.ts";

/**
 * The single connector-permission check. Returns the denied `ToolResult` (the
 * structured `tool_permission_denied` envelope) when the `owner` has set the
 * tool's policy to `disallow`, otherwise `null` (allow).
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
 * connector tool also passes `Runtime.toolCallDenial` (the catalog's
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
  if (!isDisallowed(policy)) return null;
  return gateRefusal({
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
  });
}
