/**
 * Instance OAuth clients — the OAuth client an `auth: static` catalog entry signs
 * in with, declared once in `connectors.oauthClients` instead of set up in each
 * workspace.
 *
 * A vendor without dynamic client registration (DCR) needs a pre-registered client,
 * and the client belongs to whoever holds the vendor relationship: with one
 * instance per tenant, the operator. One declaration makes the entry installable
 * in every workspace and on every person's identity, and each connection signs
 * in with its own account. The secret is the operator's, never a workspace's,
 * which is why a connector ref names the client (`oauthClient.instanceClient`) and
 * never carries a copy of its id or a reference to its secret.
 *
 * ## Served only at the URL every catalog publishes
 *
 * The token endpoint a secret is sent to is discovered from the connection's
 * URL. So the client serves a connection only when every publication of its id
 * across the configured catalogs is an `auth: static` record at that one URL
 * ({@link resolveInstanceOAuthClient}): inline on a bare connector, or inside a
 * plugin's verified artifact. Without it, a ref naming the client beside a URL
 * of the caller's choosing would hand the operator's secret to that server's
 * authorization server.
 *
 * It fails closed. No publication, one that cannot be read, one that is not
 * `auth: static`, or two catalogs naming the id at different URLs, and the
 * client serves nothing, because any of them leaves open which server the id
 * is. The question is asked where the secret is read, on every connect and
 * install, so a catalog that moves an entry moves the client with it and no
 * restart is needed.
 *
 * Declared once in `Runtime.start`, after `setConnectorsConfig` and before any
 * connector starts. Rotating a client's id or secret is a config change and a
 * restart, like every instance-scope secret.
 */

import { log } from "../../observability/log.ts";
import { sameRemoteUrl } from "../catalog/binding.ts";
import { serverDetailToCatalogEntry } from "../catalog/projection.ts";
import type { ServerDetail } from "../catalog/server-detail.ts";
import { declaredOAuthClients } from "../providers/config.ts";

/** A declared OAuth client: its id and its secret, resolved. */
interface DeclaredClient {
  clientId: string;
  clientSecret: string;
}

/** An instance OAuth client resolved for one connection. */
export interface InstanceOAuthClient {
  /** The catalog id of the `auth: static` entry this client serves. */
  catalogId: string;
  clientId: string;
  clientSecret: string;
  /** The one remote URL the configured catalogs publish for `catalogId`. */
  url: string;
}

/** Every record the configured catalogs publish under one id, and what could not be read. */
export interface PublishedServers {
  /** Each record published under the id, with the entry that carried it. */
  records: Array<{ address: string; detail: ServerDetail; refused?: true }>;
  /** Each publication that could not be read: a catalog or an entry, and why. */
  unreadable: string[];
}

/** Reads what the configured catalogs publish under a catalog id. May throw. */
export type PublishedServersReader = (catalogId: string) => Promise<PublishedServers>;

/** Why a declared instance OAuth client will not serve a connection. */
export class InstanceOAuthClientRefusedError extends Error {
  constructor(
    readonly catalogId: string,
    reason: string,
  ) {
    super(`[connectors] the OAuth client declared for "${catalogId}" is not used: ${reason}`);
    this.name = "InstanceOAuthClientRefusedError";
  }
}

let _declared = new Map<string, DeclaredClient>();
let _published: PublishedServersReader | null = null;

/**
 * The env var an OAuth client's secret falls back to: the catalog id
 * upper-cased with every non-alphanumeric run collapsed to `_`, then
 * `_CLIENT_SECRET`. `com.example/mcp` reads `COM_EXAMPLE_MCP_CLIENT_SECRET`.
 */
export function oauthClientSecretEnvVar(catalogId: string): string {
  return `${catalogId
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_|_$/g, "")}_CLIENT_SECRET`;
}

