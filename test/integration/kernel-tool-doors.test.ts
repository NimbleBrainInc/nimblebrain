/**
 * A kernel tool's stated requirement is asked at every door (ADR-0092).
 *
 * `hooks__list_webhooks` states one answer, `workspace:manage`, about the
 * workspace the call is made in. One `Runtime`, two workspaces: the dev
 * identity is `admin` of one and `member` of the other, so each door is driven
 * twice by the same caller and only the role on the seat differs. A member is
 * refused by the door, with the requirement named, before the handler runs; an
 * admin's call runs.
 *
 * `nb__manage_workspaces` states a table by action, and its `list` needs an
 * org admin. The dev identity is one, so a second person who is not (a request
 * carrying `MEMBER_HEADER`) drives the doors that know a caller's org role.
 *
 * Doors covered: the run's router (`IdentityToolRouter`), the unattended
 * dispatch, `/mcp/<wsId>` `tools/call`, REST `tools/call` in a workspace, and
 * REST `tools/call` with no workspace. Plus the listing every door reads.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { handleIdentityToolCall } from "../../src/api/handlers.ts";
import type { ToolCallResponse } from "../../src/api/schemas/responses.ts";
import { type ServerHandle, startServer } from "../../src/api/server.ts";
import {
  FIRST_PARTY_GRANT,
  type UserIdentity,
  type VerifiedIdentity,
} from "../../src/identity/provider.ts";
import { DEV_IDENTITY, DevIdentityProvider } from "../../src/identity/providers/dev.ts";
import { dispatchUnattended } from "../../src/orchestrator/unattended-dispatch.ts";
import { IdentityToolRouter } from "../../src/runtime/identity-tool-router.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { settleAttempt } from "../../src/runtime/task-delivery.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { asDevUser } from "../helpers/dev-provider.ts";
import { createEchoModel } from "../helpers/echo-model.ts";
import { readJson } from "../helpers/http.ts";
import { makeIdentity } from "../helpers/identity.ts";
import { newMcpClient } from "../helpers/mcp-client.ts";
import { seedWorkspace } from "../helpers/test-workspace.ts";

const ADMIN_WS = "ws_003eba8844413cd9";
const MEMBER_WS = "ws_00562f536b60bccc";
const LIST_WEBHOOKS = "hooks__list_webhooks";
const MANAGE_WORKSPACES = "nb__manage_workspaces";

/** The header that makes a request the member's. */
const MEMBER_HEADER = "x-door-identity";
/** A member of `MEMBER_WS` who is not an org admin. */
const MEMBER = makeIdentity({ id: "usr_door_member", orgRole: "member" });

/** The dev provider, except a request carrying {@link MEMBER_HEADER} is {@link MEMBER}. */
class TwoIdentityProvider extends DevIdentityProvider {
  override async verifyRequest(req: Request): Promise<VerifiedIdentity | null> {
    if (req.headers.get(MEMBER_HEADER)) return { ...MEMBER, grant: FIRST_PARTY_GRANT };
    return super.verifyRequest(req);
  }
}

/** What a door answers when the caller's role does not hold the tool's requirement. */
const REFUSED_AT_THE_DOOR = {
  error: "permission_denied",
  tool: LIST_WEBHOOKS,
  requires: ["workspace:manage"],
};

/** What a door answers a caller it knows is not an org admin, for an action that needs one. */
const NEEDS_ORG_ADMIN = {
  error: "permission_denied",
  tool: MANAGE_WORKSPACES,
  requires: ["org-admin"],
};

/**
 * What `list` answers an org admin. The handler's own refusal is not an error
 * result, so the list is what shows the door admitted the call and it ran.
 */
const LISTS_BOTH_WORKSPACES = {
  workspaces: expect.arrayContaining([
    expect.objectContaining({ id: ADMIN_WS }),
    expect.objectContaining({ id: MEMBER_WS }),
  ]),
};

const testDir = join(tmpdir(), `nb-kernel-tool-doors-${Date.now()}`);
let runtime: Runtime;
let handle: ServerHandle;
let baseUrl: string;

