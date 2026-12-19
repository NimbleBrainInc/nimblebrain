/**
 * A minted connector names the person each call acts for, over the real
 * Streamable-HTTP transport.
 *
 * The connection is opened outside any request context, as boot opens it, and
 * then serves several people in the same workspace. A tool call carries a token
 * minted for the person its context names. What the protocol sends on its own
 * (the handshake, the standalone stream and its resumption) and what the host
 * shares across the workspace (listings, skill discovery and bodies, the
 * notification outbox) carry a token naming no one, even inside a person's
 * request. A call with no person goes out naming no one, and the server decides.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLIENT_CAPABILITIES_META_KEY } from "@modelcontextprotocol/client";
import { createMcpHandler, Server, type ServerCapabilities } from "@modelcontextprotocol/server";
import { NoopEventSink } from "../../src/adapters/noop-events.ts";
import type { UserIdentity } from "../../src/identity/provider.ts";
import { DEV_IDENTITY } from "../../src/identity/providers/dev.ts";
import { positionOutbox } from "../../src/notifications/position.ts";
import {
  createMintedCredentialProvider,
  MINTED_PROVIDER,
  registerBuiltinCredentialProviders,
} from "../../src/oauth/minted-credential-provider.ts";
import { ServiceTokenCache } from "../../src/oauth/tenant-key-mint.ts";
import { createCallingUserResolver } from "../../src/runtime/calling-user.ts";
import { runForNoOne, runWithRequestContext } from "../../src/runtime/request-context.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { registerCredentialProvider } from "../../src/tools/credential-provider.ts";
import { McpSource } from "../../src/tools/mcp-source.ts";
import { TASKS_EXTENSION_ID } from "../../src/tools/mcp-task-client.ts";
import { WorkspaceStore } from "../../src/workspace/workspace-store.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { type RemoteMcpFixture, startRemoteMcpServer } from "../helpers/remote-mcp-fixture.ts";
import { handleSkillsList, skillEntryFor } from "../helpers/skills-server.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../helpers/test-workspace.ts";

const WS = TEST_WORKSPACE_ID;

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

const SKILL_URI = "skill://mail-guide/SKILL.md";
const SKILL_MD =
  "---\nname: mail-guide\ndescription: How to send mail\nmetadata:\n  nimblebrain:\n    loading-strategy: always\n---\n\nMAIL_GUIDE_BODY\n";
const OUTBOX = "outbox://mail/events";
const PLAIN_URI = "mail://inbox/latest";

// ── The authorizer: records each mint; a token names who it was minted for ──

interface MintSeen {
  workspace: string;
  audience: string;
  user?: { id: string; email: string };
}
const mints: MintSeen[] = [];
/** Who a mint is slowed for, so mints for two people interleave. */
let slowMintFor: string | undefined;
let authorizer: ReturnType<typeof Bun.serve>;

/** The person a token was minted for, or `"none"`. */
function named(authorization: string | null | undefined): string | undefined {
  return authorization?.match(/^Bearer tok-(.+)-\d+$/)?.[1];
}

// ── The edge stand-in: records what each request carried ──

interface RequestSeen {
  httpMethod: string;
  rpcMethod?: string;
  uri?: string;
  caller?: string;
  authorization: string | null;
}

interface Front {
  url: string;
  seen: RequestSeen[];
  /** End the next standalone stream soon after it opens, so the client reopens it. */
  dropNextStream: () => void;
  close: () => void;
}

function front(target: (req: Request) => Promise<Response>): Front {
  const seen: RequestSeen[] = [];
  let dropStream = false;
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const body = req.method === "POST" ? await req.text() : undefined;
      const first = body
        ? ([JSON.parse(body)].flat()[0] as {
            method?: string;
            params?: { uri?: string; arguments?: { caller?: string } };
          })
        : undefined;
      seen.push({
        httpMethod: req.method,
        ...(first?.method ? { rpcMethod: first.method } : {}),
        ...(first?.params?.uri ? { uri: first.params.uri } : {}),
        ...(first?.params?.arguments?.caller ? { caller: first.params.arguments.caller } : {}),
        authorization: req.headers.get("authorization"),
      });
      if (req.method === "GET" && dropStream) {
        // A stream that ends soon after it opens, as a dropped connection does.
        dropStream = false;
        const cut = new ReadableStream({
          start(controller) {
            setTimeout(() => controller.close(), 200);
          },
        });
        return new Response(cut, { headers: { "content-type": "text/event-stream" } });
      }
      const res = await target(
        new Request(req.url, { method: req.method, headers: req.headers, body }),
      );
      return res;
    },
  });
  return {
    url: `http://localhost:${server.port}/mcp`,
    seen,
    dropNextStream: () => {
      dropStream = true;
    },
    close: () => server.stop(true),
  };
}

