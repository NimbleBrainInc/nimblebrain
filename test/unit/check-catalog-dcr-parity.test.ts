import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auth } from "@modelcontextprotocol/client";
import { checkEntry } from "../../scripts/check-catalog-dcr.ts";
import { WorkspaceOAuthProvider } from "../../src/tools/workspace-oauth-provider.ts";
import {
  installTestCredentialStore,
  resetTestCredentialStore,
} from "../helpers/credential-store.ts";
import { seedWorkspaceRoot } from "../helpers/test-workspace.ts";

/**
 * The catalog probe is only worth running if it sends the authorize request a
 * person's sign-in sends. Both build it with `buildSignInAuthorizeRequest`, but
 * each reaches that function its own way: sign-in through the MCP SDK's
 * `auth()`, which resolves the scope, and the probe through its own call to
 * `startAuthorization`, with a copy of the scope rule the SDK does not export.
 * These cases run both against one fake vendor and compare the requests, so a
 * change to either path that the other does not follow fails here.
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
    resetTestCredentialStore();
    rmSync(workDir, { recursive: true, force: true });
  });

  interface Case {
    name: string;
    /** What the vendor's metadata advertises. */
    advertised: string[];
    /** The scope the vendor's 401 asks for, if it names one. */
    challenge?: string;
    requiredScopes?: string[];
    additionalAuthorizationParams?: Record<string, string>;
  }

  const CASES: Case[] = [
    {
      name: "an OpenID Connect server, nothing configured",
      advertised: ["openid", "email", "read", "offline_access"],
      challenge: "read",
    },
    {
      name: "a server with no OpenID Connect, nothing configured",
      advertised: ["read", "write"],
      challenge: "read write",
    },
    {
      name: "an OpenID Connect server that names no scope",
      advertised: ["openid", "email"],
    },
    {
      name: "configured scopes without openid, with offline_access",
      advertised: ["openid", "read", "offline_access"],
      challenge: "read",
      requiredScopes: ["read", "offline_access"],
    },
    {
      name: "configured scopes with openid",
      advertised: ["openid", "read"],
      challenge: "read write",
      requiredScopes: ["openid", "read"],
    },
    {
      name: "configured scopes narrower than a challenge that carries offline_access",
      advertised: ["openid", "read", "offline_access"],
      challenge: "read offline_access",
      requiredScopes: ["read"],
    },
    {
      name: "an entry's own prompt and parameter, with a configured offline_access",
      advertised: ["openid", "read", "offline_access"],
      challenge: "read",
      requiredScopes: ["openid", "read", "offline_access"],
      additionalAuthorizationParams: { prompt: "select_account", audience: "mcp" },
    },
    {
      name: "an entry's own parameter on an OpenID Connect server",
      advertised: ["openid", "email", "read"],
      challenge: "read",
      additionalAuthorizationParams: { access_type: "offline" },
    },
  ];

  /** A vendor that registers any client and sends every authorize request to its sign-in page. */
  function vendor(c: Case) {
    const authorized: URL[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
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
      if (url.pathname === "/register") {
        return Response.json({ client_id: "registered-client", redirect_uris: [REDIRECT] });
      }
      if (url.pathname === "/authorize") {
        authorized.push(url);
        return new Response(null, { status: 302, headers: { location: `${ISSUER}/login` } });
      }
      if (url.pathname === "/mcp") {
        return new Response(null, {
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

  /** The request a person's sign-in is sent to, built by the SDK's `auth()` and the provider. */
  async function signInRequest(c: Case, fetchImpl: typeof fetch): Promise<URL> {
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
    try {
      // What the transport does on a 401: `auth()` with the challenge's scope.
      await auth(provider, {
        serverUrl: `${ISSUER}/mcp`,
        ...(c.challenge ? { scope: c.challenge } : {}),
        fetchFn: fetchImpl,
      });
    } catch {
      // The SDK's UnauthorizedError, once the flow waits on the browser.
    } finally {
      provider.abandonPendingFlow();
    }
    return new URL(offered[0] ?? "http://missing.invalid/");
  }

  test.each(CASES)("$name", async (c) => {
    const v = vendor(c);
    globalThis.fetch = v.fetchImpl;

    const signIn = await signInRequest(c, v.fetchImpl);
    expect(signIn.pathname).toBe("/authorize");

    v.authorized.length = 0;
    const result = await checkEntry(
      {
        name: "com.example/mcp",
        description: "dcr vendor",
        version: "1.0.0",
        remotes: [{ type: "streamable-http", url: `${ISSUER}/mcp` }],
        _meta: {
          "ai.nimblebrain/connector": {
            auth: "dcr",
            ...(c.requiredScopes ? { requiredScopes: c.requiredScopes } : {}),
            ...(c.additionalAuthorizationParams
              ? { additionalAuthorizationParams: c.additionalAuthorizationParams }
              : {}),
          },
        },
      } as Parameters<typeof checkEntry>[0],
      REDIRECT,
    );
    expect(result.pass).toBe(true);

    // The probe's last request is the one a person's sign-in sends: step 6's
    // where sign-in joins `login`, and step 5's where it joins nothing.
    const probed = v.authorized.at(-1);
    expect(probed).toBeDefined();
    expect(comparable(probed as URL)).toEqual(comparable(signIn));
  });
});
