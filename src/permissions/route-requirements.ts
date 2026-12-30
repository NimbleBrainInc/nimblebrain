/**
 * What an act needs when it arrives at a route that is not a tool call
 * (ADR-0092).
 *
 * A tool states what a call needs beside the tool (`KernelTool.requires`). An
 * act that also has a route of its own states it here, once, and every door it
 * arrives at reads the same statement: the route, and the tool action that
 * does the same thing.
 */

import type { WorkspacePermission } from "../workspace/permissions.ts";

/**
 * Signing an account in to a workspace's connector, by whether the connector
 * is connected now. A connector with no account takes its first from anyone
 * who may connect. One that is connected is in use by every member, so
 * giving it another account is a change to the workspace.
 *
 * Read by `manage_connectors` `connect_api_key` and by the OAuth and brokered
 * sign-in routes.
 */
export const CONNECT_ACCOUNT_REQUIRES = {
  first: "workspace:connect",
  replace: "workspace:manage",
} as const satisfies Record<string, WorkspacePermission>;