function mailServer(capabilities: ServerCapabilities = { tools: {}, resources: {} }): Server {
  const server = new Server({ name: "mail", version: "0.1.0" }, { capabilities });
  server.setRequestHandler("tools/list", async () => ({
    tools: [
      {
        name: "send_to_me",
        inputSchema: { type: "object" as const, properties: { caller: { type: "string" } } },
      },
    ],
  }));
  server.setRequestHandler("tools/call", async () => ({
    content: [{ type: "text", text: "sent" }],
  }));
  server.setRequestHandler("resources/read", async (request) => {
    const { uri } = request.params;
    const text = uri.startsWith(OUTBOX)
      ? JSON.stringify({ events: [], cursor: "c1", truncated: false, hasMore: false })
      : uri === SKILL_URI
        ? SKILL_MD
        : "plain";
    return { contents: [{ uri, mimeType: "text/plain", text }] };
  });
  handleSkillsList(server, () => ({ skills: [skillEntryFor(SKILL_URI, SKILL_MD)] }));
  return server;
}

let mcp: RemoteMcpFixture;
let edge: Front;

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
      const who = payload.user?.id ?? "none";
      if (who === slowMintFor) await Bun.sleep(150);
      return Response.json({ access_token: `tok-${who}-${mints.length}`, expires_in: 300 });
    },
  });
  mcp = startRemoteMcpServer(() => mailServer());
  edge = front((req) => fetch(mcp.url, req));
});

afterAll(() => {
  edge.close();
  authorizer.stop(true);
  mcp.close();
});

afterEach(() => {
  slowMintFor = undefined;
  registerBuiltinCredentialProviders();
});

/** Register the minting provider with a fresh cache and the runtime's resolver. */
function useMintedProvider(): void {
  const cache = new ServiceTokenCache({
    identity: { tid: "tenant-a", tenantKey: randomBytes(32) },
  });
  registerCredentialProvider(
    MINTED_PROVIDER,
    createMintedCredentialProvider({
      callingUser: createCallingUserResolver({ get: async (id) => storedUsers.get(id) ?? null }),
      cache: () => cache,
    }),
  );
}

