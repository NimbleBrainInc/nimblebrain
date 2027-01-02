import { join } from "node:path";
import { mcpAuthCallbackUrl } from "../api/routes/mcp-auth.ts";
import { brandName } from "../brand/index.ts";
import { type BrowseResult, browseCatalog } from "../catalogs/browse.ts";
import { SERVER_RECORD_TYPE } from "../catalogs/listing.ts";
import type { CatalogSnapshot } from "../catalogs/reader.ts";
import { brokeredCatalogConfig, isBrokeredAuthKind } from "../connectors/auth-kind.ts";
import { bindCatalogEntry } from "../connectors/catalog/binding.ts";
import { catalogEntryForRef } from "../connectors/catalog/catalog.ts";
import {
  projectServerDetailToCatalogListing,
  serverDetailToCatalogEntry,
} from "../connectors/catalog/projection.ts";
import type { SecretHeaderRef, ServerDetail } from "../connectors/catalog/server-detail.ts";
import type {
  CatalogListing,
  ConnectorCatalogEntry,
  DirectUrlInstall,
  RemoteOAuthInstall,
} from "../connectors/catalog/types.ts";
import type {
  ConnectedAccountIdentity,
  ManagedConnectorProvider,
  ManagedSession,
} from "../connectors/providers/managed-provider.ts";
import { brokeredRef } from "../connectors/runtime/brokered.ts";
import { WORKSPACE_PRINCIPAL_ID } from "../connectors/runtime/connection.ts";
import { sanitizePlacements } from "../connectors/runtime/defaults.ts";
import { isLoopbackHostname, loopbackDial } from "../connectors/runtime/host-loopback.ts";
import { transportOptionsFrom } from "../connectors/runtime/in-band-auth-errors.ts";
import {
  InstanceOAuthClientRefusedError,
  isInstanceOAuthClientDeclared,
  resolveInstanceOAuthClient,
} from "../connectors/runtime/instance-oauth-clients.ts";
import {
  isReservedServerName,
  matchesServerName,
  serverNameFromRef,
  slugifyServerName,
} from "../connectors/runtime/paths.ts";
import { fetchServerCard, type ServerCardInfo } from "../connectors/runtime/server-card.ts";
import { startConnectorSource } from "../connectors/runtime/startup.ts";
import {
  type BrokeredRef,
  type ConnectorDisplay,
  type ConnectorInstance,
  type ConnectorRef,
  isInstanceOAuthClientRef,
  type OAuthClientConfig,
  oauthClientSecretRef,
  type PlacementDeclaration,
  type RemoteTransportConfig,
} from "../connectors/runtime/types.ts";
import { uninstallWorkspaceConnector } from "../connectors/runtime/uninstall.ts";
import { validateConnectorUrl } from "../connectors/runtime/url-validator.ts";
import { HookContractError } from "../hooks/provisioning.ts";
import { ensureHooks } from "../hooks/reconcile.ts";
import type { ConnectorOwner } from "../identity/connector-owner.ts";
import { IdentityConnectorStore } from "../identity/connector-store.ts";
import type { UserIdentity } from "../identity/provider.ts";
import { notifyReady } from "../lifecycle/notify.ts";
import { MINTED_PROVIDER } from "../oauth/minted-credential-provider.ts";
import { log } from "../observability/log.ts";
import { filterAdmittedTools, type ToolAdmission } from "../permissions/admin-tools.ts";
import type { RequirementCases } from "../permissions/kernel-requirement.ts";
import type { PermissionOwner, ToolPolicy } from "../permissions/permission-store.ts";
import type { PluginAccount, PluginsListOutput } from "../platform/schemas/plugins.ts";
import { ArtifactError, obtainArtifact, readArtifact } from "../plugins/installed/artifact.ts";
import {
  connectionOf,
  type InstalledPluginRecord,
  type PluginOwner,
} from "../plugins/installed/record.ts";
import { textContent } from "../run/content-helpers.ts";
import type { ToolResult } from "../run/types.ts";
import type { Runtime } from "../runtime/runtime.ts";
import {
  type ConnectorOverlayInfo,
  listConnectorOverlays,
} from "../skills/connector-skill-store.ts";
import { resolveLoadingMechanism } from "../skills/loading.ts";
import { loadManagedPoolSkills, managedSkillRoots } from "../skills/managed-skills.ts";
import { canonicalJson } from "../util/jcs.ts";
import { validateAdditionalAuthorizationParams } from "../util/oauth-params.ts";
import { splitInnerToolName } from "../util/tool-name.ts";
import { isHttpUrl } from "../util/url.ts";
import { can } from "../workspace/authz.ts";
import { WorkspaceContext } from "../workspace/context.ts";
import type { WorkspacePermission } from "../workspace/permissions.ts";
import { serializePerWorkspace } from "../workspace/serialize.ts";
import type { Workspace } from "../workspace/types.ts";
import { type CredentialRef, isCredentialRef } from "./credential-ref.ts";
import type { CredentialStore } from "./credential-store.ts";
import { CREDENTIAL_PROVIDER } from "./credential-transport-credential.ts";
import type { KernelTool } from "./in-process-app.ts";
import { hasMcpOAuthTokens, McpOAuthRecords } from "./mcp-oauth-records.ts";
import { McpSource, REMOTE_TOOL_LIST_MAX_AGE_MS } from "./mcp-source.ts";
import { setPersonalGrant } from "./personal-grants.ts";
import {
  type ConnectorOps,
  findListedEntry,
  installPlugin,
  type PluginAct,
  type PluginInstallContext,
  type Supplied,
  type Supply,
  uninstallPlugin,
  updatePlugin,
} from "./plugin-install.ts";
import {
  accountOf,
  type PluginDisplay,
  type PoolSkillFacts,
  projectPlugins,
} from "./plugin-listing.ts";
import { createSsrfGuardedFetch } from "./ssrf-guarded-fetch.ts";
import type { Tool, ToolSource } from "./types.ts";
import { WORKSPACE_OPTIONAL_META } from "./workspace-optional.ts";

/**
 * `manage_connectors` tool — single surface for the Connectors UI
 * (catalog browse, list installed, install, disconnect). The platform's
 * MCP-tool-call surface is the canonical first-party API for the web
 * shell, and keeping one tool minimizes route bloat.
 *
 * Every install is workspace-scoped. The `install` action
 * targets the request's active workspace (`ctx.getWorkspaceId()`, set
 * from the `/w/<slug>` route); an explicit `wsId` arg overrides it for
 * direct API callers. Any workspace is a valid target.
 * The connector ref's `oauthScope` is always `"workspace"`.
 *
 * Persistence: `WorkspaceStore.connectors[]` +
 * `workspaces/<wsId>/credentials/...` for tokens.
 *
 * The `/v1/mcp-auth/{initiate,callback}` routes stay routes — the
 * initiate path sets a session-bound state cookie before redirecting,
 * and the callback IS a redirect target. Tool-call responses can't
 * deliver either.
 */

export interface ManageConnectorsContext {
  runtime: Runtime;
  /** Returns the requesting user's identity, or null in non-authed contexts. */
  getIdentity: () => UserIdentity | null;
  /** Returns the active workspace id for this call, or null if none. */
  getWorkspaceId: () => string | null;
}

/**
 * The managed-connector provider that owns `auth`, or undefined when `auth` is
 * runtime-native or no provider is registered for it.
 *
 * ONE lookup for every brokered vendor. All brokered dispatch — userId
 * derivation, session create, API-key connect, teardown, boot-state — routes
 * through the provider this returns, so the tool layer imports no vendor module
 * and gains no arm when a provider is added.
 */
function providerFor(
  ctx: ManageConnectorsContext,
  auth: string,
): ManagedConnectorProvider | undefined {
  if (!isBrokeredAuthKind(auth)) return undefined;
  return ctx.runtime.getManagedConnectorRegistry().get(auth);
}

/**
 * Whether a connector with this auth kind can install on the identity plane.
 *
 * The rule is a capability, not a vendor list: the caller must be able to
 * complete auth for one user without a workspace. That is DCR; a brokered
 * connector whose provider brokers an interactive connect (`initiate`); or a
 * `static` one whose OAuth client the instance operator declared, since that client
 * belongs to no workspace. A `static` entry without one reads a
 * workspace-scoped client secret, and `provider` mints a platform credential;
 * both are workspace/platform-bound.
 *
 * The install gate and the picker's filter both call this, so they cannot drift.
 */
function identityInstallableAuth(
  ctx: ManageConnectorsContext,
  auth: string,
  catalogId: string,
): boolean {
  if (auth === "static") return isInstanceOAuthClientDeclared(catalogId);
  return auth === "dcr" || providerFor(ctx, auth)?.initiate !== undefined;
}

/**
 * Whether a catalog entry is offered for installing for one person: a remote
 * MCP connection whose auth can hold the person's own credential
 * ({@link identityInstallableAuth}). It is a property of the entry's auth, not
 * a catalog flag (ADR-0069); restricting a connector to workspace install is
 * the operator's policy (ADR-0068). `list_personal_catalog` filters by it and
 * `list_directory` reports it per entry, so neither offers a personal install
 * that `handleInstallIdentity` then refuses.
 */
function offeredForPersonalInstall(ctx: ManageConnectorsContext, entry: CatalogListing): boolean {
  return (
    entry.install.kind === "remote-oauth" &&
    identityInstallableAuth(ctx, entry.install.auth, entry.id)
  );
}

/**
 * The operator-facing message for a brokered connector whose provider this
 * deployment has not configured. Names the config path generically because it
 * IS generic: every provider's block is `connectors.providers.<id>`.
 */
function brokerNotConfiguredMessage(entryName: string, auth: string): string {
  // Every provider resolves its settings from `connectors.providers.<id>` and
  // its credential from `<ID>_API_KEY` as the one env fallback (see
  // `providers/registry.ts`), so naming both is generic, not a per-vendor case.
  const envVar = `${auth.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
  return (
    `"${entryName}" is brokered by "${auth}", which is not configured on this platform. ` +
    `Declare connectors.providers.${auth} in nimblebrain.json (or set ${envVar} in the ` +
    "platform env) and restart the API."
  );
}

/** Inputs to {@link deriveConnectorStatus}. Subset of InstalledEntry's
 *  shape so the helper has a small, testable surface. */
export interface StatusInputs {
  /** ConnectionState as exposed by the lifecycle. */
  state: string;
  /** True when a static-auth catalog entry has no OAuth client configured. */
  missingOAuthClient?: boolean;
  /** Last connection error from the principal Connection (crashed / dead / reauth_required). */
  lastError?: string;
}

/** The status {@link deriveConnectorStatus} returns. */
export type ConnectorStatus =
  "ready" | "needs_setup" | "not_connected" | "needs_auth" | "connecting" | "failed" | "starting";

/**
 * Collapse a connector's underlying flags into a generic, type-agnostic
 * status for the UI:
 *
 *   ready          — works
 *   needs_setup    — admin must configure the OAuth client before
 *                     this is usable
 *   not_connected  — installed with no connection: never connected, or
 *                     disconnected on purpose. A resting state, not an error
 *                     (Connect)
 *   needs_auth     — a connection that worked broke without anyone asking:
 *                     its credential was revoked or expired (Reconnect)
 *   connecting     — OAuth flow in flight
 *   failed         — connection dead with no actionable next step
 *   starting       — connection being established
 *
 * Priority — setup blocks auth blocks usage. A static-auth connector whose
 * OAuth never succeeded because the client secret is missing surfaces
 * as `needs_setup` (the actionable cause), never as `failed`.
 *
 * The connector-type detail — *which* credentials missing, *what* button
 * label — is left to the UI, derived from the other InstalledConnector
 * fields. This helper's job is the discriminator + a human-readable
 * reason string for tooltips / banners.
 */
export function deriveConnectorStatus(input: StatusInputs): {
  status: ConnectorStatus;
  statusReason?: string;
} {
  // 1. Setup gates everything. OAuth client missing → admin acts first.
  if (input.missingOAuthClient) {
    return {
      status: "needs_setup",
      statusReason: "OAuth client not configured for this workspace.",
    };
  }
  // 2. Auth lifecycle. A broken connection needs someone to act; one that
  //    was never connected, or was disconnected, is at rest.
  if (input.state === "reauth_required") {
    return {
      status: "needs_auth",
      statusReason: input.lastError ?? "Sign in again to continue using this connector.",
    };
  }
  if (input.state === "not_authenticated") {
    return { status: "not_connected", statusReason: "Connect to use this connector." };
  }
  // 3. Transient flows.
  if (input.state === "pending_auth") {
    return { status: "connecting" };
  }
  if (input.state === "starting") {
    return { status: "starting" };
  }
  // 4. Failures. Reported with the reason; the web client decides the
  //    affordance (`resolveAction` in ConnectorHeader.tsx — Reconnect,
  //    usually). `dead` covers a connector whose boot-start failed, which the
  //    doors revive on next use.
  if (input.state === "crashed" || input.state === "dead" || input.state === "stopped") {
    return {
      status: "failed",
      ...(input.lastError ? { statusReason: input.lastError } : {}),
    };
  }
  // 5. Default — running, no missing config, no failed connection.
  return { status: "ready" };
}

const CONNECTOR_ACTIONS = [
  "list_catalog",
  "list_directory",
  "get_setup",
  "list_installed",
  "get_installed",
  "list_tools",
  "list_tools_with_permissions",
  "install",
  "update_plugin",
  "connect_api_key",
  "disconnect",
  "uninstall",
  "get_permissions",
  "set_permissions",
  "set_record_sources",
  "set_oauth_client",
  "remove_oauth_client",
  "get_redirect_uri",
  "list_bound_skills",
  "read_bound_skill",
  "list_plugins",
  "list_personal_connectors",
  "list_personal_catalog",
  "grant_connector",
  "revoke_connector",
  "set_secret",
  "delete_secret",
  "list_secret_keys",
] as const;

type ConnectorAction = (typeof CONNECTOR_ACTIONS)[number];

/**
 * What each action needs. A workspace's connector is shared by its members, so
 * an action on one is decided in that workspace; a personal connector is its
 * owner's, so an action on one needs only that the caller owns it.
 *
 * Cases name what the handler tells apart: whose connector (`workspace`,
 * `personal`), where an install comes from (`catalog`, `byUrl`), whether a
 * personal install names a workspace to grant what it connects in
 * (`personalWithGrant`, decided in that workspace as `grant_connector` is),
 * and whether an account is already connected (`first`, `replace`).
 */
export const MANAGE_CONNECTORS_REQUIRES = {
  list_catalog: "seat",
  list_directory: "seat",
  get_setup: "seat",
  list_installed: "seat",
  get_installed: "seat",
  list_tools: "seat",
  list_tools_with_permissions: { workspace: "seat", personal: "caller" },
  install: {
    catalog: "workspace:install",
    byUrl: "workspace:manage",
    personal: "caller",
    personalWithGrant: "workspace:own-connectors",
  },
  update_plugin: { workspace: "workspace:manage", personal: "caller" },
  connect_api_key: { first: "workspace:connect", replace: "workspace:manage" },
  disconnect: { workspace: "workspace:manage", personal: "caller" },
  uninstall: { workspace: "workspace:manage", personal: "caller" },
  get_permissions: { workspace: "seat", personal: "caller" },
  set_permissions: { workspace: "workspace:manage", personal: "caller" },
  set_record_sources: "workspace:manage",
  set_oauth_client: "workspace:manage",
  remove_oauth_client: "workspace:manage",
  get_redirect_uri: "caller",
  list_bound_skills: "seat",
  read_bound_skill: "seat",
  list_plugins: "seat",
  list_personal_connectors: "caller",
  list_personal_catalog: "caller",
  grant_connector: "workspace:own-connectors",
  revoke_connector: "caller",
  set_secret: "workspace:manage",
  delete_secret: "workspace:manage",
  list_secret_keys: "workspace:manage",
} as const satisfies Record<ConnectorAction, RequirementCases>;

const REQUIRES = MANAGE_CONNECTORS_REQUIRES;

export function createManageConnectorsTool(ctx: ManageConnectorsContext): KernelTool {
  return {
    name: "manage_connectors",
    requires: MANAGE_CONNECTORS_REQUIRES,
    description:
      "List, install, sign out, and remove remote MCP connectors. Workspace connectors are shared by all members; personal (identity) connectors are a person's own and follow them across workspaces. The verbs mean the same for both owners: `disconnect` signs a connector out (its credentials go; it stays installed, with its tool permissions and every workspace it is on in), and `uninstall` removes it (a personal connector's grants and permissions go with it).",
    meta: { ui: { visibility: ["app"] }, ...WORKSPACE_OPTIONAL_META },
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [...CONNECTOR_ACTIONS],
          description: "Action to perform.",
        },
        catalogId: {
          type: "string",
          description:
            "Catalog entry id (required for set_oauth_client, remove_oauth_client, connect_api_key).",
        },
        address: {
          type: "string",
          description:
            "A catalog item's address, `name@catalog` (e.g. `notion@nimblebrain`), as Browse lists it. For `install` it may stand in for `entry`; for `uninstall` it removes that plugin and exactly what its install produced; for `update_plugin` (required) it replaces the plugin with what its catalog lists now; for `get_setup` (required) it names the Browse row whose full install action to read; for `set_oauth_client` it names the row whose OAuth client is set, when the client's server is not installed yet; for `grant_connector` and `revoke_connector` it stands in for `serverName` to turn one of the caller's own plugins that has no connection (it brings only skills) on or off in `wsId`. With `scope: \"identity\"` it is the caller's own plugin.",
        },
        confirmedConnectors: {
          type: "array",
          items: { type: "string" },
          description:
            "For `uninstall` by `address`, optional: the server names of the connections the person was told will be removed. If the removal would take any other, it is refused (`REMOVAL_CHANGED`) and nothing is removed.",
        },
        entry: {
          type: "object",
          description:
            "CatalogListing to install (`install` takes it or `address`). The same shape returned by list_directory. A row with an `address` installs that catalog item: its artifact, verified against the listing's digest, alone decides what is installed, and the install is recorded as a plugin. An entry with only an `id` installs the one catalog item that lists that server; an id no catalog lists is refused (NOT_IN_CATALOG). On a local install only, `install: { kind: \"direct-url\", url, serverName? }` adds a server in development by its loopback URL (e.g. http://127.0.0.1:8000/mcp); the server's Server Card supplies its title, icon and placements.",
        },
        wsId: {
          type: "string",
          description:
            "Target workspace. For `install`: defaults to the workspace this call is made in (the one its URL names), so omit it to install there; supply it only to install elsewhere. With `scope: \"identity\"`, an explicit `wsId` also grants the new personal connector into that workspace (one where the caller's role holds `workspace:own-connectors`); omitted, nothing is granted. For `grant_connector`: the workspace to turn the caller's personal connector, or their own plugin that brings only skills, on in (one where the caller's role holds `workspace:own-connectors`). For `revoke_connector`: the workspace to turn it off in (any workspace). REQUIRED and explicit for both (never defaulted).",
        },
        clientId: {
          type: "string",
          description: "OAuth client_id (set_oauth_client only).",
        },
        clientSecret: {
          type: "string",
          description: "OAuth client_secret (set_oauth_client only).",
        },
        serverName: {
          type: "string",
          description:
            "Connector server name (required for disconnect, uninstall, list_tools, get_permissions, set_permissions, set_record_sources, read_bound_skill). `grant_connector` and `revoke_connector` take either this, for one of the caller's personal connectors, or `address`, for a plugin of theirs that has no connection.",
        },
        skillName: {
          type: "string",
          description:
            "For read_bound_skill: the skill's name as list_bound_skills reports it for that server.",
        },
        scope: {
          type: "string",
          enum: ["workspace", "identity"],
          description:
            'For `install`: `scope: "identity"` installs the entry as a PERSONAL connector on the caller\'s own identity (no workspace) instead of into a workspace — the Profile → Connectors action. Otherwise a workspace-vs-user scope hint for `list_installed` / `list_tools` / `uninstall` / `disconnect`. For the permission actions (`get_permissions` / `set_permissions` / `list_tools_with_permissions`) it names whose policy to address: `"identity"` is the caller\'s personal connector, `"workspace"` is the connector installed in this workspace. Omitted, the workspace install wins when this workspace has one, else the caller\'s personal connector — so when both exist under one name, pass `scope: "identity"` to reach the personal one. `list_tools_with_permissions` lists the tools of whichever connector that resolves to; the personal one needs no workspace.',
        },
        tools: {
          type: "object",
          description:
            'For set_permissions: map of tool name → "allow" | "disallow". Tools omitted are unchanged.',
          additionalProperties: { type: "string", enum: ["allow", "disallow"] },
        },
        sources: {
          type: ["array", "null"],
          items: { type: "string" },
          description:
            "For set_record_sources (workspace admin): the server names of the connectors in this workspace that `serverName` may receive records from through record arguments. An empty list revokes the grant; null clears the narrowing, so every connector in the workspace may be a source. Grants nothing unless the connector's catalog entry declares recordArguments.",
        },
        fields: {
          type: "object",
          description:
            "For connect_api_key: map of the connector's declared Composio field key → value (e.g. api_key, subdomain); handed to Composio and never persisted by the platform.",
          additionalProperties: { type: "string" },
        },
        key: {
          type: "string",
          description:
            'Credential-store key (required for set_secret and delete_secret). Dotted-namespace form, e.g. `acme.db_url`. This is the name a connector\'s config references with `{ ref: "credential", key }`.',
        },
        value: {
          type: "string",
          description:
            "The secret (set_secret only). Stored in the workspace credential store and never returned by any action — `list_secret_keys` reports keys and timestamps only. Setting an existing key replaces it, which is how a key is rotated.",
        },
      },
      required: ["action"],
    },
    handler: async (input): Promise<ToolResult> => {
      const args = resolveDispatchArgs(ctx, input);
      if (args.wsId === null && !actsWithoutWorkspace(args)) {
        return errResult(
          `"${args.action}" acts on a workspace's connectors, and this request names no workspace. Call it through a workspace.`,
        );
      }
      switch (args.action) {
        case "list_catalog":
          return handleListCatalog(ctx, args.wsId);
        case "list_directory":
          return handleListDirectory(ctx, args.wsId);
        case "get_setup":
          return handleGetSetup(ctx, args.wsId, args.address);
        case "list_installed":
          return handleListInstalled(ctx, args.wsId, args.callerId, args.listInstalledScope);
        case "get_installed":
          return handleGetInstalled(ctx, args.wsId, args.callerId, args.serverName);
        case "list_tools":
          return handleListTools(ctx, args.wsId, args.callerId, args.serverName, args.scope);
        case "list_tools_with_permissions":
          return handleListToolsWithPermissions(
            ctx,
            args.wsId,
            args.callerId,
            args.serverName,
            args.scope,
          );
        case "install":
          return handleInstall(
            ctx,
            args.identity,
            args.entry,
            args.installWsId,
            args.scope,
            args.grantTargetWsId,
            args.address,
          );
        case "update_plugin":
          return handlePluginAction(ctx, args, "update");
        case "connect_api_key":
          return handleConnectApiKey(ctx, args.wsId, args.identity, args.catalogId, args.fields);
        // One verb per thing, whoever owns the connector: `disconnect` signs it
        // out and keeps it, `uninstall` removes it.
        case "disconnect":
          if (args.scope === "identity")
            return handleSignOutIdentity(ctx, args.identity, args.serverName);
          return handleDisconnect(ctx, args.wsId, args.identity, args.serverName, args.scope);
        case "uninstall":
          if (args.address || (await pluginsNaming(ctx, args)).length > 0) {
            return handlePluginAction(ctx, args, "uninstall");
          }
          if (args.scope === "identity")
            return handleUninstallIdentity(ctx, args.identity, args.serverName);
          return handleUninstall(ctx, args.wsId, args.identity, args.serverName, args.scope);
        case "get_permissions":
          return handleGetPermissions(ctx, args.wsId, args.callerId, args.serverName, args.scope);
        case "set_permissions":
          return handleSetPermissions(
            ctx,
            args.wsId,
            args.callerId,
            args.serverName,
            args.tools,
            args.scope,
          );
        case "set_record_sources":
          return handleSetRecordSources(ctx, args.wsId, args.serverName, args.sources);
        case "set_oauth_client":
          return handleSetOAuthClient(ctx, args.wsId, args.identity, {
            catalogId: args.catalogId,
            address: args.address,
            clientId: args.clientId,
            clientSecret: args.clientSecret,
          });
        case "remove_oauth_client":
          return handleRemoveOAuthClient(ctx, args.wsId, args.identity, args.catalogId);
        case "get_redirect_uri":
          return handleGetRedirectUri(args.identity);
        case "list_bound_skills":
          return handleListBoundSkills(ctx, args.wsId);
        case "read_bound_skill":
          return handleReadBoundSkill(ctx, args.wsId, args.serverName, args.skillName);
        case "list_plugins":
          return handleListPlugins(ctx, args.wsId, args.callerId);
        case "list_personal_connectors":
          return handleListPersonalConnectors(ctx, args.callerId);
        case "list_personal_catalog":
          return handleListPersonalCatalog(ctx, args.callerId);
        case "grant_connector":
          return handleGrantConnector(
            ctx,
            args.callerId,
            args.serverName,
            args.grantTargetWsId,
            args.address,
          );
        case "revoke_connector":
          return handleRevokeConnector(
            ctx,
            args.callerId,
            args.serverName,
            args.grantTargetWsId,
            args.address,
          );
        case "set_secret":
          return handleSetSecret(ctx, args.wsId, args.identity, args.key, args.value);
        case "delete_secret":
          return handleDeleteSecret(ctx, args.wsId, args.identity, args.key);
        case "list_secret_keys":
          return handleListSecretKeys(ctx, args.wsId, args.identity);
        default:
          return errResult(`Unknown action "${args.action}".`);
      }
    },
  };
}

/**
 * The actions that act on the caller's own connectors, or name their target
 * workspace in the input, and so work with no workspace in the request. Every
 * other action reads the request's workspace, and with none it is refused before
 * dispatch rather than given a `null` to interpret. See `tools/workspace-optional.ts`.
 */
const NO_WORKSPACE_ACTIONS = new Set([
  // `install` names its target in the input (`wsId`) or installs a personal
  // connector (`scope: "identity"`); with neither it refuses in its handler.
  "install",
  "update_plugin",
  "list_personal_connectors",
  "list_personal_catalog",
  "grant_connector",
  "revoke_connector",
  "get_redirect_uri",
  // The permission owner resolves to the caller's personal connector when the
  // request names no workspace, or refuses (`resolvePermissionOwner`).
  "list_tools_with_permissions",
  "get_permissions",
  "set_permissions",
]);

/** With `scope: "identity"`, signing out or removing a personal connector, which needs no workspace. */
const IDENTITY_SCOPED_ACTIONS = new Set(["disconnect", "uninstall"]);

function actsWithoutWorkspace(args: DispatchArgs): boolean {
  if (NO_WORKSPACE_ACTIONS.has(args.action)) return true;
  return args.scope === "identity" && IDENTITY_SCOPED_ACTIONS.has(args.action);
}

/** Coerce an optional tool-input field to a string, empty when absent. */
function str(v: unknown): string {
  return String(v ?? "");
}

/**
 * Coerced dispatch arguments for `manage_connectors`, resolved once so the
 * action switch stays a pure, branch-free dispatch.
 */
interface DispatchArgs {
  action: string;
  wsId: string | null;
  identity: UserIdentity | null;
  callerId: string | null;
  serverName: string;
  /** For `read_bound_skill`: the skill's name on `serverName`. */
  skillName: string;
  scope: string | undefined;
  listInstalledScope: string;
  catalogId: string;
  clientId: string;
  clientSecret: string;
  fields: Record<string, unknown>;
  tools: Record<string, unknown>;
  /** For `set_record_sources`: the raw `sources` input (validated by the handler). */
  sources: unknown;
  entry: unknown;
  /** A catalog item's `name@catalog`, for the plugin actions. */
  address: string;
  /** For `uninstall` by address: the raw `confirmedConnectors` input (validated by the handler). */
  confirmedConnectors: unknown;
  installWsId: string | undefined;
  /** Explicit grant/revoke target workspace (input `wsId`, no header fallback). */
  grantTargetWsId: string | null;
  /** Credential-store key for the secret actions. */
  key: string;
  /**
   * Secret value for `set_secret`. NOT trimmed here: leading/trailing
   * whitespace can be part of a secret, and the one thing a store must not do is
   * quietly hand back something other than what was set. `set_secret` rejects a
   * value that is *only* whitespace instead.
   */
  value: string;
}

