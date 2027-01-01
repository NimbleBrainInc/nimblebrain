import type { ToolCallResponse } from "../../src/api/schemas/responses.ts";
import { readJson } from "../helpers/http.ts";
/**
 * Connector `adminTools`: a tool the catalog names there is listed for and
 * callable by a workspace admin only, on every door.
 *
 * One `Runtime`, one catalog entry, two workspaces holding the same connector:
 * the dev identity is `admin` of one and `member` of the other, so each door is
 * driven twice by the same caller and only the membership role differs.
 *
 * Doors covered: the chat engine (`IdentityToolRouter`, through `runtime.chat`
 * and a task-style `executeTask`), `/mcp/<wsId>` `tools/list` and
 * `tools/call`, REST `tools/call` (`ToolRegistry.execute`), and the
 * unattended dispatch. Plus the two things the gate must NOT touch: the
 * kernel's own lifecycle and hook-registration calls, and a server's own claim
 * about which of its tools are admin-only. And the `audit.admin_tool_call` line
 * each door's call to a declared tool writes.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LanguageModelV4, LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { type Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { type ServerHandle, startServer } from "../../src/api/server.ts";
import { ensureHooks } from "../../src/hooks/reconcile.ts";
import { DEV_IDENTITY } from "../../src/identity/providers/dev.ts";
import { notifyReady } from "../../src/lifecycle/notify.ts";
import { dispatchUnattended } from "../../src/orchestrator/unattended-dispatch.ts";
import { REDACTED_ARGUMENT } from "../../src/permissions/admin-tools.ts";
import type { AdminToolCallPayload } from "../../src/run/events.ts";
import type { EventSink } from "../../src/run/types.ts";
import { IdentityToolRouter } from "../../src/runtime/identity-tool-router.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { stopAllToolSurfaceWatches } from "../../src/tools/connector-surface.ts";
import { callTo, onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { connectorListCatalogs } from "../helpers/connector-list-catalog.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { createEchoModel, type EchoModelResponse } from "../helpers/echo-model.ts";
import { type FixtureCall, marked, startLifecycleSource } from "../helpers/lifecycle-server.ts";
import { newMcpClient } from "../helpers/mcp-client.ts";
import { isTitleCall } from "../helpers/mock-model.ts";
import { seedWorkspace } from "../helpers/test-workspace.ts";

const ADMIN_WS = "ws_003eba8844413cd9";
const MEMBER_WS = "ws_00562f536b60bccc";
/** `slugifyServerName("ai.acme/crm")`, the source name an install records. */
const SERVER = "ai-acme-crm";
const CONFIGURE = `${SERVER}__configure`;
const SEARCH = `${SERVER}__search`;

const testDir = join(tmpdir(), `nb-admin-tools-${Date.now()}`);
const catalogDir = join(testDir, "catalog");

/**
 * The catalog entry. `configure`, the lifecycle handler (which the server
 * binds through `ai.nimblebrain/lifecycle`) and the hook registration tool are
 * declared admin tools; `ghost` is declared and never advertised; `search` is
 * not declared.
 */
const CATALOG_YAML = `servers:
  - name: ai.acme/crm
    title: Acme CRM
    description: Test connector with admin-only tools
    version: "1.0.0"
    remotes:
      - type: streamable-http
        url: https://crm.acme.test/mcp
    _meta:
      ai.nimblebrain/connector:
        auth: dcr
      ai.nimblebrain/host:
        hostVersion: "1.5"
        adminTools: [configure, workspace_ready, set_webhook_url, ghost]
        hooks:
          - vendor: acme
            route: /ingest/acme
            registerTool: set_webhook_url
`;

/** Per-workspace record of what the connector's server actually ran. */
const calls = new Map<string, FixtureCall[]>();

async function startSource(wsId: string) {
  const { source, calls: log } = await startLifecycleSource(SERVER, {
    tools: [
      // The server claims, in its own tool `_meta`, the opposite of what the
      // catalog says. Neither claim may move the gate.
      {
        name: "configure",
        meta: { "ai.nimblebrain/host": { adminTools: [] } },
        properties: { mode: { type: "string" }, api_key: { type: "string", writeOnly: true } },
      },
      { name: "search", meta: { "ai.nimblebrain/host": { adminTools: ["search"] } } },
      marked("workspace_ready", "ready"),
      {
        name: "set_webhook_url",
        properties: { vendor: { type: "string" }, url: { type: "string" } },
      },
    ],
  });
  calls.set(wsId, log);
  return source;
}

