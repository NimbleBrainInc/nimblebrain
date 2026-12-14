/**
 * Wire types for the connector catalog: the Browse row (`CatalogListing`)
 * and the flat record the connector handlers and Configure page read
 * (`ConnectorCatalogEntry`). Both are projected from an upstream
 * `ServerDetail` by `projection.ts`; `ConnectorCatalog` owns reading the
 * catalog directory, the safety scrub, dedup, and the lookup tables.
 *
 * This file is the codegen source for the web shell's copies of these
 * types (`web/src/_generated/connector-catalog/`), so it carries no
 * implementation detail the client has no business knowing.
 */

import type { ConnectorAuthKind } from "../../connectors/auth-kind.ts";
import type { ConnectorUiMeta, DeliveryOfferDeclaration } from "../../connectors/runtime/types.ts";
import type { HookDeclaration } from "../../hooks/types.ts";
import type { NotificationsDeclaration } from "../../notifications/types.ts";
import type { AccountLookup } from "./account-lookup.ts";
import type {
  ComposioConnectorConfig,
  SecretHeaderRef,
  SmitheryConnectorConfig,
} from "./server-detail.ts";

/**
 * Whether a Browse row can be installed now: `ready`, or `setup` when a static
 * entry's OAuth client has to be added first (admins only). Derived from the
 * auth its catalog entry declares (`src/catalogs/browse.ts`).
 */
export type BrowseStatus = "ready" | "setup";

/**
 * One row in the Browse list. The install dispatch happens via the
 * `install` discriminated union.
 */
export interface CatalogListing {
  /**
   * The server's registry name (`ServerDetail.name`, reverse-DNS form): an
   * install with only an id installs the one listing entry naming it. Two
   * catalogs listing one server give two rows with this id and distinct
   * `address`es.
   */
  id: string;
  /**
   * `name@catalog`, the catalog item this row is (ADR-0077). Unique within an
   * instance. Set on every Browse row; absent on an install request.
   */
  address?: string;
  /** The catalog the row comes from. Set on every Browse row. */
  catalog?: string;
  /** Whether the row installs now or needs setup first. Set on every Browse row. */
  status?: BrowseStatus;
  name: string;
  description: string;
  iconUrl?: string;
  /** The catalog entry's category, as display text; absent when it names none. */
  category?: string;
  tags?: string[];
  install: InstallAction;
  /**
   * Set on a Browse row of a plugin entry whose server needs setup the listing
   * does not carry (`static`, a broker, secret headers): `install` holds only
   * the server's auth, and the full install action (an OAuth client portal and
   * secret key, a broker's fields, secret headers) is read from the plugin's
   * verified artifact by `manage_connectors get_setup`, when a person opens its
   * set-up or installs it. Never read while browsing.
   */
  setupFromArtifact?: boolean;
  /**
   * For static-auth entries: whether the workspace has OAuth client
   * app credentials configured (both clientId in workspace.json and
   * client_secret in the credential store). DCR / direct-url entries
   * leave this undefined — OAuth client setup doesn't apply.
   *
   * Browse uses this to flip the row affordance:
   *   - undefined or true  → "Install" button
   *   - false              → "Set up" (admin only) / "OAuth client setup
   *     required" (non-admin)
   */
  oauthClientConfigured?: boolean;
  /**
   * Set by `list_directory`: whether one person can install this entry on their
   * own account (`install` with `scope: "identity"`). The same rule
   * `list_personal_catalog` filters by. False means the entry authorizes only
   * with a credential the workspace or operator holds, so it installs for a
   * workspace and not for a person.
   */
  personalInstallable?: boolean;
}

/**
 * Flat per-entry record consumed by the platform's connector handlers.
 * Mirrors the wire shape the web shell expects under
 * `InstalledConnector.catalog`. Fields are derived mechanically from
 * `ServerDetail` + its `_meta["ai.nimblebrain/connector"]` extension.
 */
