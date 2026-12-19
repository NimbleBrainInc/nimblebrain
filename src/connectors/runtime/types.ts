import type { HookDeclaration } from "../../hooks/types.ts";
import type { NotificationsDeclaration } from "../../notifications/types.ts";
import type { CredentialRef, CredentialValue } from "../../tools/credential-ref.ts";
import type { Connection, ConnectionState } from "./connection.ts";

/**
 * Declaration of a UI placement in the shell layout.
 *
 * Sidebar slot convention:
 *   "sidebar" (priority < 10)  → ungrouped core nav (Conversations, Files, Tasks)
 *   "sidebar" (priority >= 10) → grouped under "general"
 *   "sidebar.<group>"          → named group with label (e.g., "sidebar.apps" → "Apps")
 *   "sidebar.bottom"           → pinned to bottom zone
 *   "main"                     → app route (page content, not a nav item)
 *   "settings"                 → the component rendered on the connector's settings page.
 *                                Claims no navigation. The host renders the first by
 *                                priority; `route` and `label` are ignored.
 */
export interface PlacementDeclaration {
  /** Which slot this UI fills (e.g., "sidebar", "sidebar.apps", "sidebar.bottom", "main", "settings"). */
  slot: string;
  /** ui:// resource URI served by this MCP server. */
  resourceUri: string;
  /** Display priority within the slot (lower = higher). Default: 100. For sidebar: 0-9 = ungrouped core nav, 10+ = grouped. */
  priority?: number;
  /** Human-readable label (for sidebar items, tabs, etc.). */
  label?: string;
  /** Lucide icon name, shown on a `sidebar.bottom` entry. A connector's other sidebar entries show its catalog `icons`. */
  icon?: string;
  /** Route path. Registers as /app/<path> (or "/" for Home). Works in sidebar and main slots. */
  route?: string;
}

/**
 * A delivery a server offers: one call of one of its own tools that a scheduled
 * task can make after each completed run to send its result somewhere (CONTRACT.md
 * §5.9 of the tasks contract). It grants nothing: the host shows it to a person as
 * a switch on a task's page, and only their switch writes it into the task's
 * `deliver` and `allowedTools`.
 *
 * `tool` is a bare name on THIS server. The host qualifies it with the server's
 * own name, so an offer can never name another server's tool.
 */
export interface DeliveryOfferDeclaration {
  /** Unique among this server's offers; lowercase letters, digits, `-` and `_`. */
  id: string;
  /** What it does, in a person's words: "Email me the result". */
  label: string;
  /** The bare name of the tool on this server that delivers. */
  tool: string;
  /**
   * The tool's arguments. Its strings may use `{{task}}`, `{{headline}}`,
   * `{{output}}` and `{{link}}`, which are filled in per run, and no other
   * `{{name}}`.
   */
  input?: Record<string, unknown>;
  /** A sentence more, when the label needs one. */
  description?: string;
}

/** Resolved placement entry — PlacementDeclaration + the server it belongs to. */
export interface PlacementEntry extends PlacementDeclaration {
  serverName: string;
  priority: number; // Always resolved (defaults to 100)
  /** Workspace ID this placement belongs to (undefined = global/protected). */
  wsId?: string;
}

/** UI metadata stored on a connector entry (from the catalog's host block). */
export interface ConnectorUiMeta {
  placements?: PlacementDeclaration[];
}