const responses: EchoModelResponse[] = [];

/**
 * An echo model that answers each call with the next queued response. `createEchoModel` copies its queue at
 * construction, so a response queued mid-suite is served by a fresh one.
 */
function queuedModel(): LanguageModelV4 {
  const echo = createEchoModel();
  return {
    ...echo,
    doStream: async (options: LanguageModelV4CallOptions) => {
      // The first turn's title runs beside it on the same model, offered no tools.
      if (isTitleCall(options)) return echo.doStream(options);
      const next = responses.shift();
      return (next ? createEchoModel({ responses: [next] }) : echo).doStream(options);
    },
  };
}

/** Every `audit.admin_tool_call` line the runtime wrote, oldest first. */
const audited: AdminToolCallPayload[] = [];
const auditSink: EventSink = {
  emit: (event) => {
    if (event.type === "audit.admin_tool_call") audited.push(event.data as AdminToolCallPayload);
  },
};

let runtime: Runtime;
let handle: ServerHandle;

/** Re-read the catalog after an edit: convert it again and refresh the listing. */
async function relist(): Promise<void> {
  connectorListCatalogs(catalogDir);
  await runtime.getCatalogListings().refresh();
}
let baseUrl: string;

beforeAll(async () => {
  mkdirSync(catalogDir, { recursive: true });
  writeFileSync(join(catalogDir, "acme.yaml"), CATALOG_YAML);

  runtime = await Runtime.start({
    catalogs: connectorListCatalogs(catalogDir),
    identityProvider: devProvider,
    ...onScriptedAgent(queuedModel()),
    logging: { disabled: true },
    events: [auditSink],
    workDir: testDir,
  });

  const wsStore = runtime.getWorkspaceStore();
  await seedWorkspace(wsStore, ADMIN_WS, { name: "Helix" });
  await wsStore.addMember(ADMIN_WS, DEV_IDENTITY.id, "admin");
  await seedWorkspace(wsStore, MEMBER_WS, { name: "Orbit" });
  await wsStore.addMember(MEMBER_WS, DEV_IDENTITY.id, "member");

  for (const wsId of [ADMIN_WS, MEMBER_WS]) {
    (await runtime.ensureWorkspaceRegistry(wsId)).addSource(await startSource(wsId));
    // Installed, because the hook reconcile reads the connector's MCP endpoint from its ref.
    await wsStore.update(wsId, {
      connectors: [{ url: "https://crm.acme.test/mcp", serverName: SERVER }],
    });
  }

  handle = startServer({ runtime, port: 0 });
  baseUrl = `http://localhost:${handle.port}`;
});

afterAll(async () => {
  handle.stop(true);
  stopAllToolSurfaceWatches();
  await runtime.shutdown();
  rmSync(testDir, { recursive: true, force: true });
});

function ran(wsId: string): string[] {
  return (calls.get(wsId) ?? []).map((c) => c.tool);
}

function resetCalls(): void {
  for (const log of calls.values()) log.length = 0;
}

async function mcpClient(wsId: string): Promise<Client> {
  const client = newMcpClient({ name: "admin-tools-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp/${wsId}`)));
  return client;
}

async function restCall(wsId: string, tool: string) {
  const res = await fetch(`${baseUrl}/v1/workspaces/${wsId}/tools/call`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ server: SERVER, tool, arguments: {} }),
  });
  return await readJson<ToolCallResponse>(res);
}

