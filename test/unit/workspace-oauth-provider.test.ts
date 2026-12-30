import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refreshAuthorization } from "@modelcontextprotocol/client";
import type { OAuthClientInformationFull, OAuthTokens } from "@modelcontextprotocol/server";
import { log } from "../../src/observability/log.ts";
import { requireCredentialStore, setCredentialStore } from "../../src/tools/credential-store.ts";
import {
  createCredentialStore,
  registerBuiltinCredentialStoreBackends,
} from "../../src/tools/credential-store-backend.ts";
import {
  clearMcpOAuthAuthLost,
  hasMcpOAuthAuthLost,
  mcpOAuthKey,
} from "../../src/tools/mcp-oauth-records.ts";
import { takeFallback } from "../../src/tools/oauth-flow-registry.ts";
import { WorkspaceOAuthProvider } from "../../src/tools/workspace-oauth-provider.ts";
import { WorkspaceContext } from "../../src/workspace/context.ts";
import {
  installTestCredentialStore,
  resetTestCredentialStore,
} from "../helpers/credential-store.ts";
import { fakeFetch } from "../helpers/fake-fetch.ts";
import { seedWorkspaceRoot } from "../helpers/test-workspace.ts";

// Bun.serve-based cases (headless single-hop, headless multi-hop, interactive
// 302, interactive 200, SSRF block) live in
// `test/integration/workspace-oauth-provider.test.ts`, per AGENTS.md:
// "If a test calls Runtime.start(), startServer(), Bun.serve(), or
//  spawnSync(), it belongs in test/integration/."
// This unit file covers record roundtrips through the credential store and
// `awaitPendingFlow` guards that don't need a real HTTP target.

const CALLBACK = "http://localhost:27247/v1/mcp-auth/callback";

/** The store the provider actually wrote through — asserted against directly. */
const store = () => requireCredentialStore();

afterEach(() => {
  resetTestCredentialStore();
});

function makeProvider(serverName = "test-srv"): WorkspaceOAuthProvider {
  return new WorkspaceOAuthProvider({
    owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
    serverName,
    callbackUrl: CALLBACK,
  });
}

describe("WorkspaceOAuthProvider — record roundtrips", () => {
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "nb-oauth-test-"));
    seedWorkspaceRoot(workDir, "ws_005820c54ca342ad");
    seedWorkspaceRoot(workDir, "ws_0076759dbbe19fcc");
    seedWorkspaceRoot(workDir, "ws_007ea582fef093fa");
    installTestCredentialStore(workDir);
  });

  it("roundtrips client information via files", async () => {
    const p = makeProvider();
    const info: OAuthClientInformationFull = {
      client_id: "cid-123",
      redirect_uris: [CALLBACK],
    };
    await p.saveClientInformation(info);

    const read = await p.clientInformation();
    expect(read).toEqual(info);

    // Second provider instance (no in-memory cache) should see the file
    const p2 = makeProvider();
    const read2 = await p2.clientInformation();
    expect(read2).toEqual(info);
  });

  it("roundtrips tokens via files", async () => {
    const p = makeProvider();
    const tokens: OAuthTokens = {
      access_token: "acc",
      token_type: "Bearer",
      refresh_token: "ref",
      expires_in: 3600,
    };
    await p.saveTokens(tokens);

    const p2 = makeProvider();
    const read = await p2.tokens();
    expect(read).toEqual(tokens);
  });

  it("verifier roundtrip + codeVerifier missing throws", async () => {
    const p = makeProvider();
    await p.saveCodeVerifier("pkce-verifier-xyz");
    expect(await p.codeVerifier()).toBe("pkce-verifier-xyz");

    await p.invalidateCredentials("verifier");
    await expect(p.codeVerifier()).rejects.toThrow(/verifier missing/);
  });

  it("invalidateCredentials removes tokens but keeps client info on 'tokens' scope", async () => {
    const p = makeProvider();
    await p.saveClientInformation({ client_id: "cid", redirect_uris: [CALLBACK] });
    await p.saveTokens({ access_token: "a", token_type: "Bearer" });

    await p.invalidateCredentials("tokens");

    const p2 = makeProvider();
    expect(await p2.tokens()).toBeUndefined();
    expect(await p2.clientInformation()).toBeDefined();
  });

  it("clientInformation honors a drifted client on the silent path, re-registers only on user-initiated reauth", async () => {
    // A DCR client was registered when the callback host was X; the canonical
    // host later drifted to Y. The registration is durable identity — silent
    // refresh reuses its client_id (no redirect_uri sent) — so a BACKGROUND read
    // must NOT discard it. Discarding orphaned the refresh token and forced a
    // headless interactive flow that timed out (the connector.crashed loop). Only a
    // user-initiated interactive reauth re-registers against the current host.
    const stalePath = "http://localhost:27247/v1/mcp-auth/callback";
    const livePath = "https://nb.example.com/v1/mcp-auth/callback";

    // Provider 1 registers a client against the (soon-to-be-stale) redirect_uri.
    const p1 = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "drift-srv",
      callbackUrl: stalePath,
    });
    await p1.saveClientInformation({ client_id: "cid-stale", redirect_uris: [stalePath] });
    expect(await p1.clientInformation()).toBeDefined();

    // Provider 2 (fresh process, current deploy, BACKGROUND/silent context): the
    // host drifted, but the stored client is HONORED so refresh keeps working —
    // returned, and left on disk.
    const p2 = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "drift-srv",
      callbackUrl: livePath,
    });
    expect((await p2.clientInformation())?.client_id).toBe("cid-stale");

    // Provider 3 with interactive armed (a user clicked Reconnect): the drift IS
    // resolved by re-registering against the current host — drop the stale client
    // and return undefined so the SDK runs a fresh DCR.
    const p3 = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "drift-srv",
      callbackUrl: livePath,
    });
    p3.setInteractiveAuthAllowed(true);
    expect(await p3.clientInformation()).toBeUndefined();
  });

  it("clientInformation accepts a cached client with multiple redirect_uris when one matches the current callback", async () => {
    // Defensive — some authorization servers seed multiple URIs on a
    // single client (test + prod). Don't false-positive drift when the
    // current callback is on the list, just not first.
    const cb = "https://nb.example.com/v1/mcp-auth/callback";
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "multi-uri",
      callbackUrl: cb,
    });
    await p.saveClientInformation({
      client_id: "cid-multi",
      redirect_uris: ["https://other.example.com/cb", cb],
    });
    expect(await p.clientInformation()).toBeDefined();
  });

  it("records land in the credential store at the owner's scope, and nothing under credentials/mcp-oauth/", async () => {
    const p = makeProvider("my-server");
    const tokens: OAuthTokens = { access_token: "a", token_type: "Bearer" };
    await p.saveTokens(tokens);

    const stored = await store().get(
      { kind: "workspace", wsId: "ws_0076759dbbe19fcc" },
      mcpOAuthKey("my-server", "tokens"),
      { caller: "test", purpose: "assert" },
    );
    expect(JSON.parse(stored?.reveal() ?? "null")).toEqual(tokens);
    expect(
      existsSync(join(workDir, "workspaces", "ws_0076759dbbe19fcc", "credentials", "mcp-oauth")),
    ).toBe(false);
  });

  it("awaitPendingFlow without state() throws (no active flow)", async () => {
    const p = makeProvider();
    await expect(p.awaitPendingFlow()).rejects.toThrow(/no active flow/i);
  });
});