/** Transport configuration for remote MCP servers (url-based connectors). */
export interface RemoteTransportConfig {
  type?: "streamable-http" | "sse";
  auth?: /**
   * A static credential the connection presents on every request. `token` /
   * `value` accept the secret inline, or a `{ ref: "credential", key }`
   * pointer resolved at the connection's WORKSPACE scope — the same shape
   * `oauthClient.clientSecret` uses, so `workspace.json` holds one kind of
   * reference and not two. A reference is re-resolved on every request, which
   * is what makes rotating a key a `put` rather than a config edit.
   */
    | { type: "bearer"; token: CredentialValue }
    | { type: "header"; name: string; value: CredentialValue }
    | { type: "none" }
    /**
     * Non-interactive machine-plane auth produced by a named credential
     * PROVIDER (see `src/tools/credential-provider.ts`). The provider name +
     * its `config` are opaque to the kernel. For the `minted` fleet rail they come
     * from the operator-published catalog entry; a brokered connector (Composio)
     * also names a provider, but its URL comes from the vendor's API response, so
     * provider auth alone does NOT imply catalog provenance — see
     * `isMintedFleetSource`. The
     * built-in `"minted"` provider mints a short-lived, workspace-scoped service
     * token against the fleet authorizer (config:
     * `{ audience, scope, tokenUrl? }`) and re-mints on expiry. The endpoint
     * resolves via `resolveAuthorizerTokenUrl`: `tokenUrl` is a per-connection
     * endpoint override that wins over the global `NB_FLEET_AUTHORIZER_TOKEN_URL`.
     * No interactive OAuth, no static secret. The
     * workspace dimension is the connection's own workspace.
     */
    | { type: "provider"; provider: string; config: Record<string, unknown> };
  /**
   * Arbitrary outgoing headers. Each value is a literal or a
   * `{ ref: "credential", key }` pointer resolved at the connection's workspace
   * scope, so a vendor that wants its key in a custom header needs no second
   * mechanism.
   */
  headers?: Record<string, CredentialValue>;
  reconnection?: {
    maxReconnectionDelay?: number;
    initialReconnectionDelay?: number;
    maxRetries?: number;
  };
  sessionId?: string;
}

/**
 * One skill a catalog install bound to a connector before installed-plugin
 * records existed (ADR-0068), as that install recorded it on
 * `ConnectorRef.skillsLock`. Nothing writes one now. Boot adoption
 * (`src/tools/plugin-adopt.ts`) reads `plugin` and `server` as the
 * connector's catalog provenance and drops the lock when it adopts the
 * connector into a plugin; nothing else reads it.
 *
 * A lock written while skills came from the connector-skills repo carries
 * `identity` instead of `plugin`/`server`/`skill`/`digest`, so it is no
 * provenance and its connector is never adopted.
 */
export interface ConnectorSkillLockEntry {
  /** The plugin carrying the skill, as `name@catalog` (`gmail@nimblebrain`). */
  plugin?: string;
  /** Registry name of the server the skill is bound to (`com.google/gmail`). */
  server?: string;
  /** The skill's name in its plugin. */
  skill?: string;
  /** The catalog pin the skill was resolved at. */
  version: string;
  /** sha256 (hex) of the plugin archive the skill was read from. */
  digest?: string;
  /** sha256 (hex) of the SKILL.md. */
  sha: string;
}

/**
 * Reference to a remote MCP server. One shape: a URL plus the transport,
 * OAuth and skills-lock fields that describe how to reach it and who it
 * speaks as. The runtime connects to servers; it does not acquire, verify,
 * or execute their code, so there is no by-name or by-path variant.
 */
