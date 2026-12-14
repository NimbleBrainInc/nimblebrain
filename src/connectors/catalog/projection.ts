/**
 * Project the canonical `ServerDetail` wire shape into the platform's
 * row-shaped views. Two projections, one source of truth:
 *
 *   - `projectServerDetailToCatalogListing` — the Browse-row contract.
 *     Opaque-id + install-action discriminator. Used by every source
 *     so Browse / install dispatch see one consistent shape.
 *   - `serverDetailToCatalogEntry` — the flat catalog record the
 *     Configure detail page renders for an *installed* connector
 *     matched back to its catalog entry, plus the lookup shape the
 *     set_oauth_client / remove_oauth_client tool actions consume.
 *
 * Both are pure functions over `ServerDetail` + its
 * `_meta["ai.nimblebrain/connector"]` extension. The directory facade
 * runs them once per call and caches the resulting maps; callers
 * never invoke these directly.
 */

import { brokeredCatalogConfig, type ConnectorAuthKind } from "../../connectors/auth-kind.ts";
import { hostMetaToUiMeta, sanitizePlacements } from "../../connectors/runtime/defaults.ts";
import { parseHookDeclarations } from "../../hooks/declaration.ts";
import { parseNotificationsDeclaration } from "../../notifications/declaration.ts";
import { parseAdminToolsDeclaration } from "../../permissions/admin-tools.ts";
import { validateAdditionalAuthorizationParams } from "../../util/oauth-params.ts";
import { isHttpUrl } from "../../util/url.ts";
import { parseAccountLookup } from "./account-lookup.ts";
import { parseDeliveryOffers } from "./delivery-offers.ts";
import { getNimbleBrainHostMeta, hostBlockViolation } from "./host-meta.ts";
import {
  type ComposioConnectorConfig,
  getNimbleBrainConnectorMeta,
  NIMBLEBRAIN_HOST_META_KEY,
  type NimbleBrainConnectorMeta,
  type SecretHeaderRef,
  type ServerDetail,
  type SmitheryConnectorConfig,
} from "./server-detail.ts";
import type { CatalogListing, ConnectorCatalogEntry } from "./types.ts";

/**
 * The auth/connection fields the Browse listing (`deriveInstall`'s remote-oauth
 * action) and the flat catalog record (`serverDetailToCatalogEntry`) BOTH derive from
 * the `_meta["ai.nimblebrain/connector"]` extension, derived exactly once.
 *
 * These two projections render the same `ServerDetail` for different
 * surfaces (Browse/install vs. Configure) and MUST agree on these fields —
 * they diverged once (#462) and nothing structural stopped it. Spreading
 * this single result into both call sites makes drift impossible: there is
 * one derivation, so the directory and the catalog can never disagree on
 * `auth` / scopes / params / oauthClientSetup / the brokered block / providerAuth.
 *
 * The catalog-only fields (`tags`, `interactive`, `docsUrl`) are NOT here:
 * they don't belong on the directory entry's `install` action (the
 * directory carries `tags` at the row's top level, not inside `install`),
 * so they stay inline at the catalog call site.
 *
 * `auth` always resolves (defaulting to `"dcr"`); the rest are present only
 * when the meta carries them (the `...(meta?.X ? { X } : {})` shape).
 */
function connectorMetaAuthFields(meta: NimbleBrainConnectorMeta | undefined): {
  auth: ConnectorAuthKind;
  requiredScopes?: string[];
  additionalAuthorizationParams?: Record<string, string>;
  oauthClientSetup?: { portalUrl: string; hint: string; clientSecretKey: string };
  composio?: ComposioConnectorConfig;
  smithery?: SmitheryConnectorConfig;
  providerAuth?: { provider: string; config: Record<string, unknown> };
  secretHeaders?: Record<string, SecretHeaderRef>;
} {
  const auth = meta?.auth ?? "dcr";
  // A brokered entry's config block travels under the key naming its provider,
  // carried through by that same key. One spread for every provider, so a third
  // one is published without a line here — the install path reads it back with
  // the same accessor and hands it to that provider opaquely.
  const brokered = brokeredCatalogConfig(meta);
  return {
    auth,
    ...(meta?.requiredScopes ? { requiredScopes: meta.requiredScopes } : {}),
    ...(meta?.additionalAuthorizationParams
      ? { additionalAuthorizationParams: meta.additionalAuthorizationParams }
      : {}),
    ...(meta?.oauthClientSetup ? { oauthClientSetup: meta.oauthClientSetup } : {}),
    ...(brokered ? { [auth]: brokered } : {}),
    ...(meta?.providerAuth ? { providerAuth: meta.providerAuth } : {}),
    ...(meta?.secretHeaders ? { secretHeaders: meta.secretHeaders } : {}),
  };
}

