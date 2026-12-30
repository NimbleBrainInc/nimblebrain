import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { ApiErrorBody, ComposioInitiateResponse } from "../../src/api/schemas/responses.ts";
import { assertConversationInWorkspaceOver } from "../helpers/conversation-ownership.ts";
import { readJson } from "../helpers/http.ts";

// ── @composio/core mock ─────────────────────────────────────────────
//
// Hoisted before the route file imports the SDK adapter — same
// pattern as composio-sdk.test.ts. Tests rewire `sdkCalls.*Impl` to
// drive specific behaviour. Without this, /initiate tests that
// exercise the adopt-existing path or the fresh-flow path would hit
// the real Composio API on a test run.
interface SdkCalls {
  listImpl: (q: unknown) => Promise<{ items?: Array<{ id?: unknown; status?: unknown }> }>;
  /**
   * Drives the redirect flow, which runs on Composio's hosted `link()`. The
   * mock's `initiate` throws on purpose: it is retired for Composio-managed
   * OAuth and cannot carry an auth config's required connection-initiation
   * fields, so a route that reaches for it must fail here rather than in
   * production.
   */
  linkImpl: (...args: unknown[]) => Promise<unknown>;
}
const sdkCalls: SdkCalls = {
  listImpl: async () => ({ items: [] }),
  linkImpl: async () => ({
    redirectUrl: "https://connect.composio.dev/link/lk_default",
    id: "ca_default",
  }),
};
mock.module("@composio/core", () => ({
  // Shape-complete vendor seam. bun's `mock.module` is process-global and
  // file-order sensitive, so every `@composio/core` registration must export
  // `AuthScheme` — read by sdk.ts's connectComposioApiKey — even where the suite
  // never calls it; omitting it leaves the key `undefined` under some discovery
  // orders and flakes CI.
  AuthScheme: {
    APIKey: (params: Record<string, string>) => ({
      authScheme: "API_KEY",
      val: { status: "ACTIVE", ...params },
    }),
  },
  Composio: class {
    connectedAccounts = {
      list: (q: unknown) => sdkCalls.listImpl(q),
      link: (...args: unknown[]) => sdkCalls.linkImpl(...args),
      initiate: () => {
        throw new Error("redirect arm must call connectedAccounts.link, not initiate");
      },
      delete: async () => undefined,
    };
    create = async () => ({
      sessionId: "session_default",
      mcp: { type: "http", url: "https://composio.test/mcp/x", headers: { "x-api-key": "k" } },
    });
  },
}));

import type { AuthMiddlewareOptions } from "../../src/api/auth-middleware.ts";
import type { AppContext, AppEnv } from "../../src/api/types.ts";
import type { ConnectorCatalog } from "../../src/connectors/catalog/catalog.ts";
import type { ConnectorCatalogEntry } from "../../src/connectors/catalog/types.ts";
import { _resetComposioConfigForTest } from "../../src/connectors/providers/composio/config.ts";
import {
  _clearAllConnectFlows,
  consumeConnectFlow,
  peekConnectFlow,
  registerConnectFlow,
} from "../../src/connectors/providers/composio/connect-flow-registry.ts";
import {
  composioConnectionPath,
  readComposioConnection,
  saveComposioConnection,
} from "../../src/connectors/providers/composio/connection.ts";
import { composioAuthRoutes } from "../../src/connectors/providers/composio/routes.ts";
import {
  composioCallbackUrl,
  composioUserId,
} from "../../src/connectors/providers/composio/sdk.ts";
import {
  _resetConnectorsConfigForTest,
  setConnectorsConfig,
} from "../../src/connectors/providers/config.ts";
import {
  type Connection,
  type ConnectionState,
  WORKSPACE_PRINCIPAL_ID,
} from "../../src/connectors/runtime/connection.ts";
import type { ConnectorLifecycleManager } from "../../src/connectors/runtime/lifecycle.ts";
import { slugifyServerName } from "../../src/connectors/runtime/paths.ts";
import type { ConnectorInstance } from "../../src/connectors/runtime/types.ts";
import type { ConnectorOwner } from "../../src/identity/connector-owner.ts";
import { IdentityConnectorStore } from "../../src/identity/connector-store.ts";
import { FIRST_PARTY_GRANT, type IdentityProvider } from "../../src/identity/provider.ts";
import { DEV_IDENTITY } from "../../src/identity/providers/dev.ts";
import { mintBrowserBinding } from "../../src/oauth/flow-binding.ts";
import type { EventSink } from "../../src/run/types.ts";
import type { Runtime } from "../../src/runtime/runtime.ts";
import type { ToolSource } from "../../src/tools/types.ts";
import type { WorkspaceRole } from "../../src/workspace/types.ts";
import type { WorkspaceStore } from "../../src/workspace/workspace-store.ts";
import { stub } from "../helpers/stub.ts";
import { makeWorkspace, seedWorkspaceRoot } from "../helpers/test-workspace.ts";

/** Auth that verifies every request as the dev user, as the `dev` provider does. */
const DEV_AUTH: AuthMiddlewareOptions = {
  provider: stub<IdentityProvider>({
    verifyRequest: async () => ({ ...DEV_IDENTITY, grant: FIRST_PARTY_GRANT }),
  }),
  eventSink: stub<EventSink>({ emit: () => {} }),
};

function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

/**
 * Register a pending connect flow as an authenticated initiate does: the
 * account `link()` created and a fresh browser binding. Returns the Cookie
 * header the bound browser sends on the callback.
 */
function startFlow(
  nonce: string,
  owner: ConnectorOwner,
  connectorId: string,
  connectedAccountId: string,
  returnTo: { returnWsId?: string; returnConversationId?: string } = {},
): string {
  const binding = mintBrowserBinding();
  registerConnectFlow(nonce, {
    owner,
    connectorId,
    connectedAccountId,
    bindingHash: binding.bindingHash,
    ...returnTo,
  });
  return `__Host-nb_composio_state=${binding.cookieValue}`;
}

/**
 * Minimal AppContext stub. The composio-auth routes touch only the
 * runtime accessor for the connector directory + work dir. The
 * workspace-scoped initiate route also runs `requireWorkspace`: with no identity provider the
 * caller is the dev user, and the stub store lists that user as a
 * member of `STUB_MEMBER_WS` and of no other workspace.
 */
/**
 * Capturing record of the last `recordConnectionStateChange` call the
 * stub lifecycle observed. Tests assert against `.lastCall` to verify
 * the callback / initiate adopt paths actually flip the connector's
 * persisted state. The callback wraps
 * `recordConnectionStateChange(...)` in a `try`, so a stub missing the
 * method would be silently swallowed and a refactor dropping the call
 * would go unnoticed. The stub succeeds AND records what was called.
 */
interface StubLifecycleCalls {
  recordConnectionStateChange: {
    lastCall: {
      serverName: string;
      wsId: string;
      principalId: string;
      state: string;
    } | null;
    callCount: number;
  };
  // Identity-plane analog: the user-owner callback / adopt paths bring the
  // personal connector's source online via `getIdentityConnectorSource`
  // (there is no per-principal connection-state machine, so they do NOT call
  // `recordConnectionStateChange`). Captured so the identity tests can assert
  // the source-recovery call fires and the workspace-only state transition
  // does not.
  getIdentityConnectorSource: {
    lastCall: { userId: string; serverName: string } | null;
    callCount: number;
  };
}

/** The one workspace the stub store admits the dev user to. */
const STUB_MEMBER_WS = "ws_0076759dbbe19fcc";
const STUB_FOREIGN_WS = "ws_0036bc4006dd6831";
/** The dev user `requireWorkspace` admits when no identity provider is configured. */
const DEV_USER_ID = "usr_default";
/** `usr_test`'s conversation in `STUB_MEMBER_WS`. */
const MY_CONV = "conv_00000000000000a1";
/** Another member's conversation in `STUB_MEMBER_WS`. */
const THEIR_CONV = "conv_00000000000000b2";
/** `usr_test`'s conversation stored in another workspace. */
const OTHER_WS_CONV = "conv_00000000000000c3";