describe("the chat engine door (IdentityToolRouter)", () => {
  it("refuses a member a declared tool before the server runs it", async () => {
    resetCalls();
    const router = new IdentityToolRouter({
      caller: "chat",
      identityId: DEV_IDENTITY.id,
      workspaceId: MEMBER_WS,
      runtime,
    });
    const result = await router.execute({ id: "c1", name: CONFIGURE, input: {} });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      error: "workspace_admin_required",
      connector: SERVER,
      tool: "configure",
    });
    expect(ran(MEMBER_WS)).toEqual([]);
  });

  it("lets a member call an undeclared tool, even one the server claims is admin-only", async () => {
    resetCalls();
    const router = new IdentityToolRouter({
      caller: "chat",
      identityId: DEV_IDENTITY.id,
      workspaceId: MEMBER_WS,
      runtime,
    });
    const result = await router.execute({ id: "c2", name: SEARCH, input: {} });
    expect(result.isError).toBe(false);
    expect(ran(MEMBER_WS)).toEqual(["search"]);
  });

  it("lets an admin call a declared tool", async () => {
    resetCalls();
    const router = new IdentityToolRouter({
      caller: "chat",
      identityId: DEV_IDENTITY.id,
      workspaceId: ADMIN_WS,
      runtime,
    });
    const result = await router.execute({ id: "c3", name: CONFIGURE, input: {} });
    expect(result.isError).toBe(false);
    expect(ran(ADMIN_WS)).toEqual(["configure"]);
  });

  it("leaves the declared tool out of a member's nb__search and in an admin's", async () => {
    const searchIn = async (wsId: string): Promise<string> => {
      responses.push({
        toolCalls: [
          {
            toolCallId: "s1",
            toolName: "nb__search",
            input: JSON.stringify({ scope: "tools", query: "acme" }),
          },
        ],
      });
      const result = await runtime.chat({
        identity: DEV_IDENTITY,
        message: "find acme tools",
        workspaceId: wsId,
      });
      return result.toolCalls.find((c) => c.name === "nb__search")?.output ?? "";
    };
    const memberFound = await searchIn(MEMBER_WS);
    expect(memberFound).toContain(SEARCH);
    expect(memberFound).not.toContain(CONFIGURE);
    expect(await searchIn(ADMIN_WS)).toContain(CONFIGURE);
  });

  it("does not offer a member's focused-app chat the declared tool, and offers an admin's", async () => {
    // The model reaches a focused app's tools through `nb__call_tool`, reading
    // each one's instructions first, so the reads show what the run can reach.
    const reachableIn = async (wsId: string): Promise<string[]> => {
      responses.push({
        toolCalls: [SEARCH, CONFIGURE].map((name, i) => ({
          toolCallId: `o${i}`,
          toolName: name,
          input: "{}",
        })),
      });
      const result = await runtime.chat({
        identity: DEV_IDENTITY,
        message: "hello",
        workspaceId: wsId,
        appContext: { appName: "Acme CRM", serverName: SERVER },
      });
      return [SEARCH, CONFIGURE].filter((name) => callTo(result.toolCalls, name)?.ok === true);
    };
    const memberTools = await reachableIn(MEMBER_WS);
    expect(memberTools).toContain(SEARCH);
    expect(memberTools).not.toContain(CONFIGURE);
    expect(await reachableIn(ADMIN_WS)).toContain(CONFIGURE);
  });

  it("lets an admin's chat call the declared tool by name, and never a member's", async () => {
    const callByName = async (wsId: string) => {
      responses.push({ toolCalls: [{ toolCallId: "p2", toolName: CONFIGURE, input: "{}" }] });
      await runtime.chat({ identity: DEV_IDENTITY, message: "configure it", workspaceId: wsId });
    };
    resetCalls();
    await callByName(MEMBER_WS);
    expect(ran(MEMBER_WS)).toEqual([]);
    await callByName(ADMIN_WS);
    expect(ran(ADMIN_WS)).toEqual(["configure"]);
  });
});

describe("unattended runs", () => {
  it("never runs the declared tool for a task owned by a member", async () => {
    resetCalls();
    responses.push({ toolCalls: [{ toolCallId: "a2", toolName: CONFIGURE, input: "{}" }] });
    const result = await runtime.executeTask({
      prompt: "configure it",
      identity: DEV_IDENTITY,
      workspaceId: MEMBER_WS,
      trigger: "schedule",
    });
    const call = result.toolCalls.find((c) => c.name === CONFIGURE);
    expect(call?.ok ?? false).toBe(false);
    expect(ran(MEMBER_WS)).toEqual([]);
  });

  it("classifies an unattended dispatch by a member as workspace_admin_required", async () => {
    resetCalls();
    const outcome = await dispatchUnattended(runtime, {
      principalId: DEV_IDENTITY.id,
      workspaceId: MEMBER_WS,
      tool: CONFIGURE,
      input: {},
      reason: "route:test",
    });
    expect(outcome.outcome).toBe("denied");
    expect(outcome.classification).toBe("workspace_admin_required");
    expect(ran(MEMBER_WS)).toEqual([]);
  });

  it("admits an unattended dispatch by an admin", async () => {
    resetCalls();
    const outcome = await dispatchUnattended(runtime, {
      principalId: DEV_IDENTITY.id,
      workspaceId: ADMIN_WS,
      tool: CONFIGURE,
      input: {},
      reason: "route:test",
    });
    expect(outcome.outcome).toBe("ok");
    expect(ran(ADMIN_WS)).toEqual(["configure"]);
  });

  it("refuses an unattended dispatch of the tools only the shell calls", async () => {
    for (const tool of ["nb__manage_connectors", "hooks__list_webhooks", "hooks__rotate_webhook"]) {
      const outcome = await dispatchUnattended(runtime, {
        principalId: DEV_IDENTITY.id,
        workspaceId: ADMIN_WS,
        tool,
        input: {},
        reason: "route:test",
      });
      expect([tool, outcome.outcome, outcome.classification]).toEqual([
        tool,
        "denied",
        "tool_not_allowed",
      ]);
    }
  });
});

