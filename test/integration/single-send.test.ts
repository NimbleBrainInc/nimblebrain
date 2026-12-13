import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { OAuthTokens } from "@modelcontextprotocol/client";
import { createMcpHandler, Server } from "@modelcontextprotocol/server";
import { NoopEventSink } from "../../src/adapters/noop-events.ts";
import { McpSource } from "../../src/tools/mcp-source.ts";
import type { WorkspaceOAuthProvider } from "../../src/tools/workspace-oauth-provider.ts";
import { stub } from "../helpers/stub.ts";

/** What the vendor does with a `tools/call`, by attempt from 1. Null: run it. */
type Fault = (attempt: number, origin: string) => Response | null | Promise<Response | null>;

let fault: Fault;
/** `tools/call` requests that reached the vendor. */
let arrived: number;
/** Token requests that reached the vendor. */
let refreshes: number;
/** Calls the vendor ran. */
let ran: number;
let answer: "ok" | "tool_error" | "protocol_error" | "wrong_shape";
let lastArgs: unknown;
let vendor: ReturnType<typeof Bun.serve>;
let source: McpSource;

function connector(): Server {
  const server = new Server({ name: "v", version: "1" }, { capabilities: { tools: {} } });
  server.setRequestHandler("tools/list", async () => ({
    tools: [
      {
        name: "move",
        inputSchema: {
          type: "object" as const,
          properties: { note: { type: "string" }, stage: { type: "string" } },
        },
      },
      {
        name: "shaped",
        inputSchema: { type: "object" as const, properties: {} },
        outputSchema: {
          type: "object" as const,
          properties: { id: { type: "string" } },
          required: ["id"],
        },
      },
    ],
  }));
  server.setRequestHandler("tools/call", async (request) => {
    ran++;
    lastArgs = request.params.arguments;
    if (answer === "protocol_error") throw new Error("boom");
    return { content: [{ type: "text", text: answer }], isError: answer === "tool_error" };
  });
  return server;
}

function provider(origin: string): WorkspaceOAuthProvider {
  let tokens: OAuthTokens = {
    access_token: "a",
    token_type: "Bearer",
    refresh_token: "r",
    scope: "read",
  };
  return stub<WorkspaceOAuthProvider>({
    redirectUrl: `${origin}/cb`,
    clientMetadata: { redirect_uris: [`${origin}/cb`] },
    clientInformation: async () => ({ client_id: "c" }),
    tokens: async () => tokens,
    saveTokens: async (t: OAuthTokens) => {
      tokens = t;
    },
    redirectToAuthorization: async () => {},
    saveCodeVerifier: async () => {},
    codeVerifier: async () => "v",
    notifyAuthLost: () => {},
    abandonPendingFlow: () => {},
  });
}

beforeEach(async () => {
  arrived = 0;
  refreshes = 0;
  ran = 0;
  answer = "ok";
  fault = () => null;
  const handler = createMcpHandler(connector);
  vendor = Bun.serve({
    port: 0,
    idleTimeout: 30,
    async fetch(request) {
      const url = new URL(request.url);
      const origin = url.origin;
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
        return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
      }
      if (url.pathname.startsWith("/.well-known/")) {
        return Response.json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (url.pathname === "/token") {
        refreshes++;
        return Response.json({
          access_token: "b",
          token_type: "Bearer",
          refresh_token: "r",
          scope: "read",
        });
      }
      const body = await request.text();
      if (body.includes('"tools/call"')) {
        arrived++;
        lastId = JSON.parse(body).id;
        const faulted = await fault(arrived, origin);
        if (faulted) return faulted;
      }
      return handler.fetch(
        new Request(request.url, {
          method: request.method,
          headers: request.headers,
          ...(body ? { body } : {}),
        }),
      );
    },
  });
  source = new McpSource(
    "v",
    {
      type: "remote",
      url: new URL(`http://localhost:${vendor.port}/mcp`),
      transportConfig: { type: "streamable-http" },
      authProvider: provider(`http://localhost:${vendor.port}`),
      inBandAuthErrors: ["token expired"],
      allowInsecure: true,
    },
    new NoopEventSink(),
  );
  await source.start();
  await source.tools();
});
afterEach(async () => {
  await source.stop();
  await vendor.stop(true);
});

