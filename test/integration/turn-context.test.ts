/**
 * A run's `<runtime-context>` head through the real door and the bound
 * conversations plugin: saved once per run, put back on its own message in
 * later turns, never shown by `get`, `search` or `export`, and named stale by
 * the cached system prompt when focus moves to another app.
 *
 * Observable signal: each model call's prompt, captured at the provider
 * boundary by `recordingModel`, and the conversation's stored events.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LanguageModelV4Message } from "@ai-sdk/provider";
import type { ServerHandle } from "../../src/api/server.ts";
import { startServer } from "../../src/api/server.ts";
import { TURN_CONTEXT } from "../../src/conversation/types.ts";
import { textContent } from "../../src/engine/content-helpers.ts";
import { DEV_IDENTITY } from "../../src/identity/providers/dev.ts";
import { RUNTIME_CONTEXT_NOTE } from "../../src/prompt/compose.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import type { AppContext } from "../../src/runtime/types.ts";
import type { ToolSource } from "../../src/tools/types.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { createEchoModel } from "../helpers/echo-model.ts";
import { seedPluginFile } from "../helpers/files-plugin.ts";
import { type RecordedCall, recordingModel } from "../helpers/recording-model.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../helpers/test-workspace.ts";

const WS = TEST_WORKSPACE_ID;
const CRM_STATE = "crm-viewing-deal-7f3a";
const INVOICE_STATE = "invoices-viewing-inv-91bc";

let workDir: string;
let runtime: Runtime;
let handle: ServerHandle;
let calls: RecordedCall[];

/** A connector with one tool, enough to be a focused app. */
function appSource(name: string): ToolSource {
  return {
    name,
    async start() {},
    async stop() {},
    async tools() {
      return [
        {
          name: `${name}__open`,
          description: `Open a ${name} record`,
          inputSchema: {},
          source: `mcp:${name}`,
        },
      ];
    },
    async execute() {
      return { content: textContent("ok"), isError: false };
    },
  };
}

function focusOn(appName: string, serverName: string, state: string): AppContext {
  return {
    appName,
    serverName,
    appState: { state: { view: state }, summary: state, updatedAt: new Date().toISOString() },
  };
}

/** The leading `<runtime-context>` part of each user message that has one. */
function headsOf(prompt: LanguageModelV4Message[]): string[] {
  return prompt.flatMap((m) =>
    m.role === "user" &&
    m.content[0]?.type === "text" &&
    m.content[0].text.startsWith("<runtime-context>")
      ? [m.content[0].text]
      : [],
  );
}

function systemOf(prompt: LanguageModelV4Message[]): string {
  return prompt.map((m) => (m.role === "system" ? m.content : "")).join("\n");
}

/** A message list as sent, without cache markers: those move every call by design. */
const wire = (messages: LanguageModelV4Message[]) =>
  JSON.stringify(messages, (key, value) => (key === "providerOptions" ? undefined : value));

async function conversationsTool(tool: string, args: Record<string, unknown>) {
  const res = await fetch(`http://localhost:${handle.port}/v1/workspaces/${WS}/tools/call`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ server: "conversations", tool, arguments: args }),
  });
  expect(res.status).toBe(200);
  return JSON.stringify(await res.json());
}

beforeAll(async () => {
  workDir = mkdtempSync(join(tmpdir(), "turn-context-"));
  const recorder = recordingModel(createEchoModel());
  calls = recorder.calls;
  runtime = await Runtime.start({
    identityProvider: devProvider,
    ...onScriptedAgent(recorder.model),
    logging: { disabled: true },
    workDir,
    telemetry: { enabled: false },
  });
  await provisionTestWorkspace(runtime);
  runtime.getRegistryForWorkspace(WS).addSource(appSource("crm"));
  runtime.getRegistryForWorkspace(WS).addSource(appSource("invoices"));
  handle = startServer({ runtime, port: 0 });
});

afterAll(async () => {
  handle.stop(true);
  await runtime.shutdown();
  rmSync(workDir, { recursive: true, force: true });
});

