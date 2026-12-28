/**
 * The connector gate (`disallow` policy, catalog `adminTools`) on the REST
 * `tools/call` door holds for a workspace however its registry came to exist:
 * loaded when the runtime started, created while it ran, or restored.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCallResponse } from "../../src/api/schemas/responses.ts";
import { type ServerHandle, startServer } from "../../src/api/server.ts";
import { DEV_IDENTITY } from "../../src/identity/providers/dev.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { stopAllToolSurfaceWatches } from "../../src/tools/connector-surface.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { connectorListCatalogs } from "../helpers/connector-list-catalog.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { createEchoModel } from "../helpers/echo-model.ts";
import { readJson } from "../helpers/http.ts";
import { type FixtureCall, startLifecycleSource } from "../helpers/lifecycle-server.ts";
import { seedWorkspace } from "../helpers/test-workspace.ts";

/** On disk before the runtime under test starts. */
const LOADED_WS = "ws_0011aa22bb33cc44";
/** Created while the runtime under test runs. */
const CREATED_WS = "ws_0055dd66ee77ff88";
/** Deleted and restored while the runtime under test runs. */
const RESTORED_WS = "ws_0099aa00bb11cc22";
const SERVER = "ai-acme-crm";

const testDir = join(tmpdir(), `nb-gate-boot-${Date.now()}`);
const catalogDir = join(testDir, "catalog");

const CATALOG_YAML = `servers:
  - name: ai.acme/crm
    title: Acme CRM
    description: Test connector with an admin-only tool
    version: "1.0.0"
    remotes:
      - type: streamable-http
        url: https://crm.acme.test/mcp
    _meta:
      ai.nimblebrain/connector:
        auth: dcr
      ai.nimblebrain/host:
        hostVersion: "1.5"
        adminTools: [configure]
`;

const calls = new Map<string, FixtureCall[]>();
let runtime: Runtime;
let handle: ServerHandle;
let baseUrl: string;

function start(): Promise<Runtime> {
  return Runtime.start({
    catalogs: connectorListCatalogs(catalogDir),
    identityProvider: devProvider,
    ...onScriptedAgent(createEchoModel()),
    logging: { disabled: true },
    workDir: testDir,
  });
}

async function attach(wsId: string): Promise<void> {
  const { source, calls: log } = await startLifecycleSource(SERVER, {
    tools: [{ name: "configure" }, { name: "search" }, { name: "purge" }],
  });
  calls.set(wsId, log);
  (await runtime.ensureWorkspaceRegistry(wsId)).addSource(source);
  await runtime.getWorkspaceStore().update(wsId, {
    connectors: [{ url: "https://crm.acme.test/mcp", serverName: SERVER }],
  });
  await runtime
    .getPermissionStore()
    .setConnector({ scope: "workspace", wsId }, SERVER, { purge: "disallow" });
}

beforeAll(async () => {
  mkdirSync(catalogDir, { recursive: true });
  writeFileSync(join(catalogDir, "acme.yaml"), CATALOG_YAML);

  // A first run leaves LOADED_WS on disk; the runtime under test finds it there.
  const first = await start();
  await seedWorkspace(first.getWorkspaceStore(), LOADED_WS, { name: "Loaded" });
  await first.getWorkspaceStore().addMember(LOADED_WS, DEV_IDENTITY.id, "member");
  await first.shutdown();

  runtime = await start();
  await seedWorkspace(runtime.getWorkspaceStore(), CREATED_WS, { name: "Created" });
  await runtime.getWorkspaceStore().addMember(CREATED_WS, DEV_IDENTITY.id, "member");
  await seedWorkspace(runtime.getWorkspaceStore(), RESTORED_WS, { name: "Restored" });
  await runtime.getWorkspaceStore().addMember(RESTORED_WS, DEV_IDENTITY.id, "member");
  await runtime.ensureWorkspaceRegistry(RESTORED_WS);
  await runtime.deleteWorkspace(RESTORED_WS);
  await runtime.restoreWorkspace(RESTORED_WS);
  await attach(RESTORED_WS);
  await attach(LOADED_WS);
  await attach(CREATED_WS);

  handle = startServer({ runtime, port: 0 });
  baseUrl = `http://localhost:${handle.port}`;
});

afterAll(async () => {
  handle.stop(true);
  stopAllToolSurfaceWatches();
  await runtime.shutdown();
  rmSync(testDir, { recursive: true, force: true });
});

async function restCall(wsId: string, tool: string) {
  const res = await fetch(`${baseUrl}/v1/workspaces/${wsId}/tools/call`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ server: SERVER, tool, arguments: {} }),
  });
  return await readJson<ToolCallResponse>(res);
}

const ran = (wsId: string) => (calls.get(wsId) ?? []).map((c) => c.tool);

for (const [label, wsId] of [
  ["created while the runtime runs", CREATED_WS],
  ["loaded when the runtime starts", LOADED_WS],
  ["restored after a delete", RESTORED_WS],
] as const) {
  describe(`REST tools/call in a workspace ${label}`, () => {
    it("refuses a member a declared admin tool", async () => {
      const result = await restCall(wsId, "configure");
      expect(result.structuredContent).toMatchObject({ error: "workspace_admin_required" });
      expect(ran(wsId)).not.toContain("configure");
    });

    it("refuses a tool the workspace policy disallows", async () => {
      const result = await restCall(wsId, "purge");
      expect(result.structuredContent).toMatchObject({ error: "tool_permission_denied" });
      expect(ran(wsId)).not.toContain("purge");
    });

    it("runs an undeclared, allowed tool", async () => {
      const result = await restCall(wsId, "search");
      expect(result.isError).toBe(false);
      expect(ran(wsId)).toContain("search");
    });
  });
}
