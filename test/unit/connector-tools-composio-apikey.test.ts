/**
 * Tests for the API-key Composio path:
 *   - `connectComposioApiKey` in `src/connectors/providers/composio/sdk.ts` (the SDK helper that
 *     hands the user's key to Composio and verifies via `waitForConnection`)
 *   - `manage_connectors.connect_api_key` validation + trust boundary in
 *     `src/tools/connector-tools.ts`
 *
 * Kept separate from the OAuth install tests because this path needs the
 * `@composio/core` mock to export `AuthScheme` and to return a connection
 * request with `waitForConnection`.
 *
 * What's covered:
 *   - connectComposioApiKey forwards `fields` via `AuthScheme.APIKey`, passes
 *     allowMultiple, and returns the verified connectedAccountId + status
 *   - verification failure deletes the dangling connected account and rethrows
 *   - connect_api_key rejects unknown field keys (default-deny)
 *   - connect_api_key rejects a missing required field
 *   - connect_api_key rejects a non-API_KEY composio connector
 *   - connect_api_key surfaces an operator-config error when COMPOSIO_API_KEY
 *     is unset (i.e. field validation passed and we reached the env check)
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ── @composio/core mock (hoisted) ───────────────────────────────────
interface ApiKeyCalls {
  initiateArgs: unknown[];
  apiKeyParamsSeen: Record<string, string> | undefined;
  deletedIds: string[];
  initiateImpl: (...args: unknown[]) => {
    id: string;
    waitForConnection: (t?: number) => Promise<{ id: string; status: string }>;
  };
}
const apiKeyCalls: ApiKeyCalls = {
  initiateArgs: [],
  apiKeyParamsSeen: undefined,
  deletedIds: [],
  initiateImpl: () => ({
    id: "ca_default",
    waitForConnection: async () => ({ id: "ca_default", status: "ACTIVE" }),
  }),
};
mock.module("@composio/core", () => ({
  AuthScheme: {
    APIKey: (params: Record<string, string>) => {
      apiKeyCalls.apiKeyParamsSeen = params;
      return { authScheme: "API_KEY", val: { status: "ACTIVE", ...params } };
    },
  },
  Composio: class {
    connectedAccounts = {
      list: async () => ({ items: [] }),
      initiate: (...args: unknown[]) => {
        apiKeyCalls.initiateArgs = args;
        return apiKeyCalls.initiateImpl(...args);
      },
      delete: async (id: string) => {
        apiKeyCalls.deletedIds.push(id);
      },
    };
    create() {
      return { mcp: { type: "http", url: "https://composio.test/mcp/x", headers: {} } };
    }
  },
}));

import { NoopEventSink } from "../../src/adapters/noop-events.ts";
import type { ConnectorCatalog } from "../../src/connectors/catalog/catalog.ts";
import type { ConnectorCatalogEntry } from "../../src/connectors/catalog/types.ts";
import { _resetComposioConfigForTest } from "../../src/connectors/providers/composio/config.ts";
import {
  readComposioConnection,
  saveComposioConnection,
} from "../../src/connectors/providers/composio/connection.ts";
import { connectComposioApiKey } from "../../src/connectors/providers/composio/sdk.ts";
import {
  _resetConnectorsConfigForTest,
  setConnectorsConfig,
} from "../../src/connectors/providers/config.ts";
import { buildManagedConnectorRegistry } from "../../src/connectors/providers/registry.ts";
import {
  type Connection,
  type ConnectionState,
  WORKSPACE_PRINCIPAL_ID,
} from "../../src/connectors/runtime/connection.ts";
import { ConnectorLifecycleManager } from "../../src/connectors/runtime/lifecycle.ts";
import { slugifyServerName } from "../../src/connectors/runtime/paths.ts";
import type { ConnectorInstance, ConnectorRef } from "../../src/connectors/runtime/types.ts";
import type { UserIdentity } from "../../src/identity/provider.ts";
import type { Runtime } from "../../src/runtime/runtime.ts";
import {
  createManageConnectorsTool,
  type ManageConnectorsContext,
} from "../../src/tools/connector-tools.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";
import type { WorkspaceRole } from "../../src/workspace/types.ts";
import { WorkspaceStore } from "../../src/workspace/workspace-store.ts";
import { connectorListPluginRuntime } from "../helpers/connector-list-catalog.ts";
import { stub } from "../helpers/stub.ts";
import { makeWorkspace, seedWorkspace, seedWorkspaceRoot } from "../helpers/test-workspace.ts";

const POSTHOG_ID = "com.posthog/analytics";
const GMAIL_ID = "com.google/gmail";

// Catalog with one API_KEY connector (posthog) and one OAUTH2-default
// connector (gmail, no authScheme) so the non-API_KEY rejection is covered.
const CATALOG_YAML = `servers:
  - name: ${POSTHOG_ID}
    title: PostHog
    description: Product analytics (via Composio)
    version: "0.1.0"
    remotes:
      - type: streamable-http
        url: https://backend.composio.dev/v3/mcp
    _meta:
      ai.nimblebrain/connector:
        auth: composio
        composio:
          toolkit: posthog
          authScheme: API_KEY
          fields:
            - key: api_key
              title: API Key
              sensitive: true
              required: true
            - key: subdomain
              title: Region
              required: true
        tags: [analytics]
  - name: ${GMAIL_ID}
    title: Gmail
    description: Mail (via Composio)
    version: "0.1.0"
    remotes:
      - type: streamable-http
        url: https://backend.composio.dev/v3/mcp
    _meta:
      ai.nimblebrain/connector:
        auth: composio
        composio:
          toolkit: gmail
        tags: [email]
`;

const ADMIN: UserIdentity = {
  id: "usr_admin",
  email: "admin@test",
  displayName: "Admin",
  orgRole: "member",
  preferences: {},
};

const MEMBER: UserIdentity = {
  id: "usr_member",
  email: "member@test",
  displayName: "Member",
  orgRole: "member",
  preferences: {},
};

interface Harness {
  workDir: string;
  wsId: string;
  runtime: Runtime;
}

function buildHarness(): Harness {
  const workDir = mkdtempSync(join(tmpdir(), "nb-composio-apikey-"));
  seedWorkspaceRoot(workDir, "ws_0076759dbbe19fcc");
  const wsId = "ws_0076759dbbe19fcc";
  const workspaceStore = new WorkspaceStore(workDir);
  const catalogPath = join(workDir, "catalog.yaml");
  writeFileSync(catalogPath, CATALOG_YAML);
  const lifecycle = new ConnectorLifecycleManager(new NoopEventSink());
  const workspaceRegistry = new ToolRegistry();

  const runtime = stub<Runtime>({
    getWorkDir: () => workDir,
    getWorkspaceStore: () => workspaceStore,
    ...connectorListPluginRuntime(catalogPath, { workDir, workspaces: workspaceStore }),
    getLifecycle: () => lifecycle,
    getRegistryForWorkspace: () => workspaceRegistry,
    getAllowInsecureRemotes: () => false,
    getEventSink: () => new NoopEventSink(),
    getConnectorInstancesForWorkspace: () => lifecycle.getInstances(),
    getManagedConnectorRegistry: () => buildManagedConnectorRegistry(),
  });

  return { workDir, wsId, runtime };
}

async function provision(h: Harness): Promise<void> {
  const store = h.runtime.getWorkspaceStore();
  await seedWorkspace(store, h.wsId, { name: "Test" });
  await store.addMember(h.wsId, ADMIN.id, "admin");
}

function buildTool(h: Harness) {
  const ctx: ManageConnectorsContext = {
    runtime: h.runtime,
    getIdentity: () => ADMIN,
    getWorkspaceId: () => h.wsId,
  };
  return createManageConnectorsTool(ctx);
}

const TRACKED_ENV = ["COMPOSIO_API_KEY", "NB_TENANT_ID"];
const SAVED_ENV: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of TRACKED_ENV) SAVED_ENV[k] = process.env[k];
  for (const k of TRACKED_ENV) delete process.env[k];
  _resetComposioConfigForTest();
  apiKeyCalls.initiateArgs = [];
  apiKeyCalls.apiKeyParamsSeen = undefined;
  apiKeyCalls.deletedIds = [];
  apiKeyCalls.initiateImpl = () => ({
    id: "ca_default",
    waitForConnection: async () => ({ id: "ca_default", status: "ACTIVE" }),
  });
});

afterEach(() => {
  for (const k of TRACKED_ENV) {
    if (SAVED_ENV[k] === undefined) delete process.env[k];
    else process.env[k] = SAVED_ENV[k];
  }
  _resetComposioConfigForTest();
  // The declared block is a module singleton — leaving one installed leaks
  // this file's connector config into whatever runs next in the process.
  _resetConnectorsConfigForTest();
});

// ── connectComposioApiKey (SDK) ─────────────────────────────────────

describe("connectComposioApiKey", () => {
  test("forwards fields via AuthScheme.APIKey and returns the verified account", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { posthog: "ac_posthog" } } } });
    _resetComposioConfigForTest();
    apiKeyCalls.initiateImpl = () => ({
      id: "ca_new",
      waitForConnection: async () => ({ id: "ca_new", status: "ACTIVE" }),
    });

    const res = await connectComposioApiKey({
      apiKey: "k_test",
      userId: "u1",
      authConfigId: "ac_posthog",
      fields: { api_key: "phx_secret", subdomain: "us" },
    });

    expect(res).toEqual({ connectedAccountId: "ca_new", status: "ACTIVE" });
    // The submitted values were handed to AuthScheme.APIKey verbatim.
    expect(apiKeyCalls.apiKeyParamsSeen).toEqual({ api_key: "phx_secret", subdomain: "us" });
    // initiate(userId, authConfigId, { config, allowMultiple }).
    expect(apiKeyCalls.initiateArgs[0]).toBe("u1");
    expect(apiKeyCalls.initiateArgs[1]).toBe("ac_posthog");
    const opts = apiKeyCalls.initiateArgs[2] as { allowMultiple?: boolean; config?: unknown };
    expect(opts.allowMultiple).toBe(true);
    expect(opts.config).toEqual({
      authScheme: "API_KEY",
      val: { status: "ACTIVE", api_key: "phx_secret", subdomain: "us" },
    });
  });

  test("deletes the dangling account and rethrows when verification fails", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { posthog: "ac_posthog" } } } });
    _resetComposioConfigForTest();
    apiKeyCalls.initiateImpl = () => ({
      id: "ca_bad",
      waitForConnection: async () => {
        throw new Error("Connection request failed with status: FAILED");
      },
    });

    await expect(
      connectComposioApiKey({
        apiKey: "k_test",
        userId: "u1",
        authConfigId: "ac_x",
        fields: { api_key: "bad-key" },
      }),
    ).rejects.toThrow(/FAILED/);

    // The half-created account is cleaned up so a retry starts clean.
    expect(apiKeyCalls.deletedIds).toContain("ca_bad");
  });

  test("rejects (and cleans up) a non-ACTIVE resolve", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { posthog: "ac_posthog" } } } });
    _resetComposioConfigForTest();
    // A defensive guard against an SDK contract change: waitForConnection
    // resolving with a non-ACTIVE status must not be treated as success.
    apiKeyCalls.initiateImpl = () => ({
      id: "ca_pending",
      waitForConnection: async () => ({ id: "ca_pending", status: "INITIATED" }),
    });

    await expect(
      connectComposioApiKey({
        apiKey: "k_test",
        userId: "u1",
        authConfigId: "ac_x",
        fields: { api_key: "k" },
      }),
    ).rejects.toThrow(/did not reach ACTIVE/);
    expect(apiKeyCalls.deletedIds).toContain("ca_pending");
  });
});

// ── manage_connectors.connect_api_key (validation + trust) ──────────

describe("manage_connectors.connect_api_key", () => {
  let h: Harness;

  beforeEach(async () => {
    h = buildHarness();
    await provision(h);
  });

  afterEach(() => {
    rmSync(h.workDir, { recursive: true, force: true });
  });

  test("surfaces an operator-config error when COMPOSIO_API_KEY is unset", async () => {
    // No broker credential ⇒ no registered provider ⇒ the tool refuses before
    // reaching anything Composio-shaped, naming the config it needs.
    const tool = buildTool(h);
    const r = await tool.handler({
      action: "connect_api_key",
      catalogId: POSTHOG_ID,
      fields: { api_key: "phx_secret", subdomain: "us" },
    });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toContain("COMPOSIO_API_KEY");
    expect(apiKeyCalls.initiateArgs.length).toBe(0);
  });
});

// ── connect_api_key lifecycle tail (stubbed lifecycle) ──────────────
//
// The validation describe above runs against a real lifecycle with no
// workspace registry, so a happy-path call dead-ends at the install-first
// guard. To cover the tail (the success path + the post-validation branches),
// stub `getLifecycle()` the same way composio-auth.test.ts stubs its ctx: a
// no-op (or erroring) `ensureSourceRegistered` and a recording
// `recordConnectionStateChange`. The `@composio/core` mock drives the connect
// result.

interface StubCalls {
  recordConnectionStateChange: {
    lastCall: { serverName: string; wsId: string; principalId: string; state: string } | null;
    callCount: number;
  };
}

const POSTHOG_ENTRY = {
  id: POSTHOG_ID,
  name: "PostHog",
  description: "Product analytics (via Composio)",
  url: "https://backend.composio.dev/v3/mcp",
  auth: "composio" as const,
  composio: {
    toolkit: "posthog",
    authScheme: "API_KEY" as const,
    fields: [
      { key: "api_key", title: "API Key", sensitive: true, required: true },
      { key: "subdomain", title: "Region", required: true },
    ],
  },
};

function stubCtx(opts: {
  workDir: string;
  wsId: string;
  entry: ConnectorCatalogEntry | null;
  ensureSourceRegisteredError?: Error;
  identity?: UserIdentity;
  role?: WorkspaceRole;
  connectors?: ConnectorRef[];
  /** The state of the workspace's connection to the connector. Default: none recorded. */
  connectionState?: ConnectionState;
}): ManageConnectorsContext & { __calls: StubCalls } {
  const identity = opts.identity ?? ADMIN;
  const role = opts.role ?? "admin";
  const calls: StubCalls = { recordConnectionStateChange: { lastCall: null, callCount: 0 } };
  const lifecycle = stub<ConnectorLifecycleManager>({
    getInstance(): ConnectorInstance | undefined {
      if (!opts.connectionState) return undefined;
      return stub<ConnectorInstance>({
        connections: new Map([
          [WORKSPACE_PRINCIPAL_ID, stub<Connection>({ state: opts.connectionState })],
        ]),
      });
    },
    async ensureSourceRegistered(): Promise<void> {
      if (opts.ensureSourceRegisteredError) throw opts.ensureSourceRegisteredError;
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
  });
  const runtime = stub<Runtime>({
    getWorkDir: () => opts.workDir,
    getWorkspaceStore: () =>
      stub<WorkspaceStore>({
        get: async () =>
          makeWorkspace({
            id: opts.wsId,
            name: "Test",
            members: [{ userId: identity.id, role }],
            connectors: opts.connectors ?? [],
          }),
      }),
    getConnectorCatalog: () =>
      stub<ConnectorCatalog>({
        catalogById: async (id: string) => (opts.entry?.id === id ? opts.entry : null),
      }),
    getLifecycle: () => lifecycle,
    getManagedConnectorRegistry: () => buildManagedConnectorRegistry(),
  });
  return {
    runtime,
    getIdentity: () => identity,
    getWorkspaceId: () => opts.wsId,
    __calls: calls,
  };
}

describe("manage_connectors.connect_api_key — lifecycle tail", () => {
  const WS = "ws_0076759dbbe19fcc";
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "nb-ph-connect-"));
    seedWorkspaceRoot(workDir, "ws_0076759dbbe19fcc");
  });
  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  // The declared fields are the PROVIDER's schema, so these checks live inside
  // Composio's `connectApiKey` rather than in the tool. Each still proves the
  // decisive property: the broker is never called with a shape the connector
  // did not declare, and the message is surfaced verbatim (the seam's
  // returned-`{error}` channel), not genericized like a broker failure.
  test("rejects an unknown field key (default-deny)", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { posthog: "ac_posthog" } } } });
    _resetComposioConfigForTest();

    const ctx = stubCtx({ workDir, wsId: WS, entry: POSTHOG_ENTRY });
    const r = await createManageConnectorsTool(ctx).handler({
      action: "connect_api_key",
      catalogId: POSTHOG_ID,
      fields: { api_key: "x", subdomain: "us", bogus: "y" },
    });

    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toContain("Unknown field");
    expect(JSON.stringify(r)).toContain("bogus");
    expect(apiKeyCalls.initiateArgs.length).toBe(0);
  });

  test("rejects a missing required field", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { posthog: "ac_posthog" } } } });
    _resetComposioConfigForTest();

    const ctx = stubCtx({ workDir, wsId: WS, entry: POSTHOG_ENTRY });
    const r = await createManageConnectorsTool(ctx).handler({
      action: "connect_api_key",
      catalogId: POSTHOG_ID,
      fields: { subdomain: "us" }, // api_key missing
    });

    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toContain("api_key");
    expect(apiKeyCalls.initiateArgs.length).toBe(0);
  });

  test("rejects a connector whose scheme is not API-key", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { gmail: "ac_gmail" } } } });
    _resetComposioConfigForTest();

    const oauthEntry = {
      id: GMAIL_ID,
      name: "Gmail",
      description: "Mail (via Composio)",
      url: "https://backend.composio.dev/v3/mcp",
      auth: "composio" as const,
      composio: { toolkit: "gmail" }, // authScheme defaults to OAUTH2
    };
    const ctx = stubCtx({ workDir, wsId: WS, entry: oauthEntry });
    const r = await createManageConnectorsTool(ctx).handler({
      action: "connect_api_key",
      catalogId: GMAIL_ID,
      fields: { api_key: "x" },
    });

    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toContain("does not use API-key auth");
    expect(apiKeyCalls.initiateArgs.length).toBe(0);
  });

  test("happy path writes connection.json and records running state", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { posthog: "ac_posthog" } } } });
    _resetComposioConfigForTest();
    apiKeyCalls.initiateImpl = () => ({
      id: "ca_ph",
      waitForConnection: async () => ({ id: "ca_ph", status: "ACTIVE" }),
    });

    const ctx = stubCtx({ workDir, wsId: WS, entry: POSTHOG_ENTRY });
    const r = await createManageConnectorsTool(ctx).handler({
      action: "connect_api_key",
      catalogId: POSTHOG_ID,
      fields: { api_key: "phx_secret", subdomain: "us" },
    });

    expect(r.isError).toBe(false);
    expect((r.structuredContent as { connected?: boolean })?.connected).toBe(true);

    // connection.json persisted with the verified account + toolkit + status.
    const conn = await readComposioConnection(workDir, { type: "workspace", wsId: WS }, POSTHOG_ID);
    expect(conn?.connectedAccountId).toBe("ca_ph");
    expect(conn?.toolkit).toBe("posthog");
    expect(conn?.status).toBe("ACTIVE");
    // The submitted key is never written to disk.
    expect(JSON.stringify(conn)).not.toContain("phx_secret");

    // Connector flipped to running via the shared tail.
    expect(ctx.__calls.recordConnectionStateChange.callCount).toBe(1);
    expect(ctx.__calls.recordConnectionStateChange.lastCall).toEqual({
      serverName: slugifyServerName(POSTHOG_ID),
      wsId: WS,
      principalId: "_workspace",
      state: "running",
    });
  });

  test("ensureSourceRegistered failure → install-first message, no persistence", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { posthog: "ac_posthog" } } } });
    _resetComposioConfigForTest();

    const ctx = stubCtx({
      workDir,
      wsId: WS,
      entry: POSTHOG_ENTRY,
      ensureSourceRegisteredError: new Error("no ref in workspace.json"),
    });
    const r = await createManageConnectorsTool(ctx).handler({
      action: "connect_api_key",
      catalogId: POSTHOG_ID,
      fields: { api_key: "phx_secret", subdomain: "us" },
    });

    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toContain("installed");
    expect(JSON.stringify(r)).toContain("must be installed");
    // ensureSourceRegistered runs before the Composio connect, so nothing was
    // created and nothing persisted.
    expect(apiKeyCalls.initiateArgs.length).toBe(0);
    expect(
      await readComposioConnection(workDir, { type: "workspace", wsId: WS }, POSTHOG_ID),
    ).toBeFalsy();
    expect(ctx.__calls.recordConnectionStateChange.callCount).toBe(0);
  });

  test("source-start failure on an INSTALLED connector → 'could not start', not 'install first'", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { posthog: "ac_posthog" } } } });
    _resetComposioConfigForTest();

    // The connector IS installed (a ref exists) but the source transiently fails.
    const ctx = stubCtx({
      workDir,
      wsId: WS,
      entry: POSTHOG_ENTRY,
      connectors: [{ url: POSTHOG_ENTRY.url, serverName: slugifyServerName(POSTHOG_ID) }],
      ensureSourceRegisteredError: new Error("transport handshake failed"),
    });
    const r = await createManageConnectorsTool(ctx).handler({
      action: "connect_api_key",
      catalogId: POSTHOG_ID,
      fields: { api_key: "phx_secret", subdomain: "us" },
    });

    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toContain("could not start");
    expect(JSON.stringify(r)).not.toContain("must be installed");
    expect(apiKeyCalls.initiateArgs.length).toBe(0);
  });

  test("no auth-config id → operator-config error (after field validation)", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: {} } } });
    _resetComposioConfigForTest();

    const ctx = stubCtx({ workDir, wsId: WS, entry: POSTHOG_ENTRY });
    const r = await createManageConnectorsTool(ctx).handler({
      action: "connect_api_key",
      catalogId: POSTHOG_ID,
      fields: { api_key: "phx_secret", subdomain: "us" },
    });

    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toContain("connectors.providers.composio.authConfigs.posthog");
    expect(apiKeyCalls.initiateArgs.length).toBe(0);
  });

  test("Composio connect failure → generic message, no persistence, account cleaned up", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { posthog: "ac_posthog" } } } });
    _resetComposioConfigForTest();
    apiKeyCalls.initiateImpl = () => ({
      id: "ca_bad",
      waitForConnection: async () => {
        throw new Error("Connection request failed with status: FAILED");
      },
    });

    const ctx = stubCtx({ workDir, wsId: WS, entry: POSTHOG_ENTRY });
    const r = await createManageConnectorsTool(ctx).handler({
      action: "connect_api_key",
      catalogId: POSTHOG_ID,
      fields: { api_key: "bad-key", subdomain: "us" },
    });

    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toContain("Could not connect");
    expect(
      await readComposioConnection(workDir, { type: "workspace", wsId: WS }, POSTHOG_ID),
    ).toBeFalsy();
    expect(ctx.__calls.recordConnectionStateChange.callCount).toBe(0);
    // The SDK helper cleaned up the dangling connected account.
    expect(apiKeyCalls.deletedIds).toContain("ca_bad");
  });

  test("re-connect (key rotation) revokes the previously-connected account", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { posthog: "ac_posthog" } } } });
    _resetComposioConfigForTest();

    // Pre-seed a prior, already-connected account.
    await saveComposioConnection(workDir, { type: "workspace", wsId: WS }, POSTHOG_ID, {
      connectedAccountId: "ca_old",
      toolkit: "posthog",
      userId: "u",
      connectedAt: "2026-01-01T00:00:00Z",
      status: "ACTIVE",
    });

    // The rotated submit mints a fresh account.
    apiKeyCalls.initiateImpl = () => ({
      id: "ca_new",
      waitForConnection: async () => ({ id: "ca_new", status: "ACTIVE" }),
    });

    const ctx = stubCtx({ workDir, wsId: WS, entry: POSTHOG_ENTRY });
    const r = await createManageConnectorsTool(ctx).handler({
      action: "connect_api_key",
      catalogId: POSTHOG_ID,
      fields: { api_key: "phx_rotated", subdomain: "us" },
    });

    expect(r.isError).toBe(false);
    // connection.json now points at the new account...
    const conn = await readComposioConnection(workDir, { type: "workspace", wsId: WS }, POSTHOG_ID);
    expect(conn?.connectedAccountId).toBe("ca_new");
    // ...and the replaced account was revoked at Composio (no orphan, old key
    // de-authorized). The new account is NOT deleted.
    expect(apiKeyCalls.deletedIds).toContain("ca_old");
    expect(apiKeyCalls.deletedIds).not.toContain("ca_new");
  });

  test("a member connects a first account", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { posthog: "ac_posthog" } } } });
    _resetComposioConfigForTest();
    apiKeyCalls.initiateImpl = () => ({
      id: "ca_ph",
      waitForConnection: async () => ({ id: "ca_ph", status: "ACTIVE" }),
    });

    const ctx = stubCtx({
      workDir,
      wsId: WS,
      entry: POSTHOG_ENTRY,
      identity: MEMBER,
      role: "member",
    });
    const r = await createManageConnectorsTool(ctx).handler({
      action: "connect_api_key",
      catalogId: POSTHOG_ID,
      fields: { api_key: "phx_member", subdomain: "us" },
    });

    expect(r.isError).toBe(false);
    const conn = await readComposioConnection(workDir, { type: "workspace", wsId: WS }, POSTHOG_ID);
    expect(conn?.connectedAccountId).toBe("ca_ph");
  });

  test("a first connect needs a role that holds the permission: a seat with a role the kernel does not know is refused", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { posthog: "ac_posthog" } } } });
    _resetComposioConfigForTest();

    const ctx = stubCtx({
      workDir,
      wsId: WS,
      entry: POSTHOG_ENTRY,
      identity: MEMBER,
      // biome-ignore lint/plugin/never-cast: a stored role outside the type, as a hand-edited or newer file could hold
      role: "auditor" as never,
    });
    const r = await createManageConnectorsTool(ctx).handler({
      action: "connect_api_key",
      catalogId: POSTHOG_ID,
      fields: { api_key: "phx_unknown", subdomain: "us" },
    });

    expect(r.isError).toBe(true);
    expect((r.structuredContent as { error?: string })?.error).toBe("permission_denied");
    expect(apiKeyCalls.initiateArgs.length).toBe(0);
    expect(
      await readComposioConnection(workDir, { type: "workspace", wsId: WS }, POSTHOG_ID),
    ).toBeNull();
    expect(ctx.__calls.recordConnectionStateChange.callCount).toBe(0);
  });

  test("rotation is admin-gated: a non-admin member can't replace the credential", async () => {
    process.env.COMPOSIO_API_KEY = "k_test";
    setConnectorsConfig({ providers: { composio: { authConfigs: { posthog: "ac_posthog" } } } });
    _resetComposioConfigForTest();

    // A connector is already connected...
    await saveComposioConnection(workDir, { type: "workspace", wsId: WS }, POSTHOG_ID, {
      connectedAccountId: "ca_old",
      toolkit: "posthog",
      userId: "u",
      connectedAt: "2026-01-01T00:00:00Z",
      status: "ACTIVE",
    });

    // ...and a non-admin member tries to rotate it.
    const ctx = stubCtx({
      workDir,
      wsId: WS,
      entry: POSTHOG_ENTRY,
      identity: MEMBER,
      role: "member",
    });
    const r = await createManageConnectorsTool(ctx).handler({
      action: "connect_api_key",
      catalogId: POSTHOG_ID,
      fields: { api_key: "phx_member", subdomain: "us" },
    });

    expect(r.isError).toBe(true);
    expect((r.structuredContent as { error?: string })?.error).toBe("permission_denied");
    // Nothing happened: no new connect, the old account survives, state unchanged.
    expect(apiKeyCalls.initiateArgs.length).toBe(0);
    expect(apiKeyCalls.deletedIds).not.toContain("ca_old");
    const conn = await readComposioConnection(workDir, { type: "workspace", wsId: WS }, POSTHOG_ID);
    expect(conn?.connectedAccountId).toBe("ca_old");
    expect(ctx.__calls.recordConnectionStateChange.callCount).toBe(0);
  });

  // First or replace is decided by `connectAccountCase`, the function the
  // brokered sign-in route asks, so the two doors answer every state alike.
  describe("what a member's connect asks, by the connection's state", () => {
    async function memberConnects(opts: {
      connectionState?: ConnectionState;
      storedAccount?: boolean;
    }): Promise<{ error?: string }> {
      process.env.COMPOSIO_API_KEY = "k_test";
      setConnectorsConfig({ providers: { composio: { authConfigs: { posthog: "ac_posthog" } } } });
      _resetComposioConfigForTest();
      if (opts.storedAccount) {
        await saveComposioConnection(workDir, { type: "workspace", wsId: WS }, POSTHOG_ID, {
          connectedAccountId: "ca_old",
          toolkit: "posthog",
          userId: "u",
          connectedAt: "2026-01-01T00:00:00Z",
          status: "ACTIVE",
        });
      }
      apiKeyCalls.initiateImpl = () => ({
        id: "ca_new",
        waitForConnection: async () => ({ id: "ca_new", status: "ACTIVE" }),
      });
      const ctx = stubCtx({
        workDir,
        wsId: WS,
        entry: POSTHOG_ENTRY,
        identity: MEMBER,
        role: "member",
        ...(opts.connectionState ? { connectionState: opts.connectionState } : {}),
      });
      const r = await createManageConnectorsTool(ctx).handler({
        action: "connect_api_key",
        catalogId: POSTHOG_ID,
        fields: { api_key: "phx_member", subdomain: "us" },
      });
      return r.isError
        ? { error: (r.structuredContent as { error?: string })?.error ?? "error" }
        : {};
    }

    test("a lost sign-in is a first connect, though its account is still stored", async () => {
      expect(
        await memberConnects({ connectionState: "reauth_required", storedAccount: true }),
      ).toEqual({});
    });

    test("a signed-out connector is a first connect, whatever is stored", async () => {
      expect(
        await memberConnects({ connectionState: "not_authenticated", storedAccount: true }),
      ).toEqual({});
    });

    test("a running connector is a replacement, with or without a stored account", async () => {
      expect(await memberConnects({ connectionState: "running" })).toEqual({
        error: "permission_denied",
      });
      expect(apiKeyCalls.initiateArgs.length).toBe(0);
    });

    const NOT_SERVING: ConnectionState[] = ["dead", "crashed", "starting", "stopped"];
    for (const connectionState of NOT_SERVING) {
      test(`a ${connectionState} connector with a stored account is a replacement`, async () => {
        expect(await memberConnects({ connectionState, storedAccount: true })).toEqual({
          error: "permission_denied",
        });
        expect(apiKeyCalls.initiateArgs.length).toBe(0);
      });

      test(`a ${connectionState} connector with no stored account is a first connect`, async () => {
        expect(await memberConnects({ connectionState })).toEqual({});
      });
    }
  });
});