function stubCtx(
  workDir: string,
  catalogEntry: ConnectorCatalogEntry | null,
  options: {
    ensureSourceRegisteredError?: Error;
    getIdentityConnectorSourceError?: Error;
    userId?: string;
    /** Whether the connector is installed in every workspace the lifecycle is asked about. Default true. */
    installed?: boolean;
    /** The role on the calling (dev) user's seat. Default `admin`. */
    callerRole?: WorkspaceRole;
    /** The state of the workspace's connection to the connector. Default: none. */
    connectionState?: ConnectionState;
  } = {},
): AppContext & { __lifecycleCalls: StubLifecycleCalls } {
  const calls: StubLifecycleCalls = {
    recordConnectionStateChange: { lastCall: null, callCount: 0 },
    getIdentityConnectorSource: { lastCall: null, callCount: 0 },
  };
  const lifecycle = stub<ConnectorLifecycleManager>({
    getInstance(): ConnectorInstance | null {
      if (options.installed === false) return null;
      const connections = new Map<string, Connection>();
      if (options.connectionState) {
        connections.set(
          WORKSPACE_PRINCIPAL_ID,
          stub<Connection>({ state: options.connectionState }),
        );
      }
      return stub<ConnectorInstance>({ connections });
    },
    recordConnectionStateChange(
      serverName: string,
      wsId: string,
      principalId: string,
      state: string,
    ): void {
      calls.recordConnectionStateChange.lastCall = { serverName, wsId, principalId, state };
      calls.recordConnectionStateChange.callCount++;
    },
    // The reconnect path (callback + initiate adopt) calls
    // `ensureSourceRegistered` before recording state to bring the
    // McpSource back up after a prior disconnect's
    // `teardownConnectionSource`. The stub no-ops by default; pass
    // `ensureSourceRegisteredError` to simulate a source-start
    // failure for the adopt-failure-path test.
    async ensureSourceRegistered(): Promise<void> {
      if (options.ensureSourceRegisteredError) {
        throw options.ensureSourceRegisteredError;
      }
    },
    // Identity-plane source holder: starts + registers a personal connector
    // into the user's registry from its persisted record. The real method
    // returns a source; the route only awaits it (ignores the return), so the
    // stub captures the call and resolves to an empty source.
    async getIdentityConnectorSource(userId: string, serverName: string): Promise<ToolSource> {
      calls.getIdentityConnectorSource.lastCall = { userId, serverName };
      calls.getIdentityConnectorSource.callCount++;
      if (options.getIdentityConnectorSourceError) {
        throw options.getIdentityConnectorSourceError;
      }
      return stub<ToolSource>({ name: serverName });
    },
  });
  const runtime = stub<Runtime>({
    getConnectorCatalog() {
      return stub<ConnectorCatalog>({
        catalogById: async (id: string) =>
          catalogEntry && catalogEntry.id === id ? catalogEntry : null,
      });
    },
    getWorkDir() {
      return workDir;
    },
    getLifecycle() {
      return lifecycle;
    },
    // The identity initiate route resolves the caller's user id from the
    // verified request identity. In dev-mode tests the identity is canned;
    // the stub returns a fixed id (overridable per test) so assertions can
    // pin the credential path / cookie-committed owner.
    resolveRequestUserId() {
      return options.userId ?? "usr_test";
    },
    // No identity provider: requireWorkspace() treats the caller as the dev user.
    getIdentityProvider() {
      return null;
    },
    assertConversationInWorkspace: assertConversationInWorkspaceOver([
      { wsId: STUB_MEMBER_WS, ownerId: "usr_test", conversationId: MY_CONV },
      { wsId: STUB_MEMBER_WS, ownerId: DEV_USER_ID, conversationId: THEIR_CONV },
      { wsId: "ws_0065ab540586462e", ownerId: "usr_test", conversationId: OTHER_WS_CONV },
    ]),
  });

  return {
    ...stub<AppContext>({
      runtime,
      workspaceStore: stub<WorkspaceStore>({
        get: async (id: string) =>
          id === STUB_MEMBER_WS
            ? makeWorkspace({
                id,
                members: [
                  { userId: DEV_USER_ID, role: options.callerRole ?? "admin" },
                  { userId: "usr_test", role: "member" },
                ],
              })
            : id === STUB_FOREIGN_WS
              ? makeWorkspace({ id, members: [{ userId: "usr_someone_else", role: "admin" }] })
              : null,
      }),
      authOptions: stub<AuthMiddlewareOptions>({}),
    }),
    __lifecycleCalls: calls,
  };
}

function composioEntry(id: string) {
  return {
    id,
    name: "Gmail",
    description: "test",
    iconUrl: "https://example.com/icon.png",
    url: "https://backend.composio.dev/v3/mcp/SERVER",
    auth: "composio" as const,
    composio: {
      toolkit: "gmail",
    },
  };
}

function freshDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "nb-composio-auth-"));
  seedWorkspaceRoot(dir, "ws_0001f3ac8053ce11");
  seedWorkspaceRoot(dir, "ws_0065ab540586462e");
  seedWorkspaceRoot(dir, "ws_0076759dbbe19fcc");
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// Every describe below installs a declared connector block, and it is a module
// singleton in a different cache from the composio config each describe resets
// on its own. File-level rather than per-describe: a per-describe hook covers
// the describe that has it and silently misses the next one added.
afterEach(_resetConnectorsConfigForTest);

describe("composioUserId", () => {
  const origTid = process.env.NB_TENANT_ID;
  afterEach(() => {
    if (origTid === undefined) delete process.env.NB_TENANT_ID;
    else process.env.NB_TENANT_ID = origTid;
  });

  test("returns wsId alone when NB_TENANT_ID is unset (single-tenant)", () => {
    delete process.env.NB_TENANT_ID;
    expect(composioUserId({ type: "workspace", wsId: "ws_0001f3ac8053ce11" })).toBe(
      "ws_0001f3ac8053ce11",
    );
  });

  test("prefixes tenant id when NB_TENANT_ID is set", () => {
    process.env.NB_TENANT_ID = "tenant-a";
    expect(composioUserId({ type: "workspace", wsId: "ws_0001f3ac8053ce11" })).toBe(
      "tenant-a:ws_0001f3ac8053ce11",
    );
  });

  test("trims whitespace on NB_TENANT_ID", () => {
    process.env.NB_TENANT_ID = "  tenant-b  ";
    expect(composioUserId({ type: "workspace", wsId: "ws_0001f3ac8053ce11" })).toBe(
      "tenant-b:ws_0001f3ac8053ce11",
    );
  });
});