export type ConnectorRef = {
  url: string;
  /**
   * Canonical reverse-DNS server name from the source `ServerDetail.name`
   * (e.g. `com.stripe/mcp`), slugified. The lifecycle / route key.
   */
  serverName: string;
  transport?: RemoteTransportConfig;
  ui?: ConnectorUiMeta | null;
  /** A pre-record catalog install's binding, read only as provenance by boot adoption. */
  skillsLock?: ConnectorSkillLockEntry[];
  /**
   * OAuth identity scope for this URL connector. `"workspace"` is the
   * only legal value: one identity per `(workspace, server)`, shared
   * across workspace members. Personal connectors live on the identity
   * plane (`IdentityConnectorStore`), not here.
   */
  oauthScope?: "workspace";
  /**
   * Opt in to the headless authorize-redirect probe. Default false.
   * Set only for connectors whose OAuth provider 302s straight to our
   * callback with a code (Reboot's `Anonymous` dev provider). MUST stay
   * false for normal interactive providers — a server-side `/authorize`
   * probe spins up a vendor auth session bound to our PKCE challenge
   * before the user acts and makes the vendor reject the user's real
   * code (`invalid_code`). See `headlessAuthProbe` in
   * `WorkspaceOAuthProvider`.
   */
  headlessAuthProbe?: boolean;
  /**
   * Pre-registered OAuth client config. Required for vendors that don't
   * support Dynamic Client Registration (RFC 7591) — Gmail, Outlook,
   * HubSpot, Asana, Zoom Marketplace user-OAuth apps. Operator pre-
   * registers an app in the vendor's developer portal, gets back a
   * `client_id` (and usually a `client_secret`), and points this field
   * at it.
   *
   * When present, the OAuth provider skips DCR — `clientInformation()`
   * returns the static client; `saveClientInformation()` is a no-op.
   * `clientSecret` is NEVER inline — it's a reference into the
   * credential store, resolved per-request so the secret doesn't sit
   * in workspace.json. Operators configure the secret in the web UI
   * (the workspace's Connections settings).
   *
   * Omit for vendors that DO support DCR (Granola, Notion). DCR is the
   * default path; static config is the opt-in.
   */
  oauthClient?: OAuthClientConfig;
  /**
   * OAuth scopes the connector requests. Threaded into the provider's
   * `clientMetadata.scope` so the authorize URL carries the right
   * `scope=` param. Surfaces the requested permissions on the review
   * surface (admin reading workspace.json sees what the connector asks
   * for) and lets the same MCP server be installed at different
   * permission levels (e.g., Gmail read-only vs. read+send).
   *
   * Omit to use server defaults — correct for DCR servers that derive
   * scopes automatically (Granola, Notion).
   */
  scopes?: string[];
  /**
   * Extra query params appended to the authorize URL. Covers Google's
   * `access_type=offline` + `prompt=consent` (needed for refresh-token
   * issuance) and any vendor-specific parameter. Static strings only —
   * no template interpolation.
   *
   * **Reserved keys rejected at config load** (`client_id`,
   * `redirect_uri`, `response_type`, `state`, `code_challenge`,
   * `code_challenge_method`, `scope`) so config can't override
   * security-critical params the provider sets itself.
   */
  additionalAuthorizationParams?: Record<string, string>;
  /**
   * Set on a **brokered** install — one where a third-party provider
   * (Composio, Smithery) holds the upstream credential and hosts the MCP
   * session. Absent for every runtime-native ref (dcr / static / provider).
   *
   * One block for every provider, deliberately. `provider` names the registered
   * {@link ManagedConnectorProvider} that minted the install, `connectorId` is
   * the catalog entry id it was installed from (every brokered install persists
   * a per-install session URL, so a url→catalog lookup misses and the stamped
   * id is the only way back to the entry), and `providerRef` is
   * `ManagedSession.providerRef` verbatim — opaque provider-scoped coordinates
   * the kernel never reads. Read it through `brokeredRef()` (`./brokered.ts`).
   */
  brokered?: BrokeredRef;
  /**
   * The connectors in this workspace this connector may receive records from
   * through record arguments, by server name, when its catalog entry grants
   * record arguments (ADR-0058). Absent means every connector in the
   * workspace; an empty list revokes the grant. A workspace admin sets it with
   * `manage_connectors set_record_sources`. Without the catalog grant it grants
   * nothing.
   */
  recordSources?: string[];
  /**
   * How to show a connector no catalog entry names, from the server's own
   * Server Card at a `direct-url` install (ADR-0065). Advisory and
   * display-only: a catalog entry naming the connector wins, and a title the
   * live connection reports wins over this one.
   */
  display?: ConnectorDisplay;
  /**
   * The plugin (`name@catalog`) whose install created this connection
   * (ADR-0077). Absent on a connection its owner added. A plugin install
   * resumes a connection only when a plugin created it, and never takes over
   * one without this mark, whatever its URL; a plugin uninstall never removes
   * one without it.
   */
  installedBy?: string;
  /**
   * `"owner"` on a connection its owner added (by URL, or as a workspace's
   * connector row), stamped by every path that does. A plugin never adopts,
   * takes over or removes a connection with this mark. A connection with
   * neither this nor `installedBy` was made before either was recorded.
   */
  addedBy?: "owner";
};

/** A connector's self-description, stored for display. See `ConnectorRef.display`. */
export interface ConnectorDisplay {
  title?: string;
  description?: string;
  iconUrl?: string;
}

/**
 * The brokered coordinates a `ConnectorRef` carries — who brokered this install,
 * which catalog entry it came from, and whatever that provider needs to name
 * the thing it minted.
 *
 * `providerRef` is **opaque to the kernel**: it is `ManagedSession.providerRef`
 * as the provider returned it, handed back to that same provider's probe and
 * teardown. Nothing outside `src/connectors/providers/<provider>/` may read a
 * key out of it — the moment the kernel does, the seam carries a schema again
 * and a third provider means teaching the kernel a third shape.
 */
export interface BrokeredRef {
  /** Registered provider id — the connector's brokered `auth` kind. */
  provider: string;
  /** The catalog entry id the install stamped on the ref. */
  connectorId: string;
  /** `ManagedSession.providerRef` verbatim. Opaque here; meaningful only to `provider`. */
  providerRef?: Record<string, string>;
}

