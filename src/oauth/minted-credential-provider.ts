import type { FetchLike } from "@modelcontextprotocol/server";
import type { RemoteTransportConfig } from "../connectors/runtime/types.ts";
import {
  registerCredentialProvider,
  type TransportCredential,
  type TransportCredentialProvider,
} from "../tools/credential-provider.ts";
import {
  type CallingUserResolver,
  createMintingFetch,
  getDefaultServiceTokenCache,
  resolveAuthorizerTokenUrl,
  type ServiceTokenCache,
} from "./tenant-key-mint.ts";

/** The provider name a catalog/source auth config selects: `{ type: "provider";
 *  provider: "minted"; config: { audience, scope, tokenUrl? } }`. */
export const MINTED_PROVIDER = "minted";

/**
 * Whether a transport is the operator-provisioned fleet rail — the one carrying
 * the catalog provenance that `validateConnectorUrl`'s `fleetInternal` exception
 * assumes (in-cluster `.svc` over plain HTTP).
 *
 * Keyed on the provider NAME, deliberately, not on `auth.type === "provider"`:
 * that kind is not synonymous with "minted". A brokered connector names a
 * credential provider too, but its URL comes from the
 * vendor's API response and is persisted into tenant state, so it carries none of
 * the provenance the exception rests on.
 */
export function isMintedFleetSource(config: RemoteTransportConfig | undefined): boolean {
  return config?.auth?.type === "provider" && config.auth.provider === MINTED_PROVIDER;
}

/** What the composition root supplies the minting provider. */
export interface MintedProviderDeps {
  /**
   * The person the current request acts for, read at send time. Without it
   * every token names no one.
   */
  callingUser?: CallingUserResolver;
  /** The token cache. Defaults to the process-wide one. */
  cache?: () => ServiceTokenCache;
}

/** The settings a minted credential is built from, validated: each missing or malformed one throws, naming it. */
function readMintedConfig(
  workspaceId: string | undefined,
  config: Record<string, unknown>,
): { workspace: string; tokenUrl: string; audience: string; scope: string } {
  if (!workspaceId) {
    throw new Error(
      "minted transport credential requires a workspaceId (the connection's workspace dimension)",
    );
  }
  if (config === null || typeof config !== "object") {
    throw new Error(
      "minted transport credential requires a config object ({ audience, scope }); got a `provider` auth with no `config`",
    );
  }
  const tokenUrl = resolveAuthorizerTokenUrl(
    typeof config.tokenUrl === "string" ? config.tokenUrl : undefined,
  );
  if (!tokenUrl) {
    throw new Error(
      "minted transport credential requires the authorizer token endpoint (set NB_FLEET_AUTHORIZER_TOKEN_URL)",
    );
  }
  const { audience, scope } = config;
  if (typeof audience !== "string" || audience.length === 0) {
    throw new Error("minted transport credential requires a string `audience` in config");
  }
  if (typeof scope !== "string" || scope.length === 0) {
    throw new Error("minted transport credential requires a string `scope` in config");
  }
  return { workspace: workspaceId, tokenUrl, audience, scope };
}

/**
 * The platform minting provider. Mints a short-lived, workspace-scoped service
 * token against the fleet authorizer and attaches it as the transport's `fetch`
 * (re-minted on expiry / 401). This is the thin adapter that keeps the kernel's
 * generic transport seam ignorant of the NimbleBrain mint protocol — the mint
 * machinery (`tenant-key-mint.ts`) stays a kernel capability (the host artifact
 * read path uses it too), but `remote-transport.ts` reaches it only through this
 * registered provider, never by import.
 *
 * `config`: `{ audience: string; scope: string; tokenUrl?: string }`.
 * The authorizer token endpoint resolves via `resolveAuthorizerTokenUrl`: the
 * config's `tokenUrl`, else `NB_FLEET_AUTHORIZER_TOKEN_URL`. Workspace comes from
 * the connection (the dimension the token is scoped to), NOT from config.
 *
 * A request that acts for a person names them (`createMintingFetch`'s
 * `callingUser`); the authorizer decides whether the audience receives them.
 */
export function createMintedCredentialProvider(
  deps: MintedProviderDeps = {},
): TransportCredentialProvider {
  return {
    credentialFor(
      workspaceId: string | undefined,
      config: Record<string, unknown>,
    ): TransportCredential {
      const { workspace, tokenUrl, audience, scope } = readMintedConfig(workspaceId, config);
      const fetch = createMintingFetch({
        cache: (deps.cache ?? getDefaultServiceTokenCache)(),
        tokenUrl,
        workspace,
        audience,
        scope,
        ...(deps.callingUser ? { callingUser: deps.callingUser } : {}),
      }) as FetchLike;
      return { fetch };
    },
  };
}

/**
 * Register the built-in credential providers. Called once at the composition
 * root (`Runtime.start`), which passes the calling-person resolver. Idempotent.
 */
export function registerBuiltinCredentialProviders(deps: MintedProviderDeps = {}): void {
  registerCredentialProvider(MINTED_PROVIDER, createMintedCredentialProvider(deps));
}
