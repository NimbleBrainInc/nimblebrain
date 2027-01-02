/**
 * A personal plugin's unbound skills act only where its owner turned the plugin
 * on (ADR-0069), whether the plugin has a connection or brings only skills. A
 * runtime booted with a path catalog; installs, grants and removals go through
 * `manage_connectors`, and the skills are read from the pool every run composes.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NoopEventSink } from "../../src/adapters/noop-events.ts";
import { IdentityConnectorStore } from "../../src/identity/connector-store.ts";
import type { UserIdentity } from "../../src/identity/provider.ts";
import type { Plugin, PluginsListOutput } from "../../src/platform/schemas/plugins.ts";
import { createSkillsSource } from "../../src/platform/skills/source.ts";
import type { ToolResult } from "../../src/run/types.ts";
import { type RequestContext, runWithRequestContext } from "../../src/runtime/request-context.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { createManageConnectorsTool } from "../../src/tools/connector-tools.ts";
import { createManageWorkspacesTool } from "../../src/tools/workspace-mgmt-tools.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { listingBytes } from "../helpers/ai-catalog.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import {
  artifactEntry,
  type FixtureServer,
  pluginZip,
  skillMd,
} from "../helpers/plugin-artifacts.ts";
import { resultText } from "../helpers/tool-result.ts";

const person = (id: string): UserIdentity => ({
  id,
  email: `${id}@example.test`,
  displayName: id,
  orgRole: "member",
  preferences: {},
});
const OWNER = person("usr_plugin_owner");
const OTHER = person("usr_plugin_other");

const NOTION: FixtureServer = {
  name: "com.notion/mcp",
  url: "https://mcp.notion.test/mcp",
  meta: { auth: "dcr" },
};
const LINEAR: FixtureServer = {
  name: "app.linear/mcp",
  url: "https://mcp.linear.test/mcp",
  meta: { auth: "dcr" },
};
const NOTION_SERVER = "com-notion-mcp";
const LINEAR_SERVER = "app-linear-mcp";

const NOTES = "notes@test";
const SUITE = "suite@test";
const NOTES_SKILL = `plugin:${NOTES}:notes`;
const SUITE_SKILL = `plugin:${SUITE}:writing`;

let workDir: string;
let server: ReturnType<typeof Bun.serve>;
let objects: Map<string, Uint8Array>;
let rt: Runtime;
let here: string;
let elsewhere: string;

beforeEach(async () => {
  workDir = mkdtempSync(join(tmpdir(), "nb-personal-plugin-grants-"));
  objects = new Map();
  // The address the tests call, so no other process can answer on this port.
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      const body = objects.get(new URL(req.url).pathname);
      return body ? new Response(body) : new Response("", { status: 404 });
    },
  });
  list({ notes: skillsOnly(), suite: suite() });
  rt = await Runtime.start({
    identityProvider: devProvider,
    ...onScriptedAgent(),
    logging: { disabled: true },
    workDir,
    catalogs: [{ source: join(workDir, "ai-catalog.json"), policy: "available", name: "test" }],
  });
  const members = [
    { userId: OWNER.id, role: "admin" as const },
    { userId: OTHER.id, role: "admin" as const },
  ];
  here = (await rt.getWorkspaceStore().create("Here", { members })).id;
  elsewhere = (await rt.getWorkspaceStore().create("Elsewhere", { members })).id;
});

afterEach(async () => {
  await rt.shutdown();
  await server.stop(true);
  rmSync(workDir, { recursive: true, force: true });
});

/** Serve each plugin and list it in the catalog, replacing what was listed. */
function list(plugins: Record<string, Uint8Array>): void {
  const entries = Object.entries(plugins).map(([name, bytes]) => {
    const { entry, path } = artifactEntry({ name, bytes, base: `http://127.0.0.1:${server.port}` });
    objects.set(path, bytes);
    return entry;
  });
  writeFileSync(join(workDir, "ai-catalog.json"), listingBytes(entries));
}

const skillsOnly = (body = "Take notes.") =>
  pluginZip({ name: "notes", skills: { notes: skillMd("notes", { body }) } });

const suite = (servers: Record<string, FixtureServer> = { notion: NOTION, linear: LINEAR }) =>
  pluginZip({
    name: "suite",
    ...(Object.keys(servers).length > 0 ? { servers } : {}),
    skills: { writing: skillMd("writing", { body: "Write well." }) },
  });