/**
 * Config for a pre-registered OAuth client (Track A — alternative to DCR).
 * Lives on the URL connector ref, in one of two forms: the client itself
 * (a workspace's own Set up), or the name of an instance OAuth client.
 */
export type OAuthClientConfig = RegisteredOAuthClientConfig | InstanceOAuthClientRef;

/**
 * A client carried on the ref. The provider reads `clientId` directly and
 * resolves `clientSecret` per-request via `CredentialStore` (the value is never
 * inline in `workspace.json`).
 */
export interface RegisteredOAuthClientConfig {
  /** OAuth `client_id` from the vendor's developer portal. */
  clientId: string;
  /**
   * Reference to the client secret in the workspace credential store.
   * Configured in the web UI (the workspace's Connections settings).
   * Omit for public PKCE-only clients (rare for pre-registered).
   */
  clientSecret?: CredentialRef;
  /**
   * Token endpoint auth method, used on every token request (code exchange
   * and refresh). Defaults to "none" (PKCE-only public client) when
   * `clientSecret` is absent and "client_secret_post" when it is present,
   * whatever order the server lists its methods in. "client_secret_basic"
   * is for vendors that mandate it. A method the server does not advertise
   * falls back to the SDK's choice among those it does.
   */
  tokenEndpointAuthMethod?: "none" | "client_secret_post" | "client_secret_basic";
}

/**
 * The instance OAuth client declared for a catalog id
 * (`connectors.oauthClients`). The ref names it and carries neither its id nor
 * its secret, so the operator's current values apply on every connect. It
 * resolves only for the URL the catalog publishes for that id; see
 * `instance-oauth-clients.ts`.
 */
export interface InstanceOAuthClientRef {
  /** The catalog id the client is declared under. */
  instanceClient: string;
}

/** Whether a ref's OAuth client names an instance OAuth client. */
export function isInstanceOAuthClientRef(
  client: OAuthClientConfig | undefined,
): client is InstanceOAuthClientRef {
  return client !== undefined && "instanceClient" in client;
}

/** The workspace secret reference a ref's OAuth client carries, if any. */
export function oauthClientSecretRef(
  client: OAuthClientConfig | undefined,
): CredentialRef | undefined {
  return client && !isInstanceOAuthClientRef(client) ? client.clientSecret : undefined;
}

/**
 * Host manifest metadata at _meta["ai.nimblebrain/host"], as the runtime reads
 * it: camelCase, from `normalizeHostMeta` (`src/connectors/catalog/host-meta.ts`).
 * Every key here is a property of `schemas/host/v1/host.schema.json`;
 * `test/unit/host-manifest-schema-drift.test.ts` holds the two in step.
 */
