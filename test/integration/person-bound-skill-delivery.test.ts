/**
 * A person's own plugin's bound skill reaches that person's runs, and no one
 * else's (ADR-0069, ADR-0077).
 *
 * A plugin installed for a person materializes a skill bound to one of its
 * servers into `users/<id>/connector-skills/<server>/`. The connection it guides
 * reaches a run only as the owner's granted personal connector, under the `my_`
 * marker, so the skill goes exactly where those tools go: the owner's runs, in a
 * workspace the connection is granted to, before a `my_` tool first runs. A
 * workspace's own connection of the same server name has its own skill.
 *
 * The model is scripted to call a tool, because the hold that delivers a bound
 * skill fires from inside tool execution.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { NoopEventSink } from "../../src/adapters/noop-events.ts";
import type { UserIdentity } from "../../src/identity/provider.ts";
import type { PluginsListOutput } from "../../src/platform/schemas/plugins.ts";
import { textContent } from "../../src/run/content-helpers.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { createManageConnectorsTool } from "../../src/tools/connector-tools.ts";
import { defineInProcessApp } from "../../src/tools/in-process-app.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { listingBytes } from "../helpers/ai-catalog.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import {
  type FakeConnectorServer,
  startFakeConnectorServer,
} from "../helpers/fake-connector-server.ts";
import { createMockModel } from "../helpers/mock-model.ts";
import { artifactEntry, pluginZip, skillMd } from "../helpers/plugin-artifacts.ts";

const OWNER: UserIdentity = {
  id: "usr_bound_owner",
  email: "owner@example.test",
  displayName: "Owner",
  orgRole: "member",
  preferences: {},
};

const OTHER: UserIdentity = {
  id: "usr_bound_other",
  email: "other@example.test",
  displayName: "Other",
  orgRole: "member",
  preferences: {},
};

/** The connection the plugin's server installs as. */
const SERVER = "com-example-notes";
const PERSONAL_TOOL = `my_${SERVER}__search`;
const WORKSPACE_TOOL = `${SERVER}__search`;
/** The skill as a run names it: its connection's marked source, then its own name. */
const SKILL = `my_${SERVER}:notes`;
const MARKER = "PERSON-BOUND-SKILL-MARKER";

let workDir: string;
let artifacts: ReturnType<typeof Bun.serve>;
let connector: FakeConnectorServer;
let runtime: Runtime;
/** `manage_connectors`, called by the owner from the granted workspace. */
let manage: ReturnType<typeof createManageConnectorsTool>;
/** Where the owner granted the connection. */
let granted: string;
/** A workspace the owner sits in and did not grant it to. */
let ungranted: string;

/** The tool the scripted model calls first in the turn under test. */
let calledTool = PERSONAL_TOOL;
let prompts: LanguageModelV4CallOptions["prompt"][] = [];

function promptText(prompt: LanguageModelV4CallOptions["prompt"]): string {
  return prompt
    .map((m) =>
      typeof m.content === "string"
        ? m.content
        : m.content
            .map((c) =>
              "text" in c
                ? c.text
                : c.type === "tool-result" && "value" in c.output
                  ? String(c.output.value)
                  : "",
            )
            .join(" "),
    )
    .join("\n");
}

/** Most occurrences of the skill's body in any one prompt of the turn. */
function deliveries(): number {
  return Math.max(0, ...prompts.map((p) => promptText(p).split(MARKER).length - 1));
}

/**
 * Call `calledTool` once, call it again when it was held, then answer. A call
 * with no tools is the door's own (the conversation's title) and is answered.
 */
function scriptedModel() {
  return createMockModel((options) => {
    if (!options.tools?.length) return { content: [{ type: "text", text: "A title" }] };
    prompts.push(options.prompt);
    const last = options.prompt.findLast((m) => m.role === "tool");
    const held =
      last?.role === "tool" &&
      last.content.some(
        (p) =>
          p.type === "tool-result" &&
          "value" in p.output &&
          String(p.output.value).startsWith("Not run:"),
      );
    if (!last || held) {
      return {
        content: [
          {
            type: "tool-call",
            toolCallId: `call-${prompts.length}`,
            toolName: calledTool,
            input: "{}",
          },
        ],
        finishReason: "tool-calls",
      };
    }
    return { content: [{ type: "text", text: "ok" }] };
  });
}

interface Turn {
  /** Each tool call the turn recorded, in order. */
  calls: Array<{ name: string; ok: boolean; held: boolean }>;
  /** The bound skills the turn delivered. */
  skills: string[];
}

