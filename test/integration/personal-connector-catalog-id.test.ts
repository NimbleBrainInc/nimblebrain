/**
 * A personal connector's catalog id on its usage lines (ADR-0084): decided when its
 * source is built, through the production path, against real MCP servers. A custom
 * connector that later takes the same name carries none.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/server";
import { MetricsEventSink } from "../../src/adapters/metrics-events.ts";
import { NoopEventSink } from "../../src/adapters/noop-events.ts";
import type { ConnectorCatalogEntry } from "../../src/connectors/catalog/types.ts";
import { setInBandAuthErrorsCatalog } from "../../src/connectors/runtime/in-band-auth-errors.ts";
import { ConnectorLifecycleManager } from "../../src/connectors/runtime/lifecycle.ts";
import { buildToolDoneData } from "../../src/execution/tool-call.ts";
import { IdentityConnectorStore } from "../../src/identity/connector-store.ts";
import type { UserIdentity } from "../../src/identity/provider.ts";
import type { ToolResult } from "../../src/run/types.ts";
import { runWithRequestContext } from "../../src/runtime/request-context.ts";
import { createBuiltinSources } from "../../src/tools/builtin-sources.ts";
import { UsageLedger } from "../../src/usage/ledger.ts";
import { usageMonthOf, usageShardPath } from "../../src/usage/paths.ts";
import { clearUsageLedger, setUsageLedger } from "../../src/usage/record.ts";
import {
  installTestCredentialStore,
  resetTestCredentialStore,
} from "../helpers/credential-store.ts";
import { engineEvent } from "../helpers/engine-events.ts";
import { type RemoteMcpFixture, startRemoteMcpServer } from "../helpers/remote-mcp-fixture.ts";

const USER: UserIdentity = {
  id: "usr_1",
  email: "a@example.com",
  displayName: "A",
  orgRole: "member",
  preferences: {},
};
const WS = "ws_0076759dbbe19fcc";

let ledgerDir: string | undefined;
let installed: UsageLedger | undefined;

/** A fresh ledger installed as the process's, and a reader of its call lines. */
function withLedger(): { callLines: () => Record<string, unknown>[] } {
  const dir = mkdtempSync(join(tmpdir(), "nb-tool-usage-"));
  ledgerDir = dir;
  const ledger = new UsageLedger(dir, "inst", { retentionMonths: 0 });
  installed = ledger;
  setUsageLedger(ledger);
  return {
    callLines: () => {
      const path = usageShardPath(dir, usageMonthOf(new Date().toISOString()), "inst");
      if (!existsSync(path)) return [];
      return readFileSync(path, "utf-8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((l) => l.kind === "call");
    },
  };
}

afterEach(() => {
  if (installed) clearUsageLedger(installed);
  installed = undefined;
  if (ledgerDir) rmSync(ledgerDir, { recursive: true, force: true });
  ledgerDir = undefined;
});

function resultWith(meta: Record<string, unknown> | undefined): ToolResult {
  return {
    content: [{ type: "text", text: "ok" }],
    isError: false,
    ...(meta ? { _meta: meta } : {}),
  };
}

function doneFor(result: ToolResult) {
  return buildToolDoneData({
    runId: "run_1",
    name: "search__find",
    id: "call_1",
    finalResult: result,
    ms: 3,
    view: undefined,
    outputText: "ok",
    bounded: false,
    modelOutput: "ok",
    resourceLinks: [],
    verdict: { type: "pass" },
  });
}

describe("a personal connector replaced under the same name", () => {
  const SERVER = "com-acme-search";
  let workDir: string;
  let servers: RemoteMcpFixture[] = [];
  let lifecycle: ConnectorLifecycleManager;

  const mcpServer = () => {
    const server = new Server(
      { name: "acme-search", version: "0.1.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler("tools/list", async () => ({ tools: [] }));
    return server;
  };

  afterEach(async () => {
    await lifecycle.uninstallIdentityConnector(USER.id, SERVER, { workDir }).catch(() => {});
    for (const s of servers.splice(0)) s.close();
    setInBandAuthErrorsCatalog(null);
    resetTestCredentialStore();
    rmSync(workDir, { recursive: true, force: true });
  });

  test("stamps its source's catalog id, and not after a custom connector takes the name", async () => {
    workDir = mkdtempSync(join(tmpdir(), "nb-tool-usage-personal-"));
    installTestCredentialStore(workDir);
    servers = [startRemoteMcpServer(mcpServer), startRemoteMcpServer(mcpServer)];
    const [catalogServer, customServer] = servers;
    const entry = {
      id: "com.acme/search",
      name: "Acme Search",
      description: "",
      url: catalogServer?.url,
      auth: "static",
    } as ConnectorCatalogEntry;
    setInBandAuthErrorsCatalog(async () => [entry]);
    lifecycle = new ConnectorLifecycleManager(new NoopEventSink(), true);
    const { callLines } = withLedger();
    const metrics = new MetricsEventSink(createBuiltinSources(), (owner, name) =>
      lifecycle.connectorCatalogId(owner, name),
    );
    const store = new IdentityConnectorStore({ workDir });
    const installAndCall = async (url: string | undefined) => {
      await store.add(USER.id, { url: url ?? "", serverName: SERVER, ui: null });
      expect(await lifecycle.getIdentityConnectorSource(USER.id, SERVER, workDir)).toBeDefined();
      runWithRequestContext({ identity: USER, workspaceId: WS }, () =>
        metrics.emit(
          engineEvent("tool.done", {
            ...doneFor(resultWith(undefined)),
            name: `my_${SERVER}__find`,
          }),
        ),
      );
    };

    await installAndCall(catalogServer?.url);
    await lifecycle.uninstallIdentityConnector(USER.id, SERVER, { workDir });
    // A custom connector added by URL under the same name.
    await installAndCall(customServer?.url);

    expect(callLines().map((l) => [l.server, l.connector])).toEqual([
      [`my_${SERVER}`, entry.id],
      [`my_${SERVER}`, undefined],
    ]);
  });
});