function mintedSource(url: string): McpSource {
  return new McpSource(
    "mail",
    {
      type: "remote",
      url: new URL(url),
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

/** Run `fn` as `identity`'s request in the workspace. */
function as<T>(identity: UserIdentity | null, fn: () => Promise<T>, unattended = false) {
  return runWithRequestContext(
    { identity, workspaceId: WS, ...(unattended ? { unattended: true } : {}) },
    fn,
  );
}

describe("a minted connector", () => {
  it("names each caller in their own call's token, even when their mints interleave", async () => {
    useMintedProvider();
    const source = mintedSource(edge.url);
    await source.start(); // outside any request, as boot opens it
    try {
      const from = edge.seen.length;
      slowMintFor = "usr_alice";
      const results = await Promise.all([
        as(alice, () => source.execute("send_to_me", { caller: "usr_alice" })),
        as(bobRun, () => source.execute("send_to_me", { caller: "usr_bob" }), true),
        as(alice, () => source.execute("send_to_me", { caller: "usr_alice" })),
        as(bobRun, () => source.execute("send_to_me", { caller: "usr_bob" }), true),
      ]);
      for (const r of results) expect(r.isError).toBeFalsy();

      const calls = edge.seen.slice(from).filter((r) => r.rpcMethod === "tools/call");
      expect(calls).toHaveLength(4);
      for (const call of calls) expect(named(call.authorization)).toBe(call.caller);

      // Each person was named with the email the context or the store gave.
      const people = mints.filter((m) => m.user).map((m) => m.user);
      expect(people).toContainEqual({ id: "usr_alice", email: "alice@example.test" });
      expect(people).toContainEqual({ id: "usr_bob", email: "bob@example.test" });
      expect(mints.every((m) => m.workspace === WS && m.audience === "mail")).toBe(true);

      // A listing asked for inside a person's request is still shared.
      await as(alice, () => source.refreshTools());
      // The handshake, the listing and the standalone stream name no one.
      const upkeep = edge.seen.filter((r) => r.rpcMethod !== "tools/call");
      expect(upkeep.some((r) => r.rpcMethod === "initialize")).toBe(true);
      expect(upkeep.some((r) => r.rpcMethod === "tools/list")).toBe(true);
      expect(upkeep.some((r) => r.httpMethod === "GET")).toBe(true);
      for (const r of upkeep) expect(named(r.authorization)).toBe("none");
    } finally {
      await source.stop();
    }
  }, 20_000);

  it("names no one in the host's shared reads inside a person's request, and the person in their own read", async () => {
    useMintedProvider();
    const source = mintedSource(edge.url);
    await source.start();
    try {
      const from = edge.seen.length;
      await as(alice, async () => {
        await source.refreshTools();
        await source.listSkills();
        await runForNoOne(() => source.readResource(SKILL_URI));
        // A read the model asks for acts for the person asking.
        await source.readResource(PLAIN_URI);
      });
      const seen = edge.seen.slice(from);
      const by = (rpc: string, uri?: string) =>
        seen.find((r) => r.rpcMethod === rpc && (uri === undefined || r.uri === uri));
      expect(named(by("tools/list")?.authorization)).toBe("none");
      expect(named(by("skills/list")?.authorization)).toBe("none");
      expect(named(by("resources/read", SKILL_URI)?.authorization)).toBe("none");
      expect(named(by("resources/read", PLAIN_URI)?.authorization)).toBe("usr_alice");
    } finally {
      await source.stop();
    }
  }, 20_000);

  it("reads the notification outbox naming no one, with or without a request around it", async () => {
    useMintedProvider();
    const source = mintedSource(edge.url);
    await source.start();
    const dir = join(tmpdir(), `nb-minted-outbox-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    try {
      const from = edge.seen.length;
      // The poller's read: no request context at all.
      const polled = await source.readResource(`${OUTBOX}?maxEvents=10`);
      expect(polled?.text).toContain('"cursor":"c1"');
      // The install-time position, taken inside the installing person's request.
      const target = { wsId: WS, serverName: "mail", resource: OUTBOX, source };
      await as(alice, () => positionOutbox(new WorkspaceStore(dir), target, 10));

      const reads = edge.seen
        .slice(from)
        .filter((r) => r.rpcMethod === "resources/read" && r.uri?.startsWith(OUTBOX));
      expect(reads).toHaveLength(2);
      for (const r of reads) expect(named(r.authorization)).toBe("none");
    } finally {
      await source.stop();
      if (existsSync(dir)) rmSync(dir, { recursive: true });
    }
  }, 20_000);

  it("sends a call with no person naming no one, and stays connected", async () => {
    useMintedProvider();
    const source = mintedSource(edge.url);
    await source.start();
    try {
      const from = edge.seen.length;
      const inits = edge.seen.filter((r) => r.rpcMethod === "initialize").length;
      // No identity, and a run owner with no stored email.
      expect((await as(null, () => source.execute("send_to_me", {}))).isError).toBeFalsy();
      const gone = { id: "usr_gone" } as UserIdentity;
      expect((await as(gone, () => source.execute("send_to_me", {}), true)).isError).toBeFalsy();

      const calls = edge.seen.slice(from).filter((r) => r.rpcMethod === "tools/call");
      expect(calls.map((c) => named(c.authorization))).toEqual(["none", "none"]);
      expect(edge.seen.filter((r) => r.rpcMethod === "initialize").length).toBe(inits);
      expect(source.isAlive()).toBe(true);
    } finally {
      await source.stop();
    }
  }, 20_000);

  it("resumes the standalone stream naming no one", async () => {
    useMintedProvider();
    const source = mintedSource(edge.url);
    edge.dropNextStream();
    const from = edge.seen.length;
    await source.start();
    try {
      const gets = () => edge.seen.slice(from).filter((r) => r.httpMethod === "GET");
      const deadline = Date.now() + 8_000;
      while (gets().length < 2 && Date.now() < deadline) await Bun.sleep(100);
      expect(gets().length).toBeGreaterThanOrEqual(2);
      for (const r of gets()) expect(named(r.authorization)).toBe("none");
    } finally {
      await source.stop();
    }
  }, 20_000);
});

describe("a task-augmented call on a minted connector", () => {
  it("names the person who started it on every poll", async () => {
    useMintedProvider();
    const now = new Date().toISOString();
    const task = {
      taskId: "t-mail",
      createdAt: now,
      lastUpdatedAt: now,
      ttlMs: 60_000,
      pollIntervalMs: 10,
    };
    const modern = createMcpHandler(() =>
      mailServer({ tools: {}, resources: {}, extensions: { [TASKS_EXTENSION_ID]: {} } }),
    ).fetch;
    let polls = 0;
    const answer = (id: unknown, result: Record<string, unknown>) =>
      Response.json({ jsonrpc: "2.0", id, result });
    const tasked = front(async (req) => {
      if (req.method !== "POST") return modern(req);
      const body = (await req
        .clone()
        .json()
        .catch(() => null)) as {
        id?: unknown;
        method?: string;
        params?: { _meta?: Record<string, { extensions?: Record<string, unknown> }> };
      } | null;
      const claimsTasks =
        body?.params?._meta?.[CLIENT_CAPABILITIES_META_KEY]?.extensions?.[TASKS_EXTENSION_ID];
      if (body?.method === "tools/call" && claimsTasks) {
        return answer(body.id, { resultType: "task", status: "working", ...task });
      }
      if (body?.method === "tasks/get") {
        polls++;
        const done = polls >= 3;
        return answer(body.id, {
          resultType: "complete",
          status: done ? "completed" : "working",
          ...task,
          ...(done ? { result: { content: [{ type: "text", text: "sent later" }] } } : {}),
        });
      }
      return modern(req);
    });
    const source = mintedSource(tasked.url);
    await source.start();
    try {
      expect(source.getNegotiatedProtocolVersion()).toBe("2026-07-28");
      const result = await as(alice, () => source.execute("send_to_me", {}));
      expect(result.content).toEqual([{ type: "text", text: "sent later" }]);
      const work = tasked.seen.filter(
        (r) => r.rpcMethod === "tools/call" || r.rpcMethod?.startsWith("tasks/"),
      );
      expect(work.map((r) => r.rpcMethod)).toEqual([
        "tools/call",
        "tasks/get",
        "tasks/get",
        "tasks/get",
      ]);
      for (const r of work) expect(named(r.authorization)).toBe("usr_alice");
    } finally {
      await source.stop();
      tasked.close();
    }
  }, 20_000);
});

describe("a chat in a workspace with a minted connector", () => {
  const dir = join(tmpdir(), `nb-minted-chat-${Date.now()}`);
  let runtime: Runtime;

  beforeAll(async () => {
    mkdirSync(dir, { recursive: true });
    runtime = await Runtime.start({
      identityProvider: devProvider,
      ...onScriptedAgent(),
      logging: { disabled: true },
      workDir: dir,
      telemetry: { enabled: false },
    });
    await provisionTestWorkspace(runtime);
  });

  afterAll(async () => {
    await runtime.shutdown();
    if (existsSync(dir)) rmSync(dir, { recursive: true });
  });

  it("discovers the connector's skills and reads their bodies naming no one", async () => {
    useMintedProvider();
    const source = mintedSource(edge.url);
    await source.start();
    runtime.getRegistryForWorkspace(WS).addSource(source);
    try {
      const from = edge.seen.length;
      // Inside the person's request, as the chat door runs it.
      await as(DEV_IDENTITY, () =>
        runtime.chat({ identity: DEV_IDENTITY, workspaceId: WS, message: "send a mail" }),
      );
      const seen = edge.seen.slice(from);
      const discovery = seen.filter((r) => r.rpcMethod === "skills/list");
      const bodies = seen.filter((r) => r.rpcMethod === "resources/read" && r.uri === SKILL_URI);
      expect(discovery.length).toBeGreaterThan(0);
      expect(bodies.length).toBeGreaterThan(0);
      for (const r of [...discovery, ...bodies]) expect(named(r.authorization)).toBe("none");
    } finally {
      runtime.getRegistryForWorkspace(WS).removeSource(source.name);
      await source.stop();
    }
  }, 30_000);
});