describe("WorkspaceOAuthProvider — user-scoped persistence", () => {
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "nb-oauth-user-"));
    seedWorkspaceRoot(workDir, "ws_005820c54ca342ad");
    seedWorkspaceRoot(workDir, "ws_0076759dbbe19fcc");
    seedWorkspaceRoot(workDir, "ws_007ea582fef093fa");
    installTestCredentialStore(workDir);
  });

  function userProvider(userId: string, serverName = "test-srv"): WorkspaceOAuthProvider {
    return new WorkspaceOAuthProvider({
      owner: { type: "user", userId },
      serverName,
      callbackUrl: CALLBACK,
    });
  }

  it("rejects malformed user id at construction", () => {
    expect(() => userProvider("../escape")).toThrow(/invalid owner id/);
    expect(() => userProvider("with/slash")).toThrow(/invalid owner id/);
    expect(() => userProvider("..")).toThrow(/invalid owner id/);
    expect(() => userProvider(".")).toThrow(/invalid owner id/);
    expect(() => userProvider("")).toThrow(/invalid owner id/);
    expect(() => userProvider("a".repeat(129))).toThrow(/invalid owner id/);
  });

  it("tokens land at user scope — entirely outside the workspaces tree", async () => {
    const a = userProvider("usr_alice", "granola");
    const tokens: OAuthTokens = { access_token: "alice-token", token_type: "Bearer" };
    await a.saveTokens(tokens);

    const key = mcpOAuthKey("granola", "tokens");
    const atUser = await store().get({ kind: "user", userId: "usr_alice" }, key, {
      caller: "test",
      purpose: "assert",
    });
    expect(JSON.parse(atUser?.reveal() ?? "null")).toEqual(tokens);

    // Per-user tokens MUST NOT live at workspace scope. The whole point of
    // user scope is "not workspace-bound" — a token landing in the workspace
    // tree would be orphaned on workspace deletion.
    expect(
      await store().get({ kind: "workspace", wsId: "ws_0076759dbbe19fcc" }, key, {
        caller: "test",
        purpose: "assert",
      }),
    ).toBeNull();
  });

  it("two users store tokens independently — neither sees the other's", async () => {
    const a = userProvider("usr_alice", "granola");
    const b = userProvider("usr_bob", "granola");
    await a.saveTokens({ access_token: "alice-token", token_type: "Bearer" });
    await b.saveTokens({ access_token: "bob-token", token_type: "Bearer" });

    // Fresh providers (no in-memory cache) read from disk.
    const a2 = userProvider("usr_alice", "granola");
    const b2 = userProvider("usr_bob", "granola");
    expect((await a2.tokens())?.access_token).toBe("alice-token");
    expect((await b2.tokens())?.access_token).toBe("bob-token");
  });

  it("the client record is per-user — each user's DCR registration is independent", async () => {
    // Each user manages their own OAuth client identity ("Alice's
    // NimbleBrain client", "Bob's NimbleBrain client") rather than
    // sharing a workspace-level registration. This is correct OAuth
    // semantics for personal-scope: my Granola is mine.
    const a = userProvider("usr_alice", "granola");
    const aliceInfo: OAuthClientInformationFull = {
      client_id: "cid-alice",
      redirect_uris: [CALLBACK],
    };
    await a.saveClientInformation(aliceInfo);

    const b = userProvider("usr_bob", "granola");
    const bobInfo: OAuthClientInformationFull = {
      client_id: "cid-bob",
      redirect_uris: [CALLBACK],
    };
    await b.saveClientInformation(bobInfo);

    // Each user's client record is read back independently.
    const a2 = userProvider("usr_alice", "granola");
    const b2 = userProvider("usr_bob", "granola");
    expect((await a2.clientInformation())?.client_id).toBe("cid-alice");
    expect((await b2.clientInformation())?.client_id).toBe("cid-bob");

    // In the store: each lives at its own user scope.
    const stored = await store().get(
      { kind: "user", userId: "usr_alice" },
      mcpOAuthKey("granola", "client"),
      { caller: "test", purpose: "assert" },
    );
    expect(JSON.parse(stored?.reveal() ?? "null")).toEqual(aliceInfo);
  });

  it("invalidateCredentials('tokens') only clears the calling user's tokens", async () => {
    const a = userProvider("usr_alice", "granola");
    const b = userProvider("usr_bob", "granola");
    await a.saveTokens({ access_token: "alice-token", token_type: "Bearer" });
    await b.saveTokens({ access_token: "bob-token", token_type: "Bearer" });

    await a.invalidateCredentials("tokens");

    const a2 = userProvider("usr_alice", "granola");
    const b2 = userProvider("usr_bob", "granola");
    expect(await a2.tokens()).toBeUndefined();
    expect((await b2.tokens())?.access_token).toBe("bob-token");
  });

  it("getOwner returns the user-scope owner for user providers", () => {
    expect(userProvider("usr_alice").getOwner()).toEqual({
      type: "user",
      userId: "usr_alice",
    });
    expect(makeProvider().getOwner()).toEqual({
      type: "workspace",
      wsId: "ws_0076759dbbe19fcc",
    });
  });
});

