/**
 * A workspace connector whose first start fails because its server is not up
 * yet reconnects on its own once the server answers, and its connection reads
 * `running` again, with nobody pressing Reconnect.
 *
 * The chain under test: `startConnectorSource` keeps the failed source
 * registered, `HealthMonitor` restarts it, and the restart tells the lifecycle
 * (`recordSourceRecovered`), which promotes `dead` and nothing else.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { NoopEventSink } from "../../src/adapters/noop-events.ts";
import { NO_CATALOG } from "../../src/connectors/catalog/binding.ts";
import { ConnectorLifecycleManager } from "../../src/connectors/runtime/lifecycle.ts";
import { setSourceRecoveredHandler } from "../../src/connectors/runtime/pending-auth-buffer.ts";
import { startConnectorSource } from "../../src/connectors/runtime/startup.ts";
import type { ConnectorRef } from "../../src/connectors/runtime/types.ts";
import { HealthMonitor } from "../../src/tools/health-monitor.ts";
import { McpSource } from "../../src/tools/mcp-source.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";
import { WorkspaceContext } from "../../src/workspace/context.ts";
import { seedWorkspaceRoot } from "../helpers/test-workspace.ts";

const WS = "ws_5d2e8a1c7b3f4960";
const SERVER = "late-server";

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "nb-start-retry-"));
  seedWorkspaceRoot(workDir, WS);
});

afterEach(() => {
  setSourceRecoveredHandler(null);
  rmSync(workDir, { recursive: true, force: true });
});

/** A port nothing listens on yet, so a connect to it is refused. */
function freePort(): number {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port;
  probe.stop(true);
  if (port === undefined) throw new Error("no port assigned");
  return port;
}

/** A stateless MCP server with one tool, on `port`. */
function serveMcp(port: number): { stop: () => void } {
  const server = Bun.serve({
    port,
    async fetch(req: Request) {
      if (new URL(req.url).pathname !== "/mcp") return new Response("Not found", { status: 404 });
      const mcp = new Server({ name: "late", version: "0.1.0" }, { capabilities: { tools: {} } });
      mcp.setRequestHandler("tools/list", async () => ({
        tools: [{ name: "ping", inputSchema: { type: "object" as const } }],
      }));
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      await mcp.connect(transport);
      return transport.handleRequest(req);
    },
  });
  return { stop: () => server.stop(true) };
}

function bearerRef(port: number): ConnectorRef {
  return {
    url: `http://localhost:${port}/mcp`,
    serverName: SERVER,
    transport: { type: "streamable-http", auth: { type: "bearer", token: "test-token" } },
    oauthScope: "workspace",
  };
}

describe("a connector whose server is not up at its first start", () => {
  test("test_startRetry_serverComesUp_healthMonitorReconnectsAndRecordsRunning", async () => {
    const port = freePort();
    const ref = bearerRef(port);
    const lifecycle = new ConnectorLifecycleManager(new NoopEventSink());
    lifecycle.setWorkDir(workDir);
    await lifecycle.seedInstance(SERVER, SERVER, ref, undefined, WS, "connection refused");
    expect(lifecycle.getInstance(SERVER, WS)?.connections?.get("_workspace")?.state).toBe("dead");
    setSourceRecoveredHandler((wsId, serverName) =>
      lifecycle.recordSourceRecovered(serverName, wsId),
    );

    const registry = new ToolRegistry();
    await expect(
      startConnectorSource(ref, registry, new NoopEventSink(), {
        readCatalog: NO_CATALOG,
        allowInsecureRemotes: true,
        workspaceContext: new WorkspaceContext({ wsId: WS, workDir }),
      }),
    ).rejects.toThrow();
    const source = registry.getSource(SERVER);
    if (!(source instanceof McpSource)) throw new Error("the failed source was not kept");
    expect(source.isAlive()).toBe(false);

    const server = serveMcp(port);
    try {
      const monitor = new HealthMonitor(() => [source], new NoopEventSink(), { baseDelayMs: 1 });
      await monitor.check();

      expect(source.isAlive()).toBe(true);
      expect((await source.tools()).map((t) => t.name)).toEqual([`${SERVER}__ping`]);
      expect(lifecycle.getInstance(SERVER, WS)?.connections?.get("_workspace")?.state).toBe(
        "running",
      );
    } finally {
      await registry.removeSource(SERVER);
      server.stop();
    }
  }, 30_000);

  test("test_recordSourceRecovered_connectionAwaitingTheUser_isLeftAlone", async () => {
    const ref = bearerRef(1);
    const lifecycle = new ConnectorLifecycleManager(new NoopEventSink());
    lifecycle.setWorkDir(workDir);
    await lifecycle.seedInstance(SERVER, SERVER, ref, undefined, WS);
    const state = () => lifecycle.getInstance(SERVER, WS)?.connections?.get("_workspace")?.state;

    for (const waiting of ["reauth_required", "not_authenticated", "stopped"] as const) {
      lifecycle.recordConnectionStateChange(SERVER, WS, "_workspace", waiting);
      lifecycle.recordSourceRecovered(SERVER, WS);
      expect(state()).toBe(waiting);
    }

    lifecycle.recordConnectionStateChange(SERVER, WS, "_workspace", "dead");
    lifecycle.recordSourceRecovered(SERVER, WS);
    expect(state()).toBe("running");
  });
});