export interface HostManifestMeta {
  /**
   * Contract major version, written `"1.0"`. It changes only on a breaking
   * change; a block is enabled by being present, never by this value. A value
   * outside major 1 is a contract this runtime cannot read, so the entry is
   * dropped at the catalog boundary (`validateServerDetailSafety`). Any `1.x`
   * is major 1.
   */
  hostVersion: string;
  // No `name`, `icon`, `category`, `primaryView` or `briefing`: a connector's
  // display identity is its catalog entry's core `title` and `icons`, and its
  // views are its placements. A block that still carries them validates
  // (unknown keys are ignored) and nothing reads them.
  placements?: PlacementDeclaration[];
  /**
   * Inbound event streams this server accepts, one per vendor. The runtime
   * mints a capability URL per `(workspace, connector, vendor)` at install and
   * hands it to the declared `registerTool`; deliveries to that URL are
   * forwarded verbatim to the declared `route` on this same server.
   *
   * This is the ENTIRE vendor-specific configuration the runtime ever holds —
   * a name, a route, a tool, and prose. Nothing here describes a payload shape
   * or an event taxonomy, and nothing ever should: the moment it does, the
   * runtime has started knowing what a vendor body means, which is the one
   * thing this door exists not to do. See `src/hooks/types.ts`.
   */
  hooks?: HookDeclaration[];
  /**
   * The outbox this server exposes: one MCP resource the runtime reads on a
   * schedule for facts nobody asked for.
   *
   * Unlike {@link hooks}, declaring one grants no privilege. A hook
   * declaration decides where this runtime sends a delivery with a freshly
   * minted platform token attached, which is why it is read only from
   * operator-published metadata; an outbox declaration buys a poll the runtime
   * paces and content in an inbox nobody is obliged to read. That is why its
   * provenance can widen later to the server's own `initialize` result, where
   * a hook declaration's cannot.
   *
   * See `src/notifications/types.ts`.
   */
  notifications?: NotificationsDeclaration;
  /**
   * Bare names of tools on this same server that only a workspace admin may
   * call.
   *
   * It only narrows: the kernel removes these tools from a non-admin's listings
   * and refuses them at dispatch on every door, and grants nothing. Read from
   * the operator-trusted catalog only, like {@link hooks}, never from anything
   * the running server sends. Workspace admin is the membership role `admin`
   * in the bound workspace, with no org-admin bypass. See
   * `src/permissions/admin-tools.ts`.
   */
  adminTools?: string[];
  /**
   * Whether the host reads resources for this server through its tools'
   * declared arguments (`ai.nimblebrain/resource-arguments`, ADR-0058), from
   * other connectors in the workspace; without it the host reads none. `true` grants it
   * in every workspace that installs the server, narrowed or revoked per
   * workspace by `ConnectorRef.recordSources`. Read from the operator-trusted
   * catalog only, like {@link adminTools}: the grant is the operator's.
   */
  recordArguments?: boolean;
  /**
   * The deliveries this server offers a scheduled task's results
   * ({@link DeliveryOfferDeclaration}). Grants nothing, like
   * {@link notifications}: a person turns one on for a task, and that write
   * records their run consent for the tool. Read from the catalog entry today;
   * a malformed offer is dropped, the rest kept.
   */
  deliveries?: DeliveryOfferDeclaration[];
}

/** Runtime tracking for an installed connector. One per source. */
export interface ConnectorInstance {
  /** Short server name (e.g. "ipinfo"). Used as the ToolRegistry source key. */
  serverName: string;
  /** Scoped manifest name (e.g. "@nimblebraininc/ipinfo"). Used for identity/display. */
  connectorName: string;
  /** Version from manifest. */
  version: string;
  /** Human-readable description from the manifest. */
  description?: string;
  /** Current lifecycle state. */
  state: ConnectionState;
  /** UI placement metadata from _meta["ai.nimblebrain/host"]. */
  ui: ConnectorUiMeta | null;
  /**
   * Workspace that owns this instance. Required — every connector instance
   * belongs to exactly one workspace. Global/platform sources are
   * in-process MCP servers (`defineInProcessApp`), not ConnectorInstance,
   * so they never reach this type.
   */
  wsId: string;
  /**
   * OAuth identity scope for URL connectors. `"workspace"` is the only legal
   * value — one shared identity per `(workspace, server)`. Personal
   * connectors live on the identity plane (`IdentityConnectorStore`).
   */
  oauthScope?: "workspace";
  /**
   * Per-principal Connections. Each entry is one (connector, principal)
   * tuple owning an McpSource and its OAuth state machine. For
   * workspace-scoped connectors this map has exactly one entry keyed
   * `WORKSPACE_PRINCIPAL_ID` ("_workspace"); for member-scoped (Step 3)
   * it lazily grows with one entry per active member.
   *
   * `state` above is a derived summary of these — see
   * `summarizeConnectionState` in `connection.ts` and the rules
   * documented there. Updated by lifecycle on every connection transition.
   */
  connections?: Map<string, Connection>;
  /**
   * Original `ConnectorRef`, retained on the instance so lifecycle can
   * reconstruct sources on-demand. Carries the URL, transport config,
   * oauthClient and scopes.
   */
  ref?: ConnectorRef;
  /**
   * The id of the catalog entry `ref` is the server of (`bindCatalogEntry`),
   * decided when the instance is seeded; absent for a custom connector. The
   * usage ledger and identified telemetry name the connector by it.
   */
  catalogId?: string;
}

/** Metadata extracted from a local connector's manifest during startup. */
export interface LocalConnectorMeta {
  /** Scoped manifest name (e.g., "@nimblebraininc/hello"). */
  manifestName?: string;
  version: string;
  /** Human-readable description from manifest. */
  description?: string;
  ui: ConnectorUiMeta | null;
}

/** Result from starting a connector source — includes the actual registered source name. */
export interface StartConnectorResult {
  meta: LocalConnectorMeta | null;
  /** The actual source name registered in the ToolRegistry. */
  sourceName: string;
}