describe("WorkspaceOAuthProvider — Track A: pre-registered client + scopes + extra params", () => {
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "nb-oauth-trackA-"));
    seedWorkspaceRoot(workDir, "ws_005820c54ca342ad");
    seedWorkspaceRoot(workDir, "ws_0076759dbbe19fcc");
    seedWorkspaceRoot(workDir, "ws_007ea582fef093fa");
    installTestCredentialStore(workDir);
  });

  it("clientInformation returns the static client when staticClient is set; saveClientInformation is a no-op", async () => {
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "hubspot",
      callbackUrl: CALLBACK,
      staticClient: {
        clientId: "static-cid",
        clientSecret: "static-secret",
        tokenEndpointAuthMethod: "client_secret_post",
      },
    });
    const info = await p.clientInformation();
    expect(info).toMatchObject({
      client_id: "static-cid",
      client_secret: "static-secret",
      redirect_uris: [CALLBACK],
    });

    // Stray DCR-style save MUST NOT overwrite the stored client record.
    await p.saveClientInformation({
      client_id: "should-not-persist",
      redirect_uris: [CALLBACK],
    });
    const stillStatic = await p.clientInformation();
    expect(stillStatic?.client_id).toBe("static-cid");

    // Nothing persisted either.
    expect(
      await store().get(
        { kind: "workspace", wsId: "ws_0076759dbbe19fcc" },
        mcpOAuthKey("hubspot", "client"),
        {
          caller: "test",
          purpose: "assert",
        },
      ),
    ).toBeNull();
  });

  it("clientMetadata.scope reflects the configured scopes (space-joined per RFC 6749)", () => {
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "gmail",
      callbackUrl: CALLBACK,
      scopes: [
        "https://www.googleapis.com/auth/gmail.readonly",
        "https://www.googleapis.com/auth/gmail.send",
      ],
    });
    expect(p.clientMetadata.scope).toBe(
      "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send",
    );
  });

  it("clientMetadata.client_name uses ownerDisplayName when provided (not the opaque wsId)", () => {
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_007f28a694754d35" },
      ownerDisplayName: "Engineering Team",
      serverName: "granola",
      callbackUrl: CALLBACK,
    });
    expect(p.clientMetadata.client_name).toBe("NimbleBrain - Engineering Team");
  });

  it("clientMetadata.client_name falls back to the raw wsId when no ownerDisplayName", () => {
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_007f28a694754d35" },
      serverName: "granola",
      callbackUrl: CALLBACK,
    });
    expect(p.clientMetadata.client_name).toBe("NimbleBrain - ws 007f28a694754d35");
  });

  it("clientMetadata.client_name uses ownerDisplayName for user-scoped owners too", () => {
    const p = new WorkspaceOAuthProvider({
      owner: { type: "user", userId: "user_01ABCDEF" },
      ownerDisplayName: "Mat's Workspace",
      serverName: "granola",
      callbackUrl: CALLBACK,
    });
    expect(p.clientMetadata.client_name).toBe("NimbleBrain - Mat s Workspace");
  });

  it("clientMetadata.client_name holds only letters, digits, spaces and hyphens, which a vendor's registration may require", () => {
    const named = (ownerDisplayName: string | undefined, brand = "NimbleBrain") =>
      new WorkspaceOAuthProvider({
        owner: { type: "user", userId: "user_01ABCDEF" },
        ...(ownerDisplayName ? { ownerDisplayName } : {}),
        clientIdentity: { name: brand },
        serverName: "granola",
        callbackUrl: CALLBACK,
      }).clientMetadata.client_name ?? "";
    for (const name of [
      named("R&D (EMEA) / Sales_Ops: Q4!"),
      named(undefined),
      named("Team", "Acme, Inc."),
      named("Café Zürich"),
      named("Studio ½"),
      named("Team Ⅲ"),
      named("🚀", "✨"),
    ]) {
      expect(name).toMatch(/^[\p{L}\p{Nd} -]+$/u);
    }
    expect(named("R&D (EMEA) / Sales_Ops: Q4!")).toBe("NimbleBrain - R D EMEA Sales Ops Q4");
    expect(named(undefined)).toBe("NimbleBrain - user user 01ABCDEF");
    expect(named("Team", "Acme, Inc.")).toBe("Acme Inc - Team");
    // Letters of any script stay: the name is for a person to read.
    expect(named("Café Zürich")).toBe("NimbleBrain - Café Zürich");
    // A name that is all punctuation leaves the brand alone, with no dangling separator.
    expect(named("***")).toBe("NimbleBrain");
    // A number that is not a decimal digit is not one a registration is sure to take.
    expect(named("Studio ½")).toBe("NimbleBrain - Studio");
    expect(named("Team Ⅲ")).toBe("NimbleBrain - Team");
    // Nothing left of either part: an empty name is refused too.
    expect(named("🚀", "✨")).toBe("MCP client");
  });

  it("clientMetadata carries NimbleBrain client_uri + logo_uri for consent-screen branding", () => {
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "granola",
      callbackUrl: CALLBACK,
    });
    expect(p.clientMetadata.client_uri).toBe("https://nimblebrain.ai");
    expect(p.clientMetadata.logo_uri).toBe(
      "https://static.nimblebrain.ai/logos/nimblebrain/light-128.png",
    );
  });

  it("clientMetadata takes client_name, client_uri and logo_uri from the brand identity", () => {
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_test" },
      ownerDisplayName: "Engineering Team",
      clientIdentity: {
        name: "ACME",
        clientUri: "https://acme.example",
        logoUri: "https://static.example.com/brands/acme/mark-128.png",
      },
      serverName: "granola",
      callbackUrl: CALLBACK,
    });
    expect(p.clientMetadata.client_name).toBe("ACME - Engineering Team");
    expect(p.clientMetadata.client_uri).toBe("https://acme.example");
    expect(p.clientMetadata.logo_uri).toBe("https://static.example.com/brands/acme/mark-128.png");
  });

  it("clientMetadata omits client_uri and logo_uri a brand does not set, rather than sending NimbleBrain's", () => {
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_test" },
      clientIdentity: { name: "ACME" },
      serverName: "granola",
      callbackUrl: CALLBACK,
    });
    expect(p.clientMetadata.client_name).toBe("ACME - ws test");
    expect("client_uri" in p.clientMetadata).toBe(false);
    expect("logo_uri" in p.clientMetadata).toBe(false);
  });

  it("clientMetadata default token_endpoint_auth_method = 'none' (DCR PKCE-only) when no staticClient", () => {
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "granola",
      callbackUrl: CALLBACK,
    });
    expect(p.clientMetadata.token_endpoint_auth_method).toBe("none");
  });

  it("clientMetadata default token_endpoint_auth_method = 'client_secret_post' when secret provided without override", () => {
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "hubspot",
      callbackUrl: CALLBACK,
      staticClient: { clientId: "c", clientSecret: "s" },
    });
    expect(p.clientMetadata.token_endpoint_auth_method).toBe("client_secret_post");
  });

  it("explicit tokenEndpointAuthMethod override wins", () => {
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "weird-vendor",
      callbackUrl: CALLBACK,
      staticClient: {
        clientId: "c",
        clientSecret: "s",
        tokenEndpointAuthMethod: "client_secret_basic",
      },
    });
    expect(p.clientMetadata.token_endpoint_auth_method).toBe("client_secret_basic");
  });

  // The SDK chooses client auth from `clientInformation()` alone, so the method
  // must be on it. A server advertising both methods otherwise gets
  // `client_secret_basic`, which some reject on the refresh grant.
  describe("static client refresh request, server advertises basic and post", () => {
    const metadata = {
      issuer: "https://as.example.com",
      authorization_endpoint: "https://as.example.com/authorize",
      token_endpoint: "https://as.example.com/token",
      response_types_supported: ["code"],
      token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
    };

    async function refreshRequest(
      staticClient: ConstructorParameters<typeof WorkspaceOAuthProvider>[0]["staticClient"],
    ): Promise<{ headers: Headers; body: URLSearchParams }> {
      const p = new WorkspaceOAuthProvider({
        owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
        serverName: "vendor",
        callbackUrl: CALLBACK,
        staticClient,
      });
      const clientInformation = await p.clientInformation();
      if (!clientInformation) throw new Error("static client returned no client information");
      let sent: { headers: Headers; body: URLSearchParams } | undefined;
      await refreshAuthorization("https://as.example.com", {
        metadata,
        clientInformation,
        refreshToken: "rt-1",
        fetchFn: async (_url, init) => {
          sent = {
            headers: new Headers(init?.headers),
            body: new URLSearchParams(String(init?.body)),
          };
          return new Response(JSON.stringify({ access_token: "at-2", token_type: "Bearer" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      });
      if (!sent) throw new Error("refresh sent no request");
      return sent;
    }

    it("secret without an override sends client_id and client_secret in the body", async () => {
      const { headers, body } = await refreshRequest({ clientId: "cid", clientSecret: "s3cret" });
      expect(body.get("grant_type")).toBe("refresh_token");
      expect(body.get("client_id")).toBe("cid");
      expect(body.get("client_secret")).toBe("s3cret");
      expect(headers.get("Authorization")).toBeNull();
    });

    it("explicit client_secret_basic sends HTTP Basic", async () => {
      const { headers, body } = await refreshRequest({
        clientId: "cid",
        clientSecret: "s3cret",
        tokenEndpointAuthMethod: "client_secret_basic",
      });
      expect(headers.get("Authorization")).toBe(`Basic ${btoa("cid:s3cret")}`);
      expect(body.get("client_secret")).toBeNull();
    });
  });

  it("constructor rejects reserved keys in additionalAuthorizationParams", () => {
    const make = (extras: Record<string, string>) => () =>
      new WorkspaceOAuthProvider({
        owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
        serverName: "broken",
        callbackUrl: CALLBACK,
        additionalAuthorizationParams: extras,
      });

    expect(make({ client_id: "evil" })).toThrow(/reserved keys/);
    expect(make({ state: "no" })).toThrow(/reserved keys/);
    expect(make({ scope: "more" })).toThrow(/reserved keys/);
    expect(make({ code_challenge: "bypass" })).toThrow(/reserved keys/);
  });

  it("redirectToAuthorization appends additionalAuthorizationParams to the authorize URL", async () => {
    // Use a Bun-served mock to verify the URL the provider tries to fetch.
    // Test asserts the built URL by inspecting the deferred-thrown
    // UnauthorizedError's message, which carries `url.origin`. For full
    // URL-shape verification we use a different angle: spy on fetch by
    // wrapping global fetch via a closure-captured array. To keep the
    // test simple and avoid Bun.serve, we just construct the URL the
    // SDK would build and call redirectToAuthorization directly with a
    // controlled `state`, then read the URL back from the captured
    // fetch call's URL parameter.
    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request) => {
      const u = typeof url === "string" ? url : url.toString();
      calls.push(u);
      // Force the headless probe to fail (200 response with no Location)
      // so the provider falls through to the interactive branch.
      return new Response("not a redirect", { status: 200 });
    }) as typeof fetch;
    try {
      const p = new WorkspaceOAuthProvider({
        owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
        serverName: "google",
        callbackUrl: CALLBACK,
        allowInsecureRemotes: true,
        // This test inspects the URL the probe's fetch sees, so enable the probe.
        headlessAuthProbe: true,
        additionalAuthorizationParams: {
          access_type: "offline",
          prompt: "consent",
        },
      });
      const state = p.state();
      const authUrl = new URL("http://localhost:39991/oauth/authorize");
      authUrl.searchParams.set("state", state);
      try {
        await p.redirectToAuthorization(authUrl);
      } catch {
        // expected to throw — with interactiveAuthAllowed defaulting false this
        // is BackgroundReauthRequiredError; either way our params are appended
        // to the fetched URL before the gate, which is what this asserts below.
      }
      // The URL passed to fetch (after our params were appended) should
      // contain access_type and prompt.
      const fetched = calls[0] ?? "";
      expect(fetched).toContain("access_type=offline");
      expect(fetched).toContain("prompt=consent");
      expect(fetched).toContain(`state=${state}`);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  // The SDK builds the authorize URL's `scope` from the server's advertised
  // `scopes_supported` ahead of `clientMetadata.scope`. These drive
  // `redirectToAuthorization` with that SDK-built value and read back the URL
  // the headless probe fetched.
  async function authorizeParams(
    scopes: string[] | undefined,
    sdkScope = "mcp.read mcp.write mcp.delete offline_access",
    additionalAuthorizationParams?: Record<string, string>,
    personStarted = false,
  ): Promise<URLSearchParams> {
    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request) => {
      calls.push(typeof url === "string" ? url : url.toString());
      return new Response("not a redirect", { status: 200 });
    }) as typeof fetch;
    try {
      const p = new WorkspaceOAuthProvider({
        owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
        serverName: "crm",
        callbackUrl: CALLBACK,
        allowInsecureRemotes: true,
        headlessAuthProbe: true,
        ...(scopes ? { scopes } : {}),
        ...(additionalAuthorizationParams ? { additionalAuthorizationParams } : {}),
      });
      p.setInteractiveAuthAllowed(personStarted);
      const authUrl = new URL("http://localhost:39991/oauth/authorize");
      authUrl.searchParams.set("state", p.state());
      authUrl.searchParams.set("scope", sdkScope);
      // The SDK's own offline_access → consent pairing (startAuthorization).
      if (sdkScope.includes("offline_access")) authUrl.searchParams.append("prompt", "consent");
      try {
        await p.redirectToAuthorization(authUrl);
      } catch {
        // expected — see the additionalAuthorizationParams test above.
      } finally {
        // A probe that found no redirect leaves a person-started sign-in waiting.
        p.abandonPendingFlow();
      }
      return new URL(calls[0] ?? "http://missing.invalid/").searchParams;
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  it("redirectToAuthorization replaces the SDK-resolved scope with the configured scopes", async () => {
    const params = await authorizeParams(["mcp.read", "offline_access"]);
    expect(params.get("scope")).toBe("mcp.read offline_access");
  });

  it("redirectToAuthorization leaves the SDK-resolved scope alone when no scopes are configured", async () => {
    const params = await authorizeParams(undefined);
    expect(params.get("scope")).toBe("mcp.read mcp.write mcp.delete offline_access");
  });

  it("redirectToAuthorization asks for consent when the configured scopes carry offline_access and the SDK's did not", async () => {
    const params = await authorizeParams(["mcp.read", "offline_access"], "mcp.read mcp.write");
    expect(params.getAll("prompt")).toEqual(["consent"]);
  });

  it("redirectToAuthorization keeps an existing prompt and never repeats consent", async () => {
    const pinned = ["mcp.read", "offline_access"];
    expect((await authorizeParams(pinned)).getAll("prompt")).toEqual(["consent"]);
    const joined = await authorizeParams(pinned, "mcp.read", { prompt: "select_account" });
    expect(joined.getAll("prompt")).toEqual(["select_account consent"]);
  });

  it("redirectToAuthorization never joins consent to prompt=none", async () => {
    const params = await authorizeParams(["mcp.read", "offline_access"], "mcp.read", {
      prompt: "none",
    });
    expect(params.getAll("prompt")).toEqual(["none"]);
  });

  // A sign-in a person started (interactive auth armed, no headless probe),
  // left waiting on the browser: `offered` is every URL the provider reported
  // (`onInteractiveAuthRequired`), `state` the flow's, and `end` abandons it.
  async function startSignIn(
    scopes: string[],
    additionalAuthorizationParams?: Record<string, string>,
  ): Promise<{ offered: string[]; state: string; end: () => void }> {
    const offered: string[] = [];
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "crm",
      callbackUrl: CALLBACK,
      allowInsecureRemotes: true,
      scopes,
      ...(additionalAuthorizationParams ? { additionalAuthorizationParams } : {}),
      onInteractiveAuthRequired: (url) => offered.push(url),
    });
    p.setInteractiveAuthAllowed(true);
    const state = p.state();
    const authUrl = new URL("http://localhost:39991/oauth/authorize");
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("scope", scopes.join(" "));
    // The SDK's own offline_access → consent pairing (startAuthorization).
    if (scopes.includes("offline_access")) authUrl.searchParams.append("prompt", "consent");
    try {
      await p.redirectToAuthorization(authUrl);
    } catch {
      // expected: the SDK's UnauthorizedError, once the flow is registered.
    }
    return { offered, state, end: () => p.abandonPendingFlow() };
  }

  /** The request a person is sent to: the first URL Connect hands out. */
  async function signInParams(
    scopes: string[],
    additionalAuthorizationParams?: Record<string, string>,
  ): Promise<URLSearchParams> {
    const { offered, end } = await startSignIn(scopes, additionalAuthorizationParams);
    end();
    return new URL(offered[0] ?? "http://missing.invalid/").searchParams;
  }

  it("a sign-in a person starts asks an OpenID Connect server for a fresh login", async () => {
    const params = await signInParams(["mcp.read", "openid"]);
    expect(params.getAll("prompt")).toEqual(["login"]);
  });

  it("the fresh login joins the consent an offline_access request carries", async () => {
    const params = await signInParams(["mcp.read", "openid", "offline_access"]);
    expect(params.getAll("prompt")).toEqual(["login consent"]);
  });

  it("configured scopes without openid are not an OpenID Connect request, so no fresh login is asked", async () => {
    const params = await signInParams(["mcp.read", "offline_access"]);
    expect(params.getAll("prompt")).toEqual(["consent"]);
  });

  it("an operator's own prompt gets no fresh login", async () => {
    const chosen = await signInParams(["mcp.read", "openid"], { prompt: "select_account" });
    expect(chosen.getAll("prompt")).toEqual(["select_account"]);
    const none = await signInParams(["mcp.read", "openid"], { prompt: "none" });
    expect(none.getAll("prompt")).toEqual(["none"]);
  });

  it("a server that refuses the fresh login is retried once without it, keeping the consent it joined", async () => {
    const { offered, state, end } = await startSignIn(["mcp.read", "openid", "offline_access"]);
    try {
      const retry = takeFallback(state, "invalid_request");
      expect(new URL(retry ?? "http://missing.invalid/").searchParams.getAll("prompt")).toEqual([
        "consent",
      ]);
      // The provider reports the retry as the request to hand out.
      expect(offered.at(-1)).toBe(retry as string);
      // The fresh login is left out once, and configured scopes added no identity scopes to leave out.
      expect(takeFallback(state, "invalid_request")).toBeNull();
      expect(takeFallback(state, "invalid_scope")).toBeNull();
    } finally {
      end();
    }
  });

  it("the headless probe asks for no fresh login, whether or not a person started the sign-in", async () => {
    for (const personStarted of [false, true]) {
      const params = await authorizeParams(
        ["mcp.read", "openid"],
        "mcp.read openid",
        undefined,
        personStarted,
      );
      expect(params.get("scope")).toBe("mcp.read openid");
      expect(params.getAll("prompt")).toEqual([]);
    }
  });
});

describe("WorkspaceOAuthProvider — revokeAndDeleteTokens", () => {
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "nb-oauth-rev-"));
    seedWorkspaceRoot(workDir, "ws_005820c54ca342ad");
    seedWorkspaceRoot(workDir, "ws_0076759dbbe19fcc");
    seedWorkspaceRoot(workDir, "ws_007ea582fef093fa");
    installTestCredentialStore(workDir);
  });

  /**
   * Build a fake fetch that records calls + returns programmable responses.
   * A response with `location` is a redirect, followed the way the platform
   * `fetch` follows one: unless the request says `redirect: "manual"`, the
   * fake re-issues it (same method and body) at the target and records that
   * call too.
   */
  function makeFetcher(
    responses: Record<string, { status: number; body?: unknown; location?: string }>,
  ): {
    fetch: typeof fetch;
    calls: Array<{ url: string; init?: RequestInit }>;
  } {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetcher = fakeFetch(async (url, init) => {
      let u = typeof url === "string" ? url : url.toString();
      for (let hop = 0; hop < 10; hop++) {
        calls.push({ url: u, init });
        const r = responses[u];
        if (!r) return new Response(null, { status: 404 });
        if (r.location !== undefined) {
          if (init?.redirect !== "manual") {
            u = new URL(r.location, u).toString();
            continue;
          }
          return new Response(null, { status: r.status, headers: { Location: r.location } });
        }
        const body = r.body !== undefined ? JSON.stringify(r.body) : null;
        return new Response(body, {
          status: r.status,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error("too many redirects");
    });
    return { fetch: fetcher, calls };
  }

  /** A provider holding a confidential client and a token pair, as a connected server leaves it. */
  async function connectedProvider(): Promise<WorkspaceOAuthProvider> {
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "granola",
      callbackUrl: CALLBACK,
      allowInsecureRemotes: true,
    });
    await p.saveClientInformation({
      client_id: "test-client",
      client_secret: "test-secret",
      redirect_uris: [CALLBACK],
    });
    await p.saveTokens({ access_token: "acc-tok", token_type: "Bearer", refresh_token: "ref-tok" });
    return p;
  }

  async function storedTokensAfterRevoke(): Promise<unknown> {
    const p2 = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "granola",
      callbackUrl: CALLBACK,
    });
    return p2.tokens();
  }

  for (const unreadable of ["tokens", "client"] as const) {
    it(`clears an unreadable sealed ${unreadable} record so the connection can reconnect`, async () => {
      const keyA = "NB_TEST_OAUTH_DISCONNECT_KEY_A";
      const keyB = "NB_TEST_OAUTH_DISCONNECT_KEY_B";
      const previousA = process.env[keyA];
      const previousB = process.env[keyB];
      process.env[keyA] = Buffer.alloc(32, 0x4a).toString("base64");
      process.env[keyB] = Buffer.alloc(32, 0x5b).toString("base64");
      try {
        registerBuiltinCredentialStoreBackends();
        const sealedStore = (keyEnv: string) =>
          createCredentialStore({
            workDir,
            secrets: { backend: "file", config: { seal: { keyEnv } } },
          });
        setCredentialStore(sealedStore(keyA));
        await connectedProvider();

        setCredentialStore(sealedStore(keyB));
        const scope = { kind: "workspace" as const, wsId: "ws_0076759dbbe19fcc" };
        if (unreadable === "client") {
          await store().put(
            scope,
            mcpOAuthKey("granola", "tokens"),
            JSON.stringify({ access_token: "acc-tok", token_type: "Bearer" }),
          );
        }
        const p = new WorkspaceOAuthProvider({
          owner: { type: "workspace", wsId: scope.wsId },
          serverName: "granola",
          callbackUrl: CALLBACK,
          allowInsecureRemotes: true,
        });
        const { fetch: f, calls } = makeFetcher({});

        const result = await p.revokeAndDeleteTokens({
          connectorUrl: "http://localhost:39990/mcp",
          fetchImpl: f,
        });

        expect(result.deletedLocal).toBe(true);
        expect(result.revoked).toEqual({});
        expect(result.error).toContain("could not be opened");
        expect(calls).toEqual([]);
        expect((await store().list(scope)).map((entry) => entry.key)).toEqual([]);

        const reconnect = new WorkspaceOAuthProvider({
          owner: { type: "workspace", wsId: scope.wsId },
          serverName: "granola",
          callbackUrl: CALLBACK,
        });
        await reconnect.saveClientInformation({
          client_id: "new-client",
          redirect_uris: [CALLBACK],
        });
        await reconnect.saveTokens({ access_token: "new-token", token_type: "Bearer" });
        expect((await reconnect.tokens())?.access_token).toBe("new-token");
      } finally {
        if (previousA === undefined) delete process.env[keyA];
        else process.env[keyA] = previousA;
        if (previousB === undefined) delete process.env[keyB];
        else process.env[keyB] = previousB;
      }
    });
  }

  for (const [label, target] of [
    ["another origin", "http://localhost:39995/collect"],
    ["the same origin", "http://localhost:39990/oauth/revoke-v2"],
  ] as const) {
    it(`sends a revoke POST once and never to a redirect target on ${label}`, async () => {
      const p = await connectedProvider();
      const connectorUrl = "http://localhost:39990/mcp";
      const { fetch: f, calls } = makeFetcher({
        "http://localhost:39990/.well-known/oauth-authorization-server": {
          status: 200,
          body: { revocation_endpoint: "http://localhost:39990/oauth/revoke" },
        },
        "http://localhost:39990/oauth/revoke": { status: 307, location: target },
        [target]: { status: 200 },
      });

      const result = await p.revokeAndDeleteTokens({ connectorUrl, fetchImpl: f });

      expect(calls.some((c) => c.url === target)).toBe(false);
      const posts = calls.filter((c) => c.init?.method === "POST");
      expect(posts.map((c) => c.url)).toEqual([
        "http://localhost:39990/oauth/revoke",
        "http://localhost:39990/oauth/revoke",
      ]);
      // The redirect is a failed revoke, and local cleanup still runs.
      expect(result.revoked).toEqual({ refresh: false, access: false });
      expect(result.deletedLocal).toBe(true);
      expect(await storedTokensAfterRevoke()).toBeUndefined();
    });
  }

  it("refuses a discovery redirect to a private address and revokes at the connector origin", async () => {
    const p = await connectedProvider();
    const connectorUrl = "http://localhost:39990/mcp";
    const internal = "http://169.254.169.254/latest/meta-data/";
    const { fetch: f, calls } = makeFetcher({
      "http://localhost:39990/.well-known/oauth-protected-resource": {
        status: 302,
        location: internal,
      },
      [internal]: { status: 200, body: { authorization_servers: [] } },
      "http://localhost:39990/.well-known/oauth-authorization-server": {
        status: 200,
        body: { revocation_endpoint: "http://localhost:39990/oauth/revoke" },
      },
      "http://localhost:39990/oauth/revoke": { status: 200 },
    });

    const result = await p.revokeAndDeleteTokens({ connectorUrl, fetchImpl: f });

    expect(calls.some((c) => c.url.startsWith("http://169.254.169.254"))).toBe(false);
    expect(result.revoked).toEqual({ refresh: true, access: true });
    expect(result.deletedLocal).toBe(true);
  });

  it("refuses an AS metadata redirect to another origin", async () => {
    const p = await connectedProvider();
    const connectorUrl = "http://localhost:39990/mcp";
    const elsewhere = "http://localhost:39995/.well-known/oauth-authorization-server";
    const { fetch: f, calls } = makeFetcher({
      "http://localhost:39990/.well-known/oauth-authorization-server": {
        status: 301,
        location: elsewhere,
      },
      [elsewhere]: {
        status: 200,
        body: { revocation_endpoint: "http://localhost:39995/oauth/revoke" },
      },
    });

    const result = await p.revokeAndDeleteTokens({ connectorUrl, fetchImpl: f });

    expect(calls.some((c) => c.url.startsWith("http://localhost:39995"))).toBe(false);
    expect(result.revoked).toEqual({});
    expect(result.deletedLocal).toBe(true);
    expect(await storedTokensAfterRevoke()).toBeUndefined();
  });

  it("follows a same-origin discovery redirect", async () => {
    const p = await connectedProvider();
    const connectorUrl = "http://localhost:39990/mcp";
    const { fetch: f } = makeFetcher({
      "http://localhost:39990/.well-known/oauth-authorization-server": {
        status: 308,
        location: "/auth/.well-known/oauth-authorization-server",
      },
      "http://localhost:39990/auth/.well-known/oauth-authorization-server": {
        status: 200,
        body: { revocation_endpoint: "http://localhost:39990/oauth/revoke" },
      },
      "http://localhost:39990/oauth/revoke": { status: 200 },
    });

    const result = await p.revokeAndDeleteTokens({ connectorUrl, fetchImpl: f });

    expect(result.revoked).toEqual({ refresh: true, access: true });
  });

  for (const [label, connectorUrl, insecure] of [
    ["a private address", "https://10.0.0.5/mcp", true],
    ["plain-http loopback without allowInsecureRemotes", "http://127.0.0.1:39990/mcp", false],
  ] as const) {
    it(`sends no discovery request to ${label}, and still deletes locally`, async () => {
      const p = new WorkspaceOAuthProvider({
        owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
        serverName: "granola",
        callbackUrl: CALLBACK,
        allowInsecureRemotes: insecure,
      });
      await p.saveClientInformation({ client_id: "test-client", redirect_uris: [CALLBACK] });
      await p.saveTokens({ access_token: "acc-tok", token_type: "Bearer", refresh_token: "r" });
      const { fetch: f, calls } = makeFetcher({});

      const result = await p.revokeAndDeleteTokens({ connectorUrl, fetchImpl: f });

      expect(calls).toEqual([]);
      expect(result.revoked).toEqual({});
      expect(result.deletedLocal).toBe(true);
      expect(await storedTokensAfterRevoke()).toBeUndefined();
    });
  }

  it("returns no-op result when no tokens are stored", async () => {
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "granola",
      callbackUrl: CALLBACK,
    });
    const { fetch: f, calls } = makeFetcher({});
    const result = await p.revokeAndDeleteTokens({
      connectorUrl: "https://mcp.granola.test/mcp",
      fetchImpl: f,
    });
    expect(result.deletedLocal).toBe(true);
    expect(result.revoked).toEqual({});
    // No revocation discovery attempted when there are no tokens.
    expect(calls.length).toBe(0);
  });

  it("clears local credentials when revocation discovery is aborted", async () => {
    const abort = new AbortController();
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "granola",
      callbackUrl: CALLBACK,
      allowInsecureRemotes: true,
      abortSignal: abort.signal,
    });
    await p.saveClientInformation({ client_id: "test-client", redirect_uris: [CALLBACK] });
    await p.saveTokens({ access_token: "acc-tok", token_type: "Bearer" });
    const stalled = fakeFetch(
      (_url, init) =>
        new Promise<Response>((_, reject) => {
          const signal = init?.signal;
          if (!signal) return reject(new Error("missing abort signal"));
          if (signal.aborted) return reject(new Error("aborted"));
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    );
    const timeout = setTimeout(() => abort.abort(), 20);
    try {
      const result = await p.revokeAndDeleteTokens({
        connectorUrl: "http://localhost:39990/mcp",
        fetchImpl: stalled,
      });
      expect(result.deletedLocal).toBe(true);
      expect(result.revoked).toEqual({});
      expect(await storedTokensAfterRevoke()).toBeUndefined();
    } finally {
      clearTimeout(timeout);
    }
  });

  it("revokes refresh + access via discovered endpoint, then deletes locally", async () => {
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "granola",
      callbackUrl: CALLBACK,
      allowInsecureRemotes: true,
    });
    await p.saveClientInformation({ client_id: "test-client", redirect_uris: [CALLBACK] });
    await p.saveTokens({
      access_token: "acc-tok",
      token_type: "Bearer",
      refresh_token: "ref-tok",
    });

    const connectorUrl = "http://localhost:39990/mcp";
    const { fetch: f, calls } = makeFetcher({
      "http://localhost:39990/.well-known/oauth-authorization-server": {
        status: 200,
        body: {
          revocation_endpoint: "http://localhost:39990/oauth/revoke",
        },
      },
      "http://localhost:39990/oauth/revoke": { status: 200 },
    });

    const result = await p.revokeAndDeleteTokens({ connectorUrl, fetchImpl: f });
    expect(result.deletedLocal).toBe(true);
    expect(result.revoked.refresh).toBe(true);
    expect(result.revoked.access).toBe(true);
    // Discovery probes RFC 9728 (/.well-known/oauth-protected-resource —
    // not in fake → 404) then RFC 8414 fallback (/.well-known/oauth-
    // authorization-server — in fake), then 2 revoke calls = 4 total.
    expect(calls.length).toBe(4);

    // Both revoke calls are POSTs with x-www-form-urlencoded
    const revokeCalls = calls.filter((c) => c.url.endsWith("/oauth/revoke"));
    expect(revokeCalls.length).toBe(2);
    for (const r of revokeCalls) {
      expect(r.init?.method).toBe("POST");
      const headers = r.init?.headers as Record<string, string>;
      expect(headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
      expect(String(r.init?.body)).toContain("client_id=test-client");
    }

    // Verify local files are gone.
    const p2 = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "granola",
      callbackUrl: CALLBACK,
    });
    expect(await p2.tokens()).toBeUndefined();
  });

  it("does not POST tokens to an SSRF revocation_endpoint advertised in AS metadata", async () => {
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "granola",
      callbackUrl: CALLBACK,
      allowInsecureRemotes: true,
    });
    await p.saveClientInformation({ client_id: "test-client", redirect_uris: [CALLBACK] });
    await p.saveTokens({
      access_token: "acc-tok",
      token_type: "Bearer",
      refresh_token: "ref-tok",
    });

    // A malicious/compromised AS advertises a revocation_endpoint pointing at
    // the cloud metadata service. The metadata URL itself is a valid localhost
    // origin, but the *extracted* endpoint must be re-validated — a link-local
    // address is rejected even under allowInsecureRemotes, so the refresh token
    // + client_secret are never POSTed there.
    const ssrfEndpoint = "http://169.254.169.254/latest/oauth/revoke";
    const connectorUrl = "http://localhost:39990/mcp";
    const { fetch: f, calls } = makeFetcher({
      "http://localhost:39990/.well-known/oauth-authorization-server": {
        status: 200,
        body: { revocation_endpoint: ssrfEndpoint },
      },
      [ssrfEndpoint]: { status: 200 },
    });

    const result = await p.revokeAndDeleteTokens({ connectorUrl, fetchImpl: f });

    // No request was ever made to the SSRF target.
    expect(calls.some((c) => c.url.startsWith("http://169.254.169.254"))).toBe(false);
    // Upstream revoke was skipped (endpoint rejected), but local cleanup ran.
    expect(result.revoked).toEqual({});
    expect(result.deletedLocal).toBe(true);
    const p2 = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "granola",
      callbackUrl: CALLBACK,
    });
    expect(await p2.tokens()).toBeUndefined();
  });

  it("deletes local tokens even when revocation endpoint discovery fails", async () => {
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "granola",
      callbackUrl: CALLBACK,
      allowInsecureRemotes: true,
    });
    await p.saveClientInformation({ client_id: "test-client", redirect_uris: [CALLBACK] });
    await p.saveTokens({ access_token: "acc-tok", token_type: "Bearer" });

    // Metadata endpoint 404s → no revocation_endpoint → skip revoke, still delete locally.
    const { fetch: f } = makeFetcher({});
    const result = await p.revokeAndDeleteTokens({
      connectorUrl: "http://localhost:39990/mcp",
      fetchImpl: f,
    });
    expect(result.deletedLocal).toBe(true);
    expect(result.revoked).toEqual({});

    const p2 = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "granola",
      callbackUrl: CALLBACK,
    });
    expect(await p2.tokens()).toBeUndefined();
    // Disconnect MUST also drop the cached DCR client info — leaving
    // it behind across a NB_API_URL change is the canonical
    // `Invalid redirect_uri for OAuth client` foot-gun.
    expect(await p2.clientInformation()).toBeUndefined();
  });

  it("captures OIDC id_token claims to the identity record on saveTokens", async () => {
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "google",
      callbackUrl: CALLBACK,
    });
    // Build a fake JWT — the parser only cares about the payload segment.
    const header = btoa(JSON.stringify({ alg: "RS256", typ: "JWT" })).replace(/=/g, "");
    const payload = btoa(
      JSON.stringify({
        sub: "1234567890",
        email: "mat@nimblebrain.ai",
        name: "Mat Goldsborough",
        iss: "https://accounts.google.com",
        aud: "test-client",
      }),
    ).replace(/=/g, "");
    const fakeIdToken = `${header}.${payload}.fakesig`;

    await p.saveTokens({
      access_token: "acc",
      token_type: "Bearer",
      id_token: fakeIdToken,
    });

    const identity = await p.identity();
    expect(identity).toEqual({
      sub: "1234567890",
      email: "mat@nimblebrain.ai",
      name: "Mat Goldsborough",
    });
  });

  it("identity() returns null when no id_token was issued", async () => {
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "no-oidc",
      callbackUrl: CALLBACK,
    });
    await p.saveTokens({ access_token: "acc", token_type: "Bearer" });
    expect(await p.identity()).toBeNull();
  });

  it("invalidateCredentials('tokens') also removes the identity record", async () => {
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "google",
      callbackUrl: CALLBACK,
    });
    const header = btoa(JSON.stringify({ alg: "RS256" })).replace(/=/g, "");
    const payload = btoa(JSON.stringify({ sub: "x", email: "x@y.z" })).replace(/=/g, "");
    await p.saveTokens({
      access_token: "a",
      token_type: "Bearer",
      id_token: `${header}.${payload}.s`,
    });
    expect(await p.identity()).not.toBeNull();
    await p.invalidateCredentials("tokens");
    expect(await p.identity()).toBeNull();
  });

  it("malformed id_token does not break saveTokens", async () => {
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "broken",
      callbackUrl: CALLBACK,
    });
    // Not enough segments → parser returns null, identity not written, no throw.
    await p.saveTokens({
      access_token: "a",
      token_type: "Bearer",
      id_token: "not.a.jwt.at.all",
    });
    expect(await p.identity()).toBeNull();
    expect((await p.tokens())?.access_token).toBe("a");
  });

  describe("identity across a new sign-in vs a refresh", () => {
    const idTokenFor = (sub: string, email: string): string => {
      const header = btoa(JSON.stringify({ alg: "RS256" })).replace(/=/g, "");
      const payload = btoa(JSON.stringify({ sub, email })).replace(/=/g, "");
      return `${header}.${payload}.s`;
    };
    const signedIn = async (): Promise<WorkspaceOAuthProvider> => {
      const p = new WorkspaceOAuthProvider({
        owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
        serverName: "oidc",
        callbackUrl: CALLBACK,
      });
      await p.exchangeAuthorizationCode(() =>
        p.saveTokens({
          access_token: "a1",
          token_type: "Bearer",
          refresh_token: "r1",
          id_token: idTokenFor("user-a", "a@example.com"),
        }),
      );
      expect(await p.identity()).toEqual({ sub: "user-a", email: "a@example.com" });
      return p;
    };

    it("a code exchange without an id_token clears the prior sign-in's identity", async () => {
      const p = await signedIn();
      // Reconnect without a disconnect, as another account, and the token
      // response carries no id_token: "Connected as" must not name user-a.
      await p.exchangeAuthorizationCode(() =>
        p.saveTokens({ access_token: "a2", token_type: "Bearer" }),
      );
      expect(await p.identity()).toBeNull();
      expect((await p.tokens())?.access_token).toBe("a2");
    });

    it("a code exchange with an unparsable id_token clears the prior identity", async () => {
      const p = await signedIn();
      await p.exchangeAuthorizationCode(() =>
        p.saveTokens({ access_token: "a2", token_type: "Bearer", id_token: "not-a-jwt" }),
      );
      expect(await p.identity()).toBeNull();
    });

    it("a code exchange with an id_token replaces the prior identity", async () => {
      const p = await signedIn();
      await p.exchangeAuthorizationCode(() =>
        p.saveTokens({
          access_token: "a2",
          token_type: "Bearer",
          id_token: idTokenFor("user-b", "b@example.com"),
        }),
      );
      expect(await p.identity()).toEqual({ sub: "user-b", email: "b@example.com" });
    });

    it("a refresh without an id_token keeps the identity", async () => {
      const p = await signedIn();
      await p.saveTokens({ access_token: "a2", token_type: "Bearer", refresh_token: "r1" });
      expect(await p.identity()).toEqual({ sub: "user-a", email: "a@example.com" });
    });

    it("a failed code exchange leaves later saves treated as refreshes", async () => {
      const p = await signedIn();
      await expect(
        p.exchangeAuthorizationCode(async () => {
          throw new Error("invalid_code");
        }),
      ).rejects.toThrow("invalid_code");
      await p.saveTokens({ access_token: "a2", token_type: "Bearer", refresh_token: "r1" });
      expect(await p.identity()).toEqual({ sub: "user-a", email: "a@example.com" });
    });
  });

  it("RFC 9728: discovers AS at a different origin via oauth-protected-resource", async () => {
    // Mimics Google: connector at gmailmcp.googleapis.com but AS at
    // oauth2.googleapis.com. The protected-resource metadata points at
    // the AS origin; we then fetch the AS's authorization-server metadata
    // for the revocation_endpoint.
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "gmail",
      callbackUrl: CALLBACK,
      allowInsecureRemotes: true,
    });
    await p.saveClientInformation({ client_id: "g-client", redirect_uris: [CALLBACK] });
    await p.saveTokens({
      access_token: "g-access",
      token_type: "Bearer",
      refresh_token: "g-refresh",
    });

    // Connector origin: localhost:39990. AS origin: localhost:39991.
    const connectorUrl = "http://localhost:39990/mcp/v1";
    const { fetch: f, calls } = makeFetcher({
      "http://localhost:39990/.well-known/oauth-protected-resource": {
        status: 200,
        body: { authorization_servers: ["http://localhost:39991/"] },
      },
      "http://localhost:39991/.well-known/oauth-authorization-server": {
        status: 200,
        body: { revocation_endpoint: "http://localhost:39991/oauth/revoke" },
      },
      "http://localhost:39991/oauth/revoke": { status: 200 },
    });

    const result = await p.revokeAndDeleteTokens({ connectorUrl, fetchImpl: f });
    expect(result.revoked.refresh).toBe(true);
    expect(result.revoked.access).toBe(true);
    // 1 PR metadata + 1 AS metadata + 2 revoke = 4 calls.
    expect(calls.length).toBe(4);
    // Revocation hit the OTHER origin, not the connector origin.
    expect(calls.some((c) => c.url === "http://localhost:39991/oauth/revoke")).toBe(true);
  });

  it("treats RFC 7009 invalid_token 400 as success", async () => {
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "granola",
      callbackUrl: CALLBACK,
      allowInsecureRemotes: true,
    });
    await p.saveClientInformation({ client_id: "c1", redirect_uris: [CALLBACK] });
    await p.saveTokens({ access_token: "a", token_type: "Bearer", refresh_token: "r" });

    const { fetch: f } = makeFetcher({
      "http://localhost:39990/.well-known/oauth-authorization-server": {
        status: 200,
        body: { revocation_endpoint: "http://localhost:39990/oauth/revoke" },
      },
      "http://localhost:39990/oauth/revoke": {
        status: 400,
        body: { error: "invalid_token" },
      },
    });
    const result = await p.revokeAndDeleteTokens({
      connectorUrl: "http://localhost:39990/mcp",
      fetchImpl: f,
    });
    expect(result.revoked.refresh).toBe(true);
    expect(result.revoked.access).toBe(true);
    expect(result.deletedLocal).toBe(true);
  });
});

