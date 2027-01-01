import { beforeEach, describe, expect, test } from "bun:test";
import { ConnectorLifecycleManager } from "../../src/connectors/runtime/lifecycle.ts";
import type { ConnectorRef } from "../../src/connectors/runtime/types.ts";
import type { EventSink, RunEvent, ToolResult } from "../../src/run/types.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";
import type { Tool, ToolSource } from "../../src/tools/types.ts";

/**
 * An install seeds a connector, then starts it. The seed records `running` for
 * a connector that needs no sign-in, on the premise that its start succeeds;
 * `recordInstallStartFailure` is how the install says the start did not. These pin
 * which connections it corrects and which it leaves alone.
 */

class CapturingSink implements EventSink {
  events: RunEvent[] = [];
  emit(event: RunEvent): void {
    this.events.push(event);
  }
}

const WS = "ws_000000000000a001";
const SERVER = "acme-notes";
const SERVER_URL = "https://mcp.example.test/mcp";

/** A remote connector carrying its own credential, so the seed records `running`. */
function staticAuthRef(): ConnectorRef {
  return {
    url: SERVER_URL,
    serverName: SERVER,
    transport: { type: "streamable-http", auth: { type: "none" } },
    oauthScope: "workspace",
  };
}

function stubSource(name: string): ToolSource {
  return {
    name,
    async start(): Promise<void> {},
    async stop(): Promise<void> {},
    async tools(): Promise<Tool[]> {
      return [];
    },
    async execute(): Promise<ToolResult> {
      return { content: [], isError: false };
    },
  };
}

describe("recordInstallStartFailure", () => {
  let sink: CapturingSink;
  let lifecycle: ConnectorLifecycleManager;
  const connection = () => lifecycle.getInstance(SERVER, WS)?.connections?.get("_workspace");

  beforeEach(async () => {
    sink = new CapturingSink();
    lifecycle = new ConnectorLifecycleManager(sink);
    await lifecycle.seedInstance(SERVER, SERVER_URL, staticAuthRef(), undefined, WS);
  });

  test("test_seededRunning_startFailed_recordsDeadWithTheReason", () => {
    expect(connection()?.state).toBe("running");
    lifecycle.recordInstallStartFailure(SERVER, WS, "connect ECONNREFUSED");
    expect(connection()?.state).toBe("dead");
    expect(connection()?.lastError).toBe("connect ECONNREFUSED");
    expect(lifecycle.getInstance(SERVER, WS)?.state).toBe("dead");
    const last = sink.events.filter((e) => e.type === "connection.state_changed").at(-1);
    expect(last?.data).toMatchObject({ state: "dead", lastError: "connect ECONNREFUSED" });
  });

  test("test_alreadyDead_startFailed_takesTheNewReason", () => {
    lifecycle.recordConnectionStateChange(SERVER, WS, "_workspace", "dead", {
      lastError: "not started yet",
    });
    lifecycle.recordInstallStartFailure(SERVER, WS, "connect ECONNREFUSED");
    expect(connection()).toMatchObject({ state: "dead", lastError: "connect ECONNREFUSED" });
  });

  test("test_awaitingSignIn_startFailed_keepsItsState", () => {
    lifecycle.recordConnectionStateChange(SERVER, WS, "_workspace", "not_authenticated");
    lifecycle.recordInstallStartFailure(SERVER, WS, "connect ECONNREFUSED");
    expect(connection()?.state).toBe("not_authenticated");
  });

  test("test_establishedSource_startFailed_keepsRunning", () => {
    // A later start won: the registry holds the connector, so it is serving.
    const registry = new ToolRegistry();
    registry.addSource(stubSource(SERVER));
    lifecycle.bindWorkspaceRegistries(() => new Map([[WS, registry]]));
    lifecycle.recordInstallStartFailure(SERVER, WS, "connect ECONNREFUSED");
    expect(connection()?.state).toBe("running");
  });

  test("test_noInstance_startFailed_recordsNothing", () => {
    lifecycle.recordInstallStartFailure("not-installed", WS, "connect ECONNREFUSED");
    expect(lifecycle.getInstance("not-installed", WS)).toBeUndefined();
  });
});