beforeAll(async () => {
  runtime = await Runtime.start({
    identityProvider: ({ workDir, userStore }) => new TwoIdentityProvider(workDir, userStore),
    ...onScriptedAgent(createEchoModel()),
    logging: { disabled: true },
    workDir: testDir,
  });
  const wsStore = runtime.getWorkspaceStore();
  await seedWorkspace(wsStore, ADMIN_WS, { name: "Helix" });
  await wsStore.addMember(ADMIN_WS, DEV_IDENTITY.id, "admin");
  await seedWorkspace(wsStore, MEMBER_WS, { name: "Orbit" });
  await wsStore.addMember(MEMBER_WS, DEV_IDENTITY.id, "member");
  await wsStore.addMember(MEMBER_WS, MEMBER.id, "member");
  for (const wsId of [ADMIN_WS, MEMBER_WS]) await runtime.ensureWorkspaceRegistry(wsId);

  handle = startServer({ runtime, port: 0 });
  baseUrl = `http://localhost:${handle.port}`;
});

afterAll(async () => {
  handle.stop(true);
  await runtime.shutdown();
  rmSync(testDir, { recursive: true, force: true });
});

/** The headers of a request made as the dev identity, or as {@link MEMBER}. */
function headersAs(who: "dev" | "member"): Record<string, string> {
  return who === "member" ? { [MEMBER_HEADER]: "1" } : {};
}

async function mcpClient(wsId: string, who: "dev" | "member" = "dev"): Promise<Client> {
  const client = newMcpClient({ name: "kernel-tool-doors-test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp/${wsId}`), {
      requestInit: { headers: headersAs(who) },
    }),
  );
  return client;
}

async function restCall(
  wsId: string,
  call: { server: string; tool: string; arguments: Record<string, unknown> } = {
    server: "hooks",
    tool: "list_webhooks",
    arguments: {},
  },
  who: "dev" | "member" = "dev",
) {
  const res = await fetch(`${baseUrl}/v1/workspaces/${wsId}/tools/call`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAs(who) },
    body: JSON.stringify(call),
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

  it("runs an admin's call", async () => {
    // A run carries its owner as the request's identity, which the handler reads.
    const result = await asDevUser(
      () => router(ADMIN_WS).execute({ id: "c2", name: LIST_WEBHOOKS, input: {} }),
      ADMIN_WS,
    );
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual({ webhooks: [], count: 0 });
  });
});