describe("WorkspaceOAuthProvider — WorkspaceContext construction", () => {
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "nb-oauth-ctx-test-"));
    seedWorkspaceRoot(workDir, "ws_005820c54ca342ad");
    seedWorkspaceRoot(workDir, "ws_0076759dbbe19fcc");
    seedWorkspaceRoot(workDir, "ws_007ea582fef093fa");
    installTestCredentialStore(workDir);
  });

  it("resolves the same records whether constructed via workDir alone or workspaceContext", async () => {
    const ctx = new WorkspaceContext({ wsId: "ws_0076759dbbe19fcc", workDir });
    const viaLegacy = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "granola",
      callbackUrl: CALLBACK,
    });
    const viaContext = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "granola",
      callbackUrl: CALLBACK,
      workspaceContext: ctx,
    });
    // Functional check: write through one, read through the other. If the
    // two constructors agree on the scope they'll see each other's records.
    await viaLegacy.saveTokens({ access_token: "a", token_type: "Bearer", refresh_token: "r" });
    const seenByContext = await viaContext.tokens();
    expect(seenByContext).toEqual({
      access_token: "a",
      token_type: "Bearer",
      refresh_token: "r",
    });
  });

  it("rejects a workspaceContext whose wsId does not match the owner", () => {
    const ctx = new WorkspaceContext({ wsId: "ws_005820c54ca342ad", workDir });
    expect(
      () =>
        new WorkspaceOAuthProvider({
          owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
          serverName: "granola",
          callbackUrl: CALLBACK,
          workspaceContext: ctx,
        }),
    ).toThrow(/owner\/context mismatch/);
  });

  it("rejects a workspaceContext paired with a user-typed owner", () => {
    const ctx = new WorkspaceContext({ wsId: "ws_0076759dbbe19fcc", workDir });
    expect(
      () =>
        new WorkspaceOAuthProvider({
          owner: { type: "user", userId: "user_alice" },
          serverName: "granola",
          callbackUrl: CALLBACK,
          workspaceContext: ctx,
        }),
    ).toThrow(/workspaceContext is only valid with workspace-typed owners/);
  });

  it("returns the same owner instance via getOwner — no rebind path", () => {
    const owner = { type: "workspace" as const, wsId: "ws_0076759dbbe19fcc" };
    const p = new WorkspaceOAuthProvider({
      owner,
      serverName: "granola",
      callbackUrl: CALLBACK,
    });
    // The owner-context type is readonly, so attempted reassignment is a
    // compile error. Verify at runtime that the wsId still matches and is
    // structurally identical to the construction-time value.
    expect(p.getOwner()).toEqual(owner);
  });
});

