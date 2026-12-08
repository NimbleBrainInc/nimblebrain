/**
 * A `principal: "user"` minted connector, over the real Streamable-HTTP
 * transport: each tool call's token names the person the call acts for, read
 * from the request context when the request is sent.
 *
 * The connection is opened outside any request context, as boot opens it, and
 * then serves two people in the same workspace. Their calls carry distinct
 * tokens minted for each; the handshake, listing and standalone stream carry the
 * workspace token, since they act for no one. A call with no person is refused
 * before it is sent and leaves the connection up.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { Server } from "@modelcontextprotocol/server";
import { NoopEventSink } from "../../src/adapters/noop-events.ts";
import type { UserIdentity } from "../../src/identity/provider.ts";
import {
  createMintedCredentialProvider,
  MINTED_PROVIDER,
  registerBuiltinCredentialProviders,
} from "../../src/oauth/minted-credential-provider.ts";
import { ServiceTokenCache } from "../../src/oauth/tenant-key-mint.ts";
import { createCallingUserResolver } from "../../src/runtime/calling-user.ts";
import { runWithRequestContext } from "../../src/runtime/request-context.ts";
import { registerCredentialProvider } from "../../src/tools/credential-provider.ts";
import { McpSource } from "../../src/tools/mcp-source.ts";
import { type RemoteMcpFixture, startRemoteMcpServer } from "../helpers/remote-mcp-fixture.ts";

const WS = "ws_0032146faed2deb5";

const alice: UserIdentity = {
  id: "usr_alice",
  email: "alice@example.test",
  displayName: "Alice",
  orgRole: "member",
  preferences: {},
};
/** An unattended run acts as `{ id: owner }`; the email comes from the store. */
const bobRun = { id: "usr_bob" } as UserIdentity;
const storedUsers = new Map([["usr_bob", { email: "bob@example.test" }]]);

interface MintSeen {
  workspace: string;
  audience: string;
  user?: { id: string; email: string };
}
interface RequestSeen {
  httpMethod: string;
  rpcMethod?: string;
  authorization: string | null;
}

let mcp: RemoteMcpFixture;
let front: ReturnType<typeof Bun.serve>;
let authorizer: ReturnType<typeof Bun.serve>;
const mints: MintSeen[] = [];
const seen: RequestSeen[] = [];

function createServer(): Server {
  const server = new Server({ name: "mail", version: "0.1.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler("tools/list", async () => ({
    tools: [{ name: "send_to_me", inputSchema: { type: "object", properties: {} } }],
  }));
  server.setRequestHandler("tools/call", async () => ({
    content: [{ type: "text", text: "sent" }],
  }));
  return server;
}

beforeAll(() => {
  authorizer = Bun.serve({
    port: 0,
    async fetch(req) {
      const form = new URLSearchParams(await req.text());
      const wire = form.get("tenant_assertion") ?? "";
      const payload = JSON.parse(
        Buffer.from(wire.split(".")[1] ?? "", "base64url").toString("utf8"),
      ) as MintSeen;
      mints.push(payload);
      const who = payload.user?.id ?? "workspace";
      return Response.json({ access_token: `tok-${who}-${mints.length}`, expires_in: 300 });
    },
  });
  mcp = startRemoteMcpServer(createServer);
  // Stands where the service's edge stands: records what each request carried.
  front = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const body = req.method === "POST" ? await req.text() : undefined;
      let rpcMethod: string | undefined;
      if (body) {
        const parsed = JSON.parse(body) as { method?: string };
        rpcMethod = parsed.method;
      }
      seen.push({
        httpMethod: req.method,
        rpcMethod,
        authorization: req.headers.get("authorization"),
      });
      return fetch(mcp.url, { method: req.method, headers: req.headers, body });
    },
  });
});

afterAll(() => {
  front.stop(true);
  authorizer.stop(true);
  mcp.close();
});

afterEach(() => {
  registerBuiltinCredentialProviders();
});

function sourceFor(): McpSource {
  return new McpSource(
    "mail",
    {
      type: "remote",
      url: new URL(`http://localhost:${front.port}/mcp`),
      allowInsecure: true,
      transportConfig: {
        type: "streamable-http",
        auth: {
          type: "provider",
          provider: MINTED_PROVIDER,
          config: {
            audience: "mail",
            scope: "mail:send",
            tokenUrl: `http://localhost:${authorizer.port}/token`,
            principal: "user",
          },
        },
      },
    },
    new NoopEventSink(),
    {
      workspaceId: WS,
      connectorId: "mail",
      hostResources: {
        schemes: () => [],
        read: async () => ({ contents: [] }),
        list: async () => ({ resources: [] }),
      },
      rateLimit: { check: () => {} },
    },
  );
}

