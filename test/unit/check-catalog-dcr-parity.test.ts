import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { checkEntry } from "../../scripts/check-catalog-dcr.ts";
import { serverDetailToCatalogEntry } from "../../src/connectors/catalog/projection.ts";
import type { ServerDetail } from "../../src/connectors/catalog/server-detail.ts";
import {
  catalogTransportOptions,
  setInBandAuthErrorsCatalog,
} from "../../src/connectors/runtime/in-band-auth-errors.ts";
import { slugifyServerName } from "../../src/connectors/runtime/paths.ts";
import { createRemoteTransport } from "../../src/tools/remote-transport.ts";
import { WorkspaceOAuthProvider } from "../../src/tools/workspace-oauth-provider.ts";
import {
  installTestCredentialStore,
  resetTestCredentialStore,
} from "../helpers/credential-store.ts";
import { seedWorkspaceRoot } from "../helpers/test-workspace.ts";

/**
 * The catalog probe is only worth running if it sends the authorize request a
 * person's sign-in sends. Both build it with `buildSignInAuthorizeRequest`, but
 * each reaches that function its own way. Sign-in reaches it through the
 * connection's transport, which decides whether the server's 401 is seen at
 * all, and the MCP SDK's `auth()`, which resolves the scope. The probe reaches
 * it through its own discovery and its own call to `startAuthorization`, with
 * a copy of the transport's rule and of the scope rule the SDK does not
 * export. These cases run both against one fake vendor and compare the
 * requests, so a change to either path that the other does not follow fails
 * here.
 */