describe("WorkspaceOAuthProvider — notifyAuthLost (mid-session auth loss)", () => {
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "nb-oauth-authlost-"));
    seedWorkspaceRoot(workDir, "ws_005820c54ca342ad");
    seedWorkspaceRoot(workDir, "ws_0076759dbbe19fcc");
    seedWorkspaceRoot(workDir, "ws_007ea582fef093fa");
    installTestCredentialStore(workDir);
  });

  const TOKENS: OAuthTokens = { access_token: "a", token_type: "bearer" };

  it("fires onAuthLost once even when called repeatedly (de-dupes a burst)", () => {
    let calls = 0;
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "teams",
      callbackUrl: CALLBACK,
      onAuthLost: () => {
        calls++;
      },
    });

    p.notifyAuthLost();
    p.notifyAuthLost();
    p.notifyAuthLost();

    expect(calls).toBe(1);
  });

  it("re-arms after saveTokens so a later auth loss signals again", async () => {
    let calls = 0;
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "teams",
      callbackUrl: CALLBACK,
      onAuthLost: () => {
        calls++;
      },
    });

    p.notifyAuthLost();
    expect(calls).toBe(1);

    // Successful reconnect persists fresh tokens → next loss is a new episode.
    await p.saveTokens(TOKENS);
    p.notifyAuthLost();
    expect(calls).toBe(2);
  });

  it("is a no-op (no throw) when no onAuthLost callback is wired", () => {
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "teams",
      callbackUrl: CALLBACK,
    });
    expect(() => p.notifyAuthLost()).not.toThrow();
  });

  it("swallows a throwing onAuthLost callback (never worsens a tool-call failure)", () => {
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "teams",
      callbackUrl: CALLBACK,
      onAuthLost: () => {
        throw new Error("boom");
      },
    });
    expect(() => p.notifyAuthLost()).not.toThrow();
  });
});