function call(input: Record<string, unknown>, as = OWNER): Promise<ToolResult> {
  return createManageConnectorsTool({
    runtime: rt,
    getIdentity: () => as,
    getWorkspaceId: () => here,
  }).handler(input);
}

async function ok(input: Record<string, unknown>, as = OWNER): Promise<ToolResult> {
  const result = await call(input, as);
  if (result.isError) throw new Error(JSON.stringify(result));
  return result;
}

const install = (address: string, wsId?: string) =>
  ok({ action: "install", entry: { address }, scope: "identity", ...(wsId ? { wsId } : {}) });
async function update(address: string): Promise<void> {
  await rt.getCatalogListings().refresh();
  const result = await ok({ action: "update_plugin", address, scope: "identity" });
  expect(result.structuredContent).toMatchObject({ updated: true });
}
const turnOn = (which: { address: string } | { serverName: string }, wsId: string) =>
  ok({ action: "grant_connector", ...which, wsId });
const turnOff = (which: { address: string } | { serverName: string }, wsId: string) =>
  ok({ action: "revoke_connector", ...which, wsId });

/** The plugin skills of `userId` that a run in `wsId` has, by every route it has them. */
async function reaching(wsId: string, userId = OWNER.id): Promise<string[]> {
  const pool = rt
    .loadConversationSkills(wsId, userId)
    .map((s) => s.manifest.name)
    .filter((n) => n.startsWith("plugin:"));
  const activatable = (await rt.listActivatableSkills(wsId, userId))
    .map((s) => s.name)
    .filter((n) => n.startsWith("plugin:"));
  // The fixtures' skills are on-demand, so the catalog and the by-name door
  // have exactly what the pool has.
  expect(activatable.sort()).toEqual(pool.sort());
  return pool;
}

async function listed(address: string, wsId = here): Promise<Plugin | undefined> {
  const tool = createManageConnectorsTool({
    runtime: rt,
    getIdentity: () => OWNER,
    getWorkspaceId: () => wsId,
  });
  const { plugins } = (await tool.handler({ action: "list_plugins" }))
    .structuredContent as PluginsListOutput;
  return plugins.find((p) => p.address === address);
}

/** Another admin removes the owner from `wsId`, as the members page does. */
async function removeOwner(wsId: string): Promise<void> {
  const members = createManageWorkspacesTool({
    workspaceStore: rt.getWorkspaceStore(),
    userStore: rt.getUserStore(),
    runtime: rt,
    getIdentity: () => OTHER,
  });
  const removed = await members.handler({
    action: "remove_member",
    workspaceId: wsId,
    userId: OWNER.id,
  });
  expect(removed.isError).toBe(false);
}

/** Run `then` once, as soon as the next plugin record is written. */
function afterRecordWrite(then: () => Promise<unknown>): void {
  const records = rt.getPluginRecords();
  const put = records.put.bind(records);
  records.put = async (owner, record) => {
    records.put = put;
    await put(owner, record);
    await then();
  };
}