describe("focus moves from one app to another", () => {
  let conversationId: string;
  let turnTwo: LanguageModelV4Message[];

  beforeAll(async () => {
    const first = await runtime.chat({
      identity: DEV_IDENTITY,
      workspaceId: WS,
      message: "Summarize this deal.",
      appContext: focusOn("CRM", "crm", CRM_STATE),
    });
    conversationId = first.conversationId;
    const at = calls.length;
    await runtime.chat({
      identity: DEV_IDENTITY,
      workspaceId: WS,
      conversationId,
      message: "Now summarize this invoice.",
      appContext: focusOn("Invoices", "invoices", INVOICE_STATE),
    });
    turnTwo = calls[at]?.prompt ?? [];
  });

  it("turn 2 keeps turn 1's head for the old app, and the fresh head is last", () => {
    const heads = headsOf(turnTwo);
    expect(heads).toHaveLength(2);
    const [old, fresh] = heads;
    expect(old).toContain("Active App: CRM");
    expect(old).toContain(CRM_STATE);
    expect(old).not.toContain(INVOICE_STATE);
    expect(fresh).toContain("Active App: Invoices");
    expect(fresh).toContain(INVOICE_STATE);
    expect(fresh).not.toContain(CRM_STATE);
    // The fresh head rides the newest message, the last one sent.
    const last = turnTwo.at(-1);
    expect(last?.role === "user" && last.content[0]?.type === "text" && last.content[0].text).toBe(
      fresh,
    );
  });

  it("the cached system prompt says only the latest head is current", () => {
    const system = systemOf(turnTwo);
    expect(system).toContain(RUNTIME_CONTEXT_NOTE);
    expect(system).not.toContain(CRM_STATE);
    expect(system).not.toContain(INVOICE_STATE);
  });

  it("stores one head per run, each naming its run", async () => {
    const store = await runtime.resolveConversationStore(WS, conversationId, DEV_IDENTITY.id);
    const events = (await store?.readEvents(conversationId)) ?? [];
    const runIds = events.flatMap((e) => (e.type === "run.start" ? [e.runId] : []));
    const heads = events.flatMap((e) => (e.type === TURN_CONTEXT ? [e] : []));
    expect(heads.map((h) => h.runId)).toEqual(runIds);
    expect(heads[0]?.text).toBe(headsOf(turnTwo)[0]);
  });

  it("get, search and export never show a head", async () => {
    const got = await conversationsTool("get", { id: conversationId });
    const exported = await conversationsTool("export", { id: conversationId, format: "json" });
    const searched = await conversationsTool("search", { query: CRM_STATE });
    for (const answer of [got, exported, searched]) {
      expect(answer).not.toContain("runtime-context");
      expect(answer).not.toContain(CRM_STATE);
    }
    // The person's own words are still there.
    expect(got).toContain("Summarize this deal.");
  });
});

/** Two turns on one conversation with a file attached to the first; the calls each turn made. */
async function twoTurnsWithAttachment(file: {
  filename: string;
  mimeType: string;
  body: Uint8Array;
}) {
  const record = await seedPluginFile(runtime, WS, DEV_IDENTITY.id, file);
  const firstAt = calls.length;
  const first = await runtime.chat({
    identity: DEV_IDENTITY,
    workspaceId: WS,
    message: "What is in this file?",
    contentParts: [
      {
        type: "resource_link",
        uri: `files://${record.id}`,
        mimeType: file.mimeType,
        name: file.filename,
      },
    ],
  });
  const secondAt = calls.length;
  await runtime.chat({
    identity: DEV_IDENTITY,
    workspaceId: WS,
    conversationId: first.conversationId,
    message: "And again?",
  });
  return {
    turnOne: calls[secondAt - 1]?.prompt ?? [],
    turnTwo: calls[secondAt]?.prompt ?? [],
    firstAt,
  };
}

describe("with an attachment", () => {
  it("an image: turn 2's first call starts with turn 1's last call, byte for byte", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const { turnOne, turnTwo } = await twoTurnsWithAttachment({
      filename: "red.png",
      mimeType: "image/png",
      body: png,
    });
    const opening = turnOne.findLast((m) => m.role === "user");
    expect(opening?.role === "user" && opening.content.some((p) => p.type === "file")).toBe(true);
    expect(wire(turnTwo.slice(0, turnOne.length))).toBe(wire(turnOne));
  });
});