const callsOf = () => seen.filter((r) => r.rpcMethod === "tools/call");

describe('a minted connector with principal: "user"', () => {
  it("names each caller in their own call's token, and the workspace in upkeep", async () => {
    const cache = new ServiceTokenCache({
      identity: { tid: "tenant-a", tenantKey: randomBytes(32) },
    });
    registerCredentialProvider(
      MINTED_PROVIDER,
      createMintedCredentialProvider({
        callingUser: createCallingUserResolver({
          get: async (id) => storedUsers.get(id) ?? null,
        }),
        cache: () => cache,
      }),
    );
    const source = sourceFor();
    // Opened outside any request context, as boot opens it.
    await source.start();
    try {
      const asAlice = await runWithRequestContext({ identity: alice, workspaceId: WS }, () =>
        source.execute("send_to_me", {}),
      );
      expect(asAlice.isError).toBeFalsy();
      const asBob = await runWithRequestContext(
        { identity: bobRun, workspaceId: WS, unattended: true },
        () => source.execute("send_to_me", {}),
      );
      expect(asBob.isError).toBeFalsy();

      const [aliceCall, bobCall] = callsOf();
      expect(aliceCall?.authorization).toMatch(/^Bearer tok-usr_alice-/);
      expect(bobCall?.authorization).toMatch(/^Bearer tok-usr_bob-/);
      expect(aliceCall?.authorization).not.toBe(bobCall?.authorization);

      // Each person's mint named them, with the email the context or store gave.
      const userMints = mints.filter((m) => m.user).map((m) => m.user);
      expect(userMints).toEqual([
        { id: "usr_alice", email: "alice@example.test" },
        { id: "usr_bob", email: "bob@example.test" },
      ]);
      expect(mints.every((m) => m.workspace === WS && m.audience === "mail")).toBe(true);

      // The handshake, the listing and the standalone stream act for no one.
      const upkeep = seen.filter((r) => r.rpcMethod !== "tools/call");
      expect(upkeep.some((r) => r.rpcMethod === "initialize")).toBe(true);
      expect(upkeep.some((r) => r.httpMethod === "GET")).toBe(true);
      for (const r of upkeep) expect(r.authorization).toMatch(/^Bearer tok-workspace-/);

      // A second call by the same person reuses that person's token.
      await runWithRequestContext({ identity: alice, workspaceId: WS }, () =>
        source.execute("send_to_me", {}),
      );
      expect(callsOf()[2]?.authorization).toBe(aliceCall?.authorization);
      expect(mints.filter((m) => m.user?.id === "usr_alice")).toHaveLength(1);
    } finally {
      await source.stop();
    }
  }, 20_000);

  it("refuses a call with no person before sending it, and stays connected", async () => {
    registerCredentialProvider(
      MINTED_PROVIDER,
      createMintedCredentialProvider({
        callingUser: createCallingUserResolver({ get: async () => null }),
        cache: () =>
          new ServiceTokenCache({ identity: { tid: "tenant-a", tenantKey: randomBytes(32) } }),
      }),
    );
    const source = sourceFor();
    await source.start();
    try {
      const callsBefore = callsOf().length;
      const initsBefore = seen.filter((r) => r.rpcMethod === "initialize").length;
      const mintsBefore = mints.length;

      const none = await runWithRequestContext({ identity: null, workspaceId: WS }, () =>
        source.execute("send_to_me", {}),
      );
      expect(none.isError).toBe(true);
      // A run owner with no stored email is refused the same way.
      const noEmail = await runWithRequestContext(
        { identity: { id: "usr_gone" } as UserIdentity, workspaceId: WS, unattended: true },
        () => source.execute("send_to_me", {}),
      );
      expect(noEmail.isError).toBe(true);
      const text = JSON.stringify(none.content);
      expect(text).toContain("no signed-in person");

      // Nothing was sent or minted for either, and the connection was not torn down.
      expect(callsOf().length).toBe(callsBefore);
      expect(mints.slice(mintsBefore).every((m) => !m.user)).toBe(true);
      expect(seen.filter((r) => r.rpcMethod === "initialize").length).toBe(initsBefore);
      expect(source.isAlive()).toBe(true);
    } finally {
      await source.stop();
    }
  }, 20_000);
});