/** Coerce the raw tool input + request context into typed dispatch args. */
function resolveDispatchArgs(
  ctx: ManageConnectorsContext,
  input: Record<string, unknown>,
): DispatchArgs {
  const wsId = ctx.getWorkspaceId();
  const identity = ctx.getIdentity();
  return {
    action: str(input.action),
    wsId,
    identity,
    callerId: identity?.id ?? null,
    serverName: str(input.serverName),
    skillName: str(input.skillName),
    scope: input.scope ? String(input.scope) : undefined,
    listInstalledScope: String(input.scope ?? "all"),
    catalogId: str(input.catalogId),
    clientId: str(input.clientId),
    clientSecret: str(input.clientSecret),
    fields: (input.fields as Record<string, unknown>) ?? {},
    tools: (input.tools as Record<string, unknown>) ?? {},
    sources: input.sources,
    entry: input.entry as unknown,
    address: str(input.address).trim(),
    confirmedConnectors: input.confirmedConnectors,
    // Default the install target to the request's workspace — the same
    // `ctx.getWorkspaceId()` (the workspace in the request URL) every other
    // action on this tool uses. The web shell installs into the
    // workspace the user is viewing; it does not carry a separately-picked
    // target. An explicit `wsId` arg still wins for direct API callers. Keeping
    // install on the same workspace selector as connect / list / status is what
    // closes the "Connector not installed" scope mismatch (an install seeded under
    // one workspace, then read under another).
    installWsId: input.wsId === undefined ? (wsId ?? undefined) : String(input.wsId),
    // Grant/revoke target is explicit only — never the request's workspace
    // (the profile page has no workspace focus of its own, and the workspace
    // its calls go through must not silently become the grant target). Trimmed like `installWsId` so a
    // whitespace-only value fails the clean "wsId is required" check.
    grantTargetWsId:
      input.wsId !== undefined && String(input.wsId).trim() !== ""
        ? String(input.wsId).trim()
        : null,
    key: str(input.key).trim(),
    value: str(input.value),
  };
}

/**
 * `get_redirect_uri` — the OAuth callback URL. The URL itself is effectively
 * public (surfaced in every OAuth flow), so this identity gate is convention
 * rather than confidentiality: every other action on this tool requires an
 * authenticated identity, and the unauthenticated outlier here was a
 * maintenance trip-wire flagged in PR review.
 */
function handleGetRedirectUri(identity: UserIdentity | null): ToolResult {
  if (!identity) {
    return errResult("Authentication required.");
  }
  return {
    content: textContent("OAuth callback URL."),
    structuredContent: { redirectUri: mcpAuthCallbackUrl() },
    isError: false,
  };
}

// ── Action handlers ──────────────────────────────────────────────────

async function handleListCatalog(
  ctx: ManageConnectorsContext,
  wsId: string | null,
): Promise<ToolResult> {
  const catalog = await ctx.runtime
    .getConnectorCatalog(wsId ? { kind: "workspace", wsId } : undefined)
    .catalogEntries();
  const ws = wsId ? await ctx.runtime.getWorkspaceStore().get(wsId) : null;
  const allowList = ws?.connectorsAllowList;
  const filtered =
    allowList && Array.isArray(allowList) && allowList.length > 0
      ? catalog.filter((entry) => allowList.includes(entry.id))
      : catalog;
  return {
    content: textContent(`Catalog: ${filtered.length} entries.`),
    structuredContent: { catalog: filtered },
    isError: false,
  };
}

/** Browse's rows for this runtime: its catalogs' listings. */
function browse(
  ctx: ManageConnectorsContext,
  isOAuthClientConfigured?: (catalogId: string, clientSecretKey?: string) => Promise<boolean>,
): Promise<BrowseResult> {
  return browseCatalog({
    listings: ctx.runtime.getCatalogListings(),
    brokers: ctx.runtime.getManagedConnectorRegistry(),
    ...(isOAuthClientConfigured ? { isOAuthClientConfigured } : {}),
  });
}

/**
 * Browse: every configured catalog's listed items, side by side, each
 * addressed `name@catalog` with a status (`src/catalogs/browse.ts`, ADR-0077).
 *
 * A catalog that could not be read, and a connector-list file that could not,
 * are surfaced in `errors` so the UI can show partial results.
 */
async function handleListDirectory(
  ctx: ManageConnectorsContext,
  wsId: string | null,
): Promise<ToolResult> {
  // Hoist the workspace fetch + credential-store handle out of the
  // closure so the closure does at most one disk read per static-auth
  // catalog entry. With it inlined the Browse page would fan out to
  // ~10 sequential reads (one workspace.json + one credential probe
  // per static-auth entry) on every load — N+1 and growing with the
  // catalog.
  const ws = wsId ? await ctx.runtime.getWorkspaceStore().get(wsId) : null;
  const credStore = wsId ? ctx.runtime.getCredentialStore() : null;
  const isOAuthClientConfigured =
    wsId && ws && credStore
      ? async (catalogId: string, clientSecretKey?: string): Promise<boolean> => {
          if (isInstanceOAuthClientDeclared(catalogId)) return true;
          if (!ws.oauthClients?.[catalogId]?.clientId) return false;
          // A plugin row whose secret key is in its artifact: the client id decides.
          if (!clientSecretKey) return true;
          const secret = await credStore.get({ kind: "workspace", wsId }, clientSecretKey, {
            caller: "connector-tools:list_directory",
            purpose: "report whether OAuth client setup is complete",
          });
          return secret !== null;
        }
      : undefined;

  const result = await browse(ctx, isOAuthClientConfigured);
  // Each entry says whether one person can install it on their own account, so
  // Browse offers "Just me" only where the identity install accepts it.
  const entries = result.entries.map((e) => ({
    ...e,
    personalInstallable: offeredForPersonalInstall(ctx, e),
  }));
  return {
    content: textContent(
      `Directory: ${entries.length} entries (${result.errors.length} registry errors).`,
    ),
    structuredContent: { entries, errors: result.errors },
    isError: false,
  };
}

/**
 * `list_bound_skills` — every skill the workspace's connectors contribute to
 * the model's context, without their bodies: the curated overlays materialized
 * here (`overlays`, with provenance) and the skills connected servers publish
 * through the Skills extension (`published`, with how each loads). A server
 * with an overlay publishes none here, because the overlay supersedes them.
 * Neither kind is an authored skill, so neither appears in `skills__list`.
 */
async function handleListBoundSkills(
  ctx: ManageConnectorsContext,
  wsId: string | null,
): Promise<ToolResult> {
  if (!wsId) {
    return errResult("No workspace in scope — pass `wsId` or call from a workspace.");
  }
  const overlays = ctx.runtime.listConnectorOverlays(wsId);
  const published = await ctx.runtime.listPublishedSkills(wsId);
  const lines = [
    ...overlays.map((o) => `- ${o.server}: ${o.name} (overlay${o.source ? `, ${o.source}` : ""})`),
    ...published.map((p) => `- ${p.server}: ${p.name} (published, ${p.loadingStrategy})`),
  ];
  return {
    content: textContent(
      lines.length ? lines.join("\n") : "No connector skills bound in this workspace.",
    ),
    structuredContent: { wsId, overlays, published },
    isError: false,
  };
}

/**
 * `list_plugins` — what this workspace has, as plugins (ADR-0068): the
 * workspace's own, and the caller's personal ones with whether each is granted
 * here (ADR-0069). Each server says the account it is signed in as. Read through
 * the same paths as `list_installed`, `list_personal_connectors` and
 * `list_bound_skills`; `projectPlugins` shapes the result.
 */
async function handleListPlugins(
  ctx: ManageConnectorsContext,
  wsId: string | null,
  callerId: string | null,
): Promise<ToolResult> {
  if (!wsId) {
    return errResult("No workspace in scope — call from a workspace.");
  }
  if (!callerId) return errResult("Authentication required.");
  const records = ctx.runtime.getPluginRecords();
  const [workspace, personal, published, workspaceRecords, personalRecords] = await Promise.all([
    listInstalledEntries(ctx, wsId, callerId, { withIdentity: true }),
    listPersonalConnectorEntries(ctx, callerId, { withPlacements: true }),
    ctx.runtime.listPublishedSkills(wsId),
    records.list({ kind: "workspace", wsId }),
    records.list({ kind: "person", userId: callerId }),
  ]);
  const output: PluginsListOutput = projectPlugins({
    wsId,
    workspaceRecords,
    personalRecords,
    ...(await pluginListingFacts(ctx, [...workspaceRecords, ...personalRecords])),
    workspace: workspace.map((c) => ({ ...c, description: c.catalog?.description })),
    personal: personal.map((c) => ({ ...c, ...deriveConnectorStatus({ state: c.state }) })),
    overlays: ctx.runtime.listConnectorOverlays(wsId),
    personalOverlays: personalOverlayFacts(ctx, callerId, wsId, personal),
    published,
    workspacePool: poolSkillFacts(ctx, { kind: "workspace", wsId }, workspaceRecords),
    personalPool: poolSkillFacts(ctx, { kind: "person", userId: callerId }, personalRecords),
    placements: ctx.runtime.getPlacementRegistry().forWorkspace(wsId),
  });
  const lines = output.plugins.map((p) => {
    const here = p.owner.kind === "person" && !p.granted ? ", not granted here" : "";
    const state = p.servers.length > 0 ? p.servers.map((s) => s.status).join(", ") : "skills only";
    return `- ${p.displayName} (${p.owner.kind}${here}; ${state})`;
  });
  return {
    content: textContent(lines.length ? lines.join("\n") : "No plugins in this workspace."),
    structuredContent: output,
    isError: false,
  };
}

/**
 * A person's own connections' bound skills as their store holds them. Not read
 * unless one of their connections is granted to `wsId`: a bound skill is
 * listed only for a connection granted here.
 */
function personalOverlayFacts(
  ctx: ManageConnectorsContext,
  userId: string,
  wsId: string,
  personal: ReadonlyArray<{ grantedWorkspaces: readonly string[] }>,
): ConnectorOverlayInfo[] {
  if (!personal.some((c) => c.grantedWorkspaces.includes(wsId))) return [];
  const { connectorSkills } = managedSkillRoots(ctx.runtime.getWorkDir(), {
    kind: "person",
    userId,
  });
  return listConnectorOverlays(connectorSkills);
}

/**
 * An owner's unbound managed skills as their pool holds them: what the listing
 * says of the skills `records` name, by the loading rule `skills__list` uses.
 * Not read when no record names a skill.
 */
function poolSkillFacts(
  ctx: ManageConnectorsContext,
  owner: PluginOwner,
  records: readonly InstalledPluginRecord[],
): PoolSkillFacts[] {
  if (!records.some((r) => r.skills.length > 0)) return [];
  const { pluginSkills } = managedSkillRoots(ctx.runtime.getWorkDir(), owner);
  return loadManagedPoolSkills(pluginSkills).map((s) => ({
    name: s.manifest.name,
    ...(s.manifest.description ? { description: s.manifest.description } : {}),
    ...(s.sourcePath ? { id: s.sourcePath } : {}),
    mechanism: resolveLoadingMechanism(s.manifest),
    ...(s.manifest.toolAffinity ? { toolAffinity: s.manifest.toolAffinity } : {}),
    ...(s.manifest.triggers ? { triggers: s.manifest.triggers } : {}),
  }));
}

/**
 * How the catalogs' listings show each installed plugin, by address: the
 * entries' display fields, never an artifact. Which ones their catalog no
 * longer offers: its listing was read and lists no such entry, or the catalog
 * is no longer configured (ADR-0077: an `available` item stays installed and
 * shows as no longer offered). A catalog that cannot be read says neither,
 * nor does one whose listing dropped an entry as invalid, since that entry may
 * be one it still lists: that item shows as installed, without the flag. And
 * the digest each one's entry lists now, which says whether it has an update.
 * Only read when some record is installed.
 */
async function pluginListingFacts(
  ctx: ManageConnectorsContext,
  records: readonly InstalledPluginRecord[],
): Promise<{
  displays: Map<string, PluginDisplay>;
  notOffered: Set<string>;
  listedDigests: Map<string, string>;
}> {
  const none = { displays: new Map(), notOffered: new Set<string>(), listedDigests: new Map() };
  if (records.length === 0) return none;
  const wanted = new Set(records.map((r) => r.address));
  try {
    const snapshots = await ctx.runtime.getCatalogListings().snapshots();
    return {
      displays: displaysOf(snapshots, wanted),
      notOffered: notOfferedOf(snapshots, wanted),
      listedDigests: listedDigestsOf(snapshots, wanted),
    };
  } catch (err) {
    log.warn(`[plugins] listings cannot be read for the plugin list: ${String(err)}`);
    return none;
  }
}

/**
 * The digest each wanted address's entry names, from the first catalog that
 * lists it, as `update_plugin` finds it (`findListedEntry`).
 */
function listedDigestsOf(
  snapshots: readonly CatalogSnapshot[],
  wanted: ReadonlySet<string>,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of snapshots.flatMap((s) => s.entries)) {
    if (!wanted.has(e.address) || out.has(e.address) || e.digest === undefined) continue;
    out.set(e.address, e.digest);
  }
  return out;
}

/** The listing entries' display fields for each wanted address, first catalog first. */
function displaysOf(
  snapshots: readonly CatalogSnapshot[],
  wanted: ReadonlySet<string>,
): Map<string, PluginDisplay> {
  const out = new Map<string, PluginDisplay>();
  for (const e of snapshots.flatMap((s) => s.entries)) {
    if (!wanted.has(e.address) || out.has(e.address)) continue;
    out.set(e.address, {
      displayName: e.displayName,
      ...(e.description ? { description: e.description } : {}),
      ...(e.iconUrl ? { iconUrl: e.iconUrl } : {}),
    });
  }
  return out;
}

/** The wanted addresses whose catalog is unconfigured, or was read clean and lists no such entry. */
function notOfferedOf(
  snapshots: readonly CatalogSnapshot[],
  wanted: ReadonlySet<string>,
): Set<string> {
  const out = new Set<string>();
  for (const address of wanted) {
    const catalog = address.slice(address.lastIndexOf("@") + 1);
    const snapshot = snapshots.find((s) => s.catalog.name === catalog);
    if (!snapshot) out.add(address);
    else if (
      snapshot.origin !== "none" &&
      snapshot.diagnostics.length === 0 &&
      !snapshot.entries.some((e) => e.address === address)
    ) {
      out.add(address);
    }
  }
  return out;
}

/**
 * `read_bound_skill` — one connector skill's body as the model receives it,
 * by the server and name `list_bound_skills` reports.
 */
async function handleReadBoundSkill(
  ctx: ManageConnectorsContext,
  wsId: string | null,
  serverName: string,
  skillName: string,
): Promise<ToolResult> {
  if (!wsId) {
    return errResult("No workspace in scope — pass `wsId` or call from a workspace.");
  }
  if (!serverName || !skillName) {
    return errResult("`serverName` and `skillName` are required for read_bound_skill.");
  }
  const read = await ctx.runtime.readConnectorSkill(wsId, serverName, skillName);
  if (!read) {
    return errResult(
      `No skill "${skillName}" from "${serverName}" in this workspace. Call list_bound_skills for the current set.`,
    );
  }
  if (!read.ok) {
    return errResult(
      read.reason === "unverified"
        ? `"${serverName}" served content for "${skillName}" that does not match its skills listing, so the runtime does not use it.`
        : `"${serverName}" did not return "${skillName}". The server may be unreachable.`,
    );
  }
  return {
    content: textContent(read.body),
    structuredContent: { serverName, skillName, kind: read.kind, body: read.body },
    isError: false,
  };
}

/**
 * One entry of `list_installed`'s response: a connector's install state plus
 * the live probes the Connectors UI renders. `status` is derived last, from
 * every populated flag, by {@link deriveConnectorStatus}.
 */
type InstalledEntry = {
  serverName: string;
  connectorName: string;
  /**
   * The name to show a person, resolved once here so every surface shows the same
   * one: the catalog entry's name, else the name the connector declares for its
   * host UI, else the server name. Clients read this and never re-derive it.
   */
  displayName: string;
  /**
   * Whether Disconnect means anything for this connector: its connection rests on a
   * credential a person authorized (see `ConnectorLifecycleManager.isDisconnectable`).
   * False for a fleet connector's platform-minted token or a stored static credential.
   */
  disconnectable: boolean;
  version: string;
  /**
   * The version the running server reports in its MCP `initialize` handshake
   * (serverInfo.version), sanitized. Distinct from `version`, which is the
   * catalog/manifest's *declared* version: this is what's actually connected.
   * Untrusted (the server sets it) and display-only. Absent when the source is
   * stopped or the server reports none.
   */
  handshakeVersion?: string;
  state: string;
  // Only workspace-scope connectors appear here; personal connectors live on
  // the identity plane (`IdentityConnectorStore`). Every population site below
  // emits `"workspace"`.
  scope: "workspace";
  interactive: boolean;
  toolCount: number;
  /**
   * The bare names of this connector's tools the caller may call, decided by
   * the gate every dispatch door refuses with (`Runtime.toolAdmission`:
   * the catalog's `adminTools` against the caller's workspace role, and the
   * host-only lifecycle handlers no one calls). A UI offers a control only
   * when the tool behind it is listed. It describes tools, never a role, so a
   * change to who may call what changes this list and nothing that reads it.
   * Empty when the connector is not running.
   */
  allowedTools: string[];
  /**
   * Brand icon URL, from the catalog entry this connector matched. Falls
   * through to the deterministic letter avatar when unset (the connector
   * isn't in any enabled registry, or the fetch failed).
   */
  iconUrl?: string;
  url?: string;
  catalogId?: string | null;
  catalog?: ConnectorCatalogEntry;
  authorizationUrl?: string;
  /**
   * The account the connection is signed in as. Read only for a single-connector
   * request (`get_installed`), since each read writes a credential audit line.
   */
  identity?: ConnectedAccountIdentity;
  missingOAuthClient?: boolean;
  /**
   * Last connection error for crashed / dead / reauth_required states.
   * Pulled from the principal Connection — only present when the
   * underlying OAuth or transport actually failed and recorded the
   * error. UI uses this to render a red "Failed: <reason>" line on
   * the OAuth connection section.
   */
  lastError?: string;
  /**
   * Per-workspace OAuth client config — present only for
   * static-auth catalog entries the workspace has configured. Carries
   * the public clientId, audit metadata, and a best-effort display
   * label so the Configure page can render "Configured by Sarah" without
   * a second API round-trip. Secret is never echoed.
   */
  workspaceOAuthClient?: {
    clientId: string;
    configuredAt: string;
    configuredBy: string;
    configuredByLabel?: string;
  };
  /**
   * Generic, type-agnostic status the UI renders without re-deriving
   * from the underlying ConnectionState + credential probes. A handful of
   * values collapse what would otherwise be ~10 specific failure modes —
   * the connector-type detail (which credentials missing, which
   * action label) is derived in the UI from the other fields. See
   * {@link deriveConnectorStatus} for the values and their priority.
   */
  status: ConnectorStatus;
  /** Human-readable detail for status. Surfaces in tooltips / banners. */
  statusReason?: string;
};

/** Request-scoped inputs shared across every {@link buildInstalledEntry} call. */
interface InstalledEntryDeps {
  ctx: ManageConnectorsContext;
  wsId: string;
  /** One workspace fetch covers oauthClients lookups for every static-auth
   *  catalog match, rather than one disk read per installed connector. */
  ws: Workspace | null;
  registry: ReturnType<Runtime["getRegistryForWorkspace"]>;
  credStore: CredentialStore;
  catalogByUrl: Map<string, ConnectorCatalogEntry>;
  catalogById: Map<string, ConnectorCatalogEntry>;
  resolveUserLabel: (userId: string) => Promise<string | undefined>;
  /** The caller's admission to this workspace's connector tools, read once. */
  admission: ToolAdmission;
  /** When set, `buildInstalledEntry` skips every instance except this one
   *  before any per-instance IO. */
  onlyServerName?: string;
  /** Read each running connector's signed-in account (see `buildInstalledEntry`). */
  withIdentity?: boolean;
}

/** The ref's URL and its catalog entry (see `catalogEntryForRef`). */
function resolveInstanceCatalog(
  instance: ConnectorInstance,
  catalogByUrl: Map<string, ConnectorCatalogEntry>,
  catalogById: Map<string, ConnectorCatalogEntry>,
): { url: string | undefined; cat: ConnectorCatalogEntry | undefined } {
  const ref = instance.ref;
  if (!ref) return { url: undefined, cat: undefined };
  return { url: ref.url, cat: catalogEntryForRef(ref, catalogByUrl, catalogById) };
}

/**
 * Tools for a connector's read surface, kept fresh for remote sources. An
 * in-process source changes its tool set only on restart (which already drops
 * the memo), so it reads the memo directly; only remote sources need the
 * age-gated re-fetch. Here it waits for the answer, where the agent's run
 * listing serves the memo past a short wait; both use one max age
 * (`REMOTE_TOOL_LIST_MAX_AGE_MS`).
 */
async function readConnectorTools(source: ToolSource): Promise<Tool[]> {
  if (source instanceof McpSource && source.isRemote()) {
    return source.toolsWithMaxAge(REMOTE_TOOL_LIST_MAX_AGE_MS);
  }
  return source.tools();
}

/**
 * Tools + reported version from the live source — best-effort (a stopped
 * source returns [] and has no version). `getReportedVersion` is McpSource-
 * specific (not on the ToolSource interface), reached by the same `instanceof`
 * narrowing the system-prompt composer uses for instructions.
 */
async function probeToolsAndVersion(
  registry: ReturnType<Runtime["getRegistryForWorkspace"]>,
  serverName: string,
): Promise<{
  tools: Tool[];
  handshakeVersion: string | undefined;
  handshakeTitle: string | undefined;
}> {
  let tools: Tool[] = [];
  let handshakeVersion: string | undefined;
  let handshakeTitle: string | undefined;
  try {
    const src = registry.getSource(serverName);
    if (src) {
      tools = await readConnectorTools(src);
      if (src instanceof McpSource) {
        handshakeVersion = src.getReportedVersion();
        handshakeTitle = src.getReportedTitle();
      }
    }
  } catch {
    // ignore
  }
  return { tools, handshakeVersion, handshakeTitle };
}

/** The bare names of `tools` that `admission` lets the caller call. */
function allowedToolNames(tools: readonly Tool[], admission: ToolAdmission): string[] {
  return filterAdmittedTools(tools, admission).map((t) => splitInnerToolName(t.name).bareToolName);
}

/**
 * Enrich a remote entry with its live OAuth connection state (authorizationUrl,
 * lastError) and the static-auth missing-OAuth-client probe.
 */
async function applyRemoteConnectionState(
  entry: InstalledEntry,
  instance: ConnectorInstance,
  ref: ConnectorRef,
  url: string,
  cat: ConnectorCatalogEntry | undefined,
  credStore: CredentialStore,
  wsId: string,
): Promise<void> {
  entry.url = url;
  entry.catalogId = cat?.id ?? null;
  if (cat) entry.catalog = cat;
  const conn = instance.connections?.get("_workspace") ?? null;
  if (conn?.authorizationUrl) entry.authorizationUrl = conn.authorizationUrl;
  if (conn?.lastError) entry.lastError = conn.lastError;
  if (isInstanceOAuthClientRef(ref.oauthClient)) {
    if (!isInstanceOAuthClientDeclared(ref.oauthClient.instanceClient)) {
      entry.missingOAuthClient = true;
    }
    return;
  }
  const clientSecret = oauthClientSecretRef(ref.oauthClient);
  if (clientSecret) {
    // A presence probe, not a use: `get` without a `reveal` writes no audit line.
    const wrapped = await credStore.get({ kind: "workspace", wsId }, clientSecret.key, {
      caller: "connector-tools:list_installed",
      purpose: "report whether OAuth client setup is complete",
    });
    if (!wrapped) entry.missingOAuthClient = true;
  }
}

/**
 * Attach the workspace's OAuth client config (static-auth only). The
 * Configure page reads this to render the "Configured by ... on ..." audit line
 * + Edit affordance. clientId is public; the secret never leaves the store.
 */
async function applyWorkspaceOAuthClient(
  entry: InstalledEntry,
  cat: ConnectorCatalogEntry | undefined,
  ws: Workspace | null,
  resolveUserLabel: (userId: string) => Promise<string | undefined>,
): Promise<void> {
  // An instance OAuth client is the operator's: there is no workspace record to show or edit.
  const op =
    cat?.auth === "static" && !isInstanceOAuthClientDeclared(cat.id)
      ? ws?.oauthClients?.[cat.id]
      : undefined;
  if (!op) return;
  const label = await resolveUserLabel(op.configuredBy);
  entry.workspaceOAuthClient = {
    clientId: op.clientId,
    configuredAt: op.configuredAt,
    configuredBy: op.configuredBy,
    ...(label ? { configuredByLabel: label } : {}),
  };
}

/**
 * The account an owner's connection is signed in as, or null. Read from what
 * the connection's sign-in recorded; a connection with nothing recorded is
 * asked, once, through the tool its catalog entry declares
 * (`lookUpConnectorIdentity`). Display-only, so any failure reads as no
 * identity.
 *
 * `catalog` is the operator's entries the ref is bound against; a caller that
 * already resolved the ref's entry passes just that one.
 */
async function readConnectorIdentity(
  ctx: ManageConnectorsContext,
  owner: ConnectorOwner,
  ref: ConnectorRef,
  serverName: string,
  catalog: readonly ConnectorCatalogEntry[],
): Promise<ConnectedAccountIdentity | null> {
  try {
    return (
      (await storedConnectorIdentity(ctx, owner, ref, serverName)) ??
      (await lookUpConnectorIdentity(ctx, owner, ref, serverName, catalog))
    );
  } catch {
    return null;
  }
}

/**
 * What the sign-in recorded. A brokered connector asks its provider, which
 * reads what it stored when the connection landed; a runtime-native OAuth
 * connector reads the OIDC claims captured from the token response.
 */
async function storedConnectorIdentity(
  ctx: ManageConnectorsContext,
  owner: ConnectorOwner,
  ref: ConnectorRef,
  serverName: string,
): Promise<ConnectedAccountIdentity | null> {
  const brokered = brokeredRef(ref);
  if (brokered) {
    const provider = ctx.runtime.getManagedConnectorRegistry().get(brokered.provider);
    const workDir = ctx.runtime.getWorkDir();
    return (await provider?.identity?.({ owner, brokered, workDir })) ?? null;
  }
  const claims = await new McpOAuthRecords({ owner, serverName }).read<{
    email?: unknown;
    name?: unknown;
  }>("identity", {
    caller: "connector-tools:identity",
    purpose: `display the connected account for ${serverName}`,
  });
  if (!claims) return null;
  const out: ConnectedAccountIdentity = {};
  if (typeof claims.email === "string") out.email = claims.email;
  if (typeof claims.name === "string") out.name = claims.name;
  return out.email || out.name ? out : null;
}

/**
 * Ask the connected service which account it is signed in as, for a
 * connection whose sign-in named none: an authorization server that is not
 * OIDC, a broker that recorded no name. Only the service knows, and the tool
 * that says so is declared on its catalog entry (`account`), so this applies
 * to a ref bound to that entry and to nothing else.
 *
 * The answer is stored where the sign-in would have put it, so it is asked
 * once per sign-in: the next read finds it stored, and a new sign-in replaces
 * the record and with it the answer. That is also why only a connection that
 * has signed in is asked: a source can be warm before its connection exists,
 * and nothing would ever replace an answer stored for no sign-in.
 */
async function lookUpConnectorIdentity(
  ctx: ManageConnectorsContext,
  owner: ConnectorOwner,
  ref: ConnectorRef,
  serverName: string,
  catalog: readonly ConnectorCatalogEntry[],
): Promise<ConnectedAccountIdentity | null> {
  const binding = bindCatalogEntry(ref, catalog);
  if (binding.kind !== "bound" || !binding.entry.account) return null;
  const brokered = brokeredRef(ref);
  const provider = brokered
    ? ctx.runtime.getManagedConnectorRegistry().get(brokered.provider)
    : undefined;
  if (brokered && !provider?.recordIdentity) return null;
  if (!(await hasPersistedConnection(ctx, owner, ref, serverName))) return null;

  const label = await ctx.runtime
    .getLifecycle()
    .lookUpAccount(owner, serverName, binding.entry.account);
  if (label === null) return null;
  // The sign-in may have gone while the service was answering (a disconnect,
  // an uninstall); an answer stored then would outlive it.
  if (!(await hasPersistedConnection(ctx, owner, ref, serverName))) return null;
  const identity: ConnectedAccountIdentity = { name: label };
  if (brokered) {
    await provider?.recordIdentity?.(
      { owner, brokered, workDir: ctx.runtime.getWorkDir() },
      identity,
    );
  } else {
    await new McpOAuthRecords({ owner, serverName }).write("identity", identity);
  }
  return identity;
}

