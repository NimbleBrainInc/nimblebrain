/**
 * Starting or continuing a chat asks for a seat with a role the kernel knows
 * (ADR-0092).
 *
 * No permission is named, since every role the kernel knows would hold it. A
 * chat spends, so a seat whose role holds nothing starts none. One `Runtime`,
 * one person, seated as a member of one workspace and, in another, with a role
 * outside the ones the kernel defines, as a hand-edited or newer record could
 * hold.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApiErrorBody, ChatStartResponse } from "../../src/api/schemas/responses.ts";
import { type ServerHandle, startServer } from "../../src/api/server.ts";
import { DEV_IDENTITY } from "../../src/identity/providers/dev.ts";
import { ChatRoleRequiredError } from "../../src/runtime/errors.ts";
import { runWithRequestContext } from "../../src/runtime/request-context.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { createEchoModel } from "../helpers/echo-model.ts";
import { readJson } from "../helpers/http.ts";
import { answer } from "../helpers/tasks-plugin.ts";
import { seedWorkspace } from "../helpers/test-workspace.ts";

const MEMBER_WS = "ws_00562f536b60bccc";
const UNKNOWN_ROLE_WS = "ws_003eba8844413cd9";

const testDir = join(tmpdir(), `nb-chat-known-role-${Date.now()}`);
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
  await seedWorkspace(wsStore, MEMBER_WS, { name: "Orbit" });
  await wsStore.addMember(MEMBER_WS, DEV_IDENTITY.id, "member");
  await seedWorkspace(wsStore, UNKNOWN_ROLE_WS, { name: "Helix" });
  // biome-ignore lint/plugin/never-cast: a stored role outside the type, as a hand-edited or newer file could hold
  await wsStore.addMember(UNKNOWN_ROLE_WS, DEV_IDENTITY.id, "auditor" as never);
  for (const wsId of [MEMBER_WS, UNKNOWN_ROLE_WS]) await runtime.ensureWorkspaceRegistry(wsId);

  handle = startServer({ runtime, port: 0 });
  baseUrl = `http://localhost:${handle.port}`;
});

afterAll(async () => {
  handle.stop(true);
  await runtime.shutdown();
  rmSync(testDir, { recursive: true, force: true });
});

function start(wsId: string, body: Record<string, unknown>): Promise<Response> {
  return fetch(`${baseUrl}/v1/workspaces/${wsId}/chat/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function conversationCount(wsId: string): Promise<number> {
  const listed = await runtime.listConversations(wsId, undefined, { userId: DEV_IDENTITY.id });
  return listed.conversations.length;
}

/** How many files the person holds in `wsId`, asked of the bound files plugin. */
async function fileCount(wsId: string): Promise<number> {
  const source = runtime.getIdentitySource("files");
  if (!source) throw new Error("no files source");
  const listed = await runWithRequestContext({ identity: DEV_IDENTITY, workspaceId: wsId }, () =>
    source.execute("list", {}),
  );
  return answer<{ total: number }>(listed).total;
}

function startWithAttachment(wsId: string): Promise<Response> {
  const form = new FormData();
  form.append("message", "look at this");
  form.append("files", new File(["alpha beta"], "notes.txt", { type: "text/plain" }));
  return fetch(`${baseUrl}/v1/workspaces/${wsId}/chat/start`, { method: "POST", body: form });
}

describe("starting a chat", () => {
  it("is open to a member", async () => {
    const res = await start(MEMBER_WS, { message: "hello" });
    expect(res.status).toBe(200);
    expect((await readJson<ChatStartResponse>(res)).conversationId).toMatch(/^conv_/);
  });

  it("is refused to a seat whose role the kernel does not know, and nothing is created", async () => {
    const before = await conversationCount(UNKNOWN_ROLE_WS);
    const res = await start(UNKNOWN_ROLE_WS, { message: "hello" });
    expect(res.status).toBe(403);
    expect(await readJson<ApiErrorBody>(res)).toEqual({
      error: "permission_denied",
      message: "Chatting in this workspace needs a seat with a role the workspace recognises.",
      details: { workspaceId: UNKNOWN_ROLE_WS },
    });
    expect(await conversationCount(UNKNOWN_ROLE_WS)).toBe(before);
  });

  it("with an attachment is refused the same way, and no file is stored", async () => {
    // The same request stores its file for a member, so an unchanged count
    // below is the refusal's doing.
    const memberFiles = await fileCount(MEMBER_WS);
    expect((await startWithAttachment(MEMBER_WS)).status).toBe(200);
    expect(await fileCount(MEMBER_WS)).toBe(memberFiles + 1);

    const files = await fileCount(UNKNOWN_ROLE_WS);
    const conversations = await conversationCount(UNKNOWN_ROLE_WS);
    const res = await startWithAttachment(UNKNOWN_ROLE_WS);
    expect(res.status).toBe(403);
    expect((await readJson<ApiErrorBody>(res)).error).toBe("permission_denied");
    expect(await fileCount(UNKNOWN_ROLE_WS)).toBe(files);
    expect(await conversationCount(UNKNOWN_ROLE_WS)).toBe(conversations);
  });

  it("is refused at the runtime's door too, for a caller that is not the route", async () => {
    const before = await conversationCount(UNKNOWN_ROLE_WS);
    await expect(
      runtime.startTurn({
        message: "hello",
        workspaceId: UNKNOWN_ROLE_WS,
        identity: DEV_IDENTITY,
      }),
    ).rejects.toBeInstanceOf(ChatRoleRequiredError);
    expect(await conversationCount(UNKNOWN_ROLE_WS)).toBe(before);
  });
});

describe("continuing a chat", () => {
  it("is refused once the seat's role is one the kernel does not know", async () => {
    const wsStore = runtime.getWorkspaceStore();
    const started = await start(MEMBER_WS, { message: "first" });
    expect(started.status).toBe(200);
    const { conversationId } = await readJson<ChatStartResponse>(started);
    expect(conversationId).toMatch(/^conv_/);
    // Let the first turn finish so the conversation is free to continue.
    const scope = { workspaceId: MEMBER_WS, ownerId: DEV_IDENTITY.id };
    for (let i = 0; i < 250 && runtime.isTurnActive(scope, conversationId); i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(runtime.isTurnActive(scope, conversationId)).toBe(false);

    // biome-ignore lint/plugin/never-cast: a stored role outside the type, as a hand-edited or newer file could hold
    await wsStore.updateMemberRole(MEMBER_WS, DEV_IDENTITY.id, "auditor" as never);
    try {
      const res = await start(MEMBER_WS, { message: "second", conversationId });
      expect(res.status).toBe(403);
      expect((await readJson<ApiErrorBody>(res)).error).toBe("permission_denied");
    } finally {
      await wsStore.updateMemberRole(MEMBER_WS, DEV_IDENTITY.id, "member");
    }
  });
});