export interface ConnectorCatalogEntry {
  /** Stable identifier — upstream `ServerDetail.name` (reverse-DNS). */
  id: string;
  /** Display name from `title` (falling back to `name`). */
  name: string;
  description: string;
  /**
   * First icon src, when the entry ships one. Optional — a missing icon is
   * cosmetic: the UI falls back to a deterministic letter-avatar. Never gate
   * installability on this.
   */
  iconUrl?: string;
  /** Remote MCP server URL — the value that goes into the connector `url`. */
  url: string;
  /**
   * Runtime-native kind, or the id of the brokered provider that owns this
   * connector. See `NimbleBrainConnectorMeta.auth`.
   */
  auth: ConnectorAuthKind;
  /**
   * Set when the entry's `_meta` names `auth` itself; absent when `auth` is the
   * `dcr` default. An entry that declares `static` or `dcr` (and no secret
   * headers) is OAuth-only, so its connection never sends a request without a
   * token; a defaulted entry may be a server that needs no sign-in at all.
   */
  authDeclared?: boolean;
  requiredScopes?: string[];
  additionalAuthorizationParams?: Record<string, string>;
  oauthClientSetup?: { portalUrl: string; hint: string; clientSecretKey: string };
  /**
   * The server's in-band access-token rejection text
   * (`NimbleBrainConnectorMeta.inBandAuthErrors`). Read per connection through
   * `bindCatalogEntry`, never copied onto the ConnectorRef, so an edit reaches
   * connections installed before it.
   */
  inBandAuthErrors?: string[];
  /**
   * A brokered entry's provider config block, carried under the key naming its
   * provider — the convention `brokeredCatalogConfig` reads. The two typed
   * fields document the shapes we ship; the install path never reads either by
   * name, it hands whichever block `auth` names to that provider.
   */
  composio?: ComposioConnectorConfig;
  smithery?: SmitheryConnectorConfig;
  /**
   * Required for `auth: "provider"` entries: the credential provider name + its
   * opaque config (e.g. `{ provider: "minted", config: { audience, scope } }`).
   * Operator-authored; copied verbatim into the ConnectorRef's `transport.auth` at
   * install, never derived from tenant input.
   */
  providerAuth?: { provider: string; config: Record<string, unknown> };
  /**
   * Workspace-owned secrets bound to outgoing headers, as credential references
   * — see `NimbleBrainConnectorMeta.secretHeaders`. Operator-authored, and read
   * back from THIS entry at install (the caller's copy is discarded) for the
   * same reason `ui` and `hooks` are.
   */
  secretHeaders?: Record<string, SecretHeaderRef>;
  /** The catalog entry's category, as display text; absent when it names none. */
  category?: string;
  tags?: string[];
  interactive?: boolean;
  docsUrl?: string;
  /**
   * The tool to ask for the signed-in account, from
   * `_meta["ai.nimblebrain/connector"].account`. Absent for a connector whose
   * sign-in names its account, or whose entry declares no lookup.
   */
  account?: AccountLookup;
  /**
   * Host UI integration (sidebar placement, etc.) declared by the server in
   * `ServerDetail._meta["ai.nimblebrain/host"]`. Server-authored, carried here
   * from the operator-trusted catalog so the install path can register the
   * connector's placements without trusting the caller-supplied entry. Absent
   * for connectors that declare no UI.
   */
  ui?: ConnectorUiMeta;
  /**
   * Inbound event streams the server declares in
   * `ServerDetail._meta["ai.nimblebrain/host"].hooks`. Carried here from the
   * operator-trusted catalog for the same reason `ui` is: the install path must
   * read a route and a registration tool from metadata the OPERATOR published,
   * never from the caller-supplied entry — a forged route would choose where
   * this runtime sends a delivery, with a freshly minted platform token
   * attached. Absent for connectors that declare no hooks.
   */
  hooks?: HookDeclaration[];
  /**
   * The outbox the server declares in
   * `ServerDetail._meta["ai.nimblebrain/host"].notifications` — the resource
   * the runtime polls for facts nobody asked for.
   *
   * Carried from the catalog entry beside `hooks` because that is where the
   * host extension is published today, but for a weaker reason than `hooks`
   * has. A hook declaration must be operator-trusted because it chooses where
   * a delivery is sent with a platform token attached. This one grants no
   * privilege — no mint, no new audience, no path to a human — so a server's
   * own `initialize` result is a legitimate future source for it. Absent for
   * connectors that declare no outbox.
   */
  notifications?: NotificationsDeclaration;
  /**
   * The tools the server declares in
   * `ServerDetail._meta["ai.nimblebrain/host"].adminTools` — the ones only a
   * workspace admin may call.
   *
   * Carried from the operator-trusted catalog beside `hooks`, and for a reason
   * of its own: the kernel enforces this list on every call, so it must be
   * known before the connector connects and must not move when a later build
   * of the server stops saying it. Absent for connectors that declare none.
   */
  adminTools?: AdminToolsDeclaration;
  /**
   * `true` when `ServerDetail._meta["ai.nimblebrain/host"].recordArguments`
   * is: the operator grants this server record arguments in every workspace
   * that installs it (ADR-0058), narrowed per workspace by
   * `ConnectorRef.recordSources`. Absent otherwise.
   */
  recordArguments?: true;
  /**
   * The deliveries the server offers a scheduled task's results, from
   * `ServerDetail._meta["ai.nimblebrain/host"].deliveries`, checked
   * (`parseDeliveryOffers`). Each `tool` is a bare name on this server; a
   * reader qualifies it with the installed connector's server name. Grants
   * nothing: a person turns one on for a task. Absent when it offers none.
   */
  deliveries?: DeliveryOfferDeclaration[];
}