/**
 * Enrich an entry with its live OAuth connection state + OAuth client audit
 * config. Skipped when the instance carries no ref (an instance seeded before
 * its ref was persisted), which leaves the entry with the state the lifecycle
 * already reported.
 */
async function applyConnectionProbes(
  entry: InstalledEntry,
  deps: InstalledEntryDeps,
  instance: ConnectorInstance,
  url: string | undefined,
  cat: ConnectorCatalogEntry | undefined,
): Promise<void> {
  if (!url || !instance.ref) return;
  await applyRemoteConnectionState(
    entry,
    instance,
    instance.ref,
    url,
    cat,
    deps.credStore,
    deps.wsId,
  );
  await applyWorkspaceOAuthClient(entry, cat, deps.ws, deps.resolveUserLabel);
}

/**
 * The name and icon to show for a connector. Both come from its catalog entry.
 * A connector no catalog entry names (one added by URL) falls back to what it
 * says of itself: the title its live connection reports, then what its Server
 * Card gave at install (`ref.display`). No icon is fine — the UI falls back to
 * a deterministic letter avatar.
 */
function connectorFace(
  cat: ConnectorCatalogEntry | undefined,
  instance: ConnectorInstance,
  handshakeTitle: string | undefined,
): { displayName: string; iconUrl?: string } {
  if (cat) {
    return {
      displayName: cat.name || instance.serverName,
      ...(cat.iconUrl ? { iconUrl: cat.iconUrl } : {}),
    };
  }
  const display = instance.ref?.display;
  return {
    displayName: handshakeTitle || display?.title || instance.serverName,
    ...(display?.iconUrl ? { iconUrl: display.iconUrl } : {}),
  };
}

/**
 * Build one InstalledEntry for a connector instance, or null to skip it (wrong
 * workspace, or filtered out by `onlyServerName`). All per-instance IO
 * (tools() round-trip, manifest probe, credential reads) happens here so the
 * single-connector path skips it for every non-matching instance.
 */
async function buildInstalledEntry(
  deps: InstalledEntryDeps,
  instance: ConnectorInstance,
): Promise<InstalledEntry | null> {
  if (instance.wsId !== deps.wsId) return null;
  if (deps.onlyServerName && instance.serverName !== deps.onlyServerName) return null;

  const { url, cat } = resolveInstanceCatalog(instance, deps.catalogByUrl, deps.catalogById);
  const { tools, handshakeVersion, handshakeTitle } = await probeToolsAndVersion(
    deps.registry,
    instance.serverName,
  );
  // Derive from SANITIZED placements (consistent with the catalog projection),
  // so a sole spoofed placement doesn't light the chip while rendering nothing.
  const interactive =
    cat?.interactive === true || sanitizePlacements(instance.ui?.placements).length > 0;
  const { displayName, iconUrl } = connectorFace(cat, instance, handshakeTitle);

  const entry: InstalledEntry = {
    serverName: instance.serverName,
    connectorName: instance.connectorName,
    displayName,
    disconnectable: deps.ctx.runtime.getLifecycle().isDisconnectable(instance.ref),
    version: instance.version,
    ...(handshakeVersion ? { handshakeVersion } : {}),
    state: instance.state,
    // Provisional — overwritten by deriveConnectorStatus below once every probe
    // (workspaceOAuthClient, lastError) has been resolved on the entry. Initial value
    // satisfies the public InstalledConnector contract that `status` is
    // required.
    status: "ready",
    scope: "workspace",
    interactive,
    toolCount: tools.length,
    allowedTools: allowedToolNames(tools, deps.admission),
    ...(iconUrl ? { iconUrl } : {}),
  };

  await applyConnectionProbes(entry, deps, instance, url, cat);

  // Identity only on the reads that show it (the single-connector read and the
  // plugin listing): the installed list backs every shell load, and each
  // identity read writes an audit line.
  if ((deps.onlyServerName || deps.withIdentity) && instance.state === "running" && instance.ref) {
    const identity = await readConnectorIdentity(
      deps.ctx,
      { type: "workspace", wsId: deps.wsId },
      instance.ref,
      instance.serverName,
      cat ? [cat] : [],
    );
    if (identity) entry.identity = identity;
  }

  // Derive the generic UI status last so it sees every populated probe
  // (workspaceOAuthClient gate, lastError).
  const derived = deriveConnectorStatus(entry);
  entry.status = derived.status;
  if (derived.statusReason) entry.statusReason = derived.statusReason;

  return entry;
}

async function handleListInstalled(
  ctx: ManageConnectorsContext,
  wsId: string | null,
  // The principal `allowedTools` is decided for. Every view is
  // workspace-scoped, so the caller does not select one.
  callerId: string | null,
  scope: string,
  /**
   * When set, only build the entry for this specific serverName.
   * Used by `handleGetInstalled` to avoid running source.tools() and
   * the manifest+credential probes for every other connector when
   * the caller only needs one. Non-matching instances are skipped
   * before any per-instance IO.
   */
  onlyServerName?: string,
): Promise<ToolResult> {
  const installed =
    (scope === "all" || scope === "workspace") && wsId
      ? await listInstalledEntries(ctx, wsId, callerId, onlyServerName ? { onlyServerName } : {})
      : [];
  return {
    content: textContent(`Installed: ${installed.length} entries.`),
    structuredContent: { installed },
    isError: false,
  };
}

/** The connectors installed in `wsId`, as `list_installed` reports them. */
async function listInstalledEntries(
  ctx: ManageConnectorsContext,
  wsId: string,
  callerId: string | null,
  opts: { onlyServerName?: string; withIdentity?: boolean },
): Promise<InstalledEntry[]> {
  const lifecycle = ctx.runtime.getLifecycle();
  const credStore = ctx.runtime.getCredentialStore();
  // One directory instance per request — its memoized `servers()`
  // means catalogByUrl + catalogByIdMap share a single fetch even
  // though they're called separately. Reaching for the lookup tables
  // (rather than the raw catalog list + manual map-build) keeps the
  // construction concern inside the facade.
  const directory = ctx.runtime.getConnectorCatalog({ kind: "workspace", wsId });
  const catalogByUrl = await directory.catalogByUrl();
  // O(1) catalog lookups for brokered connectors whose persisted `ref.url` is a
  // per-install session URL and therefore misses `catalogByUrl`. Built once per
  // request.
  const catalogById = await directory.catalogByIdMap();
  const installed: InstalledEntry[] = [];

  // Resolve OAuth client audit labels lazily so the most common
  // installed-list shape (no static-auth connectors) does no extra IO.
  const userStore = ctx.runtime.getUserStore();
  const userLabelCache = new Map<string, string | undefined>();
  const resolveUserLabel = async (userId: string): Promise<string | undefined> => {
    if (userLabelCache.has(userId)) return userLabelCache.get(userId);
    let label: string | undefined;
    try {
      const u = await userStore.get(userId);
      label = u?.displayName?.trim() || u?.email?.trim() || undefined;
    } catch {
      // best-effort; fall back to bare userId at the call site
    }
    userLabelCache.set(userId, label);
    return label;
  };
  // Workspace-scope entries: walk every connector visible in the workspace
  // registry.
  //
  // Read directly from the lifecycle's instance map, NOT the shorthand
  // `getConnectorInstancesForWorkspace` — see the rationale on that method for why
  // its registry filter is load-bearing and why this page must bypass it.
  //
  // The short version: a connector can be installed and unregistered (torn down
  // by Disconnect, or a boot-start that failed), and this page is where the user
  // clicks Connect / Reconnect to get it back. Filtering it out would hide the
  // only affordance that recovers it.
  const deps: InstalledEntryDeps = {
    ctx,
    wsId,
    ws: await ctx.runtime.getWorkspaceStore().get(wsId),
    registry: ctx.runtime.getRegistryForWorkspace(wsId),
    credStore,
    catalogByUrl,
    catalogById,
    resolveUserLabel,
    admission: await ctx.runtime.toolAdmission(wsId, callerId ? { id: callerId } : null),
    ...opts,
  };
  for (const instance of lifecycle.getInstances()) {
    const entry = await buildInstalledEntry(deps, instance);
    if (entry) installed.push(entry);
  }
  return installed;
}

/**
 * Single-connector counterpart to `list_installed`. Returns the same
 * shape as one entry from that array, or `null` when the connector
 * isn't installed in the caller's scope. Used by the Configure
 * detail page so it doesn't fetch all 15+ installed connectors just
 * to render one.
 *
 * Internally reuses `handleListInstalled` with the `onlyServerName`
 * filter so per-instance IO (tools() round-trips, manifest probes)
 * is skipped for every non-matching connector.
 */
async function handleGetInstalled(
  ctx: ManageConnectorsContext,
  wsId: string | null,
  callerId: string | null,
  serverName: string,
): Promise<ToolResult> {
  if (!serverName) return errResult("serverName is required.");

  const result = await handleListInstalled(ctx, wsId, callerId, "all", serverName);
  if (result.isError) return result;
  const sc = result.structuredContent as { installed?: unknown[] } | undefined;
  const entries = sc?.installed ?? [];
  const installed = entries[0] ?? null;
  return {
    content: textContent(installed ? `Installed: ${serverName}` : `Not installed: ${serverName}`),
    structuredContent: { installed },
    isError: false,
  };
}

/**
 * Install a connector. The caller names a catalog item; the operator's
 * catalogs decide what that install is (ADR-0065, ADR-0077).
 *
 * Every install from a catalog is a plugin install by address: `address`, or
 * the address an entry carries, names the item, and its verified artifact
 * alone decides what is installed. A `remote-oauth` entry with only an id
 * resolves to the one listing entry that names that server (in its
 * extension's `servers`, or a bare connector's inline record); an id no
 * listing names is refused (`NOT_IN_CATALOG`), and one two entries name is
 * refused with both addresses (`AMBIGUOUS`). The caller's copy of the entry
 * is never installed. `direct-url` is the only caller-shaped install, and only
 * the local-install gate admits it.
 *
 * The local-install gate runs before the identity / workspace split, so a
 * personal install obeys it exactly as a workspace install does.
 *
 * `parseCatalogListing` still gates the wire payload's shape first, so a
 * malformed request is refused the same way whatever it names.
 */
async function handleInstall(
  ctx: ManageConnectorsContext,
  identity: UserIdentity | null,
  rawEntry: unknown,
  wsIdArg: string | undefined,
  scope: string | undefined,
  grantWsId: string | null,
  addressArg = "",
): Promise<ToolResult> {
  const address = addressArg || entryAddress(rawEntry);
  if (address) {
    if (!identity) return errResult("Authentication required.");
    return handleInstallPlugin(ctx, identity, address, wsIdArg, scope, grantWsId);
  }
  const requested = parseCatalogListing(rawEntry);
  if (!requested) return errResult("entry with install action is required.");
  if (!identity) return errResult("Authentication required.");

  // An entry with only an id installs the one catalog item that lists its server.
  if (requested.install.kind === "remote-oauth") {
    const item = await catalogItemForServer(ctx, requested.id);
    if ("isError" in item) return item;
    return handleInstallPlugin(ctx, identity, item.address, wsIdArg, scope, grantWsId);
  }

  if (ctx.runtime.getHostLoopback() === null) {
    return codedErr(
      "DIRECT_URL_NOT_ALLOWED",
      "Adding a server by URL is available only on a local install (npx nimblebrain). " +
        "Connectors on this instance come from its catalog.",
    );
  }
  return installDirectUrl(ctx, identity, requested, requested.install, wsIdArg, scope);
}

/** Install a server added by its URL on a local install (ADR-0065), into a workspace. */
async function installDirectUrl(
  ctx: ManageConnectorsContext,
  identity: UserIdentity,
  entry: CatalogListing,
  install: DirectUrlInstall,
  wsIdArg: string | undefined,
  scope: string | undefined,
): Promise<ToolResult> {
  // Personal connectors are remote MCP connections from a catalog.
  if (scope === "identity") {
    return errResult(
      `Personal connectors are remote MCP connections. "${entry.id}" installs as a ` +
        `"direct-url" connector — install it into a workspace instead.`,
    );
  }

  // `wsId` is REQUIRED for every install, but it resolves to the request's
  // workspace by default (the workspace in the request URL) — the dispatcher
  // passes `ctx.getWorkspaceId()` when no explicit arg is given. There is still no default-to-personal fallback
  // (`startConnectorSource` hard-errors on missing wsId too;
  // pooling credentials across tenants via a silent default is the failure
  // mode this guard forecloses). A call bound to no workspace and carrying
  // no `wsId` arg hits the guard below.
  const wsId = wsIdArg?.trim() ? wsIdArg.trim() : null;
  if (!wsId) {
    return errResult(
      "wsId is required for install. A call made through a workspace's " +
        "URL (/v1/workspaces/<wsId>/… or /mcp/<wsId>) installs into that " +
        "workspace; otherwise pass an explicit wsId argument. There is no " +
        "default-to-personal fallback inside this tool.",
    );
  }
  const ws = await ctx.runtime.getWorkspaceStore().get(wsId);
  if (!ws) return errResult(`Workspace "${wsId}" not found.`);

  // A server at a URL the caller names is not one a catalog offers, so adding
  // it asks for the permission that changes the workspace's connectors.
  const admission = workspaceInstallAdmission(ws, identity, entry, REQUIRES.install.byUrl);
  if (admission) return admission;

  return handleInstallDirectUrl(ctx, wsId, ws, install);
}

/** The `address` an install request's entry carries, when it carries one. */
function entryAddress(raw: unknown): string {
  const address = (raw as { address?: unknown } | null)?.address;
  return typeof address === "string" ? address.trim() : "";
}

/**
 * The catalog item an id-only install request means: the one listing entry
 * that names server `id` (in its extension's `servers`, or a bare connector's
 * inline record). An id no listing names is `NOT_IN_CATALOG`; two entries
 * naming the server is a refusal that names both addresses.
 */
async function catalogItemForServer(
  ctx: ManageConnectorsContext,
  id: string,
): Promise<{ address: string } | ToolResult> {
  const addresses: string[] = [];
  for (const snapshot of await ctx.runtime.getCatalogListings().snapshots()) {
    for (const entry of snapshot.entries) {
      const named = Object.values(entry.servers).some((s) => s.name === id);
      const inline =
        entry.type === SERVER_RECORD_TYPE &&
        (entry.data as { name?: unknown } | undefined)?.name === id;
      if (named || inline) addresses.push(entry.address);
    }
  }
  if (addresses.length === 0) {
    return codedErr(
      "NOT_IN_CATALOG",
      `"${id}" is not in this instance's catalogs. ` +
        "Connectors on this instance come from its catalogs.",
    );
  }
  if (addresses.length > 1) {
    return codedErr(
      "AMBIGUOUS",
      `"${id}" is listed by ${addresses.join(" and ")}; install one of them by its address.`,
    );
  }
  return { address: addresses[0] as string };
}

/** Who a plugin action is for: the caller's own identity, or the workspace it names. */
function pluginOwnerOf(
  identity: UserIdentity,
  wsIdArg: string | undefined,
  scope: string | undefined,
): PluginOwner | ToolResult {
  if (scope === "identity") return { kind: "person", userId: identity.id };
  const wsId = wsIdArg?.trim();
  if (!wsId) {
    return errResult(
      'wsId is required: call through a workspace\'s URL, or pass scope: "identity" for your own plugins.',
    );
  }
  return { kind: "workspace", wsId };
}

/**
 * The connector install path as the kernel itself uses it, for the required
 * reconcile (`src/tools/plugin-required.ts`): workspace owners only, admitted
 * by the operator's catalog policy rather than a person's role, and past the
 * workspace's connector allow-list, since a required item is in every
 * workspace. Removing a connection goes the way a connector uninstall does.
 */
export function kernelConnectorOps(runtime: Runtime): ConnectorOps {
  const workspace = async (wsId: string) => runtime.getWorkspaceStore().get(wsId);
  const ctxFor = (wsId: string): ManageConnectorsContext => ({
    runtime,
    getIdentity: () => null,
    getWorkspaceId: () => wsId,
  });
  const personal = () => errResult("Required items are installed into workspaces only.");
  return {
    admit: async (owner) => {
      if (owner.kind === "person") return personal();
      return (await workspace(owner.wsId))
        ? null
        : errResult(`Workspace "${owner.wsId}" not found.`);
    },
    existing: async (owner, serverName) => {
      if (owner.kind === "person") return null;
      const ws = await workspace(owner.wsId);
      return ws?.connectors.find((r) => matchesServerName(r, serverName)) ?? null;
    },
    connect: async (owner, listing, opts) => {
      if (owner.kind === "person") return personal();
      const ws = await workspace(owner.wsId);
      if (!ws) return errResult(`Workspace "${owner.wsId}" not found.`);
      return handleInstallRemoteOAuth(ctxFor(owner.wsId), owner.wsId, ws, listing, opts);
    },
    supply: async (owner, supply) =>
      owner.kind === "person"
        ? { reconnected: false }
        : supplyConnection(ctxFor(owner.wsId), owner, supply),
    disconnect: async (owner, serverName) => {
      if (owner.kind === "person") return personal();
      const ws = await workspace(owner.wsId);
      if (!ws) return errResult(`Workspace "${owner.wsId}" not found.`);
      const instance = runtime.getLifecycle().getInstance(serverName, owner.wsId);
      if (!instance) return errResult(`Connector "${serverName}" not installed in workspace.`);
      return removeWorkspaceConnector(ctxFor(owner.wsId), owner.wsId, ws, serverName, instance.ref);
    },
  };
}

/** What each act on a workspace's plugin needs: the answer its action gives for a workspace. */
const PLUGIN_ACT_REQUIRES = {
  install: REQUIRES.install.catalog,
  update: REQUIRES.update_plugin.workspace,
  uninstall: REQUIRES.uninstall.workspace,
} as const satisfies Record<PluginAct, WorkspacePermission>;

/** The connector install path, as plugin install uses it (`src/tools/plugin-install.ts`). */
function pluginConnectorOps(ctx: ManageConnectorsContext, identity: UserIdentity): ConnectorOps {
  const identityStore = new IdentityConnectorStore({ workDir: ctx.runtime.getWorkDir() });
  const workspace = async (wsId: string) => ctx.runtime.getWorkspaceStore().get(wsId);
  return {
    admit: async (owner, act) => {
      if (owner.kind === "person") {
        return owner.userId === identity.id ? null : errResult("Authentication required.");
      }
      const ws = await workspace(owner.wsId);
      if (!ws) return errResult(`Workspace "${owner.wsId}" not found.`);
      if (!holds(ws, identity, PLUGIN_ACT_REQUIRES[act])) {
        return {
          content: textContent("Workspace admin role required to install or remove plugins."),
          structuredContent: { error: "permission_denied" },
          isError: true,
        };
      }
      return null;
    },
    existing: async (owner, serverName) => {
      if (owner.kind === "person") return identityStore.get(owner.userId, serverName);
      const ws = await workspace(owner.wsId);
      return ws?.connectors.find((r) => matchesServerName(r, serverName)) ?? null;
    },
    connect: async (owner, listing, opts) => {
      if (owner.kind === "person") return handleInstallIdentity(ctx, identity, listing, opts);
      const ws = await workspace(owner.wsId);
      if (!ws) return errResult(`Workspace "${owner.wsId}" not found.`);
      const admission = workspaceInstallAdmission(ws, identity, listing, REQUIRES.install.catalog);
      if (admission) return admission;
      return handleInstallRemoteOAuth(ctx, owner.wsId, ws, listing, opts);
    },
    supply: (owner, supply) => supplyConnection(ctx, owner, supply),
    disconnect: async (owner, serverName) =>
      owner.kind === "person"
        ? handleUninstallIdentity(ctx, identity, serverName)
        : handleUninstall(ctx, owner.wsId, identity, serverName, undefined),
  };
}

function pluginInstallContext(
  ctx: ManageConnectorsContext,
  identity: UserIdentity,
): PluginInstallContext {
  return { runtime: ctx.runtime, ops: pluginConnectorOps(ctx, identity) };
}

/**
 * `install` of a catalog item by its address (ADR-0077): the plugin install
 * path, recorded. A personal install with a `wsId` turns the plugin on there
 * (ADR-0069): each connector it connected, or the plugin itself when it has none.
 */
async function handleInstallPlugin(
  ctx: ManageConnectorsContext,
  identity: UserIdentity,
  address: string,
  wsIdArg: string | undefined,
  scope: string | undefined,
  grantWsId: string | null,
): Promise<ToolResult> {
  const owner = pluginOwnerOf(identity, wsIdArg, scope);
  if ("isError" in owner) return owner;
  const target =
    owner.kind === "person" && grantWsId
      ? await personalGrantTarget(ctx, identity.id, grantWsId, REQUIRES.install.personalWithGrant)
      : null;
  if (target && "isError" in target) return target;
  const result = await installPlugin(pluginInstallContext(ctx, identity), owner, address);
  if (result.isError || !target) return result;
  const serverNames = (result.structuredContent?.serverNames as string[] | undefined) ?? [];
  const subjects =
    serverNames.length > 0 ? serverNames.map((serverName) => ({ serverName })) : [{ address }];
  for (const subject of subjects) {
    const outcome = await setPersonalGrant(ctx.runtime, identity.id, subject, target.id, true);
    // They left the workspace, or removed it, since: it is off there.
    if (outcome === "refused") return result;
  }
  return {
    ...result,
    structuredContent: { ...result.structuredContent, grantedWsId: target.id },
  };
}

/** The records of the request's owner that name connector `serverName`. */
async function pluginsNaming(ctx: ManageConnectorsContext, args: DispatchArgs): Promise<string[]> {
  if (!args.identity || !args.serverName) return [];
  const owner = pluginOwnerOf(args.identity, args.installWsId, args.scope);
  if ("isError" in owner) return [];
  // Read beside the connectors, as the uninstall that follows reads them.
  const records =
    owner.kind === "person"
      ? await new IdentityConnectorStore({ workDir: ctx.runtime.getWorkDir() }).listPlugins(
          owner.userId,
        )
      : ((await ctx.runtime.getWorkspaceStore().get(owner.wsId))?.plugins ?? []);
  return records
    .filter((r) => r.connectors.some((c) => slugifyServerName(c.name) === args.serverName))
    .map((r) => r.address);
}

/**
 * `uninstall` of a plugin (by `address`, or by a connector one plugin
 * installed) and `update_plugin`. Removing a connector two plugins name is
 * refused with both addresses, since it would remove the other's too.
 */
async function handlePluginAction(
  ctx: ManageConnectorsContext,
  args: DispatchArgs,
  action: "uninstall" | "update",
): Promise<ToolResult> {
  if (!args.identity) return errResult("Authentication required.");
  const owner = pluginOwnerOf(args.identity, args.installWsId, args.scope);
  if ("isError" in owner) return owner;
  let address = args.address;
  if (!address) {
    if (action === "update") return errResult("address is required for update_plugin.");
    const naming = await pluginsNaming(ctx, args);
    if (naming.length > 1) {
      return codedErr(
        "SHARED_CONNECTOR",
        `"${args.serverName}" is used by ${naming.join(" and ")}; uninstall them by address.`,
      );
    }
    address = naming[0] as string;
  }
  const pctx = pluginInstallContext(ctx, args.identity);
  if (action === "update") return updatePlugin(pctx, owner, address);
  const confirmed = args.confirmedConnectors;
  if (confirmed === undefined) return uninstallPlugin(pctx, owner, address);
  if (!Array.isArray(confirmed) || !confirmed.every((name) => typeof name === "string")) {
    return errResult("confirmedConnectors must be a list of server names.");
  }
  return uninstallPlugin(pctx, owner, address, { confirmed });
}

/**
 * Gate a workspace-target install: the caller holds `permission` there, and
 * the workspace connector allow-list admits the entry. Returns an error result
 * to short-circuit on, or `null` to proceed.
 *
 * Installing what a catalog offers asks `workspace:install`; adding a server
 * by URL asks `workspace:manage`. Either widens the workspace's tool and
 * credential surface for every member, and of the roles a seat stores the
 * workspace admin's holds both.
 */
function workspaceInstallAdmission(
  ws: Workspace,
  identity: UserIdentity,
  entry: CatalogListing,
  permission: WorkspacePermission,
): ToolResult | null {
  if (!holds(ws, identity, permission)) {
    return {
      content: textContent("Workspace admin role required to install connectors."),
      structuredContent: { error: "permission_denied" },
      isError: true,
    };
  }
  const allowList = ws.connectorsAllowList;
  if (
    allowList &&
    Array.isArray(allowList) &&
    allowList.length > 0 &&
    !allowList.includes(entry.id)
  ) {
    return errResult(`Connector "${entry.id}" not visible in this workspace.`);
  }
  return null;
}

/**
 * `install` with `scope: "identity"` — install a remote MCP connection as a
 * PERSONAL connector on the caller's own identity (`users/<id>/connectors.json`),
 * not into any workspace. The identity-plane sibling of `handleInstallRemoteOAuth`.
 *
 * DCR, instance-client static, and interactive-connect brokered connectors
 * install here. `dcr` (standard dynamic-client-registration OAuth) authenticates
 * via the interactive Connect flow (`POST /v1/mcp-auth/initiate-identity` →
 * `startIdentityAuth`). `static` installs only when the instance declares an
 * OAuth client for the entry (`connectors.oauthClients`): the ref names that
 * client and authenticates through the same Connect flow. A brokered
 * connector binds the broker-side identity to the caller (`{type:"user"}`, not a
 * workspace); its only owner-scoped state is the provider's namespaced user id
 * plus an opaque connection pointer (the broker credential is platform-global),
 * and the connect round-trip runs through the provider's own callback routes.
 * `static` without an instance client reads a workspace's own client secret
 * from that workspace's credential store, and `provider` carries a
 * platform/fleet auth class — both workspace/platform-bound and rejected here.
 */