/** Run one turn whose model calls `tool`. */
async function turn(identity: UserIdentity, workspaceId: string, tool: string): Promise<Turn> {
  prompts = [];
  calledTool = tool;
  const chat = await runtime.chat({
    identity,
    workspaceId,
    message: "search my notes",
    allowedTools: [tool],
  });
  const store = await runtime.resolveConversationStore(
    workspaceId,
    chat.conversationId,
    identity.id,
  );
  const events = (await store?.readEvents(chat.conversationId)) ?? [];
  return {
    calls: events
      .filter((e) => e.type === "tool.done")
      .map((e) => {
        const done = e as { name?: string; ok?: boolean; held?: true };
        return { name: done.name ?? "", ok: done.ok === true, held: done.held === true };
      }),
    skills: events
      .filter((e) => e.type === "ai.nimblebrain.connector.skill.injected")
      .map((e) => (e as { skillName?: string }).skillName ?? ""),
  };
}

/** The bound skills a run of `identity` in `wsId` may deliver. */
async function candidateNames(wsId: string, identity: UserIdentity): Promise<string[]> {
  return (await runtime.loadConnectorSkillCandidates(wsId, identity.id)).map((c) => c.name);
}

/** The skills `identity` can load by name (`nb__use_skill`) in `wsId`. */
async function activatableNames(wsId: string, identity: UserIdentity): Promise<string[]> {
  return (await runtime.listActivatableSkills(wsId, identity.id)).map((s) => s.name);
}

/** The skills `list_plugins` gives the owner's plugin, called from `wsId`. */
async function listedSkills(wsId: string): Promise<unknown> {
  const tool = createManageConnectorsTool({
    runtime,
    getIdentity: () => OWNER,
    getWorkspaceId: () => wsId,
  });
  const { plugins } = (await tool.handler({ action: "list_plugins" }))
    .structuredContent as PluginsListOutput;
  return plugins.find((p) => p.id === "person:plugin:notes@test")?.skills;
}

async function toolNames(wsId: string, identity: UserIdentity): Promise<string[]> {
  return (await runtime.listToolsForWorkspace(wsId, identity.id)).map((t) => t.name);
}

beforeAll(async () => {
  workDir = mkdtempSync(join(tmpdir(), "nb-person-bound-skill-"));
  connector = startFakeConnectorServer(["search"]);

  const bytes = pluginZip({
    name: "notes",
    servers: { notes: { name: "com.example/notes", url: connector.url } },
    skills: { notes: skillMd("notes", { server: "notes", body: `Notes guidance. ${MARKER}` }) },
  });
  const objects = new Map<string, Uint8Array>();
  artifacts = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      const body = objects.get(new URL(req.url).pathname);
      return body ? new Response(body) : new Response("", { status: 404 });
    },
  });
  const { entry, path } = artifactEntry({
    name: "notes",
    bytes,
    base: `http://127.0.0.1:${artifacts.port}`,
  });
  objects.set(path, bytes);
  const listingPath = join(workDir, "ai-catalog.json");
  writeFileSync(listingPath, listingBytes([entry]));

  runtime = await Runtime.start({
    identityProvider: devProvider,
    ...onScriptedAgent(scriptedModel(), { readsAnswer: true }),
    logging: { disabled: true },
    telemetry: { enabled: false },
    workDir,
    allowInsecureRemotes: true,
    catalogs: [{ source: listingPath, policy: "available", name: "test" }],
  });

  const workspaces = runtime.getWorkspaceStore();
  const members = [
    { userId: OWNER.id, role: "admin" as const },
    { userId: OTHER.id, role: "member" as const },
  ];
  granted = (await workspaces.create("Granted", { members })).id;
  ungranted = (await workspaces.create("Ungranted", { members })).id;
  await runtime.ensureWorkspaceRegistry(granted);
  await runtime.ensureWorkspaceRegistry(ungranted);

  manage = createManageConnectorsTool({
    runtime,
    getIdentity: () => OWNER,
    getWorkspaceId: () => granted,
  });
  const installed = await manage.handler({
    action: "install",
    address: "notes@test",
    scope: "identity",
  });
  expect(installed.structuredContent).toMatchObject({ ok: true, serverName: SERVER });
  await runtime.getPermissionStore().grantConnector(OWNER.id, SERVER, granted);
}, 60_000);

afterAll(async () => {
  await runtime?.shutdown();
  connector?.close();
  await artifacts?.stop(true);
  rmSync(workDir, { recursive: true, force: true });
});