const unauthorized: Fault = (n) => (n === 1 ? new Response(null, { status: 401 }) : null);
const stepUp: Fault = (n, origin) =>
  n === 1
    ? new Response(null, {
        status: 403,
        headers: {
          "www-authenticate": `Bearer error="insufficient_scope", scope="read", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
        },
      })
    : null;
const inBand: Fault = async (n) =>
  n === 1
    ? Response.json({
        jsonrpc: "2.0",
        id: lastId,
        result: {
          resultType: "complete",
          isError: true,
          content: [{ type: "text", text: "token expired" }],
        },
      })
    : null;
const dropped: Fault = (n) =>
  n === 1
    ? new Response(
        new ReadableStream({
          start(c) {
            c.error(new Error("torn"));
          },
        }),
        { headers: { "content-type": "application/json" } },
      )
    : null;
const gone: Fault = (n) => (n === 1 ? new Response("session not found", { status: 404 }) : null);
const redirect: Fault = (n, origin) =>
  n === 1 ? new Response(null, { status: 307, headers: { location: `${origin}/mcp` } }) : null;
let lastId: unknown;

const FAULTS: Record<string, Fault> = {
  "401": unauthorized,
  "403 step-up": stepUp,
  "a dropped connection": dropped,
  "a lost session": gone,
  "a 307 redirect": redirect,
  "an in-band token rejection": inBand,
};

describe("an ordinary call", () => {
  for (const [name, f] of Object.entries(FAULTS)) {
    it(`reaches the vendor more than once after ${name}`, async () => {
      fault = f;
      await source.execute("move", {});
      expect(arrived).toBeGreaterThan(1);
    });
  }
});

describe("executeOnce", () => {
  it("succeeds, sent once", async () => {
    expect((await source.executeOnce("move", {})).state).toBe("succeeded");
    expect([arrived, ran]).toEqual([1, 1]);
  });

  for (const [name, f] of Object.entries(FAULTS)) {
    it(`is unknown and sent once after ${name}`, async () => {
      fault = f;
      expect((await source.executeOnce("move", {})).state).toBe("unknown");
      expect(arrived).toBe(1);
    });
  }

  it("still refreshes its token after a 401, and does not send the call again", async () => {
    fault = unauthorized;
    expect((await source.executeOnce("move", {})).state).toBe("unknown");
    expect(arrived).toBe(1);
    expect(refreshes).toBeGreaterThan(0);
  });

  it("is failed when the tool answers with an error", async () => {
    answer = "tool_error";
    expect((await source.executeOnce("move", {})).state).toBe("failed");
    expect(arrived).toBe(1);
  });

  it("is unknown when the server throws: it may have acted first", async () => {
    answer = "protocol_error";
    expect((await source.executeOnce("move", {})).state).toBe("unknown");
    expect(arrived).toBe(1);
  });

  it("is unknown when a call that ran answers in the wrong shape", async () => {
    answer = "wrong_shape";
    expect((await source.executeOnce("shaped", {})).state).toBe("unknown");
    expect([arrived, ran]).toEqual([1, 1]);
  });

  it("sends exactly the arguments the person saw", async () => {
    const seen = source.prepareForApproval("move", { note: "", stage: "hired" });
    await source.executeOnce("move", seen);
    expect(lastArgs).toEqual(seen);
  });

  it("is unknown when the caller stops waiting", async () => {
    fault = async () => {
      await Bun.sleep(2000);
      return new Response(null, { status: 500 });
    };
    const out = await source.executeOnce("move", {}, AbortSignal.timeout(50));
    expect(out.state).toBe("unknown");
    expect(arrived).toBe(1);
  });

  it("is refused, with nothing sent, when the source is stopped", async () => {
    await source.stop();
    expect((await source.executeOnce("move", {})).state).toBe("refused");
    expect(arrived).toBe(0);
  });

  it("leaves a second, separate call free to send", async () => {
    await source.executeOnce("move", {});
    await source.executeOnce("move", {});
    expect(arrived).toBe(2);
  });
});