describe("composioCallbackUrl", () => {
  const ENV_KEYS = [
    "NB_PUBLIC_ORIGIN",
    "NB_PLATFORM_HOST",
    "NB_CUSTOM_DOMAIN",
    "NB_CUSTOM_DOMAIN_CANONICAL",
    "NB_API_URL",
  ] as const;
  let savedEnv: Record<string, string | undefined>;
  beforeEach(() => {
    savedEnv = {};
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  test("derives from the tenant public origin (platform host)", () => {
    process.env.NB_PLATFORM_HOST = "platform.example.test";
    expect(composioCallbackUrl()).toBe("https://platform.example.test/v1/composio-auth/callback");
  });

  test("derives from the custom domain when canonical", () => {
    process.env.NB_PLATFORM_HOST = "platform.example.test";
    process.env.NB_CUSTOM_DOMAIN = "brain.example.test";
    expect(composioCallbackUrl()).toBe("https://brain.example.test/v1/composio-auth/callback");
  });

  test("ignores NB_API_URL — falls back to localhost", () => {
    process.env.NB_API_URL = "https://platform.example.test";
    expect(composioCallbackUrl()).toBe("http://localhost:27247/v1/composio-auth/callback");
  });

  test("falls back to localhost when unset", () => {
    expect(composioCallbackUrl()).toBe("http://localhost:27247/v1/composio-auth/callback");
  });
});

describe("GET /v1/composio-auth/proxy", () => {
  // Proxy reads from `validateComposioConfig().baseUrl` (validated +
  // cached at startup). For the override to kick in, `COMPOSIO_API_KEY`
  // must be set and `baseUrl` declared in the block — without the key,
  // validate returns the default base URL because the integration is
  // dormant. Reset the cache between tests so each case gets a fresh
  // validate pass.
  const origKey = process.env.COMPOSIO_API_KEY;
  beforeEach(() => {
    _resetComposioConfigForTest();
  });
  afterEach(() => {
    if (origKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = origKey;
    _resetComposioConfigForTest();
  });

  test("302s to backend.composio.dev with query params preserved", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { gmail: "ac_gmail" } } } });
    const app = composioAuthRoutes(stubCtx("/tmp/work", null));
    const res = await app.request(
      "http://nb.test/v1/composio-auth/proxy?code=abc&state=xyz&foo=bar",
    );
    expect(res.status).toBe(302);
    const loc = res.headers.get("location") ?? "";
    expect(loc.startsWith("https://backend.composio.dev/api/v3.1/toolkits/auth/callback")).toBe(
      true,
    );
    expect(loc.includes("code=abc")).toBe(true);
    expect(loc.includes("state=xyz")).toBe(true);
    expect(loc.includes("foo=bar")).toBe(true);
  });

  test("honors a declared baseUrl override (e.g. for self-hosted shim)", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({
      providers: {
        composio: { authConfigs: { gmail: "ac_gmail" }, baseUrl: "https://composio.example.com" },
      },
    });
    const app = composioAuthRoutes(stubCtx("/tmp/work", null));
    const res = await app.request("http://nb.test/v1/composio-auth/proxy?code=abc");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      "https://composio.example.com/api/v3.1/toolkits/auth/callback?code=abc",
    );
  });

  test("does not cache the redirect response", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { gmail: "ac_gmail" } } } });
    const app = composioAuthRoutes(stubCtx("/tmp/work", null));
    const res = await app.request("http://nb.test/v1/composio-auth/proxy?code=abc");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});