describe("a person's plugin's bound skill", () => {
  it("reaches its owner's run before the personal connector's tool first runs", async () => {
    expect(await toolNames(granted, OWNER)).toContain(PERSONAL_TOOL);
    expect(await runtime.loadConnectorSkillCandidates(granted, OWNER.id)).toMatchObject([
      { name: SKILL, toolAffinity: [`my_${SERVER}__*`] },
    ]);

    const { calls, skills } = await turn(OWNER, granted, PERSONAL_TOOL);

    // The first call reads the tool and is not run; the guidance arrives with
    // that read, ahead of the call that runs.
    expect(calls).toEqual([
      { name: PERSONAL_TOOL, ok: true, held: true },
      { name: PERSONAL_TOOL, ok: true, held: false },
    ]);
    expect(skills).toEqual([SKILL]);
    expect(promptText(prompts[0] ?? [])).not.toContain(MARKER);
    expect(promptText(prompts[1] ?? [])).toContain(MARKER);
    expect(deliveries()).toBe(1);

    // The same skill is the one the owner can load by name and mute.
    const activatable = await runtime.listActivatableSkills(granted, OWNER.id);
    expect(activatable.find((s) => s.name === SKILL)?.body).toContain(MARKER);
    expect(await runtime.suppressibleSkillNames(granted, OWNER.id)).toContain(SKILL);

    // The plugin listing says the same: the skill reaches this workspace.
    expect(await listedSkills(granted)).toEqual([
      { name: "notes", description: "How to use notes.", kind: "overlay", serverName: SERVER },
    ]);
  }, 60_000);

  it("does not reach another member's run in the same workspace", async () => {
    expect(await toolNames(granted, OTHER)).not.toContain(PERSONAL_TOOL);
    expect(await candidateNames(granted, OTHER)).toEqual([]);
    expect(await activatableNames(granted, OTHER)).not.toContain(SKILL);
    expect(await runtime.suppressibleSkillNames(granted, OTHER.id)).not.toContain(SKILL);

    const { calls, skills } = await turn(OTHER, granted, PERSONAL_TOOL);

    // The connection is not theirs, so the run has no such tool.
    expect(calls.map((c) => c.ok)).toEqual([false]);
    expect(skills).toEqual([]);
    expect(deliveries()).toBe(0);
  }, 60_000);

  it("does not reach its owner's run in a workspace the connection is not granted to", async () => {
    expect(await toolNames(ungranted, OWNER)).not.toContain(PERSONAL_TOOL);
    expect(await candidateNames(ungranted, OWNER)).toEqual([]);
    expect(await activatableNames(ungranted, OWNER)).not.toContain(SKILL);
    expect(await runtime.suppressibleSkillNames(ungranted, OWNER.id)).not.toContain(SKILL);

    const { calls, skills } = await turn(OWNER, ungranted, PERSONAL_TOOL);

    expect(calls.map((c) => c.ok)).toEqual([false]);
    expect(skills).toEqual([]);
    expect(deliveries()).toBe(0);
    expect(await listedSkills(ungranted)).toEqual([]);
  }, 60_000);

  it("stays apart from the workspace's own install of the same plugin", async () => {
    const installed = await manage.handler({ action: "install", address: "notes@test" });
    expect(installed.structuredContent).toMatchObject({ ok: true, serverName: SERVER });
    // The workspace's connection waits for a sign-in this test does not make,
    // so its tool is served by a source of the same name.
    const source = defineInProcessApp(
      {
        name: SERVER,
        version: "1.0.0",
        tools: [
          {
            name: "search",
            description: "Search the workspace's notes",
            inputSchema: { type: "object", properties: {} },
            handler: async () => ({ content: textContent("ok"), isError: false }),
          },
        ],
      },
      new NoopEventSink(),
    );
    await source.start();
    (await runtime.ensureWorkspaceRegistry(granted)).addSource(source);
    expect(await toolNames(granted, OWNER)).toContain(WORKSPACE_TOOL);

    // Two connections of one server name, so two skills: each bound to its own tools.
    expect(await runtime.loadConnectorSkillCandidates(granted, OWNER.id)).toMatchObject([
      { name: "notes", toolAffinity: [`${SERVER}__*`] },
      { name: SKILL, toolAffinity: [`my_${SERVER}__*`] },
    ]);
    expect(await candidateNames(granted, OTHER)).toEqual(["notes"]);

    // The workspace's tool delivers the workspace's skill, and not the person's.
    const shared = await turn(OWNER, granted, WORKSPACE_TOOL);
    expect(shared.calls.at(-1)).toEqual({ name: WORKSPACE_TOOL, ok: true, held: false });
    expect(shared.skills).toEqual(["notes"]);

    const own = await turn(OWNER, granted, PERSONAL_TOOL);
    expect(own.calls.at(-1)).toEqual({ name: PERSONAL_TOOL, ok: true, held: false });
    expect(own.skills).toEqual([SKILL]);
  }, 60_000);

  it("leaves a run its workspace's skills when the person's grants cannot be read", async () => {
    const unreadable = "usr_bound_unreadable";
    mkdirSync(join(workDir, "users", unreadable), { recursive: true });
    writeFileSync(join(workDir, "users", unreadable, "permissions.json"), "{ not json");
    await expect(
      runtime.getPermissionStore().connectorsGrantedTo(unreadable, granted),
    ).rejects.toThrow();

    // The read does not fail the run: it gets what a member with no personal
    // connection gets, the workspace's own.
    expect(
      (await runtime.loadConnectorSkillCandidates(granted, unreadable)).map((c) => c.name),
    ).toEqual(await candidateNames(granted, OTHER));
  });
});