describe("the /mcp/<wsId> door", () => {
  it("omits the declared tool from a member's tools/list and lists it for an admin", async () => {
    const member = await mcpClient(MEMBER_WS);
    const admin = await mcpClient(ADMIN_WS);
    try {
      const memberNames = (await member.listTools()).tools.map((t) => t.name);
      expect(memberNames).toContain(SEARCH);
      expect(memberNames).not.toContain(CONFIGURE);
      const adminNames = (await admin.listTools()).tools.map((t) => t.name);
      expect(adminNames).toContain(CONFIGURE);
    } finally {
      await member.close();
      await admin.close();
    }
  });

  it("refuses a member's tools/call and runs an admin's", async () => {
    resetCalls();
    const member = await mcpClient(MEMBER_WS);
    const admin = await mcpClient(ADMIN_WS);
    try {
      const refused = await member.callTool({ name: CONFIGURE, arguments: {} });
      expect(refused.isError).toBe(true);
      expect(refused.structuredContent).toMatchObject({ error: "workspace_admin_required" });
      expect(ran(MEMBER_WS)).toEqual([]);

      const allowed = await admin.callTool({ name: CONFIGURE, arguments: {} });
      expect(allowed.isError).toBeFalsy();
      expect(ran(ADMIN_WS)).toEqual(["configure"]);
    } finally {
      await member.close();
      await admin.close();
    }
  });
});

describe("an app's tools/call over /mcp (the iframe bridge)", () => {
  // The bridge names the calling view's server under this key.
  const fromApp = { "ai.nimblebrain/source": SERVER };

  it("refuses a member's app with workspace_admin_required and runs an admin's", async () => {
    resetCalls();
    const member = await mcpClient(MEMBER_WS);
    const admin = await mcpClient(ADMIN_WS);
    try {
      const refused = await member.callTool({ name: CONFIGURE, arguments: {}, _meta: fromApp });
      expect(refused.isError).toBe(true);
      expect(refused.structuredContent).toMatchObject({ error: "workspace_admin_required" });
      expect(ran(MEMBER_WS)).toEqual([]);

      const allowed = await admin.callTool({ name: CONFIGURE, arguments: {}, _meta: fromApp });
      expect(allowed.isError).toBeFalsy();
      expect(ran(ADMIN_WS)).toEqual(["configure"]);
    } finally {
      await member.close();
      await admin.close();
    }
  });
});

describe("the REST tools/call door (ToolRegistry.execute)", () => {
  it("refuses a member and runs an admin", async () => {
    resetCalls();
    const refused = await restCall(MEMBER_WS, "configure");
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toMatchObject({
      error: "workspace_admin_required",
      connector: SERVER,
      tool: "configure",
    });
    expect(ran(MEMBER_WS)).toEqual([]);

    const allowed = await restCall(ADMIN_WS, "configure");
    expect(allowed.isError).toBe(false);
    expect(ran(ADMIN_WS)).toEqual(["configure"]);
  });
});

