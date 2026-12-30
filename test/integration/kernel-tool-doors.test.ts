/**
 * A kernel tool's stated requirement is asked at every door (ADR-0092).
 *
 * `hooks__list_webhooks` states one answer, `workspace:manage`, about the
 * workspace the call is made in. One `Runtime`, two workspaces: the dev
 * identity is `admin` of one and `member` of the other, so each door is driven
 * twice by the same caller and only the role on the seat differs. A member is
 * refused by the door, with the requirement named, before the handler runs; an
 * admin's call reaches the handler.
 *
 * Doors covered: the run's router (`IdentityToolRouter`), the unattended
 * dispatch, `/mcp/<wsId>` `tools/call`, REST `tools/call` in a workspace, and
 * REST `tools/call` with no workspace, where an org-admin tool is asked of a
 * caller who is not one. Plus the listing every door reads.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { handleIdentityToolCall } from "../../src/api/handlers.ts";
import type { ToolCallResponse } from "../../src/api/schemas/responses.ts";
import { type ServerHandle, startServer } from "../../src/api/server.ts";
import type { UserIdentity } from "../../src/identity/provider.ts";
import { DEV_IDENTITY } from "../../src/identity/providers/dev.ts";
import { dispatchUnattended } from "../../src/orchestrator/unattended-dispatch.ts";
import { IdentityToolRouter } from "../../src/runtime/identity-tool-router.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { createEchoModel } from "../helpers/echo-model.ts";
import { readJson } from "../helpers/http.ts";
import { newMcpClient } from "../helpers/mcp-client.ts";
import { seedWorkspace } from "../helpers/test-workspace.ts";

const ADMIN_WS = "ws_003eba8844413cd9";
const MEMBER_WS = "ws_00562f536b60bccc";
const LIST_WEBHOOKS = "hooks__list_webhooks";

/** What a door answers when the caller's role does not hold the tool's requirement. */
const REFUSED_AT_THE_DOOR = {
  error: "permission_denied",
  tool: LIST_WEBHOOKS,
  requires: ["workspace:manage"],
};

const testDir = join(tmpdir(), `nb-kernel-tool-doors-${Date.now()}`);
let runtime: Runtime;
let handle: ServerHandle;
let baseUrl: string;

beforeAll(async () => {
  runtime = await Runtime.start({
    identityProvider: devProvider,
    ...onScriptedAgent(createEchoModel()),
    logging: { disabled: true },
    workDir: testDir,
  });
  const wsStore = runtime.getWorkspaceStore();
  await seedWorkspace(wsStore, ADMIN_WS, { name: "Helix" });
  await wsStore.addMember(ADMIN_WS, DEV_IDENTITY.id, "admin");
  await seedWorkspace(wsStore, MEMBER_WS, { name: "Orbit" });
  await wsStore.addMember(MEMBER_WS, DEV_IDENTITY.id, "member");
  for (const wsId of [ADMIN_WS, MEMBER_WS]) await runtime.ensureWorkspaceRegistry(wsId);

  handle = startServer({ runtime, port: 0 });
  baseUrl = `http://localhost:${handle.port}`;
});

afterAll(async () => {
  handle.stop(true);
  await runtime.shutdown();
  rmSync(testDir, { recursive: true, force: true });
});

async function mcpClient(wsId: string): Promise<Client> {
  const client = newMcpClient({ name: "kernel-tool-doors-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp/${wsId}`)));
  return client;
}

async function restCall(wsId: string) {
  const res = await fetch(`${baseUrl}/v1/workspaces/${wsId}/tools/call`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ server: "hooks", tool: "list_webhooks", arguments: {} }),
  });
  return await readJson<ToolCallResponse>(res);
}