/**
 * A parsed `adminTools` declaration. `names` gates those tools; `all` gates
 * every tool on the connector, which is what a malformed declaration means:
 * the field only narrows, so a declaration the kernel cannot read fails
 * closed. Interpreted only by `isAdminToolAllowed`.
 */
export type AdminToolsDeclaration =
  | { readonly kind: "names"; readonly names: readonly string[] }
  | { readonly kind: "all"; readonly reason: string };

/** How to install an entry — varies by source type. */
export type InstallAction = RemoteOAuthInstall | DirectUrlInstall;

/**
 * Curated remote OAuth service. The existing connector catalog flow:
 * lifecycle.install adds the URL connector to workspace.json, then
 * /v1/workspaces/:wsId/mcp-auth/initiate kicks off the OAuth round-trip.
 */
export interface RemoteOAuthInstall {
  kind: "remote-oauth";
  url: string;
  /**
   * Transport class the vendor advertises in `ServerDetail.remotes[].type`.
   * Threaded into the ConnectorRef's `transport.type` at install so
   * `createRemoteTransport` instantiates the right SDK client class.
   * Without this, every install defaults to `streamable-http` and SSE-
   * only servers (PayPal, Cloudflare Bindings, Webflow, Wix) would fail
   * the handshake.
   */
  transportType: "streamable-http" | "sse";
  /**
   * Runtime-native kind, or the id of the brokered provider that owns this
   * connector. See `NimbleBrainConnectorMeta.auth`.
   */
  auth: ConnectorAuthKind;
  requiredScopes?: string[];
  additionalAuthorizationParams?: Record<string, string>;
  oauthClientSetup?: { portalUrl: string; hint: string; clientSecretKey: string };
  /**
   * A brokered entry's provider config block, carried under the key naming its
   * provider. The install path reads whichever block `auth` names via
   * `brokeredCatalogConfig` and hands it to that provider verbatim; these two
   * typed fields document the shapes we ship rather than enumerating what is
   * accepted.
   */
  composio?: ComposioConnectorConfig;
  smithery?: SmitheryConnectorConfig;
  /**
   * Required for `auth: "provider"`. Names the credential provider and its
   * opaque config (e.g. `{ provider: "minted", config: { audience, scope } }`).
   * Operator-authored in the catalog — the install path copies it verbatim into
   * the ConnectorRef's `transport.auth`, NEVER taking provider/config from tenant
   * input. That is what keeps a self-installable platform connector safe.
   */
  providerAuth?: { provider: string; config: Record<string, unknown> };
  /**
   * Workspace-owned secrets bound to outgoing headers, as credential references
   * (see `NimbleBrainConnectorMeta.secretHeaders`). Operator-authored in the
   * catalog and re-read from the trusted entry at install, then copied verbatim
   * into the ConnectorRef's `transport.headers` — a caller-supplied value is
   * discarded, because a forged header name would let a workspace admin decide
   * what a fleet-trusted connection sends.
   */
  secretHeaders?: Record<string, SecretHeaderRef>;
}

/**
 * A server added by its URL rather than from the catalog: a server in
 * development on a local install (ADR-0065). Admitted only when the runtime's
 * local-install gate holds; refused everywhere else. The URL must name a
 * loopback host. `serverName` overrides the name taken from the server's card.
 */
export interface DirectUrlInstall {
  kind: "direct-url";
  url: string;
  serverName?: string;
}