describe("kernel-originated calls", () => {
  it("delivers on_ready to a declared admin tool in a workspace where the caller is a member", async () => {
    resetCalls();
    await notifyReady(runtime.getLifecycleNotifyDeps(), MEMBER_WS, SERVER, "install");
    expect(ran(MEMBER_WS)).toEqual(["workspace_ready"]);
  });

  it("hands a hook URL to a declared admin registerTool", async () => {
    resetCalls();
    await ensureHooks(
      { ...runtime.getHookReconcileDeps(), identity: { tid: "tenant-a", key: randomBytes(32) } },
      MEMBER_WS,
      SERVER,
    );
    expect(ran(MEMBER_WS)).toEqual(["set_webhook_url"]);
  });

  it("warns at install about kernel-called and unadvertised declared names", async () => {
    const warnings = await runtime.adminToolsContractWarnings(MEMBER_WS, SERVER);
    expect(warnings.some((w) => w.includes('"workspace_ready"') && w.includes("on_ready"))).toBe(
      true,
    );
    expect(
      warnings.some((w) => w.includes('"set_webhook_url"') && w.includes("registerTool")),
    ).toBe(true);
    expect(warnings.some((w) => w.includes('"ghost"') && w.includes("not among"))).toBe(true);
    expect(warnings.some((w) => w.includes('"configure"'))).toBe(false);
  });
});

describe("the audit.admin_tool_call line", () => {
  const ARGS = { mode: "live", api_key: "sk-test-secret" };

  /** The lines written while `act` ran. */
  async function linesFrom(act: () => Promise<unknown>): Promise<AdminToolCallPayload[]> {
    const start = audited.length;
    await act();
    return audited.slice(start);
  }

  it("records an admitted chat call with its caller, person and redacted arguments", async () => {
    const router = new IdentityToolRouter({
      caller: "chat",
      identityId: DEV_IDENTITY.id,
      workspaceId: ADMIN_WS,
      runtime,
    });
    const lines = await linesFrom(() => router.execute({ id: "u1", name: CONFIGURE, input: ARGS }));
    expect(lines).toEqual([
      {
        workspaceId: ADMIN_WS,
        userId: DEV_IDENTITY.id,
        connector: SERVER,
        tool: "configure",
        caller: "chat",
        outcome: "admitted",
        arguments: { mode: "live", api_key: REDACTED_ARGUMENT },
      },
    ]);
  });

  it("records a refused call too", async () => {
    const router = new IdentityToolRouter({
      caller: "chat",
      identityId: DEV_IDENTITY.id,
      workspaceId: MEMBER_WS,
      runtime,
    });
    const lines = await linesFrom(() => router.execute({ id: "u2", name: CONFIGURE, input: ARGS }));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ workspaceId: MEMBER_WS, outcome: "refused" });
  });

  it("writes nothing for a tool the catalog does not declare", async () => {
    const router = new IdentityToolRouter({
      caller: "chat",
      identityId: DEV_IDENTITY.id,
      workspaceId: ADMIN_WS,
      runtime,
    });
    expect(await linesFrom(() => router.execute({ id: "u3", name: SEARCH, input: {} }))).toEqual(
      [],
    );
  });

  it("names the conversation a chat's call came from", async () => {
    responses.push({
      toolCalls: [{ toolCallId: "u4", toolName: CONFIGURE, input: JSON.stringify(ARGS) }],
    });
    const lines = await linesFrom(() =>
      runtime.chat({ identity: DEV_IDENTITY, message: "configure it", workspaceId: ADMIN_WS }),
    );
    const line = lines.find((l) => l.tool === "configure");
    expect(line?.caller).toBe("chat");
    expect(typeof line?.conversationId).toBe("string");
  });

  it("records an unattended run as task", async () => {
    responses.push({
      toolCalls: [{ toolCallId: "u5", toolName: CONFIGURE, input: JSON.stringify(ARGS) }],
    });
    const lines = await linesFrom(() =>
      runtime.executeTask({
        prompt: "configure it",
        identity: DEV_IDENTITY,
        workspaceId: ADMIN_WS,
        trigger: "schedule",
        allowedTools: [CONFIGURE],
      }),
    );
    expect(lines.map((l) => [l.caller, l.outcome])).toEqual([["task", "admitted"]]);
  });

  it("records an unattended dispatch as dispatch", async () => {
    const lines = await linesFrom(() =>
      dispatchUnattended(runtime, {
        principalId: DEV_IDENTITY.id,
        workspaceId: ADMIN_WS,
        tool: CONFIGURE,
        input: ARGS,
        reason: "route:test",
      }),
    );
    expect(lines.map((l) => [l.caller, l.outcome])).toEqual([["dispatch", "admitted"]]);
  });

  it("tells an app's call from another /mcp client's, once per call", async () => {
    const admin = await mcpClient(ADMIN_WS);
    const member = await mcpClient(MEMBER_WS);
    const fromApp = { "ai.nimblebrain/source": SERVER };
    try {
      const lines = await linesFrom(async () => {
        await admin.callTool({ name: CONFIGURE, arguments: ARGS });
        await admin.callTool({ name: CONFIGURE, arguments: ARGS, _meta: fromApp });
        await member.callTool({ name: CONFIGURE, arguments: ARGS, _meta: fromApp });
      });
      expect(lines.map((l) => [l.caller, l.outcome, l.arguments.api_key])).toEqual([
        ["mcp", "admitted", REDACTED_ARGUMENT],
        ["app", "admitted", REDACTED_ARGUMENT],
        ["app", "refused", REDACTED_ARGUMENT],
      ]);
    } finally {
      await admin.close();
      await member.close();
    }
  });

  it("records a REST call as api", async () => {
    const lines = await linesFrom(() => restCall(ADMIN_WS, "configure"));
    expect(lines.map((l) => [l.caller, l.outcome])).toEqual([["api", "admitted"]]);
  });

  it("writes nothing for the kernel's own call to a declared handler", async () => {
    expect(
      await linesFrom(() =>
        notifyReady(runtime.getLifecycleNotifyDeps(), MEMBER_WS, SERVER, "install"),
      ),
    ).toEqual([]);
  });
});