async function handleInstallIdentity(
  ctx: ManageConnectorsContext,
  identity: UserIdentity,
  entry: CatalogListing,
  opts: PluginConnectOptions = {},
): Promise<ToolResult> {
  const callerId = identity.id;

  // Personal connectors are remote MCP connections. Other install kinds belong
  // in a workspace.
  if (entry.install.kind !== "remote-oauth") {
    return errResult(
      `Personal connectors are remote MCP connections. "${entry.id}" installs as a ` +
        `"${entry.install.kind}" connector — install it into a workspace instead.`,
    );
  }

  // Gate: a personal connector must be one the CALLER can complete a connect
  // for. That is DCR, or a brokered connector whose provider brokers an
  // interactive connect (`initiate`) — the capability, not a vendor name, so a
  // third provider that brokers OAuth qualifies without editing this line and
  // one that does not (Smithery, whose setup lives on its own hosted page) is
  // refused. `static` qualifies only with an instance OAuth client, since a
  // workspace's own client is that workspace's; `provider` mints a platform
  // credential. Fail fast, before any wiring.
  // An unconfigured broker is a deploy problem, not an unsupported plane —
  // say which before the capability gate turns it into "not supported here".
  const brokerProvider = providerFor(ctx, entry.install.auth);
  if (isBrokeredAuthKind(entry.install.auth) && !brokerProvider) {
    return errResult(brokerNotConfiguredMessage(entry.name, entry.install.auth));
  }
  if (!identityInstallableAuth(ctx, entry.install.auth, entry.id)) {
    return errResult(
      `"${entry.name}" uses "${entry.install.auth}" auth, which isn't supported for personal ` +
        `connectors here — only standard OAuth (DCR), brokered connectors that support an ` +
        `interactive connect, and connectors whose OAuth client this instance's operator ` +
        `configured can install on your identity. Install it into a shared workspace instead.`,
    );
  }

  // `entry` is built from the plugin's verified server record, so a brokered
  // block reaching `createSession` is the operator's. `provider`, and `static`
  // without an instance OAuth client, are already rejected above.
  const validated = validateRemoteOAuthInstall(entry, entry.install);
  if ("error" in validated) return errResult(validated.error);
  const action = validated.action;

  const serverName = slugifyServerName(entry.id);

  // Reserved-name guard: a connector whose slug collides with a system-tool
  // prefix (e.g. `nb`) would surface its tools as `nb__…` in the trusted system
  // band. Workspace registries can't hit this — the real `nb` system source
  // already occupies that slot, so a colliding interactive connect is skipped
  // (`startAuthInner`'s `!hasSource`), and eager-started workspace sources also
  // pass `startConnectorSource`'s `validateServerName`. The identity registry
  // carries no system source, so neither applies; reject at the install boundary
  // (and again in `startIdentityAuth`) to keep a reserved-name record out of
  // connectors.json.
  if (isReservedServerName(serverName)) {
    return errResult(
      `"${entry.id}" resolves to "${serverName}", a name reserved for ${brandName()} system ` +
        `tools. Pick a connector with a different id.`,
    );
  }

  // Idempotency (identity side): if this connector is already installed on the
  // caller's identity, short-circuit BEFORE any wiring — a re-install must not
  // mint a fresh brokered session and orphan the prior one. The workspace path
  // guards the same way (`handleDuplicateInstall`, before `resolveInstallWiring`).
  // `add` upserts, so the record survives either way; this just defers the
  // session-create and keeps the contract idempotent (brokered and DCR alike).
  const store = new IdentityConnectorStore({ workDir: ctx.runtime.getWorkDir() });
  const existing = await store.get(callerId, serverName);
  if (existing) {
    const owner: PluginOwner = { kind: "person", userId: callerId };
    const supplied = await supplyInstalled(ctx, owner, entry, serverName, opts);
    if (supplied) return supplied;
    return {
      content: textContent(
        `"${entry.name}" is already a personal connector. Connect it to authenticate.`,
      ),
      structuredContent: { ok: true, alreadyInstalled: true, serverName, scope: "identity" },
      isError: false,
    };
  }

  // Resolve install wiring, owner-generic. DCR carries none (no session, no
  // client secret). A brokered connector creates the upstream session bound to
  // the caller's identity (`{type:"user"}`, not a workspace) and returns the
  // per-install session URL plus a transport naming its credential provider —
  // the same wiring the workspace path builds via `resolveInstallWiring`,
  // owner-swapped.
  let brokeredWiring: BrokeredWiring | undefined;
  if (brokerProvider) {
    const wiring = await buildBrokeredWiring(
      brokerProvider,
      action,
      { type: "user", userId: callerId },
      entry.id,
      entry.name,
    );
    if ("__err" in wiring) return errResult(wiring.__err);
    brokeredWiring = wiring;
  }

  const ref = await identityConnectorRef(ctx, callerId, entry, action, brokeredWiring);
  if ("__err" in ref) return errResult(ref.__err);
  Object.assign(ref, provenance(opts));

  await store.add(callerId, ref);

  // No eager-start: a connector has no live credentials until the user completes
  // the interactive Connect flow — DCR and instance-client static via
  // `POST /v1/mcp-auth/initiate-identity` (`startIdentityAuth`), a brokered one
  // via that provider's own initiate route.
  // Both callbacks start the source into the user registry
  // (`getIdentityConnectorSource`) when the browser returns. Install only persists
  // the record.
  return {
    content: textContent(
      `Installed "${entry.name}" as a personal connector. Connect it to authenticate.`,
    ),
    structuredContent: { ok: true, alreadyInstalled: false, serverName, scope: "identity" },
    isError: false,
  };
}

/**
 * The ref a personal install stores. Host UI placement is SERVER-authored:
 * resolved from the operator-trusted catalog by id, never the caller's entry
 * (a forged entry can't inject chrome). The `oauthScope: "workspace"` literal
 * `buildRemoteConnectorRef` stamps for the workspace path is stripped: an
 * identity ref is user-owned structurally, by its location in
 * `connectors.json` (see `IdentityConnectorStore`). The brokered marker, when
 * present, rides the ref so the Connect route and list handler key on it. A
 * static entry signs in with the instance OAuth client, bound to the
 * catalog's URL for it; the install gate guarantees one is declared.
 */
async function identityConnectorRef(
  ctx: ManageConnectorsContext,
  callerId: string,
  entry: CatalogListing,
  action: RemoteOAuthInstall,
  brokeredWiring: BrokeredWiring | undefined,
): Promise<ConnectorRef | { __err: string }> {
  let oauthClient: OAuthClientConfig | undefined;
  if (action.auth === "static") {
    const instanceClient = await instanceOAuthClientFor(entry, action);
    if (!instanceClient) return { __err: `"${entry.name}" has no instance OAuth client.` };
    if ("__err" in instanceClient) return instanceClient;
    oauthClient = instanceClient;
  }
  const trustedUi = (
    await ctx.runtime
      .getConnectorCatalog({ kind: "person", userId: callerId })
      .catalogById(entry.id)
  )?.ui;
  const ref = buildRemoteConnectorRef(
    action,
    slugifyServerName(entry.id),
    trustedUi,
    brokeredWiring,
    oauthClient,
  );
  delete (ref as { oauthScope?: "workspace" }).oauthScope;
  return ref;
}

/**
 * `connect_api_key` — authenticate an already-installed brokered connector
 * whose upstream takes a key rather than a browser redirect. The non-redirect
 * sibling of a provider's OAuth connect route: there is no redirect, so it's a
 * tool action, not a route (no state cookie, no callback — the two reasons that
 * path stays a route). The web shell renders a form from the connector's
 * declared fields and submits the values here.
 *
 * The tool owns authorization, source registration and connection state. What
 * the fields MEAN — which are required, how they reach the broker, what gets
 * recorded — is the provider's, behind `connectApiKey`.
 *
 * Trust posture (mirrors the OAuth path):
 *  - The connector and its field declarations come from the SERVER-trusted
 *    catalog (`catalogById`), never the caller. The only caller input is the
 *    connectorId and the field *values*.
 *  - Field values are handed to the broker and NEVER persisted by the platform —
 *    the provider keeps only an opaque pointer, exactly like the OAuth path. We
 *    don't custody the user's key.
 *  - Membership-gated: the workspace-scoped tool routing already authorized the
 *    caller as a member of `wsId` (the same level as the OAuth connect route's
 *    `requireWorkspace`). Install — which widens the workspace surface — is
 *    admin-gated; completing auth on an installed connector is member-level.
 */
async function handleConnectApiKey(
  ctx: ManageConnectorsContext,
  wsId: string | null,
  identity: UserIdentity | null,
  catalogId: string,
  rawFields: Record<string, unknown>,
): Promise<ToolResult> {
  if (!identity) return errResult("Authentication required.");
  if (!wsId) return errResult("wsId is required for connect_api_key.");
  if (!catalogId) return errResult("catalogId is required for connect_api_key.");

  const ws = await ctx.runtime.getWorkspaceStore().get(wsId);
  if (!ws) return errResult(`Workspace "${wsId}" not found.`);

  const resolved = await resolveApiKeyConnector(ctx, catalogId, wsId);
  if ("error" in resolved) return errResult(resolved.error);
  const { entry, config, provider, connectApiKey } = resolved;

  const serverName = slugifyServerName(catalogId);
  const owner: ConnectorOwner = { type: "workspace", wsId };
  const workDir = ctx.runtime.getWorkDir();
  const brokered: BrokeredRef = { provider: entry.auth, connectorId: catalogId };
  const lifecycle = ctx.runtime.getLifecycle();

  // Authz: a FIRST connect asks `workspace:connect`, which a member's role
  // holds. A RE-CONNECT/rotation replaces and revokes the shared credential
  // every member's agent runs under — destructive like `disconnect` — so it
  // asks `workspace:manage`. A provider with no `hasConnection` cannot
  // distinguish the two and gets the first-connect treatment its own connect
  // semantics imply.
  const alreadyConnected = provider.hasConnection?.({ owner, brokered, workDir }) ?? false;
  const needs = REQUIRES.connect_api_key[alreadyConnected ? "replace" : "first"];
  if (!holds(ws, identity, needs)) {
    return {
      content: textContent(
        alreadyConnected
          ? "Workspace admin role required to replace an already-connected connector's credential."
          : "Your role in this workspace does not let you connect an account to a connector.",
      ),
      structuredContent: { error: "permission_denied" },
      isError: true,
    };
  }

  const regError = await registerApiKeySource(lifecycle, serverName, wsId, workDir, ws, catalogId);
  if (regError) return errResult(regError);

  let connected: { status: string } | { error: string };
  try {
    connected = await connectApiKey({
      owner,
      workDir,
      connectorId: catalogId,
      config,
      fields: stringFields(rawFields),
    });
  } catch (err) {
    // A THROW is a broker failure — genericize it so a rejected credential never
    // echoes back what was submitted. A returned `{ error }` is the provider's
    // own caller/operator-facing message and passes through verbatim.
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`[connect_api_key] ${entry.auth} connect failed for ${catalogId} in ${wsId}: ${msg}`);
    return errResult(
      "Could not connect with the provided credentials. Check the key (and any " +
        "region / subdomain) and try again.",
    );
  }
  if ("error" in connected) return errResult(connected.error);

  lifecycle.recordConnectionStateChange(serverName, wsId, WORKSPACE_PRINCIPAL_ID, "running");

  return {
    content: textContent(`Connected ${entry.name}.`),
    structuredContent: { connected: true, serverName, status: connected.status },
    isError: false,
  };
}

/**
 * Narrow a wire payload to string values. Anything else is dropped rather than
 * coerced — the provider validates what remains against its own declaration, and
 * a non-string arriving where a credential field is expected is a caller bug the
 * provider's "required" check surfaces by name.
 */
function stringFields(raw: Record<string, unknown>): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") fields[k] = v;
  }
  return fields;
}

/**
 * Resolve everything `connect_api_key` needs about the target: the trusted
 * catalog entry, the provider that brokers it, its opaque catalog block, and the
 * provider's narrowed `connectApiKey` arm.
 *
 * The arm is captured here rather than re-read at the call site because the
 * intervening awaits would widen an optional property back to `undefined`.
 */
async function resolveApiKeyConnector(
  ctx: ManageConnectorsContext,
  catalogId: string,
  wsId: string,
): Promise<
  | {
      entry: ConnectorCatalogEntry;
      config: Record<string, unknown>;
      provider: ManagedConnectorProvider;
      connectApiKey: NonNullable<ManagedConnectorProvider["connectApiKey"]>;
    }
  | { error: string }
> {
  const entry = await ctx.runtime
    .getConnectorCatalog({ kind: "workspace", wsId })
    .catalogById(catalogId);
  if (!entry) return { error: `Connector "${catalogId}" not in catalog.` };
  const config = brokeredCatalogConfig(entry);
  if (!config) return { error: `Connector "${catalogId}" is not brokered (auth=${entry.auth}).` };
  const provider = providerFor(ctx, entry.auth);
  if (!provider) return { error: brokerNotConfiguredMessage(entry.name, entry.auth) };
  const connectApiKey = provider.connectApiKey;
  if (!connectApiKey) {
    return {
      error:
        `"${entry.name}" is brokered by "${entry.auth}", which has no API-key connect. ` +
        "Use its own Connect flow instead.",
    };
  }
  return { entry, config, provider, connectApiKey };
}

/**
 * Bring the MCP source online before the provider records the connection (the
 * OAuth adopt path's ordering invariant, so boot-state derivation stays
 * honest). A connector with no ref yet has never been installed, so this
 * doubles as the "install first" guard. Returns an error string, or null on
 * success.
 */
async function registerApiKeySource(
  lifecycle: ReturnType<Runtime["getLifecycle"]>,
  serverName: string,
  wsId: string,
  workDir: string,
  ws: Workspace,
  catalogId: string,
): Promise<string | null> {
  try {
    await lifecycle.ensureSourceRegistered(serverName, wsId, workDir);
    return null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`[connect_api_key] source registration failed for ${catalogId} in ${wsId}: ${msg}`);
    // Two distinct causes share this branch: the connector isn't installed (no
    // ref) vs. it IS installed but the MCP source transiently failed to start.
    // Distinguish on whether a ref exists so the message points at the right
    // fix (mirrors the OAuth adopt path's two messages).
    const isInstalled =
      Array.isArray(ws.connectors) && ws.connectors.some((b) => b.serverName === serverName);
    return isInstalled
      ? `Connector "${catalogId}" is installed but its MCP source could not start. ` +
          "Try Sign out, then Connect again."
      : `Connector "${catalogId}" must be installed before connecting. ` +
          "Install it, then submit the API key.";
  }
}

/**
 * Validate the wire payload as a `CatalogListing`. Tools/JSON arrive
 * as `unknown` from the dispatcher and the entry came from a client,
 * not the registry — anyone with API access can construct a payload.
 * Same threat model as the catalog `iconUrl` allowlist (a malicious
 * entry attempting to coerce the install path into an attacker-
 * controlled package name or URL).
 *
 * Per-kind shape:
 *   - remote-oauth: `url` must parse as `http(s):` — protocol
 *     allowlist mirrors the catalog's `iconUrl` rules so a malformed
 *     entry can't slip a `javascript:` / `data:` / `file:` URL into
 *     the connector creation path.
 *   - direct-url: parked behind an errResult in handleInstall today,
 *     so no value-shape check yet.
 *
 * Workspace `connectorsAllowList` (when set) further narrows the
 * accepted ids — but it's optional, so this is the always-on gate.
 */
function parseCatalogListing(input: unknown): CatalogListing | null {
  if (!input || typeof input !== "object") return null;
  const e = input as Record<string, unknown>;
  if (typeof e.id !== "string" || !e.id) return null;
  if (typeof e.name !== "string") return null;
  const install = e.install as { kind?: unknown; url?: unknown } | undefined;
  if (!install || typeof install !== "object") return null;
  if (!isValidInstallKind(install.kind)) return null;
  if (!isInstallPayloadValid(install)) return null;
  // additionalAuthorizationParams live at `install.additionalAuthorizationParams`
  // per RemoteOAuthInstall (src/connectors/catalog/types.ts), NOT on the top-level entry.
  const additionalParams = (install as { additionalAuthorizationParams?: unknown })
    .additionalAuthorizationParams;
  if (!areAdditionalAuthParamsValid(additionalParams)) return null;
  return input as CatalogListing;
}

/** The closed set of install action kinds the dispatch understands. */
function isValidInstallKind(kind: unknown): boolean {
  return kind === "remote-oauth" || kind === "direct-url";
}

/**
 * Per-kind value-shape gate: every install URL must parse as `http(s):` (the
 * protocol allowlist that keeps a malformed entry from slipping a
 * `javascript:` / `data:` / `file:` URL into connector creation). A direct-url
 * `serverName`, when given, is a string; the install slugifies it.
 */
function isInstallPayloadValid(install: {
  kind?: unknown;
  url?: unknown;
  serverName?: unknown;
}): boolean {
  if (typeof install.url !== "string" || !isHttpUrl(install.url)) return false;
  if (install.kind === "direct-url") {
    return install.serverName === undefined || typeof install.serverName === "string";
  }
  return true;
}

/**
 * Gate `install.additionalAuthorizationParams`: absent is fine, otherwise it
 * must be a plain string→string map with no reserved OAuth keys (`client_id`,
 * `redirect_uri`, `state`, ...). Rejecting them here at the parse boundary
 * (rather than only at install) gives a source-tagged warning that names the
 * offending entry rather than a generic install-time error.
 */
function areAdditionalAuthParamsValid(additionalParams: unknown): boolean {
  if (additionalParams === undefined) return true;
  if (
    !additionalParams ||
    typeof additionalParams !== "object" ||
    Array.isArray(additionalParams) ||
    !Object.values(additionalParams as Record<string, unknown>).every((v) => typeof v === "string")
  ) {
    return false;
  }
  try {
    validateAdditionalAuthorizationParams(additionalParams as Record<string, string>);
    return true;
  } catch {
    return false;
  }
}

/**
 * Remote OAuth install — targets the explicit `wsId` passed in by the
 * dispatcher (the request's active workspace). Every workspace is a valid
 * target: install, boot-state derivation, and disconnect cleanup are all
 * keyed purely on `wsId`, so the credential layout under
 * `credentials/<provider>/<connectorId>/` is the same in every workspace. Static-auth entries
 * require OAuth client config persisted under
 * `workspace.json#oauthClients[entry.id]` + the matching
 * client_secret in the credential store before this can proceed.
 */
async function handleInstallRemoteOAuth(
  ctx: ManageConnectorsContext,
  wsId: string,
  ws: Workspace,
  entry: CatalogListing,
  opts: PluginConnectOptions = {},
): Promise<ToolResult> {
  if (entry.install.kind !== "remote-oauth") {
    return errResult("invariant violated: handleInstallRemoteOAuth requires remote-oauth entry");
  }

  // Cheap completeness check of the catalog's entry up front (fail fast). The
  // expensive remote work — the brokered session create, the client secret
  // read — is deferred until after the dedup check so a duplicate-install click
  // doesn't burn an upstream session.
  const validated = validateRemoteOAuthInstall(entry, entry.install);
  if ("error" in validated) return errResult(validated.error);
  const action = validated.action;

  // Host UI placement (sidebar app, etc.) is SERVER-authored metadata, read
  // from the operator-trusted catalog entry for this id. Placements are
  // re-validated at registration (`sanitizePlacements`).
  const trusted = await ctx.runtime
    .getConnectorCatalog({ kind: "workspace", wsId })
    .catalogById(entry.id);
  const trustedUi = trusted?.ui;

  // serverName is the slugified canonical reverse-DNS form — opaque,
  // URL-safe, filesystem-safe. Two catalog ids that share one are both refused
  // at catalog load (`refuseServerNameCollisions`). See `slugifyServerName`.
  const serverName = slugifyServerName(entry.id);

  // Connector names that belong to platform apps or system tools are reserved.
  // Refused before the dedup check, whose self-heal would otherwise re-seed a
  // stored row of this name that boot skipped (`buildProcessInventory`).
  if (isReservedServerName(serverName)) {
    return errResult(
      `"${entry.id}" resolves to "${serverName}", a name reserved for ${brandName()} platform ` +
        `apps. Pick a connector with a different id.`,
    );
  }

  const lifecycle = ctx.runtime.getLifecycle();

  // Single install pipeline keyed on the explicit `wsId` the caller supplied.

  // Dedup (which self-heals an orphaned workspace.json entry) short-circuits
  // before any expensive wiring so a re-click doesn't burn a brokered session.
  const owner: PluginOwner = { kind: "workspace", wsId };
  const supplied = await supplyInstalled(ctx, owner, entry, serverName, opts);
  if (supplied) return supplied;
  const dupResult = await handleDuplicateInstall(ctx, wsId, ws, entry, action, serverName, trusted);
  if (dupResult) return dupResult;

  // Fresh-install: resolve the wiring now that we know we're going to commit.
  const wiring = await resolveInstallWiring(ctx, wsId, ws, entry, action);
  if ("error" in wiring) return errResult(wiring.error);
  const ref = buildRemoteConnectorRef(
    action,
    serverName,
    trustedUi,
    wiring.brokeredWiring,
    wiring.staticOAuthClient,
  );
  Object.assign(ref, provenance(opts));
  await putWorkspaceConnector(ctx, wsId, ref);
  const wsRegistry = ctx.runtime.getRegistryForWorkspace(wsId);
  await lifecycle.seedInstance(serverName, action.url, ref, undefined, wsId);
  lifecycle.notifyInstalled(serverName, wsId);

  // Static-credential URL connectors authenticate without an MCP-side OAuth flow,
  // so eager-start the source here rather than waiting for the next platform
  // boot. For static / dcr connectors, source.start() is bound to
  // `lifecycle.startAuth` (called from `/v1/workspaces/:wsId/mcp-auth/initiate`) and doesn't run
  // here. Eager-start is a UX optimization; a failure returns a warning, not an
  // error, because the install itself has still succeeded.
  let startWarning: string | undefined;
  if (isBrokeredAuthKind(action.auth) || action.auth === "provider") {
    startWarning = await eagerStartRemoteSource(ctx, ref, wsRegistry, wsId, entry, action);
  }

  // Inbound hooks the connector declares. Runs after the eager start because it
  // has to call a tool on the server; for a connector whose source starts later
  // (interactive OAuth) this is a no-op and the same reconcile runs when the
  // connection reaches `running`. It joins that reconcile's run rather than
  // racing it — see `singleFlight` in `hooks/reconcile.ts`.
  //
  // A contract violation is a WARNING, not an error, for the same reason the
  // eager start above returns one: by this line the ref is persisted, the
  // instance is seeded and the source is running, so the install has succeeded
  // and saying otherwise describes state we kept. The check cannot move ahead
  // of that commit — it needs the server's tool list, and the source is not
  // started until after the ref is written — and reporting a failed install for
  // a connector that is installed sends the operator to a retry that
  // `handleDuplicateInstall` short-circuits, which is how the check would end up
  // firing exactly once and then never again.
  const hookWarning = await provisionDeclaredHooks(ctx, wsId, serverName);

  // And tell the connector it is installed. Beside the hooks reconcile because
  // it needs the same thing — a started source with an enumerable tool list —
  // and deliberately NOT through it: this call is the install operation's own
  // act, so it is made outside the hooks single-flight and outside the
  // per-process dedupe the connection-running observer uses. Joining either
  // would tell a freshly-installed connector `reason: "resume"`, or skip the
  // call entirely and take its notice with it.
  const ready = await notifyConnectorReady(ctx, wsId, serverName);

  // The `adminTools` declaration's own contract: names the kernel calls
  // itself, and names the server does not advertise. Warnings only — every
  // declared name is enforced regardless.
  const adminWarning = await adminToolsWarning(ctx, wsId, serverName);

  // Two kinds of warning, kept apart for the message and recombined for the
  // structured result: an eager start that threw leaves the connector
  // unconnected, while a contract violation leaves it connected with one
  // declaration the runtime cannot honour.
  const contractWarning =
    [hookWarning, ready.warning, adminWarning].filter(Boolean).join(" ") || undefined;
  const warning = [startWarning, contractWarning].filter(Boolean).join(" ") || undefined;
  return {
    content: textContent(
      remoteInstallMessage(entry.name, {
        startWarning,
        contractWarning,
        notice: ready.notice,
      }),
    ),
    structuredContent: {
      ok: true,
      alreadyInstalled: false,
      serverName,
      scope: "workspace",
      wsId,
      ...(warning ? { warning } : {}),
      // Kept in its own field beside `warning`. A warning says something is
      // wrong; a notice is the connector telling the user what is now happening.
      ...(ready.notice ? { notice: ready.notice } : {}),
    },
    isError: false,
  };
}

/**
 * `direct-url` install — a server in development, added by its loopback URL on
 * a local install (ADR-0065). The caller has already passed the local-install
 * gate and the workspace install admission.
 *
 * The server describes itself with its Server Card (`<url>/server-card`), read
 * through the SSRF-guarded fetch so the host alias applies. The card is
 * advisory: a missing or bad one installs the server with no title, icon or
 * placements, and of its host block only `placements` is taken.
 *
 * The row stores the URL as given, so it works both inside the container
 * (dialed at the alias) and under `bun run dev` (dialed as is). Its transport
 * declares no auth (`auth: none`), so it starts like a static-auth connector,
 * at install and at every boot, with no credential stored.
 */
async function handleInstallDirectUrl(
  ctx: ManageConnectorsContext,
  wsId: string,
  ws: Workspace,
  install: DirectUrlInstall,
): Promise<ToolResult> {
  const url = new URL(install.url);
  const allowInsecure = ctx.runtime.getAllowInsecureRemotes();
  const urlRefusal = refuseDirectUrl(url, allowInsecure);
  if (urlRefusal) return urlRefusal;

  const card = await fetchServerCard(
    url,
    createSsrfGuardedFetch(undefined, { allowInsecure, fleetInternal: false }),
  );
  const serverName = directServerName(install.serverName, card, url);
  const nameRefusal = await refuseDirectServerName(ctx, wsId, ws, serverName, install.serverName);
  if (nameRefusal) return nameRefusal;

  const display = cardDisplay(card);
  const ref: ConnectorRef = {
    url: install.url,
    serverName,
    transport: { type: "streamable-http", auth: { type: "none" } },
    oauthScope: "workspace",
    ...(card?.ui ? { ui: card.ui } : {}),
    ...(display ? { display } : {}),
    addedBy: "owner",
  };
  const lifecycle = ctx.runtime.getLifecycle();
  await putWorkspaceConnector(ctx, wsId, ref);
  await lifecycle.seedInstance(serverName, install.url, ref, undefined, wsId);
  lifecycle.notifyInstalled(serverName, wsId);

  const startWarning = await startDirectSource(ctx, ref, wsId, allowInsecure);
  // No catalog entry grants this connector hooks, notifications or admin
  // tools, so these find nothing to do; they run so a URL connector goes
  // through the same steps as any other.
  const hookWarning = await provisionDeclaredHooks(ctx, wsId, serverName);
  const ready = await notifyConnectorReady(ctx, wsId, serverName);
  const contractWarning = [hookWarning, ready.warning].filter(Boolean).join(" ") || undefined;
  const warning = [startWarning, contractWarning].filter(Boolean).join(" ") || undefined;

  const parts = [`Added "${display?.title ?? serverName}" (${install.url}) to this workspace.`];
  if (startWarning) {
    parts.push(
      `It did not connect (${startWarning}); it retries on its own once the server answers, and Reconnect retries now.`,
    );
  }
  if (contractWarning) parts.push(contractWarning);
  if (ready.notice) parts.push(ready.notice);
  return {
    content: textContent(parts.join(" ")),
    structuredContent: {
      ok: true,
      serverName,
      url: install.url,
      // The URL the runtime actually dials: the stored one with the host alias applied.
      dialed: loopbackDial(url, undefined).url.toString(),
      placements: sanitizePlacements(ref.ui?.placements),
      wsId,
      ...(warning ? { warning } : {}),
      ...(ready.notice ? { notice: ready.notice } : {}),
    },
    isError: false,
  };
}

/** Refuse a URL that is not on a loopback host, or that the URL policy refuses. */
function refuseDirectUrl(url: URL, allowInsecure: boolean): ToolResult | null {
  if (!isLoopbackHostname(url.hostname)) {
    return codedErr(
      "URL_NOT_LOOPBACK",
      `Only a server on this machine can be added by URL (localhost, 127.0.0.1 or ::1); got "${url.hostname}".`,
    );
  }
  try {
    validateConnectorUrl(url, { allowInsecure });
    return null;
  } catch (err) {
    return codedErr("URL_INVALID", err instanceof Error ? err.message : String(err));
  }
}

/**
 * Refuse a server name that cannot name a connector, that this workspace
 * already uses, or that a catalog entry slugifies to: boot replaces such a
 * row's `ui` with the entry's (`catalog-ui.ts`), so the card's placements
 * would not survive a restart.
 */
async function refuseDirectServerName(
  ctx: ManageConnectorsContext,
  wsId: string,
  ws: Workspace,
  serverName: string,
  given: string | undefined,
): Promise<ToolResult | null> {
  if (!serverName || isReservedServerName(serverName)) {
    return codedErr(
      "INVALID_SERVER_NAME",
      `"${serverName || given || ""}" cannot name a connector. Pass another serverName.`,
    );
  }
  if (
    ws.connectors.some((b) => matchesServerName(b, serverName)) ||
    ctx.runtime.getLifecycle().getInstance(serverName, wsId)
  ) {
    return codedErr(
      "NAME_TAKEN",
      `This workspace already has a connector named "${serverName}". Remove it first, or pass another serverName.`,
    );
  }
  const catalog = await ctx.runtime
    .getConnectorCatalog({ kind: "workspace", wsId })
    .catalogEntries();
  if (catalog.some((e) => slugifyServerName(e.id) === serverName)) {
    return codedErr(
      "NAME_IS_CATALOG_ENTRY",
      `"${serverName}" is the name of a catalog connector. Pass another serverName.`,
    );
  }
  return null;
}

/**
 * Start a freshly-added URL connector. Returns a warning when it does not
 * connect (the server is not running yet): the row is written and the
 * instance seeded, so the install has succeeded, and the source stays
 * registered for `HealthMonitor` to reconnect (`startConnectorSource`).
 */