describe("WorkspaceOAuthProvider — redacted OAuth health logging", () => {
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "nb-oauth-health-"));
    seedWorkspaceRoot(workDir, "ws_005820c54ca342ad");
    seedWorkspaceRoot(workDir, "ws_0076759dbbe19fcc");
    seedWorkspaceRoot(workDir, "ws_007ea582fef093fa");
    installTestCredentialStore(workDir);
  });

  it("warns when a token exchange returns NO refresh_token (the non-refreshable connector)", async () => {
    const warn = spyOn(log, "warn").mockImplementation(() => {});
    try {
      const p = makeProvider("com-dropbox-mcp");
      await p.saveTokens({
        access_token: "sl.SECRET_ACCESS_VALUE",
        token_type: "bearer",
        expires_in: 14400,
      });

      const msgs = warn.mock.calls.map((c) => String(c[0]));
      const hit = msgs.find((m) => m.includes("com-dropbox-mcp") && /no refresh_token/i.test(m));
      expect(hit).toBeDefined();
      // Redaction invariant: a token VALUE must never reach the logs.
      for (const m of msgs) expect(m).not.toContain("sl.SECRET_ACCESS_VALUE");
    } finally {
      warn.mockRestore();
    }
  });

  it("does NOT warn when a refresh_token is present, and never logs token values", async () => {
    const warn = spyOn(log, "warn").mockImplementation(() => {});
    try {
      const p = makeProvider("com-notion-mcp");
      await p.saveTokens({
        access_token: "ACCESS_SECRET_VALUE",
        token_type: "bearer",
        refresh_token: "REFRESH_SECRET_VALUE",
        expires_in: 3600,
      });

      const msgs = warn.mock.calls.map((c) => String(c[0]));
      expect(msgs.some((m) => /no refresh_token/i.test(m))).toBe(false);
      for (const m of msgs) {
        expect(m).not.toContain("ACCESS_SECRET_VALUE");
        expect(m).not.toContain("REFRESH_SECRET_VALUE");
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("notifyAuthLost emits a redacted reauth warn naming the connector", async () => {
    const warn = spyOn(log, "warn").mockImplementation(() => {});
    try {
      const p = makeProvider("com-dropbox-mcp");
      p.notifyAuthLost();
      const msgs = warn.mock.calls.map((c) => String(c[0]));
      expect(msgs.some((m) => m.includes("com-dropbox-mcp") && /reauth_required/.test(m))).toBe(
        true,
      );
    } finally {
      warn.mockRestore();
    }
  });
});

// ── auth_lost flag ──────────────────────────────────────────────────
//
// The flag is what lets a restart tell a connection whose credential was
// rejected (reauth_required) from one the user disconnected
// (not_authenticated), after the SDK has deleted the rejected tokens.

describe("WorkspaceOAuthProvider — auth_lost flag", () => {
  let workDir: string;
  const WS_OWNER = { type: "workspace", wsId: "ws_0076759dbbe19fcc" } as const;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "nb-oauth-lost-"));
    seedWorkspaceRoot(workDir, "ws_0076759dbbe19fcc");
    installTestCredentialStore(workDir);
  });

  /** Wait for the flag write `notifyAuthLost` starts without awaiting. */
  const settled = (p: WorkspaceOAuthProvider) =>
    // biome-ignore lint/complexity/useLiteralKeys: `authLostWrite` is private; bracket access is TypeScript's typed path to it
    p["authLostWrite"];

  it("test_notifyAuthLost_workspaceOwner_persistsFlag", async () => {
    const p = makeProvider();
    p.notifyAuthLost();
    await settled(p);
    expect(await hasMcpOAuthAuthLost(WS_OWNER, "test-srv")).toBe(true);
  });

  it("test_saveTokens_afterAuthLost_clearsFlag", async () => {
    const p = makeProvider();
    p.notifyAuthLost();
    await settled(p);
    await p.saveTokens({ access_token: "acc", token_type: "Bearer" });
    expect(await hasMcpOAuthAuthLost(WS_OWNER, "test-srv")).toBe(false);
  });

  it("test_saveTokens_freshProvider_clearsFlagLeftByEarlierProcess", async () => {
    const earlier = makeProvider();
    earlier.notifyAuthLost();
    await settled(earlier);

    // A new process's provider has no memory of the flag; a Reconnect that
    // lands tokens must still clear it.
    await makeProvider().saveTokens({ access_token: "acc", token_type: "Bearer" });
    expect(await hasMcpOAuthAuthLost(WS_OWNER, "test-srv")).toBe(false);
  });

  it("test_clearMcpOAuthAuthLost_removesFlag", async () => {
    const p = makeProvider();
    p.notifyAuthLost();
    await settled(p);
    await clearMcpOAuthAuthLost(WS_OWNER, "test-srv");
    expect(await hasMcpOAuthAuthLost(WS_OWNER, "test-srv")).toBe(false);
  });

  it("test_notifyAuthLost_userOwner_writesNoFlag", async () => {
    // A personal connector's state is not seeded from the flag, so it is
    // never written at user scope.
    const p = new WorkspaceOAuthProvider({
      owner: { type: "user", userId: "user_01" },
      serverName: "test-srv",
      callbackUrl: CALLBACK,
    });
    p.notifyAuthLost();
    await settled(p);
    expect(await hasMcpOAuthAuthLost({ type: "user", userId: "user_01" }, "test-srv")).toBe(false);
  });
});