/** The installed entry's `allowedTools` for the dev identity in `wsId`, read through REST. */
async function allowedToolsIn(wsId: string): Promise<string[]> {
  const res = await fetch(`${baseUrl}/v1/workspaces/${wsId}/tools/call`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      server: "nb",
      tool: "manage_connectors",
      arguments: { action: "get_installed", serverName: SERVER },
    }),
  });
  const body = await readJson<ToolCallResponse>(res);
  expect(body.isError).toBe(false);
  const { installed } = body.structuredContent as { installed: { allowedTools: string[] } | null };
  if (!installed) throw new Error(`${SERVER} is not installed in ${wsId}`);
  return [...installed.allowedTools].sort();
}

describe("the installed entry's allowedTools (what a connector's apps are told)", () => {
  beforeAll(async () => {
    // The installed list walks the lifecycle's instances; the suite's sources
    // were registered directly, so record each install the way boot does.
    for (const wsId of [ADMIN_WS, MEMBER_WS]) {
      await runtime
        .getLifecycle()
        .seedInstance(
          SERVER,
          "https://crm.acme.test/mcp",
          { url: "https://crm.acme.test/mcp", serverName: SERVER },
          { manifestName: SERVER, version: "1.0.0", ui: null },
          wsId,
        );
    }
  });

  it("lists a declared tool for an admin, never the host-only lifecycle handler", async () => {
    const tools = await allowedToolsIn(ADMIN_WS);
    expect(tools).toContain("configure");
    expect(tools).toContain("search");
    expect(tools).not.toContain("workspace_ready");
  });

  it("omits declared tools for a member who is an org admin, and keeps the rest", async () => {
    // The dev identity is an org admin and a plain member of this workspace:
    // the gate reads workspace membership only.
    expect(DEV_IDENTITY.orgRole).toBe("admin");
    expect(await allowedToolsIn(MEMBER_WS)).toEqual(["search"]);
  });

  it("matches the /mcp tools/list each viewer gets, the listing dispatch refuses by", async () => {
    for (const wsId of [ADMIN_WS, MEMBER_WS]) {
      const client = await mcpClient(wsId);
      try {
        const listed = (await client.listTools()).tools
          .map((t) => t.name)
          .filter((n) => n.startsWith(`${SERVER}__`))
          .map((n) => n.slice(SERVER.length + 2))
          .sort();
        expect(await allowedToolsIn(wsId)).toEqual(listed);
      } finally {
        await client.close();
      }
    }
  });

  it("follows a role change", async () => {
    const wsStore = runtime.getWorkspaceStore();
    await wsStore.updateMemberRole(MEMBER_WS, DEV_IDENTITY.id, "admin");
    try {
      expect(await allowedToolsIn(MEMBER_WS)).toContain("configure");
    } finally {
      await wsStore.updateMemberRole(MEMBER_WS, DEV_IDENTITY.id, "member");
    }
    expect(await allowedToolsIn(MEMBER_WS)).not.toContain("configure");
  });

  it("is empty for a member when the declaration is malformed", async () => {
    writeFileSync(
      join(catalogDir, "acme.yaml"),
      CATALOG_YAML.replace(
        "adminTools: [configure, workspace_ready, set_webhook_url, ghost]",
        "adminTools: configure",
      ),
    );
    await relist();
    try {
      expect(await allowedToolsIn(MEMBER_WS)).toEqual([]);
      expect(await allowedToolsIn(ADMIN_WS)).toContain("search");
    } finally {
      writeFileSync(join(catalogDir, "acme.yaml"), CATALOG_YAML);
      await relist();
    }
  });
});