describe("a personal plugin's unbound skills", () => {
  test("load only where the plugin is on, for one that brings only skills and one with connections", async () => {
    await install(NOTES);
    await install(SUITE);
    expect(await reaching(here)).toEqual([]);
    expect(await reaching(elsewhere)).toEqual([]);

    await turnOn({ address: NOTES }, here);
    expect(await reaching(here)).toEqual([NOTES_SKILL]);

    // On with every connection granted, by the rule the listing uses.
    await turnOn({ serverName: NOTION_SERVER }, here);
    expect((await listed(SUITE))?.granted).toBe(false);
    expect(await reaching(here)).toEqual([NOTES_SKILL]);
    await turnOn({ serverName: LINEAR_SERVER }, here);
    expect((await listed(SUITE))?.granted).toBe(true);
    expect(await reaching(here)).toEqual([NOTES_SKILL, SUITE_SKILL]);

    expect(await reaching(elsewhere)).toEqual([]);
    expect(await reaching(here, OTHER.id)).toEqual([]);

    await turnOff({ address: NOTES }, here);
    await turnOff({ serverName: LINEAR_SERVER }, here);
    expect(await reaching(here)).toEqual([]);
  }, 30_000);

  test("a skills-only plugin installed from inside a workspace is on there and nowhere else", async () => {
    const installed = await install(NOTES, here);
    expect(installed.structuredContent).toMatchObject({ grantedWsId: here });
    expect(await reaching(here)).toEqual([NOTES_SKILL]);
    expect(await reaching(elsewhere)).toEqual([]);
  }, 30_000);

  test("the listing says a skill loads only where it does", async () => {
    await install(NOTES);
    const off = await listed(NOTES);
    expect(off?.granted).toBe(false);
    expect(off?.skills[0]).toMatchObject({ name: "notes", kind: "unbound", loadsAs: NOTES_SKILL });
    expect(off?.skills[0]?.loading).toBeUndefined();
    await turnOn({ address: NOTES }, here);
    const on = await listed(NOTES);
    expect(on?.granted).toBe(true);
    expect(on?.skills[0]?.loading).toBeDefined();
    expect((await listed(NOTES, elsewhere))?.granted).toBe(false);
  }, 30_000);

  test("removing the plugin ends its grants, so installing it again starts off", async () => {
    await install(NOTES, here);
    await ok({ action: "uninstall", address: NOTES, scope: "identity" });
    await install(NOTES);
    expect(await reaching(here)).toEqual([]);
  }, 30_000);

  test("leaving a workspace ends every grant there, so coming back starts off", async () => {
    await install(NOTES, here);
    await install(SUITE, here);
    await turnOn({ address: NOTES }, elsewhere);
    await removeOwner(here);
    await rt.getWorkspaceStore().addMember(here, OWNER.id, "member");
    expect(await reaching(here)).toEqual([]);
    expect(await rt.getPermissionStore().connectorsGrantedTo(OWNER.id, here)).toEqual([]);
    expect(await reaching(elsewhere)).toEqual([NOTES_SKILL]);
  }, 30_000);

  test("an update keeps a plugin on where it was on when its last connection goes, and never turns on a new one", async () => {
    await install(SUITE, here);
    list({ suite: suite({}) });
    await update(SUITE);
    expect(await reaching(here)).toEqual([SUITE_SKILL]);
    expect(await reaching(elsewhere)).toEqual([]);

    list({ suite: suite({ notion: NOTION }) });
    await update(SUITE);
    expect(await rt.getPermissionStore().connectorsGrantedTo(OWNER.id, here)).toEqual([]);
    expect(await reaching(here)).toEqual([]);
  }, 30_000);

  test("turned off while an update runs, it stays off", async () => {
    await install(NOTES, here);
    list({ notes: skillsOnly("Take better notes."), suite: suite() });
    afterRecordWrite(() => turnOff({ address: NOTES }, here));
    await update(NOTES);
    expect(await reaching(here)).toEqual([]);
  }, 30_000);

  test("a connection turned off while an update drops it leaves the plugin off", async () => {
    await install(SUITE, here);
    await turnOn({ serverName: NOTION_SERVER }, elsewhere);
    await turnOn({ serverName: LINEAR_SERVER }, elsewhere);
    list({ suite: suite({}) });
    // Once the update has granted the plugin by its address here, its owner
    // turns one of its connections off, before the update removes them.
    const { setPluginGrant } = IdentityConnectorStore.prototype;
    const spy = spyOn(IdentityConnectorStore.prototype, "setPluginGrant");
    spy.mockImplementationOnce(async function (this: IdentityConnectorStore, ...args) {
      const outcome = await setPluginGrant.apply(this, args);
      await turnOff({ serverName: NOTION_SERVER }, here);
      return outcome;
    });
    await update(SUITE);
    expect(await reaching(here)).toEqual([]);
    expect(await reaching(elsewhere)).toEqual([SUITE_SKILL]);
    spy.mockRestore();
  }, 30_000);

  test("turned on while it is being removed, it is off when installed again", async () => {
    await install(NOTES);
    // The grant passed every check, and the plugin is gone when it is written.
    const { setPluginGrant } = IdentityConnectorStore.prototype;
    const spy = spyOn(IdentityConnectorStore.prototype, "setPluginGrant");
    spy.mockImplementationOnce(async function (this: IdentityConnectorStore, ...args) {
      await ok({ action: "uninstall", address: NOTES, scope: "identity" });
      return setPluginGrant.apply(this, args);
    });
    const late = await call({ action: "grant_connector", address: NOTES, wsId: here });
    expect(late.isError).toBe(true);
    spy.mockRestore();
    await install(NOTES);
    expect(await reaching(here)).toEqual([]);

    // Whichever of the two is first, with nothing holding either back.
    await Promise.all([
      call({ action: "grant_connector", address: NOTES, wsId: here }),
      ok({ action: "uninstall", address: NOTES, scope: "identity" }),
    ]);
    await install(NOTES);
    expect(await reaching(here)).toEqual([]);
  }, 30_000);

  test("installed into a workspace its owner leaves meanwhile, it is on nowhere when they return", async () => {
    for (const address of [NOTES, SUITE]) {
      afterRecordWrite(() => removeOwner(here));
      const installed = await install(address, here);
      expect(installed.structuredContent?.grantedWsId).toBeUndefined();
      await rt.getWorkspaceStore().addMember(here, OWNER.id, "member");
    }
    expect(await reaching(here)).toEqual([]);
    expect(await rt.getPermissionStore().connectorsGrantedTo(OWNER.id, here)).toEqual([]);
  }, 30_000);

  test("an agent that kept a skill's id reads it only where the plugin is on; the shell reads it anywhere", async () => {
    await install(NOTES, here);
    const id = (await listed(NOTES))?.skills[0]?.id;
    if (!id) throw new Error("the listing gave no id");
    const source = createSkillsSource(rt, new NoopEventSink());
    await source.start();
    try {
      await source.tools();
      const client = source.getClient()!;
      const call = (name: "read" | "copy", as: Partial<RequestContext>) =>
        runWithRequestContext({ identity: OWNER, workspaceId: here, ...as }, () =>
          client.callTool({ name, arguments: { id } }),
        );
      const chat: Partial<RequestContext> = { conversationId: "conv_0123456789abcdef" };
      const task: Partial<RequestContext> = { runId: "run_test", unattended: true };
      for (const run of [chat, task]) {
        expect(JSON.stringify(await call("read", run))).toContain("Take notes.");
        const other = await call("read", { ...run, workspaceId: elsewhere });
        expect(other.isError).toBe(true);
      }

      await turnOff({ address: NOTES }, here);
      for (const run of [chat, task]) {
        const refused = await call("read", run);
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused)).toContain("is off in this workspace");
        expect(JSON.stringify(refused)).not.toContain("Take notes.");
      }
      expect((await call("copy", chat)).isError).toBe(true);
      expect(JSON.stringify(await call("read", { shellCall: true }))).toContain("Take notes.");
    } finally {
      await source.stop();
    }
  }, 30_000);

  test("grants that cannot be read give no plugin skills, and the run goes on", async () => {
    await install(NOTES, here);
    expect(await reaching(here)).toEqual([NOTES_SKILL]);
    writeFileSync(join(workDir, "users", OWNER.id, "permissions.json"), "{ not json");
    const names = rt.loadConversationSkills(here, OWNER.id).map((s) => s.manifest.name);
    expect(names.filter((n) => n.startsWith("plugin:"))).toEqual([]);
  }, 30_000);

  test("turning one off names what was turned off", async () => {
    await install(NOTES, here);
    await install(SUITE, here);
    expect(resultText(await turnOff({ address: NOTES }, here))).toBe(
      `Revoked "${NOTES}" from workspace.`,
    );
    expect(resultText(await turnOff({ serverName: NOTION_SERVER }, here))).toBe(
      `Revoked "${NOTION_SERVER}" from workspace.`,
    );
  }, 30_000);

  test("only the owner turns it on, by address only when it has no connection, and only where they are a member", async () => {
    await install(NOTES);
    await install(SUITE);
    const grant = (input: Record<string, unknown>, as = OWNER) =>
      call({ action: "grant_connector", ...input }, as);
    expect((await grant({ address: NOTES, wsId: here }, OTHER)).isError).toBe(true);
    expect((await grant({ address: SUITE, wsId: here })).isError).toBe(true);
    const alone = await rt
      .getWorkspaceStore()
      .create("Alone", { members: [{ userId: OTHER.id, role: "admin" }] });
    expect((await grant({ address: NOTES, wsId: alone.id })).isError).toBe(true);
    expect(await reaching(here)).toEqual([]);
  }, 30_000);
});