describe("the unattended dispatch", () => {
  function dispatch(workspaceId: string) {
    return dispatchUnattended(runtime, {
      principalId: DEV_IDENTITY.id,
      workspaceId,
      tool: LIST_WEBHOOKS,
      input: {},
      reason: "route:test",
    });
  }

  it("denies a call made for a member, and a delivery of it is not tried again", async () => {
    const outcome = await dispatch(MEMBER_WS);
    expect(outcome.outcome).toBe("denied");
    expect(outcome.classification).toBe("tool_permission_denied");
    expect(outcome.error).toContain("`workspace:manage`");
    expect(settleAttempt(outcome, 1)).toEqual({
      status: "denied",
      error: "tool_permission_denied",
    });
  });

  it("runs a call made for an admin", async () => {
    const outcome = await dispatch(ADMIN_WS);
    expect(outcome.outcome).toBe("ok");
    expect(outcome.result?.structuredContent).toEqual({ webhooks: [], count: 0 });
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

  // The tool is listed for the member (a listing is built by user id, which
  // carries no org role), so the call passes the app's listing check and the
  // door's own decision is what refuses it, by the action it names.
  it("refuses a listed tool's action that needs an org admin, and runs an org admin's", async () => {
    const list = {
      name: MANAGE_WORKSPACES,
      arguments: { action: "list" },
      _meta: { "ai.nimblebrain/source": "nb" },
    };
    const member = await mcpClient(MEMBER_WS, "member");
    const orgAdmin = await mcpClient(MEMBER_WS);
    try {
      const listed = await runtime.listToolsForWorkspace(MEMBER_WS, MEMBER.id);
      expect(listed.map((t) => t.name)).toContain(MANAGE_WORKSPACES);

      const refused = await member.callTool(list);
      expect(refused.isError).toBe(true);
      expect(refused.structuredContent).toEqual(NEEDS_ORG_ADMIN);

      const allowed = await orgAdmin.callTool(list);
      expect(allowed.isError).toBeFalsy();
      expect(allowed.structuredContent).toMatchObject(LISTS_BOTH_WORKSPACES);
    } finally {
      await member.close();
      await orgAdmin.close();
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

  it("asks a tool that takes an action the rows of the action the call names", async () => {
    const list = { server: "nb", tool: "manage_workspaces", arguments: { action: "list" } };
    const refused = await restCall(MEMBER_WS, list, "member");
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toEqual(NEEDS_ORG_ADMIN);

    const allowed = await restCall(MEMBER_WS, list);
    expect(allowed.isError).toBe(false);
    expect(allowed.structuredContent).toMatchObject(LISTS_BOTH_WORKSPACES);
  });

  // `nb__status` states a table by case (`jobs` needs an org admin), and its
  // handler picks the case from `scope`. An `action` argument is not its.
  it("never picks a row of a table of cases from an argument", async () => {
    const overview = {
      server: "nb",
      tool: "status",
      arguments: { scope: "overview", action: "jobs" },
    };
    const allowed = await restCall(MEMBER_WS, overview, "member");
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
    const body = await readJson<ToolCallResponse>(await call(MEMBER));
    expect(body.isError).toBe(true);
    expect(body.structuredContent).toEqual({
      error: "permission_denied",
      tool: "nb__set_telemetry",
      requires: ["org-admin"],
    });
  });

  // The handler answers the install's telemetry state whether or not this
  // install has somewhere to send it, so that answer is the handler having run.
  it("lets an org admin's call through to the handler", async () => {
    const body = await readJson<ToolCallResponse>(await call(DEV_IDENTITY));
    expect(body.structuredContent).toMatchObject({ telemetry: { consent: "off" } });
  });

  // This door hands the call's own arguments to the decision, so a tool that
  // answers per action is asked the rows of the action the call names.
  it("asks an action tool the rows of the action the call names", async () => {
    const request = new Request("http://localhost/v1/tools/call", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        server: "nb",
        tool: "manage_workspaces",
        arguments: { action: "list" },
      }),
    });
    const res = await handleIdentityToolCall(request, runtime, runtime.getFeatures(), {
      identity: MEMBER,
    });
    const body = await readJson<ToolCallResponse>(res);
    expect(body.isError).toBe(true);
    expect(body.structuredContent).toEqual({
      error: "permission_denied",
      tool: "nb__manage_workspaces",
      requires: ["org-admin"],
    });
  });
});

describe("a run's tool list", () => {
  // The run-start door builds this list for the person the run is for, with
  // their org role, so a tool only an org admin may call is left out for anyone
  // the door knows is not one. Read through the private method: every tool this
  // decides is shown to an app only, so no model's served list shows it.
  function runTools(identity: UserIdentity): Promise<Array<{ name: string }>> {
    // biome-ignore lint/complexity/useLiteralKeys: a private method, reached by its key for the test
    return runtime["listRunTools"](ADMIN_WS, identity, true);
  }

  it("leaves an org-admin tool out for a caller who is not one, and keeps it for one who is", async () => {
    const seated = { ...MEMBER, id: DEV_IDENTITY.id };
    const forMember = (await runTools(seated)).map((t) => t.name);
    const forOrgAdmin = (await runTools(DEV_IDENTITY)).map((t) => t.name);
    for (const tool of ["nb__set_telemetry", "nb__manage_users", "nb__set_model_config"]) {
      expect(forMember, tool).not.toContain(tool);
      expect(forOrgAdmin, tool).toContain(tool);
    }
    // A tool with rows decided in a workspace stays for both: its handler asks.
    expect(forMember).toContain("nb__manage_workspaces");
  });
});