async function startDirectSource(
  ctx: ManageConnectorsContext,
  ref: ConnectorRef,
  wsId: string,
  allowInsecure: boolean,
): Promise<string | undefined> {
  try {
    await startConnectorSource(
      ref,
      ctx.runtime.getRegistryForWorkspace(wsId),
      ctx.runtime.getEventSink(),
      {
        allowInsecureRemotes: allowInsecure,
        workspaceContext: new WorkspaceContext({ wsId, workDir: ctx.runtime.getWorkDir() }),
        connectorMcp: ctx.runtime.getConnectorMcpDeps(wsId),
        readCatalog: (owner) => ctx.runtime.getConnectorCatalog(owner).catalogEntries(),
      },
    );
    return undefined;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    log.warn("[connector-tools] direct-url start failed; installed, not connected", {
      connector: ref.serverName,
      workspace_id: wsId,
      reason,
    });
    ctx.runtime.getLifecycle().recordInstallStartFailure(ref.serverName, wsId, reason);
    return reason;
  }
}

/**
 * The server name for a URL connector: the caller's, else the card's `name`,
 * else the URL's `host-port`, each slugified to the `[a-z0-9-]` shape every
 * server name has. Empty when nothing usable remains.
 */
function directServerName(
  given: string | undefined,
  card: ServerCardInfo | null,
  url: URL,
): string {
  if (given?.trim()) return slugifyServerName(given.trim());
  if (card?.name) {
    const fromCard = slugifyServerName(card.name);
    if (fromCard) return fromCard;
  }
  return slugifyServerName(
    `${url.hostname}-${url.port || (url.protocol === "https:" ? "443" : "80")}`,
  );
}

/** The card's display fields, or undefined when it gave none. */
function cardDisplay(card: ServerCardInfo | null): ConnectorDisplay | undefined {
  if (!card) return undefined;
  const display: ConnectorDisplay = {
    ...(card.title ? { title: card.title } : {}),
    ...(card.description ? { description: card.description } : {}),
    ...(card.iconUrl ? { iconUrl: card.iconUrl } : {}),
  };
  return Object.keys(display).length > 0 ? display : undefined;
}

/**
 * Provision a freshly-installed connector's declared hooks.
 *
 * Returns a WARNING string naming the offending declaration when the
 * connector's manifest breaks the hook contract, or `undefined` on success, on
 * a connector with no hooks, and on a runtime with no hooks door. Never an
 * error: by the time this runs the install has committed, so the caller
 * surfaces it beside the eager-start warning rather than reporting a failure
 * for a connector that is installed and running.
 *
 * The violation stays visible after the install returns — the same reconcile
 * re-runs (and re-logs) on every transition to `running`, so a restart or a
 * reconnect re-reports it rather than the check firing once and going quiet.
 */
