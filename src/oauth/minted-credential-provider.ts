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
 *  provider: "minted"; config: { audience, scope, tokenUrl?, principal? } }`. */
export const MINTED_PROVIDER = "minted";

/** The `principal` a minted source may declare: its tokens name the person each call acts for. */
export const USER_PRINCIPAL = "user";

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
   * The person the current request acts for, read at send time. Without it a
   * `principal: "user"` source refuses to build: no source may mint a token
   * naming no one in place of one naming a person.
   */
  callingUser?: CallingUserResolver;
  /** The token cache. Defaults to the process-wide one. */
  cache?: () => ServiceTokenCache;
}

/** Read `config.principal`: absent is the workspace, `"user"` the calling person, anything else a config error. */
function readPrincipal(config: Record<string, unknown>): "workspace" | "user" {
  const { principal } = config;
  if (principal === undefined) return "workspace";
  if (principal === USER_PRINCIPAL) return "user";
  throw new Error(
    `minted transport credential: \`principal\` must be "${USER_PRINCIPAL}" or absent (got ${JSON.stringify(principal)})`,
  );
}

/** The settings a minted credential is built from, validated: each missing or malformed one throws, naming it. */
function readMintedConfig(
  workspaceId: string | undefined,
  config: Record<string, unknown>,
): {
  workspace: string;
  tokenUrl: string;
  audience: string;
  scope: string;
  principal: "workspace" | "user";
} {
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
  return { workspace: workspaceId, tokenUrl, audience, scope, principal: readPrincipal(config) };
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
 * `config`: `{ audience: string; scope: string; tokenUrl?: string; principal?: "user" }`.
 * The authorizer token endpoint resolves via `resolveAuthorizerTokenUrl`: the
 * config's `tokenUrl`, else `NB_FLEET_AUTHORIZER_TOKEN_URL`. Workspace comes from
 * the connection (the dimension the token is scoped to), NOT from config.
 *
 * `principal: "user"` makes each call's token also name the person it acts for
 * (`createMintingFetch`'s `callingUser`). It is read only from this config,
 * which comes from the operator's catalog entry, so no tool call can set it.
 */
export function createMintedCredentialProvider(
  deps: MintedProviderDeps = {},
): TransportCredentialProvider {
  return {
    credentialFor(
      workspaceId: string | undefined,
      config: Record<string, unknown>,
    ): TransportCredential {
      const { workspace, tokenUrl, audience, scope, principal } = readMintedConfig(
        workspaceId,
        config,
      );
      if (principal === "user" && !deps.callingUser) {
        throw new Error(
          'minted transport credential with `principal: "user"` needs the runtime to resolve the calling person; none is registered',
        );
      }
      const fetch = createMintingFetch({
        cache: (deps.cache ?? getDefaultServiceTokenCache)(),
        tokenUrl,
        workspace,
        audience,
        scope,
        ...(principal === "user" && deps.callingUser ? { callingUser: deps.callingUser } : {}),
      }) as FetchLike;
      return { fetch };
    },
  };
}

/**
 * Register the built-in credential providers. Called once at the composition
 * root (`Runtime.start`), which passes the calling-person resolver a
 * `principal: "user"` source needs. Idempotent.
 */
export function registerBuiltinCredentialProviders(deps: MintedProviderDeps = {}): void {
  registerCredentialProvider(MINTED_PROVIDER, createMintedCredentialProvider(deps));
}