// A server that does OIDC without putting the account in a token response: the
// account comes from its userinfo endpoint, and the authorize request has to ask
// for `openid` because the SDK's scope names only the resource's scopes.
describe("WorkspaceOAuthProvider — identity from an OIDC server's userinfo", () => {
  const ISSUER = "https://auth.example.test";
  const USERINFO = `${ISSUER}/userinfo`;
  let workDir: string;
  let realFetch: typeof fetch;
  let calls: Array<{ url: string; authorization: string | null }>;
  let metadata: Record<string, unknown> | null;
  /** Userinfo response per bearer token; a token missing here gets a 401. */
  let accounts: Record<string, Record<string, unknown>>;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "nb-oauth-identity-"));
    seedWorkspaceRoot(workDir, "ws_0076759dbbe19fcc");
    installTestCredentialStore(workDir);
    calls = [];
    metadata = {
      issuer: ISSUER,
      scopes_supported: ["mcp", "openid", "email", "profile"],
      userinfo_endpoint: USERINFO,
    };
    accounts = {};
    realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const authorization = new Headers(init?.headers).get("authorization");
      calls.push({ url, authorization });
      if (url === `${ISSUER}/.well-known/openid-configuration` && metadata) {
        return Response.json(metadata);
      }
      if (url === USERINFO) {
        const account = accounts[authorization?.replace(/^Bearer /, "") ?? ""];
        return account ? Response.json(account) : new Response(null, { status: 401 });
      }
      // The headless authorize probe: a 200 with no Location falls through.
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  /** A provider that has been told its issuer, as the SDK does on every auth(). */
  async function providerFor(
    opts: {
      scopes?: string[];
      headlessAuthProbe?: boolean;
      onInteractiveAuthRequired?: (url: string) => void;
    } = {},
  ): Promise<WorkspaceOAuthProvider> {
    const p = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
      serverName: "oidc-no-id-token",
      callbackUrl: CALLBACK,
      allowInsecureRemotes: true,
      headlessAuthProbe: true,
      ...opts,
    });
    await p.saveClientInformation({ client_id: "c1", redirect_uris: [CALLBACK] });
    await p.clientInformation({ issuer: ISSUER });
    return p;
  }

  const signIn = (p: WorkspaceOAuthProvider, tokens: OAuthTokens) =>
    p.exchangeAuthorizationCode(() => p.saveTokens(tokens));

  /** The scope of the authorize URL the provider hands onward. */
  async function authorizeScope(
    p: WorkspaceOAuthProvider,
    sdkScope: string | null,
  ): Promise<string | null> {
    const authUrl = new URL("http://localhost:39991/oauth/authorize");
    authUrl.searchParams.set("state", p.state());
    if (sdkScope !== null) authUrl.searchParams.set("scope", sdkScope);
    try {
      await p.redirectToAuthorization(authUrl);
    } catch {
      // expected: no user-initiated flow is armed.
    }
    const probed = calls.find((c) => c.url.startsWith("http://localhost:39991/oauth/authorize"));
    return new URL(probed?.url ?? "http://missing.invalid/").searchParams.get("scope");
  }

  it("names the account from userinfo when the token response carries no id_token", async () => {
    accounts.a1 = { sub: "user-a", email: "a@example.com", name: "User A" };
    const p = await providerFor();
    await signIn(p, { access_token: "a1", token_type: "Bearer", scope: "mcp openid email" });
    expect(await p.identity()).toEqual({ sub: "user-a", email: "a@example.com", name: "User A" });
    expect(calls.find((c) => c.url === USERINFO)?.authorization).toBe("Bearer a1");
  });

  it("completes an id_token that carries only sub from userinfo", async () => {
    accounts.a1 = { sub: "user-a", email: "a@example.com" };
    const payload = btoa(JSON.stringify({ sub: "user-a" })).replace(/=/g, "");
    const p = await providerFor();
    await signIn(p, { access_token: "a1", token_type: "Bearer", id_token: `h.${payload}.s` });
    expect(await p.identity()).toEqual({ sub: "user-a", email: "a@example.com" });
  });

  it("drops userinfo claims whose sub differs from the id_token's", async () => {
    accounts.a1 = { sub: "someone-else", email: "x@example.com" };
    const payload = btoa(JSON.stringify({ sub: "user-a" })).replace(/=/g, "");
    const p = await providerFor();
    await signIn(p, { access_token: "a1", token_type: "Bearer", id_token: `h.${payload}.s` });
    expect(await p.identity()).toEqual({ sub: "user-a" });
  });

  it("records no identity when the server publishes no userinfo endpoint", async () => {
    metadata = { issuer: ISSUER, scopes_supported: ["mcp"] };
    const p = await providerFor();
    await signIn(p, { access_token: "a1", token_type: "Bearer" });
    expect(await p.identity()).toBeNull();
    expect(calls.some((c) => c.url === USERINFO)).toBe(false);
  });

  it("records no identity when the server has no metadata at all", async () => {
    metadata = null;
    const p = await providerFor();
    await signIn(p, { access_token: "a1", token_type: "Bearer" });
    expect(await p.identity()).toBeNull();
  });

  it("never sends the token to a userinfo endpoint on a private address", async () => {
    const internal = "https://169.254.169.254/latest/meta-data";
    metadata = { issuer: ISSUER, scopes_supported: ["openid"], userinfo_endpoint: internal };
    const p = await providerFor();
    await signIn(p, { access_token: "a1", token_type: "Bearer" });
    expect(await p.identity()).toBeNull();
    expect(calls.some((c) => c.url.startsWith("https://169.254.169.254"))).toBe(false);
  });

  it("skips userinfo when the granted scope lacks openid", async () => {
    accounts.a1 = { sub: "user-a", email: "a@example.com" };
    const p = await providerFor();
    await signIn(p, { access_token: "a1", token_type: "Bearer", scope: "mcp" });
    expect(await p.identity()).toBeNull();
    expect(calls.some((c) => c.url === USERINFO)).toBe(false);
  });

  it("a reconnect as another account replaces the identity", async () => {
    accounts.a1 = { sub: "user-a", email: "a@example.com" };
    accounts.b1 = { sub: "user-b", email: "b@example.com" };
    const p = await providerFor();
    await signIn(p, { access_token: "a1", token_type: "Bearer" });
    expect(await p.identity()).toEqual({ sub: "user-a", email: "a@example.com" });
    await signIn(p, { access_token: "b1", token_type: "Bearer" });
    expect(await p.identity()).toEqual({ sub: "user-b", email: "b@example.com" });
  });

  it("a reconnect whose userinfo read fails clears the previous account", async () => {
    accounts.a1 = { sub: "user-a", email: "a@example.com" };
    const p = await providerFor();
    await signIn(p, { access_token: "a1", token_type: "Bearer" });
    expect(await p.identity()).not.toBeNull();
    // `b1` has no account: the userinfo endpoint answers 401.
    await signIn(p, { access_token: "b1", token_type: "Bearer" });
    expect(await p.identity()).toBeNull();
  });

  it("a refresh keeps the identity and does not call userinfo", async () => {
    accounts.a1 = { sub: "user-a", email: "a@example.com" };
    const p = await providerFor();
    await signIn(p, { access_token: "a1", token_type: "Bearer" });
    const before = calls.filter((c) => c.url === USERINFO).length;
    await p.saveTokens({ access_token: "a2", token_type: "Bearer" });
    expect(await p.identity()).toEqual({ sub: "user-a", email: "a@example.com" });
    expect(calls.filter((c) => c.url === USERINFO).length).toBe(before);
  });

  it("adds openid and email to the authorize scope when the server advertises them", async () => {
    const p = await providerFor();
    expect(await authorizeScope(p, "mcp offline_access")).toBe("mcp offline_access openid email");
  });

  it("leaves the authorize scope alone when the server does no OIDC", async () => {
    metadata = { issuer: ISSUER, scopes_supported: ["mcp", "email"] };
    const p = await providerFor();
    expect(await authorizeScope(p, "mcp")).toBe("mcp");
  });

  it("leaves an authorize URL without a scope alone", async () => {
    const p = await providerFor();
    expect(await authorizeScope(p, null)).toBeNull();
  });

  it("leaves the authorize scope alone when its metadata cannot be read", async () => {
    metadata = null;
    const p = await providerFor();
    expect(await authorizeScope(p, "mcp")).toBe("mcp");
  });

  it("never adds identity scopes to operator-configured scopes", async () => {
    const p = await providerFor({ scopes: ["mcp"] });
    expect(await authorizeScope(p, "mcp openid")).toBe("mcp");
  });

  // A person's sign-in to this server carries both of the provider's additions,
  // so its fallback has two parts to leave out: `[scope, prompt]` of each request.
  for (const [first, second] of [
    ["invalid_request", "invalid_scope"],
    ["invalid_scope", "invalid_request"],
  ] as const) {
    it(`leaves out the fresh login and the identity scopes once each, ${first} first`, async () => {
      const asked = (url: string | null | undefined) => {
        const params = new URL(url ?? "http://missing.invalid/").searchParams;
        return [params.get("scope"), params.get("prompt")];
      };
      const offered: string[] = [];
      const p = await providerFor({
        headlessAuthProbe: false,
        onInteractiveAuthRequired: (url) => offered.push(url),
      });
      p.setInteractiveAuthAllowed(true);
      const state = p.state();
      const authUrl = new URL("http://localhost:39991/oauth/authorize");
      authUrl.searchParams.set("state", state);
      authUrl.searchParams.set("scope", "mcp");
      try {
        await p.redirectToAuthorization(authUrl);
      } catch {
        // expected: the SDK's UnauthorizedError, once the flow is registered.
      }
      try {
        expect(asked(offered[0])).toEqual(["mcp openid email", "login"]);
        expect(asked(takeFallback(state, first))).toEqual(
          first === "invalid_request" ? ["mcp openid email", null] : ["mcp", "login"],
        );
        expect(takeFallback(state, first)).toBeNull();
        // The other addition is still there to leave out, once.
        const last = takeFallback(state, second);
        expect(asked(last)).toEqual(["mcp", null]);
        expect(takeFallback(state, second)).toBeNull();
        expect(offered.at(-1)).toBe(last as string);
      } finally {
        p.abandonPendingFlow();
      }
    });
  }
});