describe("GET /v1/composio-auth/callback", () => {
  // The registry is module-level state shared across the process; clear it so
  // one test's pending flow can't leak into the next.
  beforeEach(_clearAllConnectFlows);

  test("writes connection.json AND transitions lifecycle state when the flow + cookie match", async () => {
    const { dir, cleanup } = freshDir();
    try {
      const entry = composioEntry("com.google/gmail");
      const ctx = stubCtx(dir, entry);
      const app = composioAuthRoutes(ctx);
      const nonce = "deadbeefdeadbeefdeadbeefdeadbeef";
      const wsId = "ws_0076759dbbe19fcc";
      const cid = "com.google/gmail";
      // An authenticated /initiate registered this flow and bound this browser.
      const cookie = startFlow(nonce, { type: "workspace", wsId }, cid, "ca_xyz");

      const url =
        `http://nb.test/v1/composio-auth/callback?n=${nonce}` +
        "&connected_account_id=ca_xyz&status=ACTIVE";
      const res = await app.request(url, { headers: { cookie } });

      // Redirect straight back to the workspace-scoped connectors page for the
      // workspace the connection landed in, naming the connector's server name
      // so the page can confirm it. No page is rendered.
      expect(res.status).toBe(302);
      expect(res.headers.get("Location") ?? "").toEndWith(
        "/w/0076759dbbe19fcc/plugins?connected=com-google-gmail&owner=workspace",
      );

      const stored = await readComposioConnection(dir, { type: "workspace", wsId }, cid);
      expect(stored).not.toBeNull();
      expect(stored?.connectedAccountId).toBe("ca_xyz");
      expect(stored?.toolkit).toBe("gmail");
      expect(stored?.status).toBe("ACTIVE");

      // Lifecycle state transition is required — without it the UI
      // shows "Sign-in required" until the next platform restart even
      // though connection.json landed. Asserting the exact call shape
      // catches a refactor that drops the transition silently (the
      // route's `try/catch` would otherwise hide the regression).
      expect(ctx.__lifecycleCalls.recordConnectionStateChange.callCount).toBe(1);
      expect(ctx.__lifecycleCalls.recordConnectionStateChange.lastCall).toEqual({
        serverName: "com-google-gmail",
        wsId: "ws_0076759dbbe19fcc",
        principalId: "_workspace",
        state: "running",
      });

      // Cookie cleared so refresh of the success page can't replay.
      const setCookie = res.headers.get("set-cookie") ?? "";
      expect(setCookie).toBe(
        "__Host-nb_composio_state=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0; Secure",
      );
    } finally {
      cleanup();
    }
  });

  // A consent denied at the vendor comes back as `status=failed` with NO `error`
  // param — verified against a real denial through Composio's hosted flow. The
  // cookie and flow record are both valid here (the user really did start this
  // connect), so nothing else in the chain would stop it: the connection would
  // be persisted and the connector reported connected, against an account
  // Composio has already marked FAILED.
  test("a denied consent does not persist a connection or flip the connector on", async () => {
    const { dir, cleanup } = freshDir();
    try {
      const cid = "com.google/gmail";
      const wsId = "ws_0076759dbbe19fcc";
      const ctx = stubCtx(dir, composioEntry(cid));
      const app = composioAuthRoutes(ctx);
      // Case and surrounding space both have to be absorbed: the same outcome is
      // spelled `failed` on the redirect and `FAILED` on the connected-account
      // record, so a comparison against the raw param would catch one and miss
      // the other. A refused callback consumes its flow, so each variant runs
      // on its own.
      for (const [i, status] of ["failed", "FAILED", "%20Failed%20"].entries()) {
        const nonce = `beefbeef${i}`;
        const cookie = startFlow(nonce, { type: "workspace", wsId }, cid, "ca_denied");
        const res = await app.request(
          `http://nb.test/v1/composio-auth/callback?n=${nonce}` +
            `&connected_account_id=ca_denied&status=${status}`,
          { headers: { cookie } },
        );

        expect(res.status).toBe(400);
        expect(await res.text()).toContain("Connection failed");
      }

      expect(await readComposioConnection(dir, { type: "workspace", wsId }, cid)).toBeNull();
      expect(ctx.__lifecycleCalls.recordConnectionStateChange.callCount).toBe(0);
    } finally {
      cleanup();
    }
  });

  test("forged cookie without a server-side flow is rejected — no cross-owner write", async () => {
    // The reported vulnerability: the callback is unauthenticated and the
    // `nb_composio_state` cookie was a bare sha256 of values the caller already
    // knows, so anyone could author it and drop a connection.json under a
    // victim's credential root. The server-side flow record — creatable only by
    // an authenticated /initiate — is the real gate. Here NO flow is registered;
    // a self-authored cookie must not land a connection.
    const { dir, cleanup } = freshDir();
    try {
      const app = composioAuthRoutes(stubCtx(dir, composioEntry("com.google/gmail")));
      const nonce = "0123456789abcdef0123456789abcdef";
      const victim = "usr_victim";
      // Attacker computes the cookie themselves — it commits to nothing secret.
      const forgedCookie = sha256Hex(nonce);
      const url =
        `http://nb.test/v1/composio-auth/callback?n=${nonce}&usr=${victim}` +
        "&connected_account_id=ca_attacker&status=ACTIVE";
      const res = await app.request(url, {
        headers: { cookie: `__Host-nb_composio_state=${forgedCookie}` },
      });

      expect(res.status).toBe(400);
      expect(await res.text()).toContain("Unknown or expired");
      // Nothing written for the victim — the owner comes from the absent record,
      // and the legacy `usr=` query param is ignored entirely.
      const { existsSync } = await import("node:fs");
      expect(
        existsSync(
          composioConnectionPath(dir, { type: "user", userId: victim }, "com.google/gmail"),
        ),
      ).toBe(false);
    } finally {
      cleanup();
    }
  });

  test("rejects when nonce cookie missing, even with a registered flow", async () => {
    const { dir, cleanup } = freshDir();
    try {
      const app = composioAuthRoutes(stubCtx(dir, composioEntry("com.google/gmail")));
      const nonce = "abc123abc123abc123abc123abc123ab";
      startFlow(
        nonce,
        { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
        "com.google/gmail",
        "ca_xyz",
      );
      const url =
        `http://nb.test/v1/composio-auth/callback?n=${nonce}` +
        "&connected_account_id=ca_xyz&status=ACTIVE";
      const res = await app.request(url); // no cookie
      expect(res.status).toBe(400);
      const path = composioConnectionPath(
        dir,
        { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
        "com.google/gmail",
      );
      const { existsSync } = await import("node:fs");
      expect(existsSync(path)).toBe(false);
    } finally {
      cleanup();
    }
  });

  test("rejects a cookie the initiate did not set, and leaves the flow for its own browser", async () => {
    const { dir, cleanup } = freshDir();
    try {
      const app = composioAuthRoutes(stubCtx(dir, composioEntry("com.google/gmail")));
      const nonce = "feedfacefeedfacefeedfacefeedface";
      const cookie = startFlow(
        nonce,
        { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
        "com.google/gmail",
        "ca_xyz",
      );
      const url =
        `http://nb.test/v1/composio-auth/callback?n=${nonce}` +
        "&connected_account_id=ca_xyz&status=ACTIVE";
      // A cookie computed from the nonce in the URL, and another binding's value.
      for (const wrong of [sha256Hex(nonce), mintBrowserBinding().cookieValue]) {
        const res = await app.request(url, {
          headers: { cookie: `__Host-nb_composio_state=${wrong}` },
        });
        expect(res.status).toBe(400);
        expect(await res.text()).toContain("Authorization session mismatch");
      }
      // A mismatched browser ends nothing: the bound one still completes the flow.
      expect((await app.request(url, { headers: { cookie } })).status).toBe(302);
    } finally {
      cleanup();
    }
  });

  test("400s on missing required params (no connectedAccountId)", async () => {
    const { dir, cleanup } = freshDir();
    try {
      const app = composioAuthRoutes(stubCtx(dir, composioEntry("com.google/gmail")));
      const nonce = "abcabcabcabcabcabcabcabcabcabcab";
      const cookie = startFlow(
        nonce,
        { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
        "com.google/gmail",
        "ca_xyz",
      );
      const res = await app.request(`http://nb.test/v1/composio-auth/callback?n=${nonce}`, {
        headers: { cookie },
      });
      expect(res.status).toBe(400);
    } finally {
      cleanup();
    }
  });

  test("400s when the catalog entry is not composio-backed", async () => {
    const { dir, cleanup } = freshDir();
    try {
      // Stub returns no catalog entry.
      const app = composioAuthRoutes(stubCtx(dir, null));
      const nonce = "1111111111111111111111111111111a";
      const cookie = startFlow(
        nonce,
        { type: "workspace", wsId: "ws_0076759dbbe19fcc" },
        "com.google/gmail",
        "ca_xyz",
      );
      const url =
        `http://nb.test/v1/composio-auth/callback?n=${nonce}` +
        "&connected_account_id=ca_xyz&status=ACTIVE";
      const res = await app.request(url, { headers: { cookie } });
      expect(res.status).toBe(400);
    } finally {
      cleanup();
    }
  });
});

// ── POST /v1/workspaces/:wsId/composio-auth/initiate ─────────────────
//
// Route-level tests for the initiate endpoint. Mirrors the dev-mode
// pattern from test/unit/api/mcp-auth-routes.test.ts: requireAuth passes
// with no identity and requireWorkspace admits the dev user to the
// workspace in the path, so the route's CORS / cookie / adopt-existing
// logic is covered without a real identity provider. The Composio SDK is mocked at the module boundary
// (top of this file) — tests rewire `sdkCalls.*Impl` to drive
// list-returns-active vs list-empty behaviour.

describe("POST /v1/workspaces/:wsId/composio-auth/initiate", () => {
  const WS_ID = STUB_MEMBER_WS;
  const INITIATE_URL = `http://nb.test/v1/workspaces/${WS_ID}/composio-auth/initiate`;
  const savedEnv: Record<string, string | undefined> = {};
  const TRACKED = [
    "COMPOSIO_API_KEY",
    "COMPOSIO_API_BASE_URL",
    "NB_TENANT_ID",
    "NB_API_URL",
    "NB_WEB_URL",
  ];

  beforeEach(() => {
    for (const k of TRACKED) savedEnv[k] = process.env[k];
    for (const k of TRACKED) delete process.env[k];
    _resetComposioConfigForTest();
    sdkCalls.listImpl = async () => ({ items: [] });
    sdkCalls.linkImpl = async () => ({
      redirectUrl: "https://connect.composio.dev/link/lk_test",
      id: "ca_test",
    });
  });

  afterEach(() => {
    for (const k of TRACKED) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    _resetComposioConfigForTest();
  });

  /**
   * Build a Hono app over the real routes (matches the
   * mcp-auth-routes.test.ts pattern). The route's own
   * `requireAuth(authOptions)` passes in dev mode, and
   * `requireWorkspace(ctx)` admits the dev user to `WS_ID`.
   */
  function makeApp(catalogEntry: ConnectorCatalogEntry | null): {
    app: Hono<AppEnv>;
    ctx: ReturnType<typeof stubCtx>;
  } {
    const ctx = stubCtx("/tmp/nb-initiate-test", catalogEntry);
    // Auth that verifies every request as the dev user, as the `dev`
    // provider does, so requireAuth admits it.
    ctx.authOptions = DEV_AUTH;
    const app = new Hono<AppEnv>();
    app.route("/", composioAuthRoutes(ctx));
    return { app, ctx };
  }

  // What signing an account in asks (ADR-0092): `workspace:connect` for a
  // connector with no account, and `workspace:manage` for one that has one,
  // since every member's work runs under the account it has.
  describe("what the caller's role must hold", () => {
    let work: { dir: string; cleanup: () => void };
    beforeEach(() => {
      work = freshDir();
    });
    afterEach(() => work.cleanup());

    /** `storedAccount`: the provider holds an account for the workspace. */
    async function initiate(
      options: Parameters<typeof stubCtx>[2] & { storedAccount?: boolean },
    ): Promise<Response> {
      process.env.COMPOSIO_API_KEY = "k_test";
      setConnectorsConfig({ providers: { composio: { authConfigs: { gmail: "ac_gmail" } } } });
      if (options.storedAccount) {
        await saveComposioConnection(
          work.dir,
          { type: "workspace", wsId: WS_ID },
          "com.google/gmail",
          {
            connectedAccountId: "ca_stored",
            toolkit: "gmail",
            userId: "u",
            connectedAt: "2026-01-01T00:00:00Z",
            status: "ACTIVE",
          },
        );
      }
      const ctx = stubCtx(work.dir, composioEntry("com.google/gmail"), options);
      ctx.authOptions = DEV_AUTH;
      const app = new Hono<AppEnv>();
      app.route("/", composioAuthRoutes(ctx));
      return await app.request(INITIATE_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ connectorId: "com.google/gmail" }),
      });
    }

    function refusalFor(permission: string, allows: string) {
      return {
        error: "permission_denied",
        message: `This needs permission to ${allows} (\`${permission}\`).`,
        details: { requires: [permission] },
      };
    }

    test("a member connects a connector that has no account", async () => {
      const res = await initiate({ callerRole: "member" });
      expect(res.status).toBe(200);
      expect((await readJson<ComposioInitiateResponse>(res)).authorizationUrl).toBe(
        "https://connect.composio.dev/link/lk_test",
      );
    });

    test("a member reconnects one whose sign-in was lost, though its account is still stored", async () => {
      const res = await initiate({
        callerRole: "member",
        connectionState: "reauth_required",
        storedAccount: true,
      });
      expect(res.status).toBe(200);
    });

    // A connection that is not serving says nothing about the account: the
    // stored account answers, so a failed transport is not a first connect.
    const NOT_SERVING: ConnectionState[] = ["dead", "crashed", "starting", "stopped"];
    for (const connectionState of NOT_SERVING) {
      test(`a member is refused a ${connectionState} connector that has a stored account`, async () => {
        const res = await initiate({ callerRole: "member", connectionState, storedAccount: true });
        expect(res.status).toBe(403);
        expect(await readJson<ApiErrorBody>(res)).toEqual(
          refusalFor("workspace:manage", "manage this workspace"),
        );
        expect(res.headers.get("set-cookie")).toBeNull();
      });

      test(`a member connects a ${connectionState} connector that has no stored account`, async () => {
        const res = await initiate({ callerRole: "member", connectionState });
        expect(res.status).toBe(200);
      });
    }

    test("a member is refused a connector with a stored account and no connection recorded", async () => {
      const res = await initiate({ callerRole: "member", storedAccount: true });
      expect(res.status).toBe(403);
    });

    test("a member connects a signed-out connector, whatever is stored", async () => {
      const res = await initiate({
        callerRole: "member",
        connectionState: "not_authenticated",
        storedAccount: true,
      });
      expect(res.status).toBe(200);
    });

    test("an admin may connect a connector whose transport failed", async () => {
      const res = await initiate({
        callerRole: "admin",
        connectionState: "dead",
        storedAccount: true,
      });
      expect(res.status).toBe(200);
    });

    test("a member is refused a connector that is connected, and nothing is asked of the provider", async () => {
      let asked = 0;
      sdkCalls.listImpl = async () => {
        asked++;
        return { items: [{ id: "ca_active", status: "ACTIVE" }] };
      };
      sdkCalls.linkImpl = async () => {
        asked++;
        return { redirectUrl: "https://connect.composio.dev/link/lk_x", id: "ca_x" };
      };

      const res = await initiate({ callerRole: "member", connectionState: "running" });

      expect(res.status).toBe(403);
      expect(await readJson<ApiErrorBody>(res)).toEqual(
        refusalFor("workspace:manage", "manage this workspace"),
      );
      expect(asked).toBe(0);
      expect(res.headers.get("set-cookie")).toBeNull();
    });

    test("an admin may connect one that is connected", async () => {
      const res = await initiate({ callerRole: "admin", connectionState: "running" });
      expect(res.status).toBe(200);
    });

    test("a seat with a role the kernel does not know is refused a first connect", async () => {
      // biome-ignore lint/plugin/never-cast: a stored role outside the type, as a hand-edited or newer file could hold
      const res = await initiate({ callerRole: "auditor" as never });
      expect(res.status).toBe(403);
      expect(await readJson<ApiErrorBody>(res)).toEqual(
        refusalFor("workspace:connect", "sign an account in to a connector in this workspace"),
      );
    });
  });

  test("(a) happy path: fresh flow returns redirect URL + binds nonce cookie", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { gmail: "ac_gmail" } } } });
    sdkCalls.listImpl = async () => ({ items: [] }); // no existing connection
    sdkCalls.linkImpl = async () => ({
      redirectUrl: "https://connect.composio.dev/link/lk_42",
      id: "ca_pending",
    });

    const { app } = makeApp(composioEntry("com.google/gmail"));
    const res = await app.request(INITIATE_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ connectorId: "com.google/gmail" }),
    });

    expect(res.status).toBe(200);
    const body = await readJson<ComposioInitiateResponse>(res);
    expect(body.authorizationUrl).toBe("https://connect.composio.dev/link/lk_42");
    expect(body.alreadyConnected).toBeUndefined();

    // Cookie shape: `__Host-`, Secure, Path=/ and no Domain, as the prefix
    // requires; HttpOnly + SameSite=Lax. The value is random, so assert
    // structural properties only.
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie.startsWith("__Host-nb_composio_state=")).toBe(true);
    expect(setCookie.endsWith("; Secure")).toBe(true);
    expect(setCookie.includes("Domain")).toBe(false);
    expect(setCookie.includes("HttpOnly")).toBe(true);
    expect(setCookie.includes("SameSite=Lax")).toBe(true);
    expect(setCookie.includes("Path=/;")).toBe(true);
  });

  test("(b) adopt-existing: short-circuits OAuth, writes connection.json, no nonce cookie", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { gmail: "ac_gmail" } } } });
    // Existing ACTIVE account at Composio (e.g. from the chat-side
    // prompt flow or a prior install). Adopt path takes over.
    sdkCalls.listImpl = async () => ({
      items: [{ id: "ca_already_active", status: "ACTIVE" }],
    });
    // The redirect call should NEVER be reached in this branch — fail the
    // test loudly if it is, instead of silently passing.
    sdkCalls.linkImpl = async () => {
      throw new Error("adopt-existing path should not call connectedAccounts.link");
    };

    // Spy on saveComposioConnection by inspecting the filesystem after.
    const dir = mkdtempSync(join(tmpdir(), "nb-adopt-"));
    seedWorkspaceRoot(dir, "ws_0001f3ac8053ce11");
    seedWorkspaceRoot(dir, "ws_0065ab540586462e");
    seedWorkspaceRoot(dir, "ws_0076759dbbe19fcc");
    try {
      const ctx = stubCtx(dir, composioEntry("com.google/gmail"));
      ctx.authOptions = DEV_AUTH;
      const app = new Hono<AppEnv>();
      app.route("/", composioAuthRoutes(ctx));

      const res = await app.request(INITIATE_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ connectorId: "com.google/gmail" }),
      });

      expect(res.status).toBe(200);
      const body = await readJson<ComposioInitiateResponse>(res);
      expect(body.alreadyConnected).toBe(true);

      // connection.json landed on disk under the existing account id.
      const stored = await readComposioConnection(
        dir,
        { type: "workspace", wsId: WS_ID },
        "com.google/gmail",
      );
      expect(stored?.connectedAccountId).toBe("ca_already_active");
      expect(stored?.toolkit).toBe("gmail");

      // Lifecycle state was transitioned to running so the UI flips
      // without waiting for restart. Captured by the stubCtx mock.
      expect(ctx.__lifecycleCalls.recordConnectionStateChange.lastCall?.state).toBe("running");

      // No fresh nonce cookie — there's no return-leg to verify.
      const setCookie = res.headers.get("set-cookie") ?? "";
      expect(setCookie.includes("nb_composio_state=")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("(b2) adopt-existing: source-register failure returns 502 and leaves connection.json absent", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { gmail: "ac_gmail" } } } });
    sdkCalls.listImpl = async () => ({
      items: [{ id: "ca_already_active", status: "ACTIVE" }],
    });
    sdkCalls.linkImpl = async () => {
      throw new Error("adopt-failure path should not call connectedAccounts.link");
    };

    const dir = mkdtempSync(join(tmpdir(), "nb-adopt-fail-"));
    seedWorkspaceRoot(dir, "ws_0001f3ac8053ce11");
    seedWorkspaceRoot(dir, "ws_0065ab540586462e");
    seedWorkspaceRoot(dir, "ws_0076759dbbe19fcc");
    try {
      // Force ensureSourceRegistered to throw so we exercise the
      // failure path: contract is that connection.json must NOT be
      // written (so the next retry runs a clean adopt-existing) and
      // the SPA receives an honest error, not a misleading success.
      const ctx = stubCtx(dir, composioEntry("com.google/gmail"), {
        ensureSourceRegisteredError: new Error("startConnectorSource refused"),
      });
      ctx.authOptions = DEV_AUTH;
      const app = new Hono<AppEnv>();
      app.route("/", composioAuthRoutes(ctx));

      const res = await app.request(INITIATE_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ connectorId: "com.google/gmail" }),
      });

      expect(res.status).toBe(502);
      const body = await readJson<ApiErrorBody>(res);
      expect(body.error).toBe("composio_adopt_source_start_failed");

      // connection.json must NOT be on disk — that's the whole point
      // of the reorder. A "connected" state marker without a running
      // source is exactly the lie the previous code was telling.
      const stored = await readComposioConnection(
        dir,
        { type: "workspace", wsId: WS_ID },
        "com.google/gmail",
      );
      expect(stored).toBeNull();

      // recordConnectionStateChange must NOT have been called either
      // (no lying about state in-memory, just as none on disk).
      expect(ctx.__lifecycleCalls.recordConnectionStateChange.callCount).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("(c) returns 500 when COMPOSIO_API_KEY is unset", async () => {
    // No COMPOSIO_API_KEY, and no declared auth config either. Both causes
    // return the same `composio_unconfigured` code, so the code alone proves
    // nothing about which one fired — assert the message, which is the only
    // thing that separates them.

    const { app } = makeApp(composioEntry("com.google/gmail"));
    const res = await app.request(INITIATE_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ connectorId: "com.google/gmail" }),
    });

    expect(res.status).toBe(500);
    const body = await readJson<ApiErrorBody>(res);
    expect(body.error).toBe("composio_unconfigured");
    expect(body.message).toBe("Composio integration not configured.");
  });

  test("(d) returns 500 when the toolkit has no auth-config id", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: {} } } });

    const { app } = makeApp(composioEntry("com.google/gmail"));
    const res = await app.request(INITIATE_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ connectorId: "com.google/gmail" }),
    });

    expect(res.status).toBe(500);
    const body = await readJson<ApiErrorBody>(res);
    expect(body.error).toBe("composio_unconfigured");
    // Distinguishes this from (c): same code, different cause.
    expect(body.message).toContain("auth config");
  });

  test("(e) returns 400 wrong_auth_kind when catalog entry isn't composio-backed", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { gmail: "ac_gmail" } } } });
    // Catalog entry exists but its auth kind is `dcr` — the request
    // is well-formed but the connector is the wrong type for this
    // endpoint. /v1/workspaces/:wsId/mcp-auth/initiate is the right destination.
    const entry = {
      id: "com.example/native",
      name: "Native",
      description: "test",
      iconUrl: "https://example.com/icon.png",
      url: "https://mcp.example.com/mcp",
      auth: "dcr" as const,
    };
    const { app } = makeApp(entry);
    const res = await app.request(INITIATE_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ connectorId: "com.example/native" }),
    });

    expect(res.status).toBe(400);
    const body = await readJson<ApiErrorBody>(res);
    expect(body.error).toBe("wrong_auth_kind");
  });

  test("(f) returns 400 bad_request when connectorId is malformed", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { gmail: "ac_gmail" } } } });

    const { app } = makeApp(composioEntry("com.google/gmail"));
    // `..` substring rejected by isValidConnectorId — defense-in-depth
    // against catalog ids carrying path-traversal markers even though
    // connectorSlug would also disarm them downstream.
    const res = await app.request(INITIATE_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ connectorId: "../escape" }),
    });

    expect(res.status).toBe(400);
    const body = await readJson<ApiErrorBody>(res);
    expect(body.error).toBe("bad_request");
  });

  test("returns 404 connector_not_found when catalog has no entry", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { gmail: "ac_gmail" } } } });

    const { app } = makeApp(null); // empty catalog
    const res = await app.request(INITIATE_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ connectorId: "com.google/gmail" }),
    });

    expect(res.status).toBe(404);
    const body = await readJson<ApiErrorBody>(res);
    expect(body.error).toBe("connector_not_found");
  });

  test("returns 400 bad_request on non-JSON body", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { gmail: "ac_gmail" } } } });

    const { app } = makeApp(composioEntry("com.google/gmail"));
    const res = await app.request(INITIATE_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "not json",
    });

    expect(res.status).toBe(400);
    const body = await readJson<ApiErrorBody>(res);
    expect(body.error).toBe("bad_request");
  });

  test("answers a malformed, unknown or non-member workspace identically, and starts no flow", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { gmail: "ac_gmail" } } } });
    sdkCalls.linkImpl = async () => {
      throw new Error("a refused workspace must not reach connectedAccounts.link");
    };

    const { app } = makeApp(composioEntry("com.google/gmail"));
    const answers: Array<{ status: number; body: string }> = [];
    for (const wsId of ["ws_bad-id", "ws_00515a687ea5ef98", STUB_FOREIGN_WS]) {
      const res = await app.request(`http://nb.test/v1/workspaces/${wsId}/composio-auth/initiate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ connectorId: "com.google/gmail" }),
      });
      expect(res.headers.get("set-cookie")).toBeNull();
      answers.push({ status: res.status, body: await res.text() });
    }
    expect(answers[0]!.status).toBe(404);
    expect(JSON.parse(answers[0]!.body).error).toBe("workspace_error");
    for (const answer of answers) expect(answer).toEqual(answers[0]!);
  });

  test("the unscoped /v1/composio-auth/initiate path is not a route", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { gmail: "ac_gmail" } } } });

    const { app } = makeApp(composioEntry("com.google/gmail"));
    const res = await app.request("http://nb.test/v1/composio-auth/initiate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ connectorId: "com.google/gmail" }),
    });

    expect(res.status).toBe(404);
    expect(res.headers.get("set-cookie")).toBeNull();
  });
});

// ── POST /v1/composio-auth/initiate-identity ─────────────────────────
//
// The identity-plane sibling of /initiate: connect a PERSONAL Composio
// connector on the caller's own identity, with NO workspace in context.
// Same dev-mode-auth pattern as the workspace initiate describe, but the
// route has no workspace in its path — it has `requireAuth` but not
// `requireWorkspace`, so it resolves its owner from the verified identity,
// never from a workspace. These tests are the identity analog of
// the /initiate happy-path + adopt-existing cases; the workspace path
// above is left byte-identical (the shared `connectComposio` helper only
// varies on `owner`).
describe("POST /v1/composio-auth/initiate-identity", () => {
  const USER_ID = "usr_test";
  const savedEnv: Record<string, string | undefined> = {};
  const TRACKED = [
    "COMPOSIO_API_KEY",
    "COMPOSIO_API_BASE_URL",
    "NB_TENANT_ID",
    "NB_API_URL",
    "NB_WEB_URL",
  ];

  beforeEach(() => {
    for (const k of TRACKED) savedEnv[k] = process.env[k];
    for (const k of TRACKED) delete process.env[k];
    _resetComposioConfigForTest();
    sdkCalls.listImpl = async () => ({ items: [] });
    sdkCalls.linkImpl = async () => ({
      redirectUrl: "https://connect.composio.dev/link/lk_identity",
      id: "ca_identity",
    });
  });

  afterEach(() => {
    for (const k of TRACKED) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    _resetComposioConfigForTest();
  });

  async function makeIdentityApp(
    catalogEntry: ConnectorCatalogEntry | null,
    dir = "/tmp/nb-initiate-identity-test",
    opts: { seedInstall?: boolean } = {},
  ): Promise<{ app: Hono<AppEnv>; ctx: ReturnType<typeof stubCtx> }> {
    const ctx = stubCtx(dir, catalogEntry, { userId: USER_ID });
    ctx.authOptions = DEV_AUTH;
    // A personal connector must be installed on the identity before it can be
    // connected; seed the install ref so the route's precheck passes (skip it to
    // exercise the not-installed path).
    if (opts.seedInstall !== false && catalogEntry) {
      await new IdentityConnectorStore({ workDir: dir }).add(USER_ID, {
        url: `https://mcp.example.com/${slugifyServerName(catalogEntry.id)}`,
        serverName: slugifyServerName(catalogEntry.id),
        ui: null,
      });
    }
    const app = new Hono<AppEnv>();
    // No workspace-injection middleware — proves the route needs no workspace.
    app.route("/", composioAuthRoutes(ctx));
    return { app, ctx };
  }

  test("(a) fresh flow: drives Composio with the user identity, carries only the nonce, binds the cookie", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { gmail: "ac_gmail" } } } });
    sdkCalls.listImpl = async () => ({ items: [] }); // no existing connection
    let linkArgs: unknown[] = [];
    sdkCalls.linkImpl = async (...args: unknown[]) => {
      linkArgs = args;
      return { redirectUrl: "https://connect.composio.dev/link/lk_identity", id: "ca_identity" };
    };

    const { app } = await makeIdentityApp(composioEntry("com.google/gmail"));
    const res = await app.request("http://nb.test/v1/composio-auth/initiate-identity", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ connectorId: "com.google/gmail" }),
    });

    expect(res.status).toBe(200);
    const body = await readJson<ComposioInitiateResponse>(res);
    expect(body.authorizationUrl).toBe("https://connect.composio.dev/link/lk_identity");
    expect(body.alreadyConnected).toBeUndefined();

    // Composio-side identity is the USER namespace (`user:<id>`), never a
    // workspace — single-tenant here (NB_TENANT_ID unset), so no tenant prefix.
    expect(linkArgs[0]).toBe("user:usr_test");
    expect(linkArgs[0]).toBe(composioUserId({ type: "user", userId: USER_ID }));

    // The callback URL carries only the nonce — the owner (user vs workspace)
    // and connector live in the server-side flow record, not the query, so the
    // vendor return leg can't be steered to a different owner.
    const cbUrl = new URL((linkArgs[2] as { callbackUrl: string }).callbackUrl);
    const nonce = cbUrl.searchParams.get("n") ?? "";
    expect(nonce.length).toBeGreaterThan(0);
    expect(cbUrl.searchParams.get("usr")).toBeNull();
    expect(cbUrl.searchParams.get("ws")).toBeNull();
    expect(cbUrl.searchParams.get("cid")).toBeNull();

    // The cookie is a random binding, not derivable from the nonce; the flow
    // records its hash and the account `link()` created.
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie.includes("HttpOnly")).toBe(true);
    expect(setCookie.includes("SameSite=Lax")).toBe(true);
    expect(setCookie.includes("Path=/;")).toBe(true);
    const cookieValue = /^__Host-nb_composio_state=([0-9a-f]{64})/.exec(setCookie)?.[1] ?? "";
    expect(cookieValue).not.toBe(sha256Hex(nonce));
    const flow = peekConnectFlow(nonce);
    expect(flow?.bindingHash).toBe(sha256Hex(cookieValue));
    expect(flow?.connectedAccountId).toBe("ca_identity");
  });

  test("a returnWorkspaceId the caller belongs to is recorded on the connect flow", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { gmail: "ac_gmail" } } } });
    let linkArgs: unknown[] = [];
    sdkCalls.linkImpl = async (...args: unknown[]) => {
      linkArgs = args;
      return { redirectUrl: "https://connect.composio.dev/link/lk_identity", id: "ca_identity" };
    };

    const { app } = await makeIdentityApp(composioEntry("com.google/gmail"));
    const res = await app.request("http://nb.test/v1/composio-auth/initiate-identity", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ connectorId: "com.google/gmail", returnWorkspaceId: STUB_MEMBER_WS }),
    });

    expect(res.status).toBe(200);
    const nonce =
      new URL((linkArgs[2] as { callbackUrl: string }).callbackUrl).searchParams.get("n") ?? "";
    expect(consumeConnectFlow(nonce)?.returnWsId).toBe(STUB_MEMBER_WS);
  });

  test("a returnWorkspaceId the caller does not belong to is refused before Composio is called", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { gmail: "ac_gmail" } } } });
    sdkCalls.linkImpl = async () => {
      throw new Error("a refused initiate must not reach Composio");
    };

    const { app } = await makeIdentityApp(composioEntry("com.google/gmail"));
    for (const returnWorkspaceId of [STUB_FOREIGN_WS, "ws_00000000000000ff", "nope"]) {
      const res = await app.request("http://nb.test/v1/composio-auth/initiate-identity", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ connectorId: "com.google/gmail", returnWorkspaceId }),
      });
      expect(res.status).toBe(404);
      expect(res.headers.get("set-cookie")).toBeNull();
    }
  });

  test("a returnConversationId the caller owns in returnWorkspaceId is recorded on the connect flow", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { gmail: "ac_gmail" } } } });
    let linkArgs: unknown[] = [];
    sdkCalls.linkImpl = async (...args: unknown[]) => {
      linkArgs = args;
      return { redirectUrl: "https://connect.composio.dev/link/lk_identity", id: "ca_identity" };
    };

    const { app } = await makeIdentityApp(composioEntry("com.google/gmail"));
    const res = await app.request("http://nb.test/v1/composio-auth/initiate-identity", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        connectorId: "com.google/gmail",
        returnWorkspaceId: STUB_MEMBER_WS,
        returnConversationId: MY_CONV,
      }),
    });

    expect(res.status).toBe(200);
    const cbUrl = new URL((linkArgs[2] as { callbackUrl: string }).callbackUrl);
    // The conversation never rides in the vendor's callback URL.
    expect(cbUrl.search).not.toContain(MY_CONV);
    expect(consumeConnectFlow(cbUrl.searchParams.get("n") ?? "")).toMatchObject({
      returnWsId: STUB_MEMBER_WS,
      returnConversationId: MY_CONV,
    });
  });

  test("a returnConversationId that is not the caller's in returnWorkspaceId is refused like a workspace, before Composio is called", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { gmail: "ac_gmail" } } } });
    let vendorCalls = 0;
    sdkCalls.listImpl = async () => {
      vendorCalls++;
      return { items: [] };
    };
    sdkCalls.linkImpl = async () => {
      vendorCalls++;
      throw new Error("a refused initiate must not reach Composio");
    };

    const { app } = await makeIdentityApp(composioEntry("com.google/gmail"));
    const initiate = (body: Record<string, unknown>) =>
      app.request("http://nb.test/v1/composio-auth/initiate-identity", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ connectorId: "com.google/gmail", ...body }),
      });
    const expected = await readJson<ApiErrorBody>(
      await initiate({ returnWorkspaceId: STUB_FOREIGN_WS }),
    );
    const cases: Array<{ name: string; body: Record<string, unknown> }> = [
      {
        name: "another member's",
        body: { returnWorkspaceId: STUB_MEMBER_WS, returnConversationId: THEIR_CONV },
      },
      {
        name: "in another workspace",
        body: { returnWorkspaceId: STUB_MEMBER_WS, returnConversationId: OTHER_WS_CONV },
      },
      {
        name: "malformed",
        body: { returnWorkspaceId: STUB_MEMBER_WS, returnConversationId: "conv_../x" },
      },
      {
        name: "not a string",
        body: { returnWorkspaceId: STUB_MEMBER_WS, returnConversationId: 7 },
      },
      { name: "with no workspace", body: { returnConversationId: MY_CONV } },
    ];
    for (const { name, body } of cases) {
      const res = await initiate(body);
      expect(res.status, name).toBe(404);
      expect(await readJson<ApiErrorBody>(res), name).toEqual(expected);
      expect(res.headers.get("set-cookie"), name).toBeNull();
    }
    expect(vendorCalls).toBe(0);
  });

  test("an adopted account started from a conversation returns to it", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { gmail: "ac_gmail" } } } });
    sdkCalls.listImpl = async () => ({ items: [{ id: "ca_user_active", status: "ACTIVE" }] });
    const dir = mkdtempSync(join(tmpdir(), "nb-adopt-return-chat-"));
    try {
      const { app } = await makeIdentityApp(composioEntry("com.google/gmail"), dir);
      const res = await app.request("http://nb.test/v1/composio-auth/initiate-identity", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          connectorId: "com.google/gmail",
          returnWorkspaceId: STUB_MEMBER_WS,
          returnConversationId: MY_CONV,
        }),
      });
      const body = await readJson<ComposioInitiateResponse>(res);
      expect(body.alreadyConnected).toBe(true);
      expect(body.authorizationUrl ?? "").toEndWith(`/w/0076759dbbe19fcc/plugins?chat=${MY_CONV}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("(b) adopt-existing: writes connection.json under the user root, no workspace state transition", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { gmail: "ac_gmail" } } } });
    sdkCalls.listImpl = async () => ({ items: [{ id: "ca_user_active", status: "ACTIVE" }] });
    sdkCalls.linkImpl = async () => {
      throw new Error("adopt-existing path should not call connectedAccounts.link");
    };

    const dir = mkdtempSync(join(tmpdir(), "nb-adopt-identity-"));
    seedWorkspaceRoot(dir, "ws_0001f3ac8053ce11");
    seedWorkspaceRoot(dir, "ws_0065ab540586462e");
    seedWorkspaceRoot(dir, "ws_0076759dbbe19fcc");
    try {
      const { app, ctx } = await makeIdentityApp(composioEntry("com.google/gmail"), dir);
      const res = await app.request("http://nb.test/v1/composio-auth/initiate-identity", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ connectorId: "com.google/gmail" }),
      });

      expect(res.status).toBe(200);
      const body = await readJson<ComposioInitiateResponse>(res);
      expect(body.alreadyConnected).toBe(true);
      // Navigates back to the identity connectors surface, not a workspace one.
      expect(body.authorizationUrl).toContain("/profile/connectors");

      // connection.json landed under the USER credential root.
      const owner = { type: "user", userId: USER_ID } as const;
      const stored = await readComposioConnection(dir, owner, "com.google/gmail");
      expect(stored?.connectedAccountId).toBe("ca_user_active");
      expect(stored?.toolkit).toBe("gmail");
      const path = composioConnectionPath(dir, owner, "com.google/gmail");
      expect(path.includes(join("users", USER_ID, "credentials", "composio"))).toBe(true);

      // Identity source brought online; NO workspace-only state transition
      // (there is no per-principal connection-state machine on the identity plane).
      expect(ctx.__lifecycleCalls.getIdentityConnectorSource.callCount).toBe(1);
      expect(ctx.__lifecycleCalls.getIdentityConnectorSource.lastCall).toEqual({
        userId: USER_ID,
        serverName: "com-google-gmail",
      });
      expect(ctx.__lifecycleCalls.recordConnectionStateChange.callCount).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("(c) 404 connector_not_found when the connector isn't installed on the identity", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { gmail: "ac_gmail" } } } });
    const dir = mkdtempSync(join(tmpdir(), "nb-identity-not-installed-"));
    seedWorkspaceRoot(dir, "ws_0001f3ac8053ce11");
    seedWorkspaceRoot(dir, "ws_0065ab540586462e");
    seedWorkspaceRoot(dir, "ws_0076759dbbe19fcc");
    try {
      // Valid catalog entry, but NO install ref seeded → the precheck rejects,
      // mirroring the OAuth identity initiate. Prevents a connect-before-install
      // dangling connection.json.
      const { app } = await makeIdentityApp(composioEntry("com.google/gmail"), dir, {
        seedInstall: false,
      });
      const res = await app.request("http://nb.test/v1/composio-auth/initiate-identity", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ connectorId: "com.google/gmail" }),
      });
      expect(res.status).toBe(404);
      expect((await readJson<ApiErrorBody>(res)).error).toBe("connector_not_found");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("GET /v1/composio-auth/callback — identity (user) owner", () => {
  beforeEach(_clearAllConnectFlows);

  test("persists under the user root, recovers the identity source, returns to /profile/connectors", async () => {
    const { dir, cleanup } = freshDir();
    try {
      const entry = composioEntry("com.google/gmail");
      const ctx = stubCtx(dir, entry);
      const app = composioAuthRoutes(ctx);
      const nonce = "deadbeefdeadbeefdeadbeefdeadbeef";
      const userId = "usr_test";
      const cid = "com.google/gmail";
      // An authenticated /initiate-identity registered this user-owned flow.
      const cookie = startFlow(nonce, { type: "user", userId }, cid, "ca_user");

      const url =
        `http://nb.test/v1/composio-auth/callback?n=${nonce}` +
        "&connected_account_id=ca_user&status=ACTIVE";
      const res = await app.request(url, { headers: { cookie } });

      expect(res.status).toBe(302);
      const location = res.headers.get("Location") ?? "";
      expect(location).toEndWith("/profile/connectors?connected=com-google-gmail&owner=person");
      // Never a workspace page for an identity connection started on the profile.
      expect(location).not.toContain("/w/");

      const owner = { type: "user", userId } as const;
      const stored = await readComposioConnection(dir, owner, cid);
      expect(stored?.connectedAccountId).toBe("ca_user");
      expect(stored?.toolkit).toBe("gmail");
      expect(stored?.status).toBe("ACTIVE");
      const path = composioConnectionPath(dir, owner, cid);
      expect(path.includes(join("users", userId, "credentials", "composio"))).toBe(true);

      // Identity source recovered; NO per-principal workspace state transition.
      expect(ctx.__lifecycleCalls.getIdentityConnectorSource.callCount).toBe(1);
      expect(ctx.__lifecycleCalls.getIdentityConnectorSource.lastCall).toEqual({
        userId,
        serverName: "com-google-gmail",
      });
      expect(ctx.__lifecycleCalls.recordConnectionStateChange.callCount).toBe(0);

      // One-shot cookie cleared on success.
      const setCookie = res.headers.get("set-cookie") ?? "";
      expect(setCookie.includes("Max-Age=0")).toBe(true);
    } finally {
      cleanup();
    }
  });

  test("a personal connect started from a workspace returns to that workspace's Plugins page", async () => {
    const { dir, cleanup } = freshDir();
    try {
      const ctx = stubCtx(dir, composioEntry("com.google/gmail"));
      const app = composioAuthRoutes(ctx);
      const nonce = "feedfacefeedfacefeedfacefeedface";
      const cookie = startFlow(
        nonce,
        { type: "user", userId: "usr_test" },
        "com.google/gmail",
        "ca_u",
        {
          returnWsId: STUB_MEMBER_WS,
        },
      );
      const res = await app.request(
        `http://nb.test/v1/composio-auth/callback?n=${nonce}&connected_account_id=ca_u&status=ACTIVE`,
        { headers: { cookie } },
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("Location") ?? "").toEndWith(
        "/w/0076759dbbe19fcc/plugins?connected=com-google-gmail&owner=person",
      );
    } finally {
      cleanup();
    }
  });

  test("a personal connect started from a conversation reopens it on the Plugins page", async () => {
    const { dir, cleanup } = freshDir();
    try {
      const ctx = stubCtx(dir, composioEntry("com.google/gmail"));
      const app = composioAuthRoutes(ctx);
      const nonce = "beadbeadbeadbeadbeadbeadbeadbead";
      const cookie = startFlow(
        nonce,
        { type: "user", userId: "usr_test" },
        "com.google/gmail",
        "ca_u",
        {
          returnWsId: STUB_MEMBER_WS,
          returnConversationId: MY_CONV,
        },
      );
      const res = await app.request(
        `http://nb.test/v1/composio-auth/callback?n=${nonce}&connected_account_id=ca_u&status=ACTIVE&chat=conv_ffffffffffffffff`,
        { headers: { cookie } },
      );

      expect(res.status).toBe(302);
      // The conversation comes from the flow record, never from the callback's query.
      expect(res.headers.get("Location") ?? "").toEndWith(
        `/w/0076759dbbe19fcc/plugins?connected=com-google-gmail&owner=person&chat=${MY_CONV}`,
      );
    } finally {
      cleanup();
    }
  });

  test("owner comes from the record, not the query — a spoofed usr= param is ignored", async () => {
    // The owner is whatever the authenticated /initiate registered, not what the
    // vendor return carries. Here a workspace flow is registered; a
    // `usr=usr_attacker` query param must not divert the write to a user root.
    const { dir, cleanup } = freshDir();
    try {
      const ctx = stubCtx(dir, composioEntry("com.google/gmail"));
      const app = composioAuthRoutes(ctx);
      const nonce = "cafecafecafecafecafecafecafecafe";
      const cookie = startFlow(
        nonce,
        { type: "workspace", wsId: "ws_0065ab540586462e" },
        "com.google/gmail",
        "ca_xyz",
      );
      const url =
        `http://nb.test/v1/composio-auth/callback?n=${nonce}&usr=usr_attacker` +
        "&connected_account_id=ca_xyz&status=ACTIVE";
      const res = await app.request(url, { headers: { cookie } });

      expect(res.status).toBe(302);
      const { existsSync } = await import("node:fs");
      // Nothing under the spoofed attacker user.
      expect(
        existsSync(
          composioConnectionPath(dir, { type: "user", userId: "usr_attacker" }, "com.google/gmail"),
        ),
      ).toBe(false);
      // The connection landed under the registered workspace owner.
      const stored = await readComposioConnection(
        dir,
        { type: "workspace", wsId: "ws_0065ab540586462e" },
        "com.google/gmail",
      );
      expect(stored?.connectedAccountId).toBe("ca_xyz");
    } finally {
      cleanup();
    }
  });
});