/**
 * The entry's category, only when it is a non-empty string. The meta block is raw
 * catalog JSON, so a hand-written catalog can put anything there; anything else is
 * treated as no category rather than shown.
 */
function categoryField(meta: NimbleBrainConnectorMeta | undefined): { category?: string } {
  const category = typeof meta?.category === "string" ? meta.category.trim() : "";
  return category ? { category } : {};
}

/**
 * Source-of-truth for each output field:
 *
 *   - `id`            ← `ServerDetail.name` (reverse-DNS string)
 *   - `name`          ← `ServerDetail.title` ?? `ServerDetail.name`
 *   - `description`   ← `ServerDetail.description`
 *   - `iconUrl`       ← `ServerDetail.icons[0].src` (theme-aware picker is a follow-up)
 *   - `category`      ← `_meta.ai.nimblebrain/connector.category`, when a non-empty string
 *   - `tags`          ← `_meta.ai.nimblebrain/connector.tags`
 *   - `install`       ← derived from `remotes[]` (remote-oauth)
 *
 * Returns null if the entry isn't installable (no packages, no remotes,
 * or unsupported transport — e.g. an SSE-only remote when we don't ship
 * an SSE installer). The catalog drops nulls with a logged note.
 */
export function projectServerDetailToCatalogListing(s: ServerDetail): CatalogListing | null {
  const install = deriveInstall(s);
  if (!install) return null;

  const meta = getNimbleBrainConnectorMeta(s);
  const iconUrl = s.icons?.[0]?.src;

  return {
    id: s.name,
    name: s.title ?? s.name,
    description: s.description,
    ...(iconUrl ? { iconUrl } : {}),
    ...categoryField(meta),
    ...(meta?.tags && meta.tags.length > 0 ? { tags: meta.tags } : {}),
    install,
  };
}

/**
 * Decide which installable variant to surface. Only `remotes[]` is
 * installable: the runtime orchestrates over remote MCP and never acquires,
 * verifies, or executes server code, so an entry advertising only
 * `packages[]` — a downloadable package — projects as not installable and is
 * dropped from Browse. An entry advertising both (a vendor shipping a CLI
 * and a hosted endpoint) surfaces its remote.
 */
function deriveInstall(s: ServerDetail): CatalogListing["install"] | null {
  const remote = s.remotes?.[0];
  if (remote && (remote.type === "streamable-http" || remote.type === "sse")) {
    return {
      kind: "remote-oauth",
      url: remote.url,
      transportType: remote.type,
      ...connectorMetaAuthFields(getNimbleBrainConnectorMeta(s)),
    };
  }
  return null;
}

/**
 * Project one `ServerDetail` into the flat catalog entry shape.
 * Returns null only when the entry isn't a remote OAuth service (no
 * `remotes[]`) — that's a genuinely non-functional entry. A missing icon
 * is cosmetic and never gates projection: `iconUrl` is omitted and the UI
 * falls back to a letter-avatar.
 */
export function serverDetailToCatalogEntry(s: ServerDetail): ConnectorCatalogEntry | null {
  const remote = s.remotes?.[0];
  if (!remote) return null;
  const iconUrl = s.icons?.[0]?.src;
  const meta = getNimbleBrainConnectorMeta(s);
  const host = getNimbleBrainHostMeta(s);
  const ui = hostMetaToUiMeta(host);
  const hooks = parseHookDeclarations(host);
  const notifications = parseNotificationsDeclaration(host);
  const adminTools = parseAdminToolsDeclaration(host, s.name);
  const recordArguments = host?.recordArguments === true;
  const account = parseAccountLookup(meta?.account);
  // The "interactive" chip is cosmetic catalog metadata (no runtime behavior). Derive
  // it from whether the connector renders a VALID UI: an explicit connector flag OR a
  // placement that survives `sanitizePlacements` (the same check registration uses).
  // Deriving from sanitized placements means a sole spoofed/foreign-authority placement
  // — which is dropped at registration and renders nothing — doesn't light the chip.
  // A placed app is interactive by definition, so the badge can't drift to false while
  // a ui:// app ships (as it had for People).
  const interactive = meta?.interactive === true || sanitizePlacements(ui?.placements).length > 0;
  return {
    id: s.name,
    name: s.title ?? s.name,
    description: s.description,
    ...(iconUrl ? { iconUrl } : {}),
    url: remote.url,
    ...connectorMetaAuthFields(meta),
    ...(meta?.auth !== undefined ? { authDeclared: true } : {}),
    ...(meta?.inBandAuthErrors?.length ? { inBandAuthErrors: meta.inBandAuthErrors } : {}),
    ...categoryField(meta),
    ...(meta?.tags ? { tags: meta.tags } : {}),
    ...(interactive ? { interactive: true } : {}),
    ...(meta?.docsUrl ? { docsUrl: meta.docsUrl } : {}),
    ...(account ? { account } : {}),
    ...(ui ? { ui } : {}),
    ...(hooks.length > 0 ? { hooks } : {}),
    ...(notifications ? { notifications } : {}),
    ...(adminTools ? { adminTools } : {}),
    ...(recordArguments ? { recordArguments: true as const } : {}),
    ...deliveriesField(host),
  };
}