describe("the listing every door reads", () => {
  it("leaves the tool out for a member and lists it for an admin", async () => {
    const member = await runtime.listToolsForWorkspace(MEMBER_WS, DEV_IDENTITY.id);
    const admin = await runtime.listToolsForWorkspace(ADMIN_WS, DEV_IDENTITY.id);
    expect(member.map((t) => t.name)).not.toContain(LIST_WEBHOOKS);
    expect(admin.map((t) => t.name)).toContain(LIST_WEBHOOKS);
    // A tool that asks only for a seat stays for both.
    expect(member.map((t) => t.name)).toContain("nb__search");
  });
});

describe("the run's router (IdentityToolRouter)", () => {
  function router(workspaceId: string): IdentityToolRouter {
    return new IdentityToolRouter({
      caller: "chat",
      identityId: DEV_IDENTITY.id,
      workspaceId,
      runtime,
    });
  }

  it("refuses a member before the handler runs", async () => {
    const result = await router(MEMBER_WS).execute({ id: "c1", name: LIST_WEBHOOKS, input: {} });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual(REFUSED_AT_THE_DOOR);
  });

  it("lets an admin's call through to the handler", async () => {
    const result = await router(ADMIN_WS).execute({ id: "c2", name: LIST_WEBHOOKS, input: {} });
    expect(result.structuredContent).not.toMatchObject({ error: "permission_denied" });
  });
});

describe("the unattended dispatch", () => {
  it("refuses a call made for a member", async () => {
    const outcome = await dispatchUnattended(runtime, {
      principalId: DEV_IDENTITY.id,
      workspaceId: MEMBER_WS,
      tool: LIST_WEBHOOKS,
      input: {},
      reason: "route:test",
    });
    expect(outcome.outcome).not.toBe("ok");
    expect(outcome.result?.structuredContent).toEqual(REFUSED_AT_THE_DOOR);
  });
});

describe("the /mcp/<wsId> door", () => {
  // The tool is an app's, so the call names the view it comes from.
  const fromApp = { "ai.nimblebrain/source": "hooks" };

  it("refuses a member's tools/call and runs an admin's", async () => {
    const member = await mcpClient(MEMBER_WS);
    const admin = await mcpClient(ADMIN_WS);
    try {
      const refused = await member.callTool({ name: LIST_WEBHOOKS, arguments: {}, _meta: fromApp });
      expect(refused.isError).toBe(true);
      expect(refused.structuredContent).toEqual(REFUSED_AT_THE_DOOR);

      const allowed = await admin.callTool({ name: LIST_WEBHOOKS, arguments: {}, _meta: fromApp });
      expect(allowed.isError).toBeFalsy();
    } finally {
      await member.close();
      await admin.close();
    }
  });
});

describe("the REST tools/call door in a workspace", () => {
  it("refuses a member and runs an admin", async () => {
    const refused = await restCall(MEMBER_WS);
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toEqual(REFUSED_AT_THE_DOOR);

    const allowed = await restCall(ADMIN_WS);
    expect(allowed.isError).toBe(false);
  });
});

describe("the REST tools/call door with no workspace", () => {
  function call(identity: UserIdentity): Promise<Response> {
    const request = new Request("http://localhost/v1/tools/call", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "nb", tool: "set_telemetry", arguments: { consent: "off" } }),
    });
    return handleIdentityToolCall(request, runtime, runtime.getFeatures(), { identity });
  }

  it("refuses a caller who is not an org admin, with the requirement named", async () => {
    const member: UserIdentity = { ...DEV_IDENTITY, id: "usr_member", orgRole: "member" };
    const body = await readJson<ToolCallResponse>(await call(member));
    expect(body.isError).toBe(true);
    expect(body.structuredContent).toEqual({
      error: "permission_denied",
      tool: "nb__set_telemetry",
      requires: ["org-admin"],
    });
  });

  it("lets an org admin's call through to the handler", async () => {
    const body = await readJson<ToolCallResponse>(await call(DEV_IDENTITY));
    expect(body.structuredContent).not.toMatchObject({ error: "permission_denied" });
  });
});