describe("the catalog probe sends sign-in's authorize request", () => {
  const WS = "ws_0076759dbbe19fcc";
  const REDIRECT = "https://nb.example.com/v1/mcp-auth/callback";
  const ISSUER = "http://localhost:39991";
  /** Fresh on every request, or the registered client's, so never compared. */
  const PER_REQUEST = new Set(["state", "code_challenge", "client_id"]);

  const origFetch = globalThis.fetch;
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "nb-probe-parity-"));
    seedWorkspaceRoot(workDir, WS);
    installTestCredentialStore(workDir);
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    setInBandAuthErrorsCatalog(null);
    resetTestCredentialStore();
    rmSync(workDir, { recursive: true, force: true });
  });

  interface Case {
    name: string;
    /** What the authorization server's metadata advertises. */
    advertised: string[];
    /** The scopes the server's protected-resource metadata names, if it publishes any. */
    resourceScopes?: string[];
    /** The scope the server's own 401 asks for, if it names one. */
    challenge?: string;
    /** Secret headers the entry binds, which make its connection send its first request. */
    secretHeaders?: Record<string, { ref: "credential"; key: string }>;
    /**
     * The body of the 401 that answers a POST fails as it is read, as a
     * connection reset after the headers does. A POST is the request that
     * carries `initialize`, the one whose 401 sign-in and the probe read.
     */
    challengeBodyBreaks?: true;
    requiredScopes?: string[];
    additionalAuthorizationParams?: Record<string, string>;
  }

  const CASES: Case[] = [
    {
      name: "an OpenID Connect server, nothing configured",
      advertised: ["openid", "email", "read", "offline_access"],
      resourceScopes: ["read"],
    },
    {
      name: "a server with no OpenID Connect, nothing configured",
      advertised: ["read", "write"],
      resourceScopes: ["read", "write"],
    },
    {
      name: "an OpenID Connect server that names no scope",
      advertised: ["openid", "email"],
    },
    {
      // An OAuth-only connection's transport answers the tokenless request
      // itself, so the server's 401 reaches no one and its scope is on neither
      // request, nor are the identity scopes that join a scope.
      name: "a scope only the server's own 401 names, which an OAuth-only sign-in never receives",
      advertised: ["openid", "email", "read", "offline_access"],
      challenge: "read",
    },
    {
      name: "an entry that binds secret headers, whose sign-in receives the server's 401",
      advertised: ["openid", "email", "read", "offline_access"],
      challenge: "read",
      secretHeaders: { "X-Api-Key": { ref: "credential", key: "example_key" } },
    },
    {
      // The challenge is in the headers, so both keep it.
      name: "an entry that binds secret headers, whose server's 401 breaks off after its headers",
      advertised: ["openid", "email", "read", "offline_access"],
      challenge: "read",
      secretHeaders: { "X-Api-Key": { ref: "credential", key: "example_key" } },
      challengeBodyBreaks: true,
    },
    {
      name: "configured scopes without openid, with offline_access",
      advertised: ["openid", "read", "offline_access"],
      resourceScopes: ["read"],
      requiredScopes: ["read", "offline_access"],
    },
    {
      name: "configured scopes with openid",
      advertised: ["openid", "read"],
      resourceScopes: ["read", "write"],
      requiredScopes: ["openid", "read"],
    },
    {
      name: "configured scopes narrower than resource metadata that carries offline_access",
      advertised: ["openid", "read", "offline_access"],
      resourceScopes: ["read", "offline_access"],
      requiredScopes: ["read"],
    },
    {
      // The SDK falls back to the configured scopes, joins the advertised
      // `offline_access`, and pairs it with `prompt=consent`.
      name: "configured scopes where discovery names none, on a server that advertises offline_access",
      advertised: ["openid", "read", "offline_access"],
      requiredScopes: ["read"],
    },
    {
      name: "an entry's own prompt and parameter, with a configured offline_access",
      advertised: ["openid", "read", "offline_access"],
      resourceScopes: ["read"],
      requiredScopes: ["openid", "read", "offline_access"],
      additionalAuthorizationParams: { prompt: "select_account", audience: "mcp" },
    },
    {
      name: "an entry's own parameter on an OpenID Connect server",
      advertised: ["openid", "email", "read"],
      resourceScopes: ["read"],
      additionalAuthorizationParams: { access_type: "offline" },
    },
  ];

  /** The catalog entry a case describes. */
  function entryFor(c: Case): ServerDetail {
    return {
      name: "com.example/mcp",
      description: "dcr vendor",
      version: "1.0.0",
      remotes: [{ type: "streamable-http", url: `${ISSUER}/mcp` }],
      _meta: {
        "ai.nimblebrain/connector": {
          auth: "dcr",
          ...(c.secretHeaders ? { secretHeaders: c.secretHeaders } : {}),
          ...(c.requiredScopes ? { requiredScopes: c.requiredScopes } : {}),
          ...(c.additionalAuthorizationParams
            ? { additionalAuthorizationParams: c.additionalAuthorizationParams }
            : {}),
        },
      },
    } as ServerDetail;
  }

  /** A vendor that registers any client and sends every authorize request to its sign-in page. */
  function vendor(c: Case) {
    const authorized: URL[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      const method = input instanceof Request ? input.method : (init?.method ?? "GET");
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/authorize`,
          token_endpoint: `${ISSUER}/token`,
          registration_endpoint: `${ISSUER}/register`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          scopes_supported: c.advertised,
        });
      }
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp" && c.resourceScopes) {
        return Response.json({
          resource: `${ISSUER}/mcp`,
          authorization_servers: [ISSUER],
          scopes_supported: c.resourceScopes,
        });
      }
      if (url.pathname === "/register") {
        return Response.json({ client_id: "registered-client", redirect_uris: [REDIRECT] });
      }
      if (url.pathname === "/authorize") {
        authorized.push(url);
        return new Response(null, { status: 302, headers: { location: `${ISSUER}/login` } });
      }
      if (url.pathname === "/mcp") {
        const body =
          c.challengeBodyBreaks && method === "POST"
            ? new ReadableStream<Uint8Array>({
                start: (controller) => controller.error(new Error("connection reset")),
              })
            : null;
        return new Response(body, {
          status: 401,
          headers: c.challenge ? { "www-authenticate": `Bearer scope="${c.challenge}"` } : {},
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    return { fetchImpl, authorized };
  }

  /** A request's parameters that are the same on every request for one entry. */
  function comparable(url: URL): Record<string, string> {
    return Object.fromEntries([...url.searchParams].filter(([key]) => !PER_REQUEST.has(key)));
  }

  /**
   * The request a person's sign-in is sent to: the entry's connection, started
   * on the transport its catalog entry gives it, so the SDK's `auth()` runs
   * with what that transport's 401 carries, and the provider builds the request.
   */
  async function signInRequest(c: Case): Promise<URL> {
    const entry = entryFor(c);
    const catalogEntry = serverDetailToCatalogEntry(entry);
    if (!catalogEntry) throw new Error("the case's entry is not a catalog entry");
    setInBandAuthErrorsCatalog(async () => [catalogEntry]);
    const url = new URL(`${ISSUER}/mcp`);
    const { requireCredential } = await catalogTransportOptions({
      url: url.href,
      serverName: slugifyServerName(entry.name),
    });
    const offered: string[] = [];
    const provider = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: WS },
      serverName: "crm",
      callbackUrl: REDIRECT,
      allowInsecureRemotes: true,
      ...(c.requiredScopes ? { scopes: c.requiredScopes } : {}),
      ...(c.additionalAuthorizationParams
        ? { additionalAuthorizationParams: c.additionalAuthorizationParams }
        : {}),
      onInteractiveAuthRequired: (url) => offered.push(url),
    });
    provider.setInteractiveAuthAllowed(true);
    const transport = await createRemoteTransport(url, undefined, provider, {
      allowInsecure: true,
      ...(requireCredential ? { requireCredential } : {}),
    });
    const client = new Client({ name: "parity", version: "1.0.0" });
    try {
      await client.connect(transport);
    } catch {
      // The SDK's UnauthorizedError, once the flow waits on the browser.
    } finally {
      provider.abandonPendingFlow();
      await client.close().catch(() => {});
    }
    return new URL(offered[0] ?? "http://missing.invalid/");
  }

  test.each(CASES)("$name", async (c) => {
    const v = vendor(c);
    globalThis.fetch = v.fetchImpl;

    const signIn = await signInRequest(c);
    expect(signIn.pathname).toBe("/authorize");

    v.authorized.length = 0;
    const result = await checkEntry(entryFor(c), REDIRECT);
    expect(result.pass).toBe(true);

    // The probe's last request is the one a person's sign-in sends: step 6's
    // where sign-in joins `login`, and step 5's where it joins nothing.
    const probed = v.authorized.at(-1);
    expect(probed).toBeDefined();
    expect(comparable(probed as URL)).toEqual(comparable(signIn));
  });
});