async function provisionDeclaredHooks(
  ctx: ManageConnectorsContext,
  wsId: string,
  serverName: string,
): Promise<string | undefined> {
  try {
    await ensureHooks(ctx.runtime.getHookReconcileDeps(), wsId, serverName);
    return undefined;
  } catch (err) {
    if (err instanceof HookContractError) return err.message;
    // Anything else (the source went away mid-install, a transient store
    // error) leaves the connector installed and the stream unprovisioned —
    // recoverable with `hooks__rotate_webhook`, and not worth failing an install over.
    log.warn("[hooks] install-time provisioning failed", {
      connector: serverName,
      workspace_id: wsId,
      reason: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

/**
 * Tell a freshly-installed connector it is ready, and carry back what it said.
 *
 * The `notice` is the connector's own words about what is now happening — the one
 * place a user waiting on install-time setup is told to wait. The `warning`
 * lists the marked tools the extension binding rejected.
 *
 * Never an error, for the same reason the hooks contract check is not: by this
 * line the ref is persisted, the instance is seeded and the source is running,
 * so the install has succeeded, and reporting otherwise sends the operator to a
 * retry `handleDuplicateInstall` short-circuits.
 *
 * A connector whose source starts later (interactive OAuth) has nothing to call
 * here and gets no notice — its first `on_ready` is the connection-running
 * observer's, which carries `resume`.
 */
async function notifyConnectorReady(
  ctx: ManageConnectorsContext,
  wsId: string,
  serverName: string,
): Promise<{ notice?: string; warning?: string }> {
  // Marked tools the extension binding rejected. Reported beside whatever the
  // call itself says, because a rejected `removing` handler does not stop a
  // valid `ready` one from being called.
  let rejected: string[] = [];
  const withRejected = () => (rejected.length > 0 ? { warning: rejected.join(" ") } : {});
  try {
    const deps = ctx.runtime.getLifecycleNotifyDeps();
    rejected = (await deps.contractWarningsFor?.(wsId, serverName).catch(() => [])) ?? [];
    const { notice } = await notifyReady(deps, wsId, serverName, "install");
    return { ...(notice ? { notice } : {}), ...withRejected() };
  } catch (err) {
    // A failure here (the source went away mid-install, a transient catalog
    // read) leaves the connector installed and the connector un-notified — the
    // next transition to `running` tells it, with `resume`.
    log.warn("[lifecycle] install-time notification failed", {
      connector: serverName,
      workspace_id: wsId,
      reason: err instanceof Error ? err.message : String(err),
    });
    return withRejected();
  }
}

/**
 * The `adminTools` contract warnings for a freshly-installed connector, joined,
 * or `undefined`. Never an error, for the reason the hooks and lifecycle checks
 * are not: the install has committed by this line.
 */
async function adminToolsWarning(
  ctx: ManageConnectorsContext,
  wsId: string,
  serverName: string,
): Promise<string | undefined> {
  try {
    const warnings = await ctx.runtime.adminToolsContractWarnings(wsId, serverName);
    for (const warning of warnings) {
      log.warn("[admin-tools] declaration contract", {
        connector: serverName,
        workspace_id: wsId,
        reason: warning,
      });
    }
    return warnings.length > 0 ? warnings.join(" ") : undefined;
  } catch (err) {
    log.warn("[admin-tools] install-time contract check failed", {
      connector: serverName,
      workspace_id: wsId,
      reason: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

// ── Inbound hooks (install / uninstall only) ─────────────────────────
//
// Installing a connector provisions its declared streams and uninstalling
// revokes them, both as a consequence of the connector's own lifecycle — that
// is all this file does with hooks. INSPECTING and ROTATING a stream live in
// `platform/hooks/source.ts`, because those answer about the hook itself rather
// than about the connector, and the operator asking them needs the delivery
// URL — the one thing this file's tools deliberately never returned.
//
// They were both here once, and the split is what the earlier arrangement was
// guarding against: two surfaces over one lifecycle drift, and they did, with
// only one of them refusing a rotation against a server that was not running.
// The resolution is one surface each rather than a guard in both.

/**
 * What a brokered provider produces at install time: the minted session URL,
 * the transport that reaches it, and the coordinates the runtime persists on
 * the ConnectorRef so the probe and teardown can name the session later.
 *
 * The broker credential never appears here. The transport names a credential
 * PROVIDER (`auth: { type: "provider", provider }`), which attaches the secret
 * at transport-build time — so neither the value nor the environment variable's
 * name is at rest in workspace.json.
 */
interface BrokeredWiring {
  url: string;
  transport: RemoteTransportConfig;
  brokered: BrokeredRef;
}

/**
 * Check an operator-authored `secretHeaders` block before it becomes transport
 * config: every value must be a `{ ref: "credential", key }` pointer.
 *
 * A literal here would be a secret at rest in a catalog file, which is the copy
 * the credential store exists to remove — so it is refused rather than passed
 * through. Refusing at install (and naming the header) beats dropping the entry
 * silently: a connection missing the header reaches the service and fails there,
 * where the cause is a driver error rather than a catalog typo.
 *
 * Returns the bare reference, dropping the entry's optional `label` / `help`.
 * Those exist so the install dialog can ask a person a readable question; the
 * transport resolves a key, so carrying them into `workspace.json` would put
 * display copy in persisted connection config for nothing to read.
 */
function validateSecretHeaders(
  entryName: string,
  secretHeaders: Record<string, SecretHeaderRef> | undefined,
): { headers?: Record<string, CredentialRef> } | { error: string } {
  // `undefined`, not an omission: the call site writes this over the action's
  // own (labelled) copy, so an entry declaring nothing must produce a value that
  // ERASES rather than one that declines to overwrite.
  if (!secretHeaders) return { headers: undefined };
  const headers: Record<string, CredentialRef> = {};
  for (const [name, value] of Object.entries(secretHeaders)) {
    if (!isCredentialRef(value)) {
      return {
        error:
          `"${entryName}" declares secretHeaders["${name}"] as something other than ` +
          'a credential reference. Every value must be { ref: "credential", key } — ' +
          "a catalog entry names the secret, it never carries one.",
      };
    }
    headers[name] = { ref: "credential", key: value.key };
  }
  return { headers };
}

/**
 * Cheap up-front check of a catalog install action's completeness.
 *
 * `entry` is built from the plugin's verified server record, so every field
 * here is the catalog's; nothing from the caller reaches this point. What remains to check is that the entry carries what its auth kind
 * needs:
 *
 *   - `static` needs its `oauthClientSetup`.
 *   - `provider` mints a fleet-trusted, workspace-scoped service token and
 *     ships it to the entry's URL, so it needs its `providerAuth`, and each
 *     `secretHeaders` value must be a credential reference.
 *   - a brokered entry spends the platform's broker credential on the target
 *     its config block names, so it needs that block.
 *
 * Returns the action, or an error.
 */
export function validateRemoteOAuthInstall(
  entry: CatalogListing,
  action: RemoteOAuthInstall,
): { action: RemoteOAuthInstall } | { error: string } {
  if (action.auth === "static" && !action.oauthClientSetup) {
    return { error: `"${entry.name}" is static-auth but missing oauthClientSetup config.` };
  }
  if (action.auth === "provider") {
    if (!action.providerAuth) {
      return { error: `"${entry.name}" is provider-auth but declares no providerAuth.` };
    }
    const secretHeaders = validateSecretHeaders(entry.name, action.secretHeaders);
    if ("error" in secretHeaders) return secretHeaders;
    return { action: { ...action, secretHeaders: secretHeaders.headers } };
  }
  if (isBrokeredAuthKind(action.auth) && !brokeredCatalogConfig(action)) {
    return { error: `"${entry.name}" is missing its "${action.auth}" config block.` };
  }
  return { action };
}

/**
 * Brokered MCP wiring: ask the provider for a session and shape the result into
 * a persistable ref + transport. Called only on the fresh-install branch —
 * gating it on dedup means a re-click on an installed connector doesn't mint a
 * second upstream session and orphan the prior one.
 *
 * Nothing here is vendor-shaped. The catalog block goes in opaque, the session
 * comes back naming its own credential provider and carrying its own opaque
 * coordinates, and both are persisted verbatim.
 */
async function buildBrokeredWiring(
  provider: ManagedConnectorProvider,
  action: RemoteOAuthInstall,
  owner: ConnectorOwner,
  entryId: string,
  entryName: string,
): Promise<BrokeredWiring | { __err: string }> {
  const config = brokeredCatalogConfig(action);
  if (!config) {
    // Unreachable — `validateRemoteOAuthInstall` refuses a brokered entry with
    // no block. Typed for narrowing.
    return { __err: `"${entryName}" is missing its "${action.auth}" config block.` };
  }
  let session: ManagedSession;
  try {
    session = await provider.createSession({
      userId: provider.userId(owner),
      connectorId: entryId,
      config,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { __err: `${action.auth} session creation failed for "${entryName}": ${msg}` };
  }

  // A coordinate the provider NAMED but left blank is worse than one it omitted:
  // the ref still reads as brokered, so the revalidator claims it and answers
  // `indeterminate` forever while uninstall silently skips teardown. Key-agnostic
  // by necessity — the kernel does not know which coordinates this provider
  // needs, only that a named one must carry a value.
  for (const [key, value] of Object.entries(session.providerRef ?? {})) {
    if (value) continue;
    return {
      __err:
        `${action.auth} session for "${entryName}" returned an empty "${key}" coordinate — ` +
        "refusing to persist a connector the revalidator and uninstall cannot address.",
    };
  }

  return {
    url: session.url,
    transport: {
      type: session.type === "sse" ? "sse" : "streamable-http",
      // Name the credential, don't point at where it lives: the provider's
      // registered transport-credential attaches the secret at transport-build
      // time, so neither it nor an env var's NAME lands in workspace.json.
      ...(session.credentialProvider
        ? {
            auth: {
              type: "provider" as const,
              provider: session.credentialProvider,
              config: {},
            },
          }
        : {}),
      ...(session.headers && Object.keys(session.headers).length > 0
        ? { headers: session.headers }
        : {}),
    },
    brokered: {
      provider: action.auth,
      connectorId: entryId,
      ...(session.providerRef ? { providerRef: session.providerRef } : {}),
    },
  };
}

/**
 * Static-auth wiring: the instance OAuth client when the operator declared one
 * for this entry, else the workspace's configured OAuth client's clientId + the
 * credential-store key holding its client_secret. Gated post-dedup so a
 * duplicate-install click doesn't read the client secret from disk.
 * Returns `__err` when setup is incomplete.
 */
async function loadStaticOAuthClient(
  ctx: ManageConnectorsContext,
  wsId: string,
  ws: Workspace,
  entry: CatalogListing,
  action: RemoteOAuthInstall,
): Promise<OAuthClientConfig | { __err: string }> {
  if (action.auth !== "static" || !action.oauthClientSetup) {
    return { __err: "static-auth wiring requested for non-static install" };
  }
  // A client the operator declared for the instance wins over this workspace's own.
  const instanceClient = await instanceOAuthClientFor(entry, action);
  if (instanceClient) return instanceClient;
  const setup = action.oauthClientSetup;
  const workspaceClient = ws.oauthClients?.[entry.id];
  if (!workspaceClient?.clientId) {
    return {
      __err: `"${entry.name}" needs OAuth client setup before install. Configure the OAuth client at ${setup.portalUrl} and use Set up.`,
    };
  }
  const credStore = ctx.runtime.getCredentialStore();
  const secret = await credStore.get({ kind: "workspace", wsId }, setup.clientSecretKey, {
    caller: "connector-tools:install",
    purpose: `verify OAuth client_secret is seeded for ${entry.name}`,
  });
  if (!secret) {
    return {
      __err: `OAuth client_secret for "${entry.name}" is missing — re-run Set up to seed it.`,
    };
  }
  return {
    clientId: workspaceClient.clientId,
    clientSecret: { ref: "credential", key: setup.clientSecretKey },
  };
}

/**
 * The OAuth client naming the instance OAuth client for a static-auth entry, or
 * `undefined` when the operator declared none for its id.
 *
 * Asks the same question every connect asks (`resolveInstanceOAuthClient`):
 * whether the configured catalogs publish the id at exactly the URL this
 * install connects to. A refusal (catalogs that disagree, a publication that
 * cannot be read) refuses the install here, where the person installing sees
 * why, rather than at the first sign-in.
 */
async function instanceOAuthClientFor(
  entry: CatalogListing,
  action: RemoteOAuthInstall,
): Promise<OAuthClientConfig | { __err: string } | undefined> {
  if (!isInstanceOAuthClientDeclared(entry.id)) return undefined;
  try {
    await resolveInstanceOAuthClient(entry.id, action.url);
  } catch (err) {
    if (!(err instanceof InstanceOAuthClientRefusedError)) throw err;
    return { __err: `"${entry.name}" cannot use this instance's OAuth client: ${err.message}` };
  }
  return { instanceClient: entry.id };
}

/** Why a workspace cannot set up its own client for an entry the operator declared one for. */
function instanceClientOwnsSetupMessage(name: string): string {
  return (
    `"${name}" uses the OAuth client this instance's operator configured, so there is ` +
    "nothing to set up here. Install it and sign in."
  );
}

/**
 * The `auth` block an install stores for a `provider`-auth catalog entry.
 *
 * A minted fleet connector stores only its provider: the credential settings it
 * mints with (audience, scope) come from its catalog entry at every connection
 * build (`resolveMintedTransport`), so a stored copy would never be read, and
 * would read as the connector's settings long after the catalog changed. Every
 * other provider stores its config as the entry gives it, because its
 * transport credential reads it from the ref (a gateway's account key, a
 * workspace credential's key).
 */
export function installedProviderAuth(providerAuth: {
  provider: string;
  config: Record<string, unknown>;
}): { type: "provider"; provider: string; config: Record<string, unknown> } {
  return {
    type: "provider",
    provider: providerAuth.provider,
    config: providerAuth.provider === MINTED_PROVIDER ? {} : providerAuth.config,
  };
}

/** How a plugin install connects one server (`ConnectorOps.connect`). */
interface PluginConnectOptions {
  /** The plugin's address, stamped on a connection this install creates. */
  installedBy?: string;
  /**
   * The plugin supplies this server's record and is being updated: an existing
   * connection is moved to what the record says now (`supplyConnection`).
   */
  supply?: Supply;
}

/** The marks a plugin install puts on a connection it creates: it made it, and supplies it. */
function provenance(opts: PluginConnectOptions): Pick<ConnectorRef, "installedBy" | "suppliedBy"> {
  return opts.installedBy ? { installedBy: opts.installedBy, suppliedBy: opts.installedBy } : {};
}

/** The ref fields that say how a connection is reached and signed in to. */
const CONNECTION_FIELDS = [
  "url",
  "transport",
  "scopes",
  "additionalAuthorizationParams",
  "oauthClient",
  "headlessAuthProbe",
] as const satisfies ReadonlyArray<keyof ConnectorRef>;

/** Whether two refs reach and sign in to different things, so one's sign-in is no good for the other. */
function signInDiffers(a: ConnectorRef, b: ConnectorRef): boolean {
  const pick = (ref: ConnectorRef) =>
    Object.fromEntries(CONNECTION_FIELDS.map((k) => [k, ref[k] ?? null]));
  return canonicalJson(pick(a)) !== canonicalJson(pick(b));
}

/**
 * What a running connection takes from its server record besides what its ref
 * stores: read when its source is built, so a change reaches it only through a
 * new one. A minted credential's audience and scope, the rejection text, and
 * whether a request without a token may be sent.
 */
function sourceSettings(ref: ConnectorRef, server: ServerDetail | null | undefined): string {
  const entry = (server && serverDetailToCatalogEntry(server)) || undefined;
  const { catalogId: _, ...options } = transportOptionsFrom(ref, entry);
  return canonicalJson({
    options,
    providerAuth: entry?.auth === "provider" ? (entry.providerAuth ?? null) : null,
  });
}

/** `listing`'s remote install, when it validates as one. */
function remoteInstallOf(listing: CatalogListing | null): RemoteOAuthInstall | null {
  if (listing?.install.kind !== "remote-oauth") return null;
  const validated = validateRemoteOAuthInstall(listing, listing.install);
  return "error" in validated ? null : validated.action;
}

/**
 * The ref a connection has on `server`'s record: `existing` with the record's
 * connection settings. Null when a broker's session holds them instead, which
 * stays as it is. `blocked` says the two sign in through different services,
 * which no rewrite can bridge; `__err` that the record cannot be applied yet.
 *
 * A client the instance's operator declared is named without asking whether
 * the catalogs publish this URL now. Every sign-in asks that
 * (`resolveInstanceOAuthClient`), and while two plugins are listed at
 * different URLs the answer is no, whichever URL is stored.
 */
async function refOnRecord(
  ctx: ManageConnectorsContext,
  owner: PluginOwner,
  existing: ConnectorRef,
  listing: CatalogListing | null,
  action: RemoteOAuthInstall | null,
): Promise<{ ref: ConnectorRef | null } | { blocked: string } | { __err: string }> {
  if (!listing || !action) return { __err: "its server record is not installable." };
  const broker = brokeredRef(existing)?.provider;
  if (broker || isBrokeredAuthKind(action.auth)) {
    return broker === action.auth
      ? { ref: null }
      : { blocked: "they sign in through a different service." };
  }
  let client: OAuthClientConfig | undefined;
  if (action.auth === "static") {
    const own = await supplyClient(ctx, owner, listing, action);
    if ("__err" in own) return own;
    client = own;
  }
  const settings = buildRemoteConnectorRef(
    action,
    existing.serverName,
    undefined,
    undefined,
    client,
  );
  const ref: ConnectorRef = { ...existing };
  for (const key of CONNECTION_FIELDS) {
    if (settings[key] === undefined) delete ref[key];
    else Object.assign(ref, { [key]: settings[key] });
  }
  return { ref };
}

/** The OAuth client a static record signs in with: the instance's, else the workspace's own. */
async function supplyClient(
  ctx: ManageConnectorsContext,
  owner: PluginOwner,
  listing: CatalogListing,
  action: RemoteOAuthInstall,
): Promise<OAuthClientConfig | { __err: string }> {
  if (isInstanceOAuthClientDeclared(listing.id)) return { instanceClient: listing.id };
  if (owner.kind === "person") return { __err: `"${listing.name}" has no instance OAuth client.` };
  const ws = await ctx.runtime.getWorkspaceStore().get(owner.wsId);
  if (!ws) return { __err: `Workspace "${owner.wsId}" not found.` };
  return loadStaticOAuthClient(ctx, owner.wsId, ws, listing, action);
}

/**
 * Put an existing connection on a plugin's server record: the one place a
 * connection's settings follow a record, for an update of the plugin that
 * supplies it and for a plugin that takes over supplying it. The connection
 * says from then on that this plugin supplies it.
 *
 * - Settings its sign-in depends on changed (`signInDiffers`): it is signed out
 *   first, then the new settings are stored, so an interruption never leaves
 *   new settings beside the old credentials.
 * - Only what its source reads from the record changed (`sourceSettings`): the
 *   source is built again and the sign-in stays, unless the record now requires
 *   one and there is none. Stopped partway, the connection names its old
 *   supplier again, so a retry does all of it.
 *
 * Either way a connection nobody signs in to starts again at once. The
 * connector list must already answer with `server`: the ref names its supplier,
 * and an update runs inside `withPendingServerRecords`.
 */
async function supplyConnection(
  ctx: ManageConnectorsContext,
  owner: PluginOwner,
  supply: Supply,
): Promise<Supplied> {
  const { address, server, previous } = supply;
  const serverName = slugifyServerName(server.name);
  const existing = await storedConnector(ctx, owner, serverName);
  if (!existing) return { reconnected: false };
  const listing = projectServerDetailToCatalogListing(server);
  const action = remoteInstallOf(listing);
  const on = await refOnRecord(ctx, owner, existing, listing, action);
  if ("__err" in on) return { reconnected: false, refused: on.__err };
  if ("blocked" in on) return { reconnected: false, blocked: on.blocked };
  const next: ConnectorRef = { ...(on.ref ?? existing), suppliedBy: address };

  if (on.ref && signInDiffers(existing, next)) {
    await signOutOnto(ctx, owner, next);
    return startWithoutSignIn(ctx, owner, next, listing, action);
  }
  const store = async (ref: ConnectorRef) => {
    if (existing.suppliedBy !== address) await storeConnector(ctx, owner, ref);
    if (owner.kind === "workspace") {
      await ctx.runtime.getLifecycle().adoptStoredRef(serverName, owner.wsId, ref);
    }
  };
  try {
    await store(next);
    if (!on.ref || !previous) return { reconnected: false };
    return await supplyInPlace(ctx, owner, next, supply, previous);
  } catch (err) {
    // Naming the new supplier says this is done, and a retry would skip it
    // while the old source may still run on the old settings.
    await store(existing);
    throw err;
  }
}

/**
 * The rest of `supplyConnection` where the stored settings are the record's
 * already: what changed since `previous` and is not on the ref.
 */
async function supplyInPlace(
  ctx: ManageConnectorsContext,
  owner: PluginOwner,
  ref: ConnectorRef,
  { server }: Supply,
  previous: ServerDetail,
): Promise<Supplied> {
  const listing = projectServerDetailToCatalogListing(server);
  const action = remoteInstallOf(listing);
  const was = projectServerDetailToCatalogListing(previous);
  const before = await refOnRecord(ctx, owner, ref, was, remoteInstallOf(was));
  // A stopped run of this already signed it out and stored these settings.
  const moved = "ref" in before && !!before.ref && signInDiffers(before.ref, ref);
  // A personal source also carries the catalog id its usage is recorded under;
  // a workspace connection's is on its instance (`adoptStoredRef`).
  const renamed = owner.kind === "person" && previous.name !== server.name;
  const restart = renamed || sourceSettings(ref, previous) !== sourceSettings(ref, server);
  if (!moved && !restart) return { reconnected: false };
  if (action?.auth === "provider") return startWithoutSignIn(ctx, owner, ref, listing, action);
  const signedIn = await hasMcpOAuthTokens(recordsOwnerOf(owner), ref.serverName);
  const rebuilt: Supplied = restart
    ? await rebuildSource(ctx, owner, ref, server, signedIn)
    : { reconnected: false };
  return { ...rebuilt, reconnected: rebuilt.reconnected || (moved && !signedIn) };
}

/** Build a running connection's source again on settings its sign-in is still good for. */
async function rebuildSource(
  ctx: ManageConnectorsContext,
  owner: PluginOwner,
  ref: ConnectorRef,
  server: ServerDetail,
  signedIn: boolean,
): Promise<Supplied> {
  const lifecycle = ctx.runtime.getLifecycle();
  const { serverName } = ref;
  const needsSignIn =
    transportOptionsFrom(ref, serverDetailToCatalogEntry(server) ?? undefined).requireCredential ===
      true && !signedIn;
  if (owner.kind === "person") {
    const ran = await lifecycle.dropIdentityConnectorSource(owner.userId, serverName);
    return { reconnected: ran && needsSignIn };
  }
  const registry = ctx.runtime.getRegistryForWorkspace(owner.wsId);
  const ran = registry.hasSource(serverName) || registry.isStarting(serverName);
  const connections = lifecycle.getInstance(serverName, owner.wsId)?.connections;
  // One whose credential was rejected already waits for a Reconnect, and keeps
  // saying so: signing it out would make it read as never connected.
  const lost = connections?.get(WORKSPACE_PRINCIPAL_ID)?.state === "reauth_required";
  if (needsSignIn && !lost) {
    if (ran) await lifecycle.replaceConnectionRef(serverName, owner.wsId, ref);
    return { reconnected: ran };
  }
  const warning = await lifecycle.rebuildConnectionSource(
    serverName,
    owner.wsId,
    ctx.runtime.getWorkDir(),
  );
  return { reconnected: ran && needsSignIn, ...(warning ? { warning } : {}) };
}

/**
 * Start a connection that carries its own credential, or say that one a person
 * signs in to needs them to. A source still running goes first: a live one
 * keeps its name.
 */
async function startWithoutSignIn(
  ctx: ManageConnectorsContext,
  owner: PluginOwner,
  ref: ConnectorRef,
  listing: CatalogListing | null,
  action: RemoteOAuthInstall | null,
): Promise<Supplied> {
  if (owner.kind === "person" || action?.auth !== "provider" || !listing) {
    return { reconnected: true };
  }
  const registry = ctx.runtime.getRegistryForWorkspace(owner.wsId);
  await registry.removeSource(ref.serverName);
  const warning = await eagerStartRemoteSource(ctx, ref, registry, owner.wsId, listing, action);
  return { reconnected: false, ...(warning ? { warning } : {}) };
}

/** The credential-store owner of a plugin owner's connections. */
function recordsOwnerOf(owner: PluginOwner): ConnectorOwner {
  return owner.kind === "person"
    ? { type: "user", userId: owner.userId }
    : { type: "workspace", wsId: owner.wsId };
}

/** The owner's stored connector named `serverName`. */
async function storedConnector(
  ctx: ManageConnectorsContext,
  owner: PluginOwner,
  serverName: string,
): Promise<ConnectorRef | null> {
  if (owner.kind === "person") {
    const store = new IdentityConnectorStore({ workDir: ctx.runtime.getWorkDir() });
    return store.get(owner.userId, serverName);
  }
  const ws = await ctx.runtime.getWorkspaceStore().get(owner.wsId);
  return ws?.connectors.find((r) => matchesServerName(r, serverName)) ?? null;
}

/** Store `ref` in place of the owner's connector of the same name. */
async function storeConnector(
  ctx: ManageConnectorsContext,
  owner: PluginOwner,
  ref: ConnectorRef,
): Promise<void> {
  if (owner.kind === "workspace") return putWorkspaceConnector(ctx, owner.wsId, ref);
  await new IdentityConnectorStore({ workDir: ctx.runtime.getWorkDir() }).add(owner.userId, ref);
}

/**
 * Sign a connection out, then store its new settings. A start made in between
 * read what was stored until then, so once they are stored the connection is
 * signed out again: its source goes, any client it registered, and the state it
 * recorded.
 */
async function signOutOnto(
  ctx: ManageConnectorsContext,
  owner: PluginOwner,
  next: ConnectorRef,
): Promise<void> {
  const lifecycle = ctx.runtime.getLifecycle();
  const { serverName } = next;
  if (owner.kind === "person") {
    const workDir = ctx.runtime.getWorkDir();
    await lifecycle.signOutIdentityConnector(owner.userId, serverName, { workDir });
    await storeConnector(ctx, owner, next);
    return lifecycle.signOutIdentityConnector(owner.userId, serverName, { workDir });
  }
  await lifecycle.replaceConnectionRef(serverName, owner.wsId, next);
  await storeConnector(ctx, owner, next);
  if (lifecycle.getInstance(serverName, owner.wsId)) {
    await lifecycle.replaceConnectionRef(serverName, owner.wsId, next);
    await lifecycle.adoptStoredRef(serverName, owner.wsId, next);
  } else {
    await ctx.runtime.getRegistryForWorkspace(owner.wsId).removeSource(serverName);
    await lifecycle.seedInstance(serverName, next.url, next, undefined, owner.wsId);
  }
}

/**
 * An update's half of connecting a server: put the connection it has on the
 * new record (`PluginConnectOptions.supply`). Null to go on as installed: not
 * an update, or nothing to say about it.
 */
async function supplyInstalled(
  ctx: ManageConnectorsContext,
  owner: PluginOwner,
  { name }: CatalogListing,
  serverName: string,
  opts: PluginConnectOptions,
): Promise<ToolResult | null> {
  if (!opts.supply) return null;
  const supplied = await supplyConnection(ctx, owner, opts.supply);
  if (supplied.refused) return errResult(supplied.refused);
  const { reconnected, warning } = supplied;
  if (!reconnected && !warning) return null;
  const said = [
    reconnected
      ? `"${name}" now connects with its updated settings. Connect it again to sign in.`
      : "",
    warning ?? "",
  ];
  return {
    content: textContent(said.filter(Boolean).join(" ")),
    structuredContent: {
      ok: true,
      alreadyInstalled: true,
      reconnected,
      serverName,
      ...(owner.kind === "person"
        ? { scope: "identity" }
        : { scope: "workspace", wsId: owner.wsId }),
      ...(warning ? { warning } : {}),
    },
    isError: false,
  };
}

/**
 * Write one connector row to the workspace record: replace the row of the same
 * server in place, else append it. Read inside the workspace's chain, so a
 * concurrent install, uninstall or plugin-record write is never lost.
 */
async function putWorkspaceConnector(
  ctx: ManageConnectorsContext,
  wsId: string,
  ref: ConnectorRef,
): Promise<void> {
  const store = ctx.runtime.getWorkspaceStore();
  await serializePerWorkspace(wsId, async () => {
    const ws = await store.get(wsId);
    if (!ws) throw new Error(`Workspace "${wsId}" not found.`);
    const i = ws.connectors.findIndex((r) => matchesServerName(r, ref.serverName));
    const connectors = [...ws.connectors];
    if (i >= 0) connectors[i] = ref;
    else connectors.push(ref);
    await store.update(wsId, { connectors });
  });
}

/**
 * Build the ConnectorRef from the resolved wiring (a brokered session URL +
 * transport, or static client credentials). Constructed on the fresh-install
 * branch only; the dedup branches re-use the existing persisted ref.
 */
export function buildRemoteConnectorRef(
  action: RemoteOAuthInstall,
  serverName: string,
  trustedUi: ConnectorCatalogEntry["ui"],
  brokeredWiring: BrokeredWiring | undefined,
  oauthClient: OAuthClientConfig | undefined,
): ConnectorRef {
  return {
    url: brokeredWiring?.url ?? action.url,
    serverName,
    // Pin the transport class the source advertised. Default would be
    // streamable-http (createRemoteTransport's fallback), which is wrong for
    // vendors whose remote `type` is `sse`, such as PayPal or Cloudflare. A `provider`-auth entry also carries its
    // credential class here, from the (operator-authored) catalog entry — never
    // tenant input — which is what makes a self-installable platform connector
    // safe (`installedProviderAuth` says which part of it is stored). That provenance is
    // specific to THIS branch: a brokered session also yields provider auth,
    // but from a broker's session response, so `provider` auth alone is not a
    // catalog-provenance signal (see `isMintedFleetSource`).
    transport:
      brokeredWiring?.transport ??
      (action.auth === "provider" && action.providerAuth
        ? {
            type: action.transportType,
            auth: installedProviderAuth(action.providerAuth),
            // The workspace's own secrets, as references. They ride alongside the
            // provider credential rather than replacing it: `auth` is how the
            // connection proves who is calling, these are what that caller may
            // open. The transport resolves each one on every request at the
            // connection's workspace scope, so two workspaces installing this
            // same entry send different values and a rotation is a `put`.
            ...(action.secretHeaders ? { headers: action.secretHeaders } : {}),
          }
        : { type: action.transportType }),
    // Post-Stage-2: every ref's oauthScope is "workspace". The install targets
    // the request's active workspace; the ref carries no per-target scope literal.
    oauthScope: "workspace",
    ...(action.requiredScopes ? { scopes: action.requiredScopes } : {}),
    ...(action.additionalAuthorizationParams
      ? { additionalAuthorizationParams: action.additionalAuthorizationParams }
      : {}),
    ...(oauthClient ? { oauthClient } : {}),
    // Brokered marker: who brokered this install, which catalog entry it came
    // from (the persisted url is a per-install session URL, so a url→catalog
    // lookup misses), and the provider's own opaque coordinates for its probe
    // and teardown.
    ...(brokeredWiring ? { brokered: brokeredWiring.brokered } : {}),
    // Host UI placement from the operator-trusted catalog (see `trustedUi`).
    // Persisted on the ref for a connector no catalog entry names at boot; one
    // the catalog does name takes its `ui` from there at every boot instead
    // (`catalog-ui.ts`). The lifecycle re-validates it via `instance.ui`.
    ...(trustedUi ? { ui: trustedUi } : {}),
  };
}

/**
 * Dedup check for a remote-OAuth install. Returns the appropriate ToolResult
 * (already-installed, or a self-healed reattach when workspace.json has the
 * entry but the lifecycle lost the instance), or null for a fresh install.
 *
 * Dedups on `serverName` — the canonical lifecycle key, derived from
 * `entry.id` and stable across installs. Matching on `b.url` would miss
 * brokered connectors whose persisted `b.url` is the per-install session URL and
 * never equals the catalog placeholder `action.url`.
 */
async function handleDuplicateInstall(
  ctx: ManageConnectorsContext,
  wsId: string,
  ws: Workspace,
  entry: CatalogListing,
  action: RemoteOAuthInstall,
  serverName: string,
  trusted: ConnectorCatalogEntry | null,
): Promise<ToolResult | null> {
  const lifecycle = ctx.runtime.getLifecycle();
  const dup = ws.connectors.find((b) => matchesServerName(b, serverName));
  if (!dup) return null;
  // Self-heal: workspace.json says yes but lifecycle lost the instance (prior
  // uninstall that didn't clean workspace.json). Re-seed instead of reporting
  // alreadyInstalled — the latter would skip seedInstance and fail the next
  // OAuth initiate. The host UI comes from the catalog entry the stored ref is,
  // as it does at boot (`catalog-ui.ts`), not from the copy the original install
  // stored; with no catalog entry, the stored copy is all there is.
  if (!lifecycle.getInstance(serverName, wsId)) {
    const binding = bindCatalogEntry(dup, trusted ? [trusted] : []);
    await lifecycle.seedInstance(
      serverName,
      action.url,
      binding.kind === "uncatalogued"
        ? dup
        : { ...dup, ui: binding.kind === "bound" ? (binding.entry.ui ?? null) : null },
      undefined,
      wsId,
    );
    lifecycle.notifyInstalled(serverName, wsId);
    return {
      content: textContent(`Reattached "${entry.name}" (recovered orphan entry).`),
      structuredContent: {
        ok: true,
        alreadyInstalled: false,
        serverName,
        scope: "workspace",
        wsId,
      },
      isError: false,
    };
  }
  return {
    content: textContent(`"${entry.name}" already installed.`),
    structuredContent: {
      ok: true,
      alreadyInstalled: true,
      serverName,
      scope: "workspace",
      wsId,
    },
    isError: false,
  };
}

/**
 * Resolve the fresh-install wiring for a remote-OAuth entry: the brokered
 * session, or the OAuth client (static-auth). Deferred until after
 * dedup so a duplicate-install click never mints a brokered session or reads
 * the credential. Returns `{}` for auth kinds needing neither.
 */
async function resolveInstallWiring(
  ctx: ManageConnectorsContext,
  wsId: string,
  ws: Workspace,
  entry: CatalogListing,
  action: RemoteOAuthInstall,
): Promise<
  | {
      brokeredWiring?: BrokeredWiring;
      staticOAuthClient?: OAuthClientConfig;
    }
  | { error: string }
> {
  if (isBrokeredAuthKind(action.auth)) {
    const provider = providerFor(ctx, action.auth);
    if (!provider) return { error: brokerNotConfiguredMessage(entry.name, action.auth) };
    const brokeredWiring = await buildBrokeredWiring(
      provider,
      action,
      { type: "workspace", wsId },
      entry.id,
      entry.name,
    );
    if ("__err" in brokeredWiring) return { error: brokeredWiring.__err };
    return { brokeredWiring };
  }
  if (action.auth === "static") {
    const staticOAuthClient = await loadStaticOAuthClient(ctx, wsId, ws, entry, action);
    if ("__err" in staticOAuthClient) return { error: staticOAuthClient.__err };
    return { staticOAuthClient };
  }
  return {};
}

/**
 * Eager-start a freshly-installed static-credential source (brokered / provider)
 * so the tool list is available immediately, rather than waiting for the next
 * platform boot. Returns a warning string on failure — the install itself has
 * still succeeded (ConnectorRef persisted, seedInstance run), and the source
 * stays registered for `HealthMonitor` to reconnect (`startConnectorSource`).
 */
async function eagerStartRemoteSource(
  ctx: ManageConnectorsContext,
  ref: ConnectorRef,
  wsRegistry: ReturnType<Runtime["getRegistryForWorkspace"]>,
  wsId: string,
  entry: CatalogListing,
  action: RemoteOAuthInstall,
): Promise<string | undefined> {
  try {
    await startConnectorSource(ref, wsRegistry, ctx.runtime.getEventSink(), {
      allowInsecureRemotes: ctx.runtime.getAllowInsecureRemotes(),
      workspaceContext: new WorkspaceContext({ wsId, workDir: ctx.runtime.getWorkDir() }),
      connectorMcp: ctx.runtime.getConnectorMcpDeps(wsId),
      readCatalog: (owner) => ctx.runtime.getConnectorCatalog(owner).catalogEntries(),
    });
    return undefined;
  } catch (err) {
    const startWarning = err instanceof Error ? err.message : String(err);
    log.warn(
      `[connector-tools] ${action.auth} eager-start failed for ${entry.name} in ${wsId} ` +
        `(install succeeded; the source retries on its own): ${startWarning}`,
    );
    ctx.runtime.getLifecycle().recordInstallStartFailure(ref.serverName, wsId, startWarning);
    return startWarning;
  }
}

/** The three things an install may have to say beyond "installed". */
interface RemoteInstallMessageParts {
  /** The eager start threw: the connector is installed but not connected. */
  startWarning?: string;
  /**
   * A manifest the runtime could read but not honour — a hook or lifecycle
   * contract violation. Distinct from {@link RemoteInstallMessageParts.startWarning}
   * because the connector is installed AND connected; only a declaration is wrong.
   */
  contractWarning?: string;
  /** The connector's own sentence about what it has started doing. */
  notice?: string;
}

/**
 * Success `content` string for a remote-OAuth install.
 *
 * **All three parts belong in this sentence, and they are separate because they
 * mean different things.** A contract violation folded into the eager-start
 * clause would render as "Source did not start" for a connector whose source
 * is up, sending the operator to click Connect on a live connection. Dropping the
 * contract warning from here would make it invisible, which is worse: the engine
 * feeds the model a tool result's `content` and never its `structuredContent`,
 * and the web client's install call types its return without `warning`. So `content` is the
 * only surface either audience reads, and a check nobody can see is not a check.
 *
 * `structuredContent.warning` still carries the combined string for anything
 * that reads the structured result.
 */
function remoteInstallMessage(
  entryName: string,
  { startWarning, contractWarning, notice }: RemoteInstallMessageParts,
): string {
  const parts = [`Installed "${entryName}" in this workspace.`];
  if (startWarning) {
    parts.push(
      `Source did not start (${startWarning}); it retries on its own, and Connect retries now.`,
    );
  }
  if (contractWarning) parts.push(contractWarning);
  // Last, because it is the one sentence about what happens next rather than
  // about what went wrong.
  if (notice) parts.push(notice);
  return parts.join(" ");
}

async function handleDisconnect(
  ctx: ManageConnectorsContext,
  wsId: string | null,
  identity: UserIdentity | null,
  serverName: string,
  scopeHint: string | undefined,
): Promise<ToolResult> {
  if (!serverName) return errResult("serverName is required.");
  void scopeHint; // workspace-only path; `scope:"identity"` is routed upstream
  const lifecycle = ctx.runtime.getLifecycle();

  // Workspace connectors only. A personal (identity-owned) connector is
  // signed out via `handleSignOutIdentity`, which the dispatcher routes to
  // for `scope:"identity"` before reaching here — so this path always has a
  // workspace.
  if (!wsId) return errResult("Workspace context required.");
  if (!identity) return errResult("Authentication required.");
  if (!lifecycle.getInstance(serverName, wsId)) {
    return errResult(`Connector "${serverName}" not installed in workspace.`);
  }
  // Workspace-scope disconnect revokes OAuth tokens used by every
  // member of the workspace. A non-admin shouldn't be able to log
  // the whole workspace out of a shared connector. Personal
  // workspaces have a single admin (the owner) by invariant, so
  // the same gate cleanly covers both shapes.
  const ws = await ctx.runtime.getWorkspaceStore().get(wsId);
  if (!ws) return errResult(`Workspace "${wsId}" not found.`);
  if (!holds(ws, identity, REQUIRES.disconnect.workspace)) {
    return {
      content: textContent("Workspace admin role required to sign out a shared connector."),
      structuredContent: { error: "permission_denied" },
      isError: true,
    };
  }
  // An ESTABLISHED connection with no sign-in behind it has nothing to disconnect.
  // One that never finished connecting is always resettable: that is the header's
  // Cancel on a connector wedged mid-connect, whatever its credential.
  const target = lifecycle.getInstance(serverName, wsId);
  if (target?.state === "running" && !lifecycle.isDisconnectable(target.ref)) {
    return errResult(
      `"${serverName}" has no sign-in to sign out of: its credential is configuration, not ` +
        "an authorization a person made. Remove it instead.",
    );
  }
  try {
    const result = await lifecycle.disconnect(serverName, wsId, "_workspace", {
      workDir: ctx.runtime.getWorkDir(),
      allowInsecureRemotes: ctx.runtime.getAllowInsecureRemotes(),
    });
    return {
      content: textContent(`Signed out of "${serverName}" for the workspace. It stays installed.`),
      structuredContent: { ok: true, scope: "workspace", ...result },
      isError: false,
    };
  } catch (err) {
    return errResult(err instanceof Error ? err.message : String(err));
  }
}

/**
 * The workspace credential keys a persisted connector names AND OWNS — the
 * ones an uninstall may take with it.
 *
 * Two places on the ref, and both count:
 *
 *   - `transport.headers` — the `secretHeaders` declaration, copied verbatim at
 *     install. The workspace's own secret on a named outgoing header.
 *   - `transport.auth` for the built-in `credential` provider — `config.key`,
 *     which `credentialTransportCredentialProvider` resolves from the
 *     workspace store on EVERY request. A connector using this shape declares
 *     no `secretHeaders` at all (see the `com.acme/db` example in
 *     `docs/config/secrets.mdx`), so reading only the headers would miss its
 *     one credential entirely.
 *
 * A THIRD site names a workspace key and is not here:
 * `oauthClient.clientSecret`, which `resolveStaticOAuthClient` dereferences
 * against this same store. That key is half of the workspace's OAuth client
 * app for a static-auth catalog entry, and the other half is
 * `workspace.json#oauthClients[catalogId]`. The two go together or not at
 * all, so an uninstall decides on them as a pair in `workspaceOAuthClientOf` and removes
 * both when it takes out the app's last user. Here it would delete the secret
 * and strand the record, which reads as configured and installs a connector
 * that cannot complete a token exchange. It is still a reason not to delete
 * SOMEONE ELSE's key, which is why `deletableSecretKeys` reads it on the
 * referrer side.
 *
 * Read from the PERSISTED REF rather than the catalog entry, deliberately. The
 * ref is what the transport resolves on the next request, so it is the honest
 * answer to both questions this is asked — "what does this connector own" and
 * "does anything still need this key" — and it stays right for a connector
 * whose source never started or whose catalog entry has since moved.
 *
 * Deduplicated: two headers may name one key, and deleting it twice would
 * report a key the store no longer has.
 */
function workspaceKeysNamedBy(ref: ConnectorRef | undefined): string[] {
  const keys = new Set<string>();
  const transport = ref?.transport;
  if (!transport) return [];
  for (const value of Object.values(transport.headers ?? {})) {
    if (isCredentialRef(value)) keys.add(value.key);
  }
  const auth = transport.auth;
  if (auth?.type === "provider" && auth.provider === CREDENTIAL_PROVIDER) {
    const key = (auth.config as { key?: unknown } | undefined)?.key;
    if (typeof key === "string" && key.length > 0) keys.add(key);
  }
  return [...keys];
}

/**
 * The keys this uninstall may delete: the ones the connector names, less any
 * the workspace's OTHER installed connectors still name.
 *
 * The subtraction is the whole of it. A workspace key is a value the operator
 * put there once, and nothing stops two entries pointing at it — the two
 * examples in `docs/config/secrets.mdx` both name `acme.db_url`, one through
 * `providerAuth`, one through `secretHeaders`. Without this, uninstalling
 * either one breaks the survivor on its next request, naming a key whose value
 * is now unrecoverable. That is a worse failure than the orphan this whole
 * change exists to prevent, and it is one an agent-driven uninstall would hit
 * with no dialog in front of it.
 *
 * Read off `workspace.json`, which is the connector's persistence of record, so
 * a sibling whose source failed to start still counts as a referrer. The
 * runtime's `getConnectorInstancesForWorkspace` would NOT do here: it filters to
 * sources the registry has established, so a broken-but-installed sibling would
 * be invisible and its key deleted.
 *
 * A referrer is anything that RESOLVES the key, which is a wider set than what
 * a connector owns: a sibling's `oauthClient.clientSecret` counts here even
 * though its own uninstall would never delete it. The asymmetry is the point —
 * a key nothing may delete is still a key nothing else may delete either.
 */
function deletableSecretKeys(ws: Workspace, serverName: string, ownRef: ConnectorRef | undefined) {
  const own = workspaceKeysNamedBy(ownRef);
  if (own.length === 0) return { deletable: [], retained: [] };
  const stillNamed = new Set<string>();
  for (const other of ws.connectors) {
    if (matchesServerName(other, serverName)) continue;
    for (const key of workspaceKeysNamedBy(other)) stillNamed.add(key);
    // The third site. The OAuth client's secret, which goes only with its
    // record (`workspaceOAuthClientOf`), so here it is a referrer and never a deletion.
    const clientSecretKey = oauthClientSecretRef(other.oauthClient)?.key;
    if (clientSecretKey) stillNamed.add(clientSecretKey);
  }
  return {
    deletable: own.filter((k) => !stillNamed.has(k)),
    retained: own.filter((k) => stillNamed.has(k)),
  };
}

/**
 * The OAuth client the uninstalled connector is built on, and whether
 * another installed connector still uses it.
 *
 * A ref carries no catalog id, so the app is found the way install made it:
 * the catalog entry at the ref's `url` (the relation `rotateInstalledOAuthClients`
 * and `remove_oauth_client` use) that is static-auth, has a recorded app in
 * this workspace, and declares the very key the ref's `oauthClient.clientSecret`
 * names. A ref that names no client secret, or whose entry has left the
 * catalog, has no app to release.
 *
 * In use means another ref at the same `url`, or one that resolves the same
 * key through any of the three sites. Either keeps BOTH halves: the record and
 * the secret go together, so a key a sibling resolves keeps the record too.
 */
async function workspaceOAuthClientOf(
  ctx: ManageConnectorsContext,
  ws: Workspace,
  serverName: string,
  ref: ConnectorRef | undefined,
): Promise<{ catalogId: string; clientSecretKey: string; inUse: boolean } | undefined> {
  const secret = oauthClientSecretRef(ref?.oauthClient);
  if (!ref?.url || !isCredentialRef(secret)) return undefined;
  const entry = (
    await ctx.runtime.getConnectorCatalog({ kind: "workspace", wsId: ws.id }).catalogByUrl()
  ).get(ref.url);
  if (
    entry?.auth !== "static" ||
    entry.oauthClientSetup?.clientSecretKey !== secret.key ||
    !ws.oauthClients?.[entry.id]
  ) {
    return undefined;
  }
  const inUse = ws.connectors.some(
    (other) =>
      !matchesServerName(other, serverName) &&
      (other.url === ref.url ||
        oauthClientSecretRef(other.oauthClient)?.key === secret.key ||
        workspaceKeysNamedBy(other).includes(secret.key)),
  );
  return { catalogId: entry.id, clientSecretKey: secret.key, inUse };
}

/**
 * Uninstall a connector — full removal.
 *
 * The teardown itself is {@link uninstallWorkspaceConnector}, because a
 * workspace delete has to run exactly the same ten steps over every connector
 * it holds. What stays here is what is the tool's: the admission checks, the
 * decision about which secrets this uninstall may take with it, and the prose.
 *
 * The workspace secrets the connector declares go with it, unconditionally. A
 * connector owns its secrets, so removing the connector resolves them — leaving
 * them behind strands a live outbound capability (a customer's database,
 * someone's API) on a volume with nothing referencing it and no surface
 * admitting it exists, since the rotation section renders only for an INSTALLED
 * connector.
 *
 * There is no keep-them flag, because there is nothing for one to preserve: a
 * connector declaring `secretHeaders` cannot be installed without supplying
 * every value, so a reinstall re-collects and overwrites whatever was held back.
 * The flag would keep a value the next install replaces, and leave the orphan.
 *
 * The keys come from the connector's own declaration, read here rather than
 * from the call: a caller-named key would be a delete primitive pointed at any
 * secret in the workspace.
 *
 * A static-auth connector's OAuth client goes with its last user. Set up
 * and uninstall are both workspace-admin actions and nothing outside this file
 * reads the app, so keeping it past the last install buys nothing: a reinstall
 * would silently reuse a client id and secret the admin meant to remove, with
 * no surface to clear them. Removing it puts the entry back to Set up, and the
 * secret is reported with the connector's own deleted keys. While another
 * installed connector still uses the app (see `workspaceOAuthClientOf`), both halves
 * stay and the key is reported as retained.
 *
 * Workspace connectors only — a personal (identity-owned) connector is removed
 * via `handleUninstallIdentity` (the dispatcher routes `scope:"identity"` there).
 */
async function handleUninstall(
  ctx: ManageConnectorsContext,
  wsId: string | null,
  identity: UserIdentity | null,
  serverName: string,
  scopeHint: string | undefined,
): Promise<ToolResult> {
  if (!serverName) return errResult("serverName is required.");
  void scopeHint; // workspace-only path; `scope:"identity"` is routed upstream
  const lifecycle = ctx.runtime.getLifecycle();

  // Workspace connectors only. A personal (identity-owned) connector is removed
  // via `handleUninstallIdentity` (dispatcher routes `scope:"identity"` there
  // before reaching here) — so this path always has a workspace.
  if (!wsId) return errResult("Workspace context required.");
  if (!identity) return errResult("Authentication required.");
  // One lookup, and the guard is what makes `instance` non-null for the rest of
  // this handler — both the reference check and the revoke read its ref.
  const instance = lifecycle.getInstance(serverName, wsId);
  if (!instance) {
    return errResult(`Connector "${serverName}" not installed in workspace.`);
  }
  // Workspace-scope uninstall removes a connector for every member
  // of the workspace and clears the credential file. A non-admin
  // shouldn't be able to remove a shared connector other members rely on.
  const ws = await ctx.runtime.getWorkspaceStore().get(wsId);
  if (!ws) return errResult(`Workspace "${wsId}" not found.`);
  if (!holds(ws, identity, REQUIRES.uninstall.workspace)) {
    return {
      content: textContent("Workspace admin role required to remove a shared connector."),
      structuredContent: { error: "permission_denied" },
      isError: true,
    };
  }
  return removeWorkspaceConnector(ctx, wsId, ws, serverName, instance.ref);
}

/**
 * Remove one workspace connector, its keys and its OAuth client when nothing
 * else uses them: the uninstall itself, after the caller's admission.
 */
async function removeWorkspaceConnector(
  ctx: ManageConnectorsContext,
  wsId: string,
  ws: Workspace,
  serverName: string,
  ref: ConnectorRef | undefined,
): Promise<ToolResult> {
  const instance = { ref };
  // Resolved BEFORE the uninstall, off the workspace record as it stands now:
  // `lifecycle.uninstall` drops the instance and `stripUninstalledConnectorEntry`
  // drops the row, and both are inputs here.
  const { deletable: secretKeys, retained } = deletableSecretKeys(ws, serverName, instance.ref);
  const workspaceClient = await workspaceOAuthClientOf(ctx, ws, serverName, instance.ref);
  const retainedKeys = workspaceClient?.inUse
    ? [...retained, workspaceClient.clientSecretKey]
    : retained;

  const outcome = await uninstallWorkspaceConnector(ctx.runtime, wsId, serverName, {
    secretKeys,
  });
  if (!outcome.ok) return errResult(outcome.error ?? "Uninstall failed.");

  // After the teardown, like the connector's own keys: a connector that is
  // still installed still has the app it signs in with.
  const secrets = await releaseWorkspaceOAuthClient(ctx, wsId, workspaceClient, outcome.secrets);
  return {
    content: textContent(
      `Removed "${serverName}" from the workspace.${describeSecretOutcome(secrets, retainedKeys)}`,
    ),
    structuredContent: {
      ok: true,
      scope: "workspace",
      serverName,
      deletedSecretKeys: secrets.deleted,
      // Named, not just counted: the Configure page goes with the connector,
      // so this notice is the last place a surviving key is nameable.
      ...(secrets.failed.length > 0 ? { failedSecretKeys: secrets.failed } : {}),
      ...(secrets.error ? { secretDeleteError: secrets.error } : {}),
      // Keys another installed connector still resolves. Reported so the
      // absence of a delete is visible rather than looking like a miss.
      ...(retainedKeys.length > 0 ? { retainedSecretKeys: retainedKeys } : {}),
      ...(outcome.revoked ? { revoked: outcome.revoked } : {}),
      ...(outcome.revokeError ? { revokeError: outcome.revokeError } : {}),
    },
    isError: false,
  };
}

/**
 * Remove the uninstalled connector's OAuth client when nothing else uses it,
 * folding its secret into the uninstall's secret outcome: deleted when it went,
 * failed when it is still stored (including when the record write threw before
 * the secret was tried). An app still in use, or none, leaves the outcome as is.
 */
async function releaseWorkspaceOAuthClient(
  ctx: ManageConnectorsContext,
  wsId: string,
  app: { catalogId: string; clientSecretKey: string; inUse: boolean } | undefined,
  secrets: { deleted: string[]; failed: string[]; error?: string },
): Promise<{ deleted: string[]; failed: string[]; error?: string }> {
  if (!app || app.inUse) return secrets;
  const key = app.clientSecretKey;
  try {
    const { deleteError } = await removeWorkspaceOAuthClient(ctx, wsId, app.catalogId, key);
    if (deleteError === undefined) return { ...secrets, deleted: [...secrets.deleted, key] };
    return { ...secrets, failed: [...secrets.failed, key], error: secrets.error ?? deleteError };
  } catch (err) {
    return {
      ...secrets,
      failed: [...secrets.failed, key],
      error: secrets.error ?? (err instanceof Error ? err.message : String(err)),
    };
  }
}

/**
 * What became of the connector's keys, as sentences — silent when none was in
 * play. Three outcomes, and they are not exclusive: some deleted, some failed,
 * some deliberately kept because another connector still names them.
 */
function describeSecretOutcome(
  secrets: { deleted: string[]; failed: string[] },
  retained: string[],
): string {
  const parts: string[] = [];
  if (secrets.deleted.length > 0) {
    parts.push(
      ` Removed ${secrets.deleted.length === 1 ? "secret" : "secrets"} ${quoteKeys(secrets.deleted)}.`,
    );
  }
  if (secrets.failed.length > 0) {
    parts.push(
      ` The connector is gone, but ${quoteKeys(secrets.failed)} could not be removed and ${secrets.failed.length === 1 ? "is" : "are"} still stored.`,
    );
  }
  if (retained.length > 0) {
    parts.push(
      ` Kept ${quoteKeys(retained)} — another installed connector still uses ${retained.length === 1 ? "it" : "them"}.`,
    );
  }
  return parts.join("");
}

function quoteKeys(keys: string[]): string {
  return keys.map((k) => `"${k}"`).join(", ");
}

/**
 * Read the live tools/list for an installed connector. Used by the
 * Configure detail page to render the per-tool permission table —
 * tool descriptors come from `tools/list` on the live MCP source, not
 * from the catalog (catalog has no tool-level metadata).
 *
 * Workspace-scope routes through the workspace's principal connection;
 * user-scope through the caller's own user-scope instance. Cross-user
 * inspection is not supported (a user can't list someone else's
 * connector tools).
 */
async function handleListTools(
  ctx: ManageConnectorsContext,
  wsId: string | null,
  callerId: string | null,
  serverName: string,
  scopeHint: string | undefined,
): Promise<ToolResult> {
  if (!serverName) return errResult("serverName is required.");
  void scopeHint; // workspace-only and informational
  void callerId; // unused; kept for caller signature stability
  const lifecycle = ctx.runtime.getLifecycle();

  // Every connector is workspace-scoped. The caller must
  // disambiguate the workspace (the UI selects it via the sidebar
  // navigator).
  if (!wsId) return errResult("Workspace context required.");
  if (!lifecycle.getInstance(serverName, wsId)) {
    return errResult(`Connector "${serverName}" not installed in workspace.`);
  }

  const registry = ctx.runtime.getRegistryForWorkspace(wsId);
  const source = registry.getSource(serverName);
  if (!source) {
    // Connector is installed but not currently running (e.g. in
    // `not_authenticated` after disconnect, or its start failed). No tools to
    // enumerate. Return empty tools
    // instead of throwing — this is a normal state, not an error.
    // The hero already conveys the "needs auth / needs setup" prompt.
    return {
      content: textContent("Tools: 0 (connector not running)."),
      structuredContent: { tools: [] },
      isError: false,
    };
  }

  try {
    const tools = await readConnectorTools(source);
    // Strip the connector prefix from tool names. McpSource adds it
    // (`<serverName>__<bareName>`) for the registry's dispatch surface,
    // but the Configure page only handles tools within one connector
    // and the permission store keys on bare names. Normalize at the API
    // boundary so consumers don't see a leak of the internal prefixing.
    const prefix = `${serverName}__`;
    return {
      content: textContent(`Tools: ${tools.length}`),
      structuredContent: {
        tools: tools.map((t) => ({
          name: t.name.startsWith(prefix) ? t.name.slice(prefix.length) : t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      },
      isError: false,
    };
  } catch (err) {
    return errResult(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Combined list_tools + get_permissions read. The Configure page's
 * tool-permissions table needs both: the tool list (for descriptions
 * and rendering) AND the policy map (for which switch is active).
 * Two REST calls per page load was wasteful — they share scope
 * resolution, instance lookup, and ownership checks. Merging them
 * into one server-side action halves the round-trips.
 *
 * The owner decides where the tools come from: a workspace install reads the
 * workspace registry, a personal connector (`{scope:"user"}`) the caller's
 * identity source, which needs no workspace. The two reads themselves run in
 * parallel (`Promise.all`); a slow `tools/list` can't gate the permission read.
 */
async function handleListToolsWithPermissions(
  ctx: ManageConnectorsContext,
  wsId: string | null,
  callerId: string | null,
  serverName: string,
  scope: string | undefined,
): Promise<ToolResult> {
  if (!serverName) return errResult("serverName is required.");

  const owner = await resolvePermissionOwner(ctx, wsId, callerId, serverName, scope);
  if ("error" in owner) return errResult(owner.error);

  let source: ToolSource | undefined;
  if (owner.scope === "user") {
    source = await identityToolSource(ctx, owner.userId, serverName);
  } else {
    if (!ctx.runtime.getLifecycle().getInstance(serverName, owner.wsId)) {
      return errResult(`Connector "${serverName}" not installed in workspace.`);
    }
    source = ctx.runtime.getRegistryForWorkspace(owner.wsId).getSource(serverName);
  }
  // Connector installed but not running. Permissions still readable
  // (they're persisted independently of the source); return them
  // alongside an empty tools list so the UI can render the
  // permissions surface as "no tools currently available" without
  // a hard error.
  const notRunning = (permissions: Record<string, ToolPolicy>): ToolResult => ({
    content: textContent("Tools: 0 (connector not running)."),
    structuredContent: { scope: owner.scope, serverName, tools: [], permissions },
    isError: false,
  });
  if (!source) {
    return notRunning(await ctx.runtime.getPermissionStore().getConnector(owner, serverName));
  }

  // A personal source can be registered yet unstarted (a start that stopped to
  // wait for re-authorization), so its tools/list throws; that is the same
  // "not running" state, not a failed request. Only the tools read is excused:
  // a failed policy read is still an error.
  const listTools = async (running: ToolSource): Promise<Tool[] | null> => {
    try {
      return await readConnectorTools(running);
    } catch (err) {
      if (owner.scope !== "user") throw err;
      log.warn(
        `[connectors] personal connector "${serverName}" could not list tools: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  };

  try {
    // Run the two reads in parallel — they don't depend on each
    // other and the permission store hits disk while tools/list may
    // round-trip to the connector subprocess.
    const [tools, permissions] = await Promise.all([
      listTools(source),
      ctx.runtime.getPermissionStore().getConnector(owner, serverName),
    ]);
    if (tools === null) return notRunning(permissions);
    const prefix = `${serverName}__`;
    return {
      content: textContent(`Tools: ${tools.length}, ${Object.keys(permissions).length} overrides.`),
      structuredContent: {
        scope: owner.scope,
        serverName,
        tools: tools.map((t) => ({
          name: t.name.startsWith(prefix) ? t.name.slice(prefix.length) : t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
        permissions,
      },
      isError: false,
    };
  } catch (err) {
    return errResult(err instanceof Error ? err.message : String(err));
  }
}

/**
 * The caller's personal connector as a started source, or undefined when it
 * cannot run. Starts it when cold, through the same door dispatch uses, because
 * an identity source is warm only on a pod that has already dispatched to it or
 * connected it. A start that fails (no credentials yet, an unreachable remote)
 * reads as "not running", which the caller answers with the policy alone.
 */
async function identityToolSource(
  ctx: ManageConnectorsContext,
  userId: string,
  serverName: string,
): Promise<ToolSource | undefined> {
  try {
    return await ctx.runtime.getIdentityConnectorSource(userId, serverName);
  } catch (err) {
    log.warn(
      `[connectors] personal connector "${serverName}" did not start for a tool listing: ${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
}

/**
 * Resolve the policy owner for a connector's permission read/write from what the
 * caller addressed. A connector name can be both a workspace install and one of
 * the caller's personal connectors — dispatch keeps them apart by door (the
 * personal one travels as `my_<name>`), so the name alone cannot pick one here.
 *
 * - `scope: "identity"` → the caller's personal connector (`{scope:"user"}`, the
 *   record the identity-door dispatch gate reads); refused if they have none.
 * - `scope: "workspace"` → the request's workspace (`{scope:"workspace"}`).
 * - omitted → the workspace install when `wsId` has one, else the caller's
 *   personal connector, else the workspace. The workspace wins because an
 *   unscoped call made inside a workspace is about that workspace's connector.
 */
async function resolvePermissionOwner(
  ctx: ManageConnectorsContext,
  wsId: string | null,
  callerId: string | null,
  serverName: string,
  scope: string | undefined,
): Promise<PermissionOwner | { error: string }> {
  const noOwner = { error: "Could not resolve permission owner — sign in or pick a workspace." };

  if (scope === "identity") {
    if (!callerId) return noOwner;
    if (!(await hasPersonalConnector(ctx, callerId, serverName))) {
      return { error: `"${serverName}" is not one of your personal connectors.` };
    }
    return { scope: "user", userId: callerId };
  }
  if (scope === "workspace") return wsId ? { scope: "workspace", wsId } : noOwner;

  if (wsId && ctx.runtime.getLifecycle().getInstance(serverName, wsId) != null) {
    return { scope: "workspace", wsId };
  }
  if (callerId && (await hasPersonalConnector(ctx, callerId, serverName))) {
    return { scope: "user", userId: callerId };
  }
  return wsId ? { scope: "workspace", wsId } : noOwner;
}

/** Whether `serverName` is one of the caller's personal connectors. */
async function hasPersonalConnector(
  ctx: ManageConnectorsContext,
  callerId: string,
  serverName: string,
): Promise<boolean> {
  if (serverName === "") return false;
  const ref = await new IdentityConnectorStore({ workDir: ctx.runtime.getWorkDir() }).get(
    callerId,
    serverName,
  );
  return ref !== null;
}

async function handleGetPermissions(
  ctx: ManageConnectorsContext,
  wsId: string | null,
  callerId: string | null,
  serverName: string,
  scope: string | undefined,
): Promise<ToolResult> {
  if (!serverName) return errResult("serverName is required.");
  const owner = await resolvePermissionOwner(ctx, wsId, callerId, serverName, scope);
  if ("error" in owner) return errResult(owner.error);

  const tools = await ctx.runtime.getPermissionStore().getConnector(owner, serverName);
  return {
    content: textContent(`Permissions: ${Object.keys(tools).length} non-default entries.`),
    structuredContent: { scope: owner.scope, serverName, tools },
    isError: false,
  };
}

/**
 * Admission for a workspace-scope tool-policy write: the connector must be
 * installed here, and the caller must be a workspace admin. Returns the
 * refusal, or null to proceed — same shape as `workspaceInstallAdmission`.
 *
 * Tool policy decides what the workspace's agent may call, for every member,
 * so a non-admin must not set it on everyone else's behalf. Personal
 * workspaces have a single admin (the owner) by invariant, so one gate covers
 * both shapes. User-scope policy takes no gate: it governs the caller's own
 * personal connector and widens nobody else's reach — the same reasoning the
 * grant handlers spell out.
 */
async function workspacePolicyAdmission(
  ctx: ManageConnectorsContext,
  wsId: string,
  serverName: string,
  permission: WorkspacePermission,
  what = "set tool permissions",
): Promise<ToolResult | null> {
  // Reject unknown serverName up front. Permission entries for a non-existent
  // connector would sit unused (the runtime gate keys on installed-source
  // dispatch); failing fast surfaces typos at write time.
  if (ctx.runtime.getLifecycle().getInstance(serverName, wsId) == null) {
    return errResult(`Connector "${serverName}" is not installed in workspace "${wsId}".`);
  }
  const identity = ctx.getIdentity();
  if (!identity) return errResult("Authentication required.");
  const ws = await ctx.runtime.getWorkspaceStore().get(wsId);
  if (!ws) return errResult(`Workspace "${wsId}" not found.`);
  if (!holds(ws, identity, permission)) {
    return {
      content: textContent(`Workspace admin role required to ${what}.`),
      structuredContent: { error: "permission_denied" },
      isError: true,
    };
  }
  return null;
}

async function handleSetPermissions(
  ctx: ManageConnectorsContext,
  wsId: string | null,
  callerId: string | null,
  serverName: string,
  toolsInput: Record<string, unknown>,
  scope: string | undefined,
): Promise<ToolResult> {
  if (!serverName) return errResult("serverName is required.");
  const owner = await resolvePermissionOwner(ctx, wsId, callerId, serverName, scope);
  if ("error" in owner) return errResult(owner.error);

  // A personal connector's existence is already confirmed by
  // `resolvePermissionOwner` (it's in the caller's identity store); a
  // workspace connector needs the admission check below. An unscoped call
  // lands on the workspace copy when both exist, so a caller refused there who
  // also has a personal copy is told how to address it.
  if (owner.scope === "workspace") {
    const refused = await workspacePolicyAdmission(
      ctx,
      owner.wsId,
      serverName,
      REQUIRES.set_permissions.workspace,
    );
    if (refused) {
      const personal =
        scope === undefined &&
        (refused.structuredContent as { error?: string } | undefined)?.error ===
          "permission_denied" &&
        callerId !== null &&
        (await hasPersonalConnector(ctx, callerId, serverName));
      if (!personal) return refused;
      return {
        ...refused,
        content: textContent(
          `"${serverName}" is installed in this workspace, and setting its tool permissions ` +
            `needs the workspace admin role. To set the policy of your personal ` +
            `"${serverName}" instead, pass scope: "identity".`,
        ),
      };
    }
  }

  const tools: Record<string, "allow" | "disallow"> = {};
  for (const [name, raw] of Object.entries(toolsInput)) {
    if (raw === "allow" || raw === "disallow") {
      tools[name] = raw;
    } else {
      return errResult(`Invalid policy for "${name}": must be "allow" or "disallow".`);
    }
  }
  await ctx.runtime.getPermissionStore().setConnector(owner, serverName, tools);
  return {
    content: textContent(`Updated ${Object.keys(tools).length} tool policies.`),
    structuredContent: { ok: true, scope: owner.scope, serverName },
    isError: false,
  };
}

/**
 * `set_record_sources` — narrow or revoke a connector's record-arguments grant
 * in this workspace (ADR-0058). The grant itself is the operator's, from the
 * catalog entry's `recordArguments`; this only says which connectors here may
 * be its sources. A list names them (empty revokes), `null` removes the
 * narrowing. Workspace admin only, like tool policy: it decides what reaches a
 * connector on every member's calls.
 */
async function handleSetRecordSources(
  ctx: ManageConnectorsContext,
  wsId: string | null,
  serverName: string,
  sourcesInput: unknown,
): Promise<ToolResult> {
  if (!wsId) return errResult("set_record_sources acts on a workspace connector.");
  if (!serverName) return errResult("serverName is required.");
  const sources =
    sourcesInput === null
      ? null
      : Array.isArray(sourcesInput) && sourcesInput.every((v) => typeof v === "string" && v !== "")
        ? [...new Set(sourcesInput as string[])]
        : undefined;
  if (sources === undefined) {
    return errResult("sources must be a list of connector server names, or null.");
  }
  const refused = await workspacePolicyAdmission(
    ctx,
    wsId,
    serverName,
    REQUIRES.set_record_sources,
    "set a connector's record sources",
  );
  if (refused) return refused;
  const store = ctx.runtime.getWorkspaceStore();
  const ws = await serializePerWorkspace(wsId, async () => {
    const current = await store.get(wsId);
    if (!current) return null;
    const connectors = current.connectors.map((ref) => {
      if (serverNameFromRef(ref) !== serverName) return ref;
      const { recordSources: _prior, ...rest } = ref;
      return sources === null ? rest : { ...rest, recordSources: sources };
    });
    await store.update(wsId, { connectors });
    return current;
  });
  if (!ws) return errResult(`Workspace "${wsId}" not found.`);
  const catalogGrants = await ctx.runtime.catalogGrantsRecordArguments(wsId, serverName);
  const installed = new Set(ws.connectors.map((ref) => serverNameFromRef(ref)));
  const unknownSources = (sources ?? []).filter((name) => !installed.has(name));
  return {
    content: textContent(
      recordSourcesSummary(serverName, sources, catalogGrants) +
        (unknownSources.length > 0
          ? ` Not installed in this workspace, so they serve nothing: ${unknownSources.join(", ")}.`
          : ""),
    ),
    structuredContent: {
      ok: true,
      serverName,
      recordSources: sources,
      granted: catalogGrants && sources?.length !== 0,
      ...(unknownSources.length > 0 ? { unknownSources } : {}),
    },
    isError: false,
  };
}

/** What a saved `recordSources` means for `serverName`, given whether its catalog entry grants it. */
function recordSourcesSummary(
  serverName: string,
  sources: string[] | null,
  catalogGrants: boolean,
): string {
  if (!catalogGrants) {
    return (
      `Saved. "${serverName}" receives no records from other connectors in any case: ` +
      "its catalog entry does not grant it record arguments."
    );
  }
  if (sources === null) {
    return `"${serverName}" may receive records from every connector in this workspace.`;
  }
  if (sources.length === 0) {
    return `"${serverName}" may not receive records from any connector in this workspace.`;
  }
  return `"${serverName}" may receive records only from: ${sources.join(", ")}.`;
}

// ── personal-connector grants ─────────────────────────────────────
//
// A personal connector is installed on the caller's identity (their
// `connectors.json`). A grant lets the caller USE it inside a workspace, and
// is written only where their role holds `workspace:own-connectors`; reaching
// the connector there fails closed at dispatch without an active grant. The
// grant is the caller's own (`grantedBy = callerId`) and is per-granter: it
// only widens the granter's OWN reach, never another member's, so granting
// asks that permission and never `workspace:manage`. Revoking asks nothing of
// the workspace: the grant is the caller's own to withdraw.
//
// Only the owner grants (ADR-0069): a grant is written from the person's answer
// in a first-party client, never on a model's say. `manage_connectors` is
// app-only (`ui.visibility: ["app"]`), so every door refuses an agent's call to
// it — the engine on the chat door, `assertAgentMayCall` on `/mcp`, and an ACP
// run's tool projection — and the grant handler is reached only from the web
// shell's REST tool call or a first-party app call.
//
// A caller's personal connectors are all remote MCP connections (install admits
// only `remote-oauth`), so the grant / list handlers trust that every entry is a
// connector and don't re-derive "is this a connector."

/**
 * `list_personal_catalog` — the connectors offered for PERSONAL
 * (identity-plane) connection: every catalog entry `handleInstallIdentity` will
 * accept, minus the ones the caller already installed on their identity. The read behind the profile "Add a
 * connector" picker.
 *
 * Both sides read the same predicate ({@link identityInstallableAuth}), so the
 * offered set is a subset of the acceptable set by construction — the picker can
 * never present a connector the install then refuses.
 */
async function handleListPersonalCatalog(
  ctx: ManageConnectorsContext,
  callerId: string | null,
): Promise<ToolResult> {
  if (!callerId) return errResult("Authentication required.");

  // Personal connectors are identity-owned and workspace-independent: read the
  // whole directory (no wsId → no workspace allow-list) and filter.
  const { entries } = await browse(ctx);

  // Drop connectors the caller already installed on their identity.
  const installed = await new IdentityConnectorStore({ workDir: ctx.runtime.getWorkDir() }).list(
    callerId,
  );
  const installedServerNames = new Set(
    installed.map((ref) => serverNameFromRef(ref)).filter((n): n is string => n !== null),
  );

  const catalog = entries.filter(
    (e) =>
      // Lockstep with handleInstallIdentity's gate — offered ⊆ acceptable.
      offeredForPersonalInstall(ctx, e) && !installedServerNames.has(slugifyServerName(e.id)),
  );

  return {
    content: textContent(`${catalog.length} connector(s) available for personal connection.`),
    structuredContent: { catalog },
    isError: false,
  };
}

/**
 * Whether an owner has persisted credentials for a connector: the provider's
 * record for a brokered one, the stored token record for DCR.
 */
async function hasPersistedConnection(
  ctx: ManageConnectorsContext,
  owner: ConnectorOwner,
  ref: ConnectorRef,
  serverName: string,
): Promise<boolean> {
  const workDir = ctx.runtime.getWorkDir();
  const brokered = brokeredRef(ref);
  if (!brokered) return hasMcpOAuthTokens(owner, serverName);
  const provider = ctx.runtime.getManagedConnectorRegistry().get(brokered.provider);
  return provider?.hasConnection?.({ owner, brokered, workDir }) ?? false;
}

/**
 * `list_personal_connectors` — the caller's personal connectors and, for each,
 * the workspaces it's granted to. The read behind the Profile → Connectors page.
 */
async function handleListPersonalConnectors(
  ctx: ManageConnectorsContext,
  callerId: string | null,
): Promise<ToolResult> {
  if (!callerId) return errResult("Authentication required.");
  const connectors = await listPersonalConnectorEntries(ctx, callerId);
  return {
    content: textContent(`${connectors.length} personal connector(s).`),
    structuredContent: { connectors },
    isError: false,
  };
}

/** One of the caller's personal plugins that is not granted in a workspace. */
export interface UngrantedPersonalPlugin {
  serverName: string;
  displayName: string;
  description: string | null;
  account: PluginAccount | null;
}

/**
 * The caller's own personal plugins not granted in `wsId` (ADR-0069): what a
 * model in the caller's conversation there may ask the caller to turn on. Read
 * from the caller's identity plane only, so another member's plugins are never
 * in it. `accountFor` names the one plugin whose signed-in account to read,
 * since that read can ask a live connection; the others carry none.
 */
export async function listUngrantedPersonalPlugins(
  ctx: ManageConnectorsContext,
  callerId: string,
  wsId: string,
  opts: { accountFor?: string } = {},
): Promise<UngrantedPersonalPlugin[]> {
  const [grants, refs, catalog] = await Promise.all([
    ctx.runtime.getPermissionStore().listConnectorGrants(callerId),
    new IdentityConnectorStore({ workDir: ctx.runtime.getWorkDir() }).list(callerId),
    ctx.runtime.getConnectorCatalog({ kind: "person", userId: callerId }).catalogEntries(),
  ]);
  const byServerName = new Map(catalog.map((e) => [slugifyServerName(e.id), e]));
  const owner = { type: "user", userId: callerId } as const;
  const offHere = refs.flatMap((ref) => {
    const serverName = serverNameFromRef(ref);
    if (serverName === null || (grants[serverName] ?? []).includes(wsId)) return [];
    return [{ ref, serverName }];
  });
  return Promise.all(
    offHere.map(async ({ ref, serverName }): Promise<UngrantedPersonalPlugin> => {
      const cat = byServerName.get(serverName);
      const identity =
        opts.accountFor === serverName
          ? await readConnectorIdentity(ctx, owner, ref, serverName, catalog)
          : null;
      return {
        serverName,
        displayName: cat?.name ?? serverName,
        description: cat?.description ?? null,
        account: accountOf(identity ?? undefined),
      };
    }),
  );
}

/** One entry of `list_personal_connectors`. */
interface PersonalConnectorEntry {
  serverName: string;
  displayName: string;
  description: string | null;
  iconUrl?: string;
  auth: string;
  connectorId?: string;
  state: "running" | "not_authenticated";
  identity?: ConnectedAccountIdentity;
  grantedWorkspaces: string[];
  /** The views its server places; only with `withPlacements` (`list_plugins`). */
  placements?: PlacementDeclaration[];
}

/**
 * The caller's personal connectors, as `list_personal_connectors` reports them.
 * `withPlacements` adds each one's placements, by the rule boot applies to a
 * workspace connector (`withCatalogUi`): the catalog entry it is bound to
 * decides, a mismatched one places nothing, and an uncatalogued one keeps what
 * its install stored.
 */
async function listPersonalConnectorEntries(
  ctx: ManageConnectorsContext,
  callerId: string,
  opts: { withPlacements?: boolean } = {},
): Promise<PersonalConnectorEntry[]> {
  const store = ctx.runtime.getPermissionStore();

  // The caller's whole grant map, read once (not per connector).
  const grantsByConnector = await store.listConnectorGrants(callerId);

  // Source of truth is the identity plane — `users/<id>/connectors.json` via
  // `IdentityConnectorStore`.
  const refs = await new IdentityConnectorStore({ workDir: ctx.runtime.getWorkDir() }).list(
    callerId,
  );

  // Enrich display metadata from the operator-trusted catalog (keyed by the same
  // slug the ref stamps) — the URL ref carries no human name/description. Falls
  // back to the slug when the catalog no longer lists the connector.
  const catalog = await ctx.runtime
    .getConnectorCatalog({ kind: "person", userId: callerId })
    .catalogEntries();
  const byServerName = new Map(catalog.map((e) => [slugifyServerName(e.id), e]));

  const owner = { type: "user", userId: callerId } as const;
  const lifecycle = ctx.runtime.getLifecycle();
  // Resolve names first, in their own pass: a stored row this build cannot
  // name is dropped here rather than rendered under a name no Connect route
  // resolves. Keeping it out of the projection below leaves that closure
  // exactly as it was.
  const named = refs.flatMap((ref) => {
    const serverName = serverNameFromRef(ref);
    if (serverName !== null) return [{ ref, serverName }];
    log.warn(
      `[connectors] personal connector row names no server (url: ${JSON.stringify(ref.url)}) — omitted from the listing.`,
    );
    return [];
  });
  return Promise.all(
    named.map(async ({ ref, serverName }): Promise<PersonalConnectorEntry> => {
      const cat = byServerName.get(serverName);
      // Auth kind + (for a brokered connector) the catalog connector id are read
      // from the stored ref, not the catalog — they're what the Connect route keys
      // on and must survive a catalog entry being renamed or removed. The brokered
      // marker is stamped at install by `buildRemoteConnectorRef`; its absence means
      // DCR.
      const brokered = brokeredRef(ref);
      // Connected = authenticated, derived from PERSISTED credentials (the stored
      // token record for DCR, whatever the provider records for a brokered one) — which survive
      // a pod restart — OR the source already warm in this pod. Presence, NOT
      // validity: token expiry/revocation detection is the deferred reauth slice.
      // Persistence matters because `isIdentityConnectorRunning` is same-pod-only:
      // on a fresh pod an authed connector would otherwise report
      // `not_authenticated` and offer a Connect that then fails (it's already
      // authed). The agent lazy-starts the source from these same credentials, so
      // an authed-but-cold connector is genuinely usable.
      const authed = await hasPersistedConnection(ctx, owner, ref, serverName);
      // Credential teardown deletes the identity record with the tokens, so an
      // unconnected connector reads none (and a missing key writes no audit line).
      const identity = await readConnectorIdentity(ctx, owner, ref, serverName, catalog);
      return {
        serverName,
        displayName: cat?.name ?? serverName,
        description: cat?.description ?? null,
        // Brand icon from the operator-trusted catalog (same source the "Add a
        // connector" picker renders), so an installed connector shows its icon too.
        ...(cat?.iconUrl ? { iconUrl: cat.iconUrl } : {}),
        // The Connect route differs by auth: DCR keys on serverName
        // (`/v1/mcp-auth/initiate-identity`); a brokered connector keys on the
        // catalog connector id and goes through its provider's own initiate route.
        // The profile UI branches on this.
        auth: brokered ? brokered.provider : "dcr",
        ...(brokered ? { connectorId: brokered.connectorId } : {}),
        // `authed` carries the common case; the warmth check is a deliberate
        // backstop, not redundancy — `warm` doesn't strictly imply `authed` (creds
        // can be deleted after the source warms), and it also catches a future
        // personal-connector auth type whose creds this `authed` derivation doesn't
        // yet know to look for. A live source is genuinely serving ⇒ `running`.
        state:
          authed || lifecycle.isIdentityConnectorRunning(callerId, serverName)
            ? ("running" as const)
            : ("not_authenticated" as const),
        ...(identity ? { identity } : {}),
        grantedWorkspaces: grantsByConnector[serverName] ?? [],
        ...(opts.withPlacements && { placements: personalPlacements(ref, catalog) }),
      };
    }),
  );
}

/** A personal connector's placements: its bound catalog entry's, else its own stored ones. */
function personalPlacements(
  ref: ConnectorRef,
  catalog: readonly ConnectorCatalogEntry[],
): PlacementDeclaration[] {
  const binding = bindCatalogEntry(ref, catalog);
  if (binding.kind === "mismatch") return [];
  const ui = binding.kind === "bound" ? binding.entry.ui : ref.ui;
  return sanitizePlacements(ui?.placements);
}

/**
 * `grant_connector` — grant the caller's personal connector `serverName` for use
 * inside the workspace `targetWsId`. Validates the connector is one the caller
 * installed on their identity, and the target is a workspace where the caller's
 * role holds `workspace:own-connectors`. The grant is required in every
 * workspace the connector is used in, one the caller alone belongs to included.
 * Reached only from a first-party client, never an agent (see the section note
 * above).
 */
async function handleGrantConnector(
  ctx: ManageConnectorsContext,
  callerId: string | null,
  serverName: string,
  targetWsId: string | null,
  address: string | undefined,
): Promise<ToolResult> {
  if (!callerId) return errResult("Authentication required.");
  if (!serverName && !address) return errResult("serverName or address is required.");
  if (!targetWsId) return errResult("wsId (the workspace to grant access to) is required.");
  if (address) return grantPluginByAddress(ctx, callerId, address, targetWsId);

  // The connector must be one the caller installed on their identity.
  const installed = await new IdentityConnectorStore({ workDir: ctx.runtime.getWorkDir() }).get(
    callerId,
    serverName,
  );
  if (!installed) {
    return errResult(
      `"${serverName}" is not one of your personal connectors — connect it in your profile first.`,
    );
  }
  const target = await personalGrantTarget(ctx, callerId, targetWsId, REQUIRES.grant_connector);
  if ("isError" in target) return target;

  const outcome = await setPersonalGrant(ctx.runtime, callerId, { serverName }, targetWsId, true);
  if (outcome === "refused") {
    return errResult(
      `"${serverName}" was not turned on: it was removed, or you left ${target.name}, just now.`,
    );
  }
  return {
    content: textContent(`Granted "${serverName}" to ${target.name}.`),
    structuredContent: { ok: true, serverName, wsId: targetWsId },
    isError: false,
  };
}

/**
 * `grant_connector` with an `address`: turn the caller's own plugin that has no
 * connection on in `targetWsId`, by the same checks. One with a connection is
 * refused, since its connections' grants say where it is on.
 */
async function grantPluginByAddress(
  ctx: ManageConnectorsContext,
  callerId: string,
  address: string,
  targetWsId: string,
): Promise<ToolResult> {
  const store = new IdentityConnectorStore({ workDir: ctx.runtime.getWorkDir() });
  const { connectors, plugins } = store.readNow(callerId);
  const record = plugins.find((p) => p.address === address);
  if (!record) return errResult(`"${address}" is not one of your plugins.`);
  const installed = connectors.map(serverNameFromRef);
  const connection = record.connectors.map(connectionOf).find((name) => installed.includes(name));
  if (connection) {
    return errResult(
      `"${address}" is turned on by its connections: grant each by serverName ("${connection}").`,
    );
  }
  const target = await personalGrantTarget(ctx, callerId, targetWsId, REQUIRES.grant_connector);
  if ("isError" in target) return target;
  const outcome = await setPersonalGrant(ctx.runtime, callerId, { address }, targetWsId, true);
  if (outcome === "refused") {
    return errResult(
      `"${address}" was not turned on: it was removed, or you left ${target.name}, just now.`,
    );
  }
  return {
    content: textContent(`Turned "${address}" on in ${target.name}.`),
    structuredContent: { ok: true, address, wsId: targetWsId },
    isError: false,
  };
}

/**
 * The workspace a caller may grant their personal connector into, or the
 * refusal naming it: one they have a seat in, where their role holds
 * `permission`.
 */
async function personalGrantTarget(
  ctx: ManageConnectorsContext,
  callerId: string,
  wsId: string,
  permission: WorkspacePermission,
): Promise<{ id: string; name: string } | ToolResult> {
  const memberships = await ctx.runtime.getWorkspaceStore().getWorkspacesForUser(callerId);
  const target = memberships.find((w) => w.id === wsId);
  if (!target) return errResult(`You are not a member of workspace "${wsId}".`);
  if (!can({ id: callerId }, target, permission).allowed) {
    return {
      content: textContent(
        `Your role in workspace "${wsId}" does not let you use your own connectors there.`,
      ),
      structuredContent: { error: "permission_denied" },
      isError: true,
    };
  }
  return { id: target.id, name: target.name };
}

/**
 * `revoke_connector` — revoke the caller's grant of `serverName`, or of the
 * plugin at `address`, to `targetWsId`.
 * Idempotent and lenient: revoking a grant that doesn't exist is a safe no-op.
 *
 * Revoking a connection also ends its plugins' grants by address. A plugin with
 * a connection has one only while an update drops its last
 * (`carryGrantsToAddress`), so turning it off meanwhile leaves it off after. The
 * plugins are read before the connection is revoked, since the update can write
 * a record that no longer names it while that waits.
 */
async function handleRevokeConnector(
  ctx: ManageConnectorsContext,
  callerId: string | null,
  serverName: string,
  targetWsId: string | null,
  address: string | undefined,
): Promise<ToolResult> {
  if (!callerId) return errResult("Authentication required.");
  if (!serverName && !address) return errResult("serverName or address is required.");
  if (!targetWsId) return errResult("wsId (the workspace to revoke access from) is required.");

  const subject = address ? { address } : { serverName };
  const { plugins } = new IdentityConnectorStore({ workDir: ctx.runtime.getWorkDir() }).readNow(
    callerId,
  );
  const naming = address
    ? []
    : plugins.filter((p) => p.connectors.some((c) => connectionOf(c) === serverName));
  await setPersonalGrant(ctx.runtime, callerId, subject, targetWsId, false);
  for (const plugin of naming) {
    await setPersonalGrant(ctx.runtime, callerId, { address: plugin.address }, targetWsId, false);
  }
  return {
    content: textContent(`Revoked "${address || serverName}" from workspace.`),
    structuredContent: { ok: true, ...subject, wsId: targetWsId },
    isError: false,
  };
}

/**
 * `disconnect` with `scope: "identity"` — sign a PERSONAL connector out and keep
 * it. Ends the live connection and deletes the identity credentials
 * (`lifecycle.signOutIdentityConnector`); the install record, every workspace
 * grant, and the per-tool policies stay. It reads `not_authenticated` wherever
 * it is on, and Connect signs it back in (another account, or the same one after
 * a broken sign-in) with nothing else to redo. Not-installed is an error.
 */
async function handleSignOutIdentity(
  ctx: ManageConnectorsContext,
  identity: UserIdentity | null,
  serverName: string,
): Promise<ToolResult> {
  if (!identity) return errResult("Authentication required.");
  if (!serverName) return errResult("serverName is required.");
  const callerId = identity.id;
  const workDir = ctx.runtime.getWorkDir();

  if (!(await new IdentityConnectorStore({ workDir }).get(callerId, serverName))) {
    return errResult(`"${serverName}" is not one of your personal connectors.`);
  }
  try {
    await ctx.runtime.getLifecycle().signOutIdentityConnector(callerId, serverName, { workDir });
  } catch (err) {
    log.warn(
      `[disconnect] identity sign-out failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return errResult(
      `Could not sign out of "${serverName}": its sign-in could not be deleted. Try again.`,
    );
  }
  return {
    content: textContent(
      `Signed out of "${serverName}". It stays installed and on where it was on; connect it to sign in again.`,
    ),
    structuredContent: { ok: true, scope: "identity", serverName },
    isError: false,
  };
}

/**
 * `uninstall` with `scope: "identity"` — fully remove a PERSONAL connector from
 * the caller's identity. Revokes every workspace grant first (no grant should
 * outlive the connector), then tears down the source, deletes the identity
 * credentials, and drops the install record
 * (`lifecycle.uninstallIdentityConnector`). The inverse of install + Connect +
 * grant; the connector leaves "Your connectors" and is offered again under "Add a
 * connector". Not-installed is an error (nothing to remove).
 */
async function handleUninstallIdentity(
  ctx: ManageConnectorsContext,
  identity: UserIdentity | null,
  serverName: string,
): Promise<ToolResult> {
  if (!identity) return errResult("Authentication required.");
  if (!serverName) return errResult("serverName is required.");
  const callerId = identity.id;

  const store = new IdentityConnectorStore({ workDir: ctx.runtime.getWorkDir() });
  if (!(await store.get(callerId, serverName))) {
    return errResult(`"${serverName}" is not one of your personal connectors.`);
  }

  // Revoke every workspace grant FIRST — fail-closed, so a dangling grant never
  // references a removed connector. Read the connector's grants and revoke each
  // (idempotent).
  const permissions = ctx.runtime.getPermissionStore();
  const revoked = new Set<string>();
  const revokeGrants = async () => {
    for (const wsId of await permissions.getConnectorGrants(callerId, serverName)) {
      await setPersonalGrant(ctx.runtime, callerId, { serverName }, wsId, false);
      revoked.add(wsId);
    }
  };
  await revokeGrants();

  // Full teardown: stop + drop the source, delete identity credentials, remove the
  // install record.
  await ctx.runtime
    .getLifecycle()
    .uninstallIdentityConnector(callerId, serverName, { workDir: ctx.runtime.getWorkDir() });

  // Drop the connector's per-tool allow/deny policies too — personal-connector
  // policies live under the user-scope record (`resolvePermissionOwner` →
  // `{scope:"user"}`). They have no meaning once the connector is gone, and
  // leaving them lets a stale "always allow" silently rebind on a reinstall (same
  // deterministic serverName). Mirrors the workspace uninstall's `deleteConnector`.
  //
  // Then revoke again, for a grant made during the teardown. The order matters:
  // this write waits for every grant that found the connector installed, and a
  // grant written after it finds the connector gone and is refused
  // (`setPersonalGrant`).
  await permissions.deleteConnector({ scope: "user", userId: callerId }, serverName);
  await revokeGrants();

  return {
    content: textContent(
      revoked.size > 0
        ? `Removed "${serverName}" and turned it off in ${revoked.size} workspace(s).`
        : `Removed "${serverName}".`,
    ),
    structuredContent: {
      ok: true,
      scope: "identity",
      serverName,
      revokedWorkspaces: revoked.size,
    },
    isError: false,
  };
}

/**
 * The catalog entry whose OAuth client `set_oauth_client` sets: the
 * workspace's connector list's record for `catalogId`, else, for a Browse row
 * not installed yet, the record its item's artifact carries (`address`, read
 * as `get_setup` reads it). The row must name the same server.
 */
async function oauthClientEntry(
  ctx: ManageConnectorsContext,
  wsId: string,
  catalogId: string,
  address: string,
): Promise<ConnectorCatalogEntry | ToolResult | null> {
  const listed = await ctx.runtime
    .getConnectorCatalog({ kind: "workspace", wsId })
    .catalogById(catalogId);
  if (listed || !address) return listed;
  const detail = await setupRecord(ctx, address);
  if ("isError" in detail) return detail;
  if (detail.name !== catalogId) {
    return errResult(`${address} names ${detail.name}, not "${catalogId}".`);
  }
  return serverDetailToCatalogEntry(detail);
}

/**
 * The server record a Browse row's setup is read from: a bare connector's
 * inline record, else the one server record in the item's verified artifact
 * (`ai.nimblebrain/servers/<key>.json`), fetched only now and cached by
 * digest, the cache install reads too.
 */
async function setupRecord(
  ctx: ManageConnectorsContext,
  address: string,
): Promise<ServerDetail | ToolResult> {
  const entry = await findListedEntry(ctx.runtime, address);
  if (!entry) {
    return codedErr(
      "NOT_IN_CATALOG",
      `"${address}" is not listed by any of this instance's catalogs.`,
    );
  }
  try {
    const { bytes } = await obtainArtifact(entry, {
      cacheDir: join(ctx.runtime.getWorkDir(), "cache", "plugins"),
    });
    const servers = readArtifact(entry, bytes).servers;
    if (servers.length !== 1) {
      return codedErr("INVALID", `${address} connects ${servers.length} servers, not one.`);
    }
    return (servers[0] as { detail: ServerDetail }).detail;
  } catch (e) {
    if (e instanceof ArtifactError) return codedErr(e.code, e.message);
    throw e;
  }
}

/**
 * `get_setup`: a Browse row with its full install action, for the set-up and
 * install flow. A row marked `setupFromArtifact` takes it from its plugin's
 * verified artifact, read only now (one fetch, cached by digest); any other
 * row is returned as Browse shows it. Its status and OAuth client state are
 * Browse's.
 */
async function handleGetSetup(
  ctx: ManageConnectorsContext,
  wsId: string | null,
  address: string,
): Promise<ToolResult> {
  if (!address) return errResult("address is required for get_setup.");
  const directory = await handleListDirectory(ctx, wsId);
  const rows = (directory.structuredContent as { entries?: CatalogListing[] } | undefined)?.entries;
  const row = rows?.find((e) => e.address === address);
  if (!row) {
    return codedErr("NOT_IN_CATALOG", `"${address}" is not a row this instance's Browse lists.`);
  }
  if (!row.setupFromArtifact) {
    return {
      content: textContent(`Setup for ${address}.`),
      structuredContent: { entry: row },
      isError: false,
    };
  }
  const detail = await setupRecord(ctx, address);
  if ("isError" in detail) return detail;
  const listing = projectServerDetailToCatalogListing(detail);
  if (listing?.id !== row.id) {
    return codedErr("INVALID", `${address}'s artifact does not hold the server its listing names.`);
  }
  const { setupFromArtifact: _deferred, ...shown } = row;
  const entry: CatalogListing = { ...shown, install: listing.install };
  return {
    content: textContent(`Setup for ${address}.`),
    structuredContent: { entry },
    isError: false,
  };
}

/**
 * Configure (or rotate) the OAuth client credentials a workspace will use
 * to authenticate against a static-auth catalog connector. Two stores
 * write together so the next install of this connector finds both
 * pieces:
 *
 *   - workspace.json#oauthClients[catalogId] gets the public
 *     `client_id` plus an audit trail (who configured it, when).
 *   - The credential store gets the `client_secret` under the catalog
 *     entry's declared `clientSecretKey`.
 *
 * Upsert semantics — calling this on an already-configured catalog
 * entry rotates both credentials. The clientId can change (e.g.,
 * admin rebuilt the OAuth client); the secret always rotates whenever
 * the modal is submitted (the modal pre-fills the clientId for ease,
 * but never the secret — security posture: don't echo secrets).
 *
 * Gated to workspace-admin and above. Workspace admins are the right
 * principal because OAuth client config is workspace-level (each
 * workspace creates its own OAuth client at the vendor's portal).
 */
async function handleSetOAuthClient(
  ctx: ManageConnectorsContext,
  wsId: string | null,
  identity: UserIdentity | null,
  input: { catalogId: string; address: string; clientId: string; clientSecret: string },
): Promise<ToolResult> {
  const { catalogId, address, clientId, clientSecret } = input;
  if (!wsId) return errResult("Workspace context required.");
  if (!catalogId) return errResult("catalogId is required.");
  if (!clientId.trim()) return errResult("clientId is required.");
  if (!clientSecret.trim()) return errResult("clientSecret is required.");

  if (!identity) return errResult("Authentication required.");

  const ws = await ctx.runtime.getWorkspaceStore().get(wsId);
  if (!ws) return errResult(`Workspace "${wsId}" not found.`);
  if (!holds(ws, identity, REQUIRES.set_oauth_client)) {
    return {
      content: textContent("Workspace admin role required to configure OAuth clients."),
      structuredContent: { error: "permission_denied" },
      isError: true,
    };
  }

  const entry = await oauthClientEntry(ctx, wsId, catalogId, address);
  if (entry && "isError" in entry) return entry;
  if (!entry) return errResult(`Catalog entry "${catalogId}" not found.`);
  if (entry.auth !== "static") {
    return errResult(`"${entry.name}" is a DCR connector — OAuth client setup not required.`);
  }
  if (isInstanceOAuthClientDeclared(catalogId)) {
    return errResult(instanceClientOwnsSetupMessage(entry.name));
  }
  const clientSecretKey = entry.oauthClientSetup?.clientSecretKey;
  if (!clientSecretKey) {
    return errResult(
      `Catalog entry "${catalogId}" is malformed: missing oauthClientSetup.clientSecretKey.`,
    );
  }

  // Inside the workspace's chain, in this order: each connection the new
  // client replaces is signed out (its OAuth records deleted), then the secret
  // is stored, then workspace.json. A sign-out that fails stops the save with
  // nothing changed, and an interruption after it leaves the old client with no
  // sign-in, never the new client beside the old client's credentials. A failed
  // workspace.json write rolls back a secret this call created
  // (`persistWorkspaceOAuthClient`), never one it replaced.
  const credStore = ctx.runtime.getCredentialStore();
  const lifecycle = ctx.runtime.getLifecycle();
  const apps = await serializePerWorkspace(wsId, async () => {
    const current = (await ctx.runtime.getWorkspaceStore().get(wsId)) ?? ws;
    const apps: NonNullable<Workspace["oauthClients"]> = { ...(current.oauthClients ?? {}) };
    apps[catalogId] = {
      clientId: clientId.trim(),
      configuredAt: new Date().toISOString(),
      configuredBy: identity.id,
    };
    const rotated = rotateInstalledOAuthClients(current.connectors, entry.url, clientId.trim());
    // The install copied the client id onto its ref, and every connection reads
    // its client from there. A new client invalidates whatever the old one
    // signed in, so each rotated connection drops its OAuth records and asks
    // for sign-in; the live instance reads the new ref from here on.
    const signedOut: ConnectorRef[] = [];
    try {
      for (const ref of rotated.refs) {
        await lifecycle.replaceConnectionRef(ref.serverName, wsId, ref);
        signedOut.push(ref);
      }
      const hadPriorSecret =
        (await credStore.get({ kind: "workspace", wsId }, clientSecretKey, {
          caller: "connector-tools:set_oauth_client",
          purpose: "decide whether a failed workspace.json write may roll the secret back",
        })) !== null;
      await credStore.put({ kind: "workspace", wsId }, clientSecretKey, clientSecret.trim());
      await persistWorkspaceOAuthClient(
        ctx,
        wsId,
        {
          oauthClients: apps,
          ...(rotated.refs.length > 0 ? { connectors: rotated.connectors } : {}),
        },
        credStore,
        clientSecretKey,
        hadPriorSecret,
      );
    } catch (err) {
      // What is stored is still the old client: point the live instances back
      // at it. Their sign-in is already gone, which is the state stored too.
      for (const ref of signedOut) {
        const stored = current.connectors.find((r) => r.serverName === ref.serverName);
        if (stored) lifecycle.restoreConnectionRef(ref.serverName, wsId, stored);
      }
      throw err;
    }
    return apps;
  });

  return {
    content: textContent(`Configured OAuth client for "${entry.name}".`),
    structuredContent: { ok: true, catalogId, clientId: apps[catalogId]?.clientId },
    isError: false,
  };
}

/**
 * The installed connectors of a static-auth catalog entry whose pre-registered
 * client is not `clientId`, rewritten to it.
 *
 * Install copies the OAuth client's client id onto the connector's ref, because
 * the ref is what boot and `startAuth` build the connection from, and neither
 * reaches the workspace record. Setup is the only writer of the OAuth client, so
 * it rewrites the copies in the same write: the copy and its source never
 * disagree. The secret needs no rewrite; the ref holds a reference to it.
 */
export function rotateInstalledOAuthClients(
  connectors: readonly ConnectorRef[],
  url: string,
  clientId: string,
): { connectors: ConnectorRef[]; refs: ConnectorRef[] } {
  const refs: ConnectorRef[] = [];
  const next = connectors.map((ref) => {
    // An instance-client ref names the operator's client, which this setup does not own.
    if (
      ref.url !== url ||
      !ref.oauthClient ||
      isInstanceOAuthClientRef(ref.oauthClient) ||
      ref.oauthClient.clientId === clientId
    ) {
      return ref;
    }
    const rotated: ConnectorRef = { ...ref, oauthClient: { ...ref.oauthClient, clientId } };
    refs.push(rotated);
    return rotated;
  });
  return { connectors: next, refs };
}

/**
 * Write the OAuth client record to workspace.json. On failure, roll back
 * the just-written client_secret so the two stores stay in lockstep — but only
 * when there was no prior secret for this key (clobbering a working credential
 * on a workspace.json hiccup is worse than leaving a stale-but-valid one).
 * Best-effort rollback: if it fails, the original write error still wins.
 */
async function persistWorkspaceOAuthClient(
  ctx: ManageConnectorsContext,
  wsId: string,
  patch: Pick<Workspace, "oauthClients"> & Partial<Pick<Workspace, "connectors">>,
  credStore: CredentialStore,
  clientSecretKey: string,
  hadPriorSecret: boolean,
): Promise<void> {
  try {
    await ctx.runtime.getWorkspaceStore().update(wsId, patch);
  } catch (err) {
    if (!hadPriorSecret) {
      try {
        await credStore.delete({ kind: "workspace", wsId }, clientSecretKey);
      } catch {
        // best-effort
      }
    }
    throw err;
  }
}

/**
 * Drop a workspace's OAuth client config. Both halves removed in
 * lockstep — workspace.json entry deleted and the credential store's
 * client_secret cleared.
 *
 * Refuses to run while the connector is currently installed. The right
 * mental model: OAuth client setup is a *prerequisite* for install, not a
 * peer of it. Removing setup while the connector is live would orphan the
 * ConnectorRef's credential pointer — the next OAuth round-trip would 404
 * mid-flow. Caller uninstalls first, then removes setup.
 */
async function handleRemoveOAuthClient(
  ctx: ManageConnectorsContext,
  wsId: string | null,
  identity: UserIdentity | null,
  catalogId: string,
): Promise<ToolResult> {
  if (!wsId) return errResult("Workspace context required.");
  if (!catalogId) return errResult("catalogId is required.");
  if (!identity) return errResult("Authentication required.");

  const ws = await ctx.runtime.getWorkspaceStore().get(wsId);
  if (!ws) return errResult(`Workspace "${wsId}" not found.`);
  if (!holds(ws, identity, REQUIRES.remove_oauth_client)) {
    return {
      content: textContent("Workspace admin role required to remove OAuth client config."),
      structuredContent: { error: "permission_denied" },
      isError: true,
    };
  }

  const entry = await ctx.runtime
    .getConnectorCatalog({ kind: "workspace", wsId })
    .catalogById(catalogId);
  if (!entry) return errResult(`Catalog entry "${catalogId}" not found.`);

  // Guard: refuse if the connector is currently installed. Removing
  // OAuth client config out from under a live connector leaves a dangling
  // credential reference; force the admin through the explicit
  // uninstall path first.
  const installed = ws.connectors.some((b) => b.url === entry.url);
  if (installed) {
    return errResult(
      `"${entry.name}" is installed — remove it first, then remove the OAuth client config.`,
    );
  }

  if (!ws.oauthClients?.[catalogId]) {
    return errResult(`No OAuth client setup configured for "${entry.name}".`);
  }
  await removeWorkspaceOAuthClient(ctx, wsId, catalogId, entry.oauthClientSetup?.clientSecretKey);

  return {
    content: textContent(`Removed OAuth client config for "${entry.name}".`),
    structuredContent: { ok: true, catalogId },
    isError: false,
  };
}

/**
 * Remove both halves of a workspace's OAuth client: the
 * `oauthClients` record, then the client secret. The record goes first, so
 * a failed secret delete leaves an unreferenced secret rather than a record
 * that reads as configured. The workspace is read fresh because an uninstall
 * calls this after its own writes to the record.
 *
 * Throws when the record write fails; returns the secret delete's error when it
 * fails.
 */
async function removeWorkspaceOAuthClient(
  ctx: ManageConnectorsContext,
  wsId: string,
  catalogId: string,
  clientSecretKey: string | undefined,
): Promise<{ deleteError?: string }> {
  const store = ctx.runtime.getWorkspaceStore();
  const ws = await store.get(wsId);
  if (ws?.oauthClients?.[catalogId]) {
    const apps = { ...ws.oauthClients };
    delete apps[catalogId];
    await store.update(wsId, { oauthClients: apps });
  }
  if (!clientSecretKey) return {};
  return ctx.runtime
    .getCredentialStore()
    .delete({ kind: "workspace", wsId }, clientSecretKey)
    .then(
      () => ({}),
      (err: unknown) => ({ deleteError: err instanceof Error ? err.message : String(err) }),
    );
}

// ── Workspace secrets ───────────────────────────────────────────────
//
// The operator surface on the credential store's WORKSPACE scope: seed a key,
// remove one, list what is set. Instance scope is deliberately absent — those
// are the deployment's own keys (LLM providers, brokers, the IdP) and belong to
// whoever can edit `nimblebrain.json` or reach the CLI, not to a workspace admin
// with a chat session.
//
// No action returns a value, ever. `list_secret_keys` answers "is it set, and
// when was it last written" because that is the whole of what an operator needs
// to know a reference will resolve; returning the secret would put every
// workspace's keys one tool call from a conversation transcript.

/** Resolve and admin-gate the workspace a secret action targets. */
async function requireSecretAdmin(
  ctx: ManageConnectorsContext,
  wsId: string | null,
  identity: UserIdentity | null,
  permission: WorkspacePermission,
  verb: string,
): Promise<{ wsId: string } | ToolResult> {
  if (!wsId) return errResult("Workspace context required.");
  if (!identity) return errResult("Authentication required.");
  const ws = await ctx.runtime.getWorkspaceStore().get(wsId);
  if (!ws) return errResult(`Workspace "${wsId}" not found.`);
  if (!holds(ws, identity, permission)) {
    return {
      content: textContent(`Workspace admin role required to ${verb} workspace secrets.`),
      structuredContent: { error: "permission_denied" },
      isError: true,
    };
  }
  return { wsId };
}

/**
 * `set_secret` — write a workspace secret, creating or replacing it.
 *
 * Replacing is the rotation path: a `put` on the same key is picked up by the
 * next request that carries a reference to it — a live connection included —
 * with no config edit, no reconnect and no restart. So there is no separate
 * `rotate_secret` action; there is nothing for it to do that this does not.
 */
async function handleSetSecret(
  ctx: ManageConnectorsContext,
  wsId: string | null,
  identity: UserIdentity | null,
  key: string,
  value: string,
): Promise<ToolResult> {
  const gate = await requireSecretAdmin(ctx, wsId, identity, REQUIRES.set_secret, "set");
  if ("content" in gate) return gate;
  if (!key) return errResult("key is required.");
  if (value.trim() === "") {
    return errResult(
      "value is required. To remove a secret use delete_secret — storing a blank " +
        "value would make a reference resolve to an empty header instead of failing.",
    );
  }
  try {
    await ctx.runtime.getCredentialStore().put({ kind: "workspace", wsId: gate.wsId }, key, value);
  } catch (err) {
    return errResult(err instanceof Error ? err.message : String(err));
  }
  return {
    content: textContent(`Stored secret "${key}".`),
    structuredContent: { ok: true, key },
    isError: false,
  };
}

/** `delete_secret` — remove a workspace secret. Idempotent; absent is not an error. */
async function handleDeleteSecret(
  ctx: ManageConnectorsContext,
  wsId: string | null,
  identity: UserIdentity | null,
  key: string,
): Promise<ToolResult> {
  const gate = await requireSecretAdmin(ctx, wsId, identity, REQUIRES.delete_secret, "delete");
  if ("content" in gate) return gate;
  if (!key) return errResult("key is required.");
  try {
    await ctx.runtime.getCredentialStore().delete({ kind: "workspace", wsId: gate.wsId }, key);
  } catch (err) {
    return errResult(err instanceof Error ? err.message : String(err));
  }
  return {
    content: textContent(`Removed secret "${key}".`),
    structuredContent: { ok: true, key },
    isError: false,
  };
}

/** `list_secret_keys` — which keys this workspace has set, and when each was written. */
async function handleListSecretKeys(
  ctx: ManageConnectorsContext,
  wsId: string | null,
  identity: UserIdentity | null,
): Promise<ToolResult> {
  const gate = await requireSecretAdmin(ctx, wsId, identity, REQUIRES.list_secret_keys, "list");
  if ("content" in gate) return gate;
  const keys = await ctx.runtime.getCredentialStore().list({ kind: "workspace", wsId: gate.wsId });
  return {
    content: textContent(`${keys.length} secret${keys.length === 1 ? "" : "s"} set.`),
    structuredContent: { keys },
    isError: false,
  };
}

/**
 * Whether `identity` holds `permission` in `ws`: the gate for a connector
 * mutation, asked for the permission that mutation needs (ADR-0092).
 *
 * Delegates to `can`, so there is no org-admin bypass: an org admin who is
 * not seated with a role that holds the permission is refused. It fails
 * closed on a malformed workspace record (non-array `members`).
 */
function holds(ws: Workspace, identity: UserIdentity, permission: WorkspacePermission): boolean {
  return can(identity, ws, permission).allowed;
}

function errResult(msg: string): ToolResult {
  return { content: textContent(msg), isError: true };
}

/** An error with a stable code a client can branch on, beside the message. */
function codedErr(code: string, msg: string): ToolResult {
  return {
    content: textContent(msg),
    structuredContent: { ok: false, error: code },
    isError: true,
  };
}