/**
 * Resolve every declared client, and wire the reader that decides, per
 * connection, which URL each serves.
 *
 * Throws when a declared client has no `clientId` or no secret (declared or from
 * its env var): a deploy that names a client means to serve it, and finding out at
 * the first sign-in is later than it needs to be. A blank value counts as
 * absent, because a templated deploy renders an unset value to `""`. Reads no
 * catalog: a catalog unreachable at boot must not stop the instance.
 */
export function declareInstanceOAuthClients(published: PublishedServersReader): void {
  const declared = new Map<string, DeclaredClient>();
  for (const [catalogId, decl] of Object.entries(declaredOAuthClients() ?? {})) {
    const clientId = decl.clientId?.trim();
    if (!clientId) {
      throw new Error(
        `[instance-oauth-clients] connectors.oauthClients["${catalogId}"] has no clientId`,
      );
    }
    const envVar = oauthClientSecretEnvVar(catalogId);
    const clientSecret = decl.clientSecret?.trim() || process.env[envVar]?.trim();
    if (!clientSecret) {
      throw new Error(
        `[instance-oauth-clients] connectors.oauthClients["${catalogId}"] has no clientSecret, ` +
          `declared or in ${envVar}`,
      );
    }
    declared.set(catalogId, { clientId, clientSecret });
  }
  _declared = declared;
  _published = published;
}

/** Whether the operator declared an OAuth client for a catalog id. */
export function isInstanceOAuthClientDeclared(catalogId: string): boolean {
  return _declared.has(catalogId);
}

/**
 * The instance OAuth client for `catalogId`, for a connection at `url`.
 *
 * Throws {@link InstanceOAuthClientRefusedError} unless the configured catalogs
 * publish `catalogId` as `auth: static` at exactly one URL, and that URL is
 * `url`; and a plain `Error` when no client is declared for the id.
 */
export async function resolveInstanceOAuthClient(
  catalogId: string,
  url: string,
): Promise<InstanceOAuthClient> {
  const declared = _declared.get(catalogId);
  if (!declared) {
    throw new Error(
      `[connectors] no OAuth client is declared for "${catalogId}" — ` +
        "declare it in connectors.oauthClients and restart",
    );
  }
  const published = await publishedUrl(catalogId);
  if (!sameRemoteUrl(url, published)) {
    throw new InstanceOAuthClientRefusedError(
      catalogId,
      `the catalogs publish it at ${published}, not ${url}; reinstall the connector from the catalog`,
    );
  }
  return { catalogId, ...declared, url: published };
}

/** The one URL the configured catalogs publish for `catalogId`, or a refusal saying why not. */
async function publishedUrl(catalogId: string): Promise<string> {
  const refuse = (reason: string): never => {
    log.warn(`[instance-oauth-clients] "${catalogId}" refused: ${reason}`);
    throw new InstanceOAuthClientRefusedError(catalogId, reason);
  };
  if (!_published) return refuse("no catalog reader is wired");
  let published: PublishedServers;
  try {
    published = await _published(catalogId);
  } catch (err) {
    return refuse(`the catalogs cannot be read (${err instanceof Error ? err.message : err})`);
  }
  if (published.unreadable.length > 0) {
    return refuse(`a publication cannot be read: ${published.unreadable.join(", ")}`);
  }
  if (published.records.length === 0) return refuse("no configured catalog publishes it");
  const urls: string[] = [];
  for (const { address, detail, refused } of published.records) {
    if (refused) return refuse(`${address} publishes a record the safety check refuses`);
    const entry = serverDetailToCatalogEntry(detail);
    if (entry?.auth !== "static") {
      return refuse(`${address} does not publish it as an auth: static remote server`);
    }
    if (!urls.some((u) => sameRemoteUrl(u, entry.url))) urls.push(entry.url);
  }
  if (urls.length > 1)
    return refuse(`the catalogs publish it at different URLs: ${urls.join(", ")}`);
  return urls[0] as string;
}

/** Test-only. Forget every declared client and the reader. */
export function _resetInstanceOAuthClientsForTest(): void {
  _declared = new Map();
  _published = null;
}
