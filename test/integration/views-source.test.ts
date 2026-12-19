/**
 * The `views` platform source: the document the shell draws a declarative view
 * with. It has a UI and no tools, and it is not an app, so a workspace must be
 * able to read its document while nothing that lists apps, tools, placements
 * or resources shows it.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { RESOURCE_SOURCE_META_KEY } from "../../src/api/mcp-server.ts";
import type { ReadResourceResponse } from "../../src/api/schemas/responses.ts";
import type { ServerHandle } from "../../src/api/server.ts";
import { startServer } from "../../src/api/server.ts";
import { isReservedServerName } from "../../src/connectors/runtime/paths.ts";
import { extractText } from "../../src/engine/content-helpers.ts";
import { DEV_IDENTITY } from "../../src/identity/providers/dev.ts";
import { VIEWS_RESOURCE_URI } from "../../src/platform/views/source.ts";
import { runWithRequestContext } from "../../src/runtime/request-context.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { MCP_APP_MIME_TYPE } from "../../src/tools/apps-extension.ts";
import { isHostDocumentSource, VIEWS_SOURCE_NAME } from "../../src/tools/host-document-sources.ts";
import { McpSource } from "../../src/tools/mcp-source.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { readJson } from "../helpers/http.ts";
import { newMcpClient } from "../helpers/mcp-client.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../helpers/test-workspace.ts";

const testDir = join(tmpdir(), `nimblebrain-views-source-${Date.now()}`);

let runtime: Runtime;
let handle: ServerHandle;
let baseUrl: string;

beforeAll(async () => {
  const workDir = join(testDir, "work");
  mkdirSync(workDir, { recursive: true });
  runtime = await Runtime.start({
    identityProvider: devProvider,
    ...onScriptedAgent(),
    workDir,
    logging: { disabled: true },
    telemetry: { enabled: false },
  });
  await provisionTestWorkspace(runtime);
  handle = startServer({ runtime, port: 0 });
  baseUrl = `http://localhost:${handle.port}`;
}, 30_000);

afterAll(async () => {
  handle?.stop(true);
  await runtime?.shutdown();
  if (existsSync(testDir)) rmSync(testDir, { recursive: true });
}, 30_000);

async function status(input: Record<string, unknown>): Promise<string> {
  const registry = runtime.getRegistryForWorkspace(TEST_WORKSPACE_ID);
  const result = await runWithRequestContext(
    { identity: DEV_IDENTITY, workspaceId: TEST_WORKSPACE_ID },
    () => registry.execute({ id: `t-${Math.random()}`, name: "nb__status", input }),
  );
  expect(result.isError ?? false).toBe(false);
  return extractText(result.content);
}

async function mcpClient(): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(
    new URL(`${baseUrl}/mcp/${TEST_WORKSPACE_ID}`),
  );
  const client = newMcpClient({ name: "views-source-test", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

describe("the views source serves the renderer document", () => {
  it("is registered in the workspace, under a name no connector may take", () => {
    const registry = runtime.getRegistryForWorkspace(TEST_WORKSPACE_ID);
    expect(registry.sourceNames()).toContain(VIEWS_SOURCE_NAME);
    expect(isReservedServerName(VIEWS_SOURCE_NAME)).toBe(true);
    expect(isHostDocumentSource(VIEWS_SOURCE_NAME)).toBe(true);
  });

  it("answers the shell's read of `views/layout` with an MCP App document", async () => {
    const res = await fetch(
      `${baseUrl}/v1/workspaces/${TEST_WORKSPACE_ID}/apps/${VIEWS_SOURCE_NAME}/resources/views/layout`,
    );
    expect(res.status).toBe(200);
    const body = await readJson<ReadResourceResponse>(res);
    expect(body.contents.length).toBe(1);
    const [document] = body.contents;
    expect(document?.uri).toBe(VIEWS_RESOURCE_URI);
    expect(document?.mimeType).toBe(MCP_APP_MIME_TYPE);
    expect(document && "text" in document ? document.text : "").toContain("<html");
  });

  it("answers a listing and a read that name the source, as an app's frame makes them", async () => {
    const client = await mcpClient();
    try {
      const scoped = { [RESOURCE_SOURCE_META_KEY]: VIEWS_SOURCE_NAME };
      const listed = await client.listResources({ _meta: scoped });
      expect(listed.resources.map((r) => r.uri)).toEqual([VIEWS_RESOURCE_URI]);
      const read = await client.readResource({ uri: VIEWS_RESOURCE_URI, _meta: scoped });
      expect(read.contents[0]?.mimeType).toBe(MCP_APP_MIME_TYPE);
    } finally {
      await client.close();
    }
  });
});

describe("the views source adds nothing a model or a person sees", () => {
  it("has no tools", async () => {
    const tools = await runtime.listToolsForWorkspace(TEST_WORKSPACE_ID, DEV_IDENTITY.id);
    expect(tools.filter((t) => t.name.startsWith(`${VIEWS_SOURCE_NAME}__`))).toEqual([]);
    const all = await runtime.getRegistryForWorkspace(TEST_WORKSPACE_ID).availableTools();
    expect(all.filter((t) => t.name.startsWith(`${VIEWS_SOURCE_NAME}__`))).toEqual([]);
  });

  it("has no placement, so the shell and `nb__open_app` have nothing to show", () => {
    const placements = runtime.getPlacementRegistry().forWorkspace(TEST_WORKSPACE_ID);
    // The positive control: this is the registry platform placements land in.
    expect(placements.length).toBeGreaterThan(0);
    expect(placements.filter((p) => p.serverName === VIEWS_SOURCE_NAME)).toEqual([]);
    expect(placements.filter((p) => p.resourceUri.startsWith("ui://views/"))).toEqual([]);
  });

  it("is not in the prompt's list of installed apps", async () => {
    const apps = await runtime.buildAppsList(TEST_WORKSPACE_ID);
    expect(apps.filter((app) => app.name === VIEWS_SOURCE_NAME)).toEqual([]);
  });

  it("is not counted or named by `nb__status`", async () => {
    const sources = runtime.getRegistryForWorkspace(TEST_WORKSPACE_ID).getSources();
    const apps = sources.filter((s) => s instanceof McpSource && s.name !== VIEWS_SOURCE_NAME);
    // The positive control: the count is of the registry's sources, less this one.
    expect(apps.length).toBe(sources.length - 1);

    const overview = await status({});
    expect(overview).toContain(`Apps: ${apps.length} external`);
    expect(overview).not.toContain(VIEWS_SOURCE_NAME);

    const connectors = await status({ scope: "connectors" });
    expect(connectors).toContain("**usage**");
    expect(connectors).not.toContain(VIEWS_SOURCE_NAME);

    const byName = await status({ scope: "connectors", name: VIEWS_SOURCE_NAME });
    expect(byName).toContain("No installed app matches");
  });

  it("is not in the workspace's resource listing", async () => {
    const client = await mcpClient();
    try {
      const uris = (await client.listResources()).resources.map((r) => r.uri);
      expect(uris.filter((uri) => uri.startsWith("ui://views/"))).toEqual([]);
    } finally {
      await client.close();
    }
  });
});