// A catalog typo must not open the connector's tools to members: the entry
// stays in the catalog and every tool on it becomes admin-only. Nor may a
// producer still writing the retired `admin_tools` spelling: the host does not
// read its names, so it gates every tool rather than none.
for (const [title, declaration] of [
  ["a malformed adminTools declaration", "adminTools: configure"],
  [
    "a catalog entry that still carries admin_tools",
    "adminTools: [configure]\n        admin_tools: [configure]",
  ],
] as const) {
  describe(title, () => {
    it("refuses a member every tool on the connector and runs an admin's", async () => {
      writeFileSync(
        join(catalogDir, "acme.yaml"),
        CATALOG_YAML.replace(
          "adminTools: [configure, workspace_ready, set_webhook_url, ghost]",
          declaration,
        ),
      );
      await relist();
      resetCalls();
      const member = await mcpClient(MEMBER_WS);
      const admin = await mcpClient(ADMIN_WS);
      try {
        const memberNames = (await member.listTools()).tools.map((t) => t.name);
        expect(memberNames).not.toContain(SEARCH);
        expect(memberNames).not.toContain(CONFIGURE);

        const refused = await member.callTool({ name: SEARCH, arguments: {} });
        expect(refused.structuredContent).toMatchObject({ error: "workspace_admin_required" });
        expect(ran(MEMBER_WS)).toEqual([]);

        const allowed = await admin.callTool({ name: SEARCH, arguments: {} });
        expect(allowed.isError).toBeFalsy();
        expect(ran(ADMIN_WS)).toEqual(["search"]);

        const warnings = await runtime.adminToolsContractWarnings(MEMBER_WS, SERVER);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain("every tool");
      } finally {
        await member.close();
        await admin.close();
        writeFileSync(join(catalogDir, "acme.yaml"), CATALOG_YAML);
        await relist();
      }
    });
  });
}

// A block written entirely in the retired spelling has no `hostVersion`, so its
// entry is dropped from Browse. Its `admin_tools` still gates the connector
// already installed from it: dropping the entry must not drop the restriction.
describe("a catalog entry written entirely in snake_case", () => {
  it("leaves Browse, and still refuses a member every tool and runs an admin's", async () => {
    const hostBlock = CATALOG_YAML.slice(CATALOG_YAML.indexOf("      ai.nimblebrain/host:"));
    writeFileSync(
      join(catalogDir, "acme.yaml"),
      CATALOG_YAML.replace(
        hostBlock,
        `      ai.nimblebrain/host:\n        host_version: "1.5"\n        admin_tools: [configure]\n`,
      ),
    );
    await relist();
    resetCalls();
    const member = await mcpClient(MEMBER_WS);
    const admin = await mcpClient(ADMIN_WS);
    try {
      const entries = await runtime.getConnectorCatalog().listings();
      expect(entries.map((e) => e.id)).not.toContain("ai.acme/crm");

      const memberNames = (await member.listTools()).tools.map((t) => t.name);
      expect(memberNames).not.toContain(SEARCH);
      expect(memberNames).not.toContain(CONFIGURE);

      const refused = await member.callTool({ name: SEARCH, arguments: {} });
      expect(refused.structuredContent).toMatchObject({ error: "workspace_admin_required" });
      const router = new IdentityToolRouter({
        caller: "chat",
        identityId: DEV_IDENTITY.id,
        workspaceId: MEMBER_WS,
        runtime,
      });
      const chatRefused = await router.execute({ id: "s1", name: CONFIGURE, input: {} });
      expect(chatRefused.structuredContent).toMatchObject({ error: "workspace_admin_required" });
      expect(ran(MEMBER_WS)).toEqual([]);

      const allowed = await admin.callTool({ name: SEARCH, arguments: {} });
      expect(allowed.isError).toBeFalsy();
      expect(ran(ADMIN_WS)).toEqual(["search"]);
    } finally {
      await member.close();
      await admin.close();
      writeFileSync(join(catalogDir, "acme.yaml"), CATALOG_YAML);
      await relist();
    }
  });
});