/** The entry's checked delivery offers, as a field only when there is one. */
function deliveriesField(
  host: ReturnType<typeof getNimbleBrainHostMeta>,
): Pick<ConnectorCatalogEntry, "deliveries"> {
  const deliveries = parseDeliveryOffers(host);
  return deliveries.length > 0 ? { deliveries } : {};
}

/**
 * Defense-in-depth safety check on a `ServerDetail` regardless of which
 * source emitted it. Runs at the directory boundary so registry-published
 * and static entries are scrubbed identically: if it ran only on
 * static-source entries, a malicious publisher on a non-curated registry could ship
 * `_meta.docsUrl: "javascript:..."` and the Configure page would render
 * it as a clickable `<a href>`. `target="_blank" rel="noopener noreferrer"`
 * does NOT block `javascript:` URI execution.
 *
 * Returns the first violation message, or null when the entry is safe.
 * Caller drops on non-null + logs with the source-tagged registry id.
 *
 * Catches:
 *   - icons[].src non-http(s) (would XSS the Browse `<img src>`)
 *   - `auth: static` without a complete `oauthClientSetup` (nothing could set
 *     up its OAuth client, so it would reach Browse and fail at install)
 *   - oauthClientSetup.portalUrl non-http(s) (clickable in Set-up modal)
 *   - docsUrl non-http(s) (clickable in Configure page hero)
 *   - additionalAuthorizationParams reserved-key smuggling (RFC 6749
 *     params client_id, redirect_uri, state, etc. — would let a
 *     catalog override OAuth-flow-critical parameters)
 *   - inBandAuthErrors that is not a list of specific-enough strings (a short
 *     fragment would read unrelated failures as a refused credential)
 *   - a host block that is not an object, or whose hostVersion is not major 1
 *     (see {@link hostBlockViolation})
 */
export function validateServerDetailSafety(s: ServerDetail): string | null {
  for (const icon of s.icons ?? []) {
    if (!isHttpUrl(icon.src)) {
      return `icon src must be http(s): "${icon.src}"`;
    }
  }
  const meta = getNimbleBrainConnectorMeta(s);
  const setupError = oauthClientSetupViolation(meta);
  if (setupError) return setupError;
  if (meta?.additionalAuthorizationParams) {
    try {
      validateAdditionalAuthorizationParams(meta.additionalAuthorizationParams);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }
  if (meta?.docsUrl !== undefined && !isHttpUrl(meta.docsUrl)) {
    return `docsUrl must be http(s): "${meta.docsUrl}"`;
  }
  const inBandError = inBandAuthErrorsViolation(meta?.inBandAuthErrors);
  if (inBandError) return inBandError;
  return hostVersionViolation(s);
}

/**
 * Shortest in-band rejection text an entry may declare. A fragment such as
 * "token" or "error" would match failures that have nothing to do with the
 * connection's credential, and every match spends a refresh and can flip the
 * connection to `reauth_required`.
 */
const MIN_IN_BAND_AUTH_ERROR_LENGTH = 12;

/** `inBandAuthErrors`, when present, is a list of strings each long enough to name one failure. */
function inBandAuthErrorsViolation(v: unknown): string | null {
  if (v === undefined) return null;
  if (!Array.isArray(v)) return "inBandAuthErrors must be an array of strings";
  for (const text of v) {
    if (typeof text !== "string" || text.trim().length < MIN_IN_BAND_AUTH_ERROR_LENGTH) {
      return `inBandAuthErrors entries must be strings of at least ${MIN_IN_BAND_AUTH_ERROR_LENGTH} characters: ${JSON.stringify(text)}`;
    }
  }
  return null;
}

/**
 * A static entry must say where its OAuth client is created and where the
 * secret goes, or nothing could set it up; any entry's portal link must be
 * http(s), because the Set up dialog renders it as a link.
 */
function oauthClientSetupViolation(meta: NimbleBrainConnectorMeta | undefined): string | null {
  const setup = meta?.oauthClientSetup;
  if (meta?.auth === "static" && !(setup?.portalUrl && setup.hint && setup.clientSecretKey)) {
    return "auth='static' requires oauthClientSetup.{portalUrl,hint,clientSecretKey}";
  }
  if (setup && !isHttpUrl(setup.portalUrl)) {
    return `oauthClientSetup.portalUrl must be http(s): "${setup.portalUrl}"`;
  }
  return null;
}

function hostVersionViolation(s: ServerDetail): string | null {
  return hostBlockViolation(s._meta?.[NIMBLEBRAIN_HOST_META_KEY]);
}
