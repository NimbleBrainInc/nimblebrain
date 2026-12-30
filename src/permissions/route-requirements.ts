/**
 * What an act needs when it arrives at a route that is not a tool call
 * (ADR-0092).
 *
 * A tool states what a call needs beside the tool (`KernelTool.requires`). An
 * act that also has a route of its own states it here, once, and every door it
 * arrives at reads the same statement: the route, and the tool action that
 * does the same thing.
 */

import type { ConnectionState } from "../run/event-fields.ts";
import type { WorkspacePermission } from "../workspace/permissions.ts";

/**
 * Signing an account in to a workspace's connector, by whether the connector
 * has an account now (`connectAccountCase`). A connector with no account takes
 * its first from anyone who may connect. One that has an account is the one
 * every member's work runs under, so giving it another is a change to the
 * workspace.
 *
 * Read by `manage_connectors` `connect_api_key` and by the OAuth and brokered
 * sign-in routes.
 */
export const CONNECT_ACCOUNT_REQUIRES = {
  first: "workspace:connect",
  replace: "workspace:manage",
} as const satisfies Record<string, WorkspacePermission>;

/**
 * Which case of `CONNECT_ACCOUNT_REQUIRES` a sign-in to a workspace's brokered
 * connector is.
 *
 * `state` is the workspace connection's state, absent when none is recorded.
 * `storedAccount` is whether the provider holds an account for the workspace.
 *
 * The connector has an account while its connection is `running`. It has none
 * while the state says the sign-in is gone: `not_authenticated`, or
 * `reauth_required`, whose stored account outlives the sign-in it recorded, so
 * reconnecting it is a first connect. In any other state, or with none
 * recorded, the connection is not serving for a reason that says nothing
 * about the account (a transport that failed or has not started), so the
 * stored account answers.
 *
 * Every door that signs an account in to a brokered connector asks this one
 * function, so no two of them answer a state differently.
 */
export function connectAccountCase(
  state: ConnectionState | undefined,
  storedAccount: boolean,
): keyof typeof CONNECT_ACCOUNT_REQUIRES {
  if (state === "running") return "replace";
  if (state === "not_authenticated" || state === "reauth_required") return "first";
  return storedAccount ? "replace" : "first";
}
