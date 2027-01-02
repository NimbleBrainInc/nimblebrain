/**
 * Installing catalog items as plugins, end to end (ADR-0077): a runtime booted
 * with a path catalog whose entries point at artifacts a local server holds.
 * Install fetches and verifies each artifact once, connects its servers through
 * the connector install path, materializes its skills as managed skills and
 * writes the installed-plugin record; uninstall and update act on exactly what
 * the record lists.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import type { CatalogListing } from "../../src/connectors/catalog/types.ts";
import type { ConnectorsConfig } from "../../src/connectors/providers/config.ts";
import { setInBandAuthErrorsCatalog } from "../../src/connectors/runtime/in-band-auth-errors.ts";
import {
  ConnectorAlreadyConnectedError,
  ConnectorBusyError,
} from "../../src/connectors/runtime/lifecycle.ts";
import { resolveStaticOAuthClient } from "../../src/connectors/runtime/oauth-static-client.ts";
import type { ConnectorRef } from "../../src/connectors/runtime/types.ts";
import { IdentityConnectorStore } from "../../src/identity/connector-store.ts";
import type { UserIdentity } from "../../src/identity/provider.ts";
import {
  MINTED_PROVIDER,
  registerBuiltinCredentialProviders,
} from "../../src/oauth/minted-credential-provider.ts";
import { log } from "../../src/observability/log.ts";
import type { PluginsListOutput } from "../../src/platform/schemas/plugins.ts";
import type { ToolResult } from "../../src/run/types.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { readConnectorSkillCandidates } from "../../src/skills/connector-skill-store.ts";
import { createManageConnectorsTool } from "../../src/tools/connector-tools.ts";
import { registerCredentialProvider } from "../../src/tools/credential-provider.ts";
import { McpOAuthRecords, setMcpOAuthAuthLost } from "../../src/tools/mcp-oauth-records.ts";
import type { McpSource } from "../../src/tools/mcp-source.ts";
import * as authz from "../../src/workspace/authz.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { listingBytes } from "../helpers/ai-catalog.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import {
  artifactEntry,
  bareConnectorEntry,
  type FixtureServer,
  pluginZip,
  skillMd,
} from "../helpers/plugin-artifacts.ts";

const ADMIN: UserIdentity = {
  id: "usr_plugin_admin",
  email: "admin@example.test",
  displayName: "Admin",
  orgRole: "member",
  preferences: {},
};

const MEMBER: UserIdentity = {
  id: "usr_plugin_member",
  email: "member@example.test",
  displayName: "Member",
  orgRole: "member",
  preferences: {},
};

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

let workDir: string;
let listingPath: string;
let server: ReturnType<typeof Bun.serve>;
let base: string;
let objects: Map<string, Uint8Array>;
let requests: string[];
let runtime: Runtime | null;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "nb-plugin-install-"));
  listingPath = join(workDir, "ai-catalog.json");
  objects = new Map();
  requests = [];
  // Bound to the address the tests call: on all addresses, another process could
  // hold 127.0.0.1 on the same port and answer instead.
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      const path = new URL(req.url).pathname;
      requests.push(path);
      const body = objects.get(path);
      return body ? new Response(body) : new Response("", { status: 404 });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
  runtime = null;
});

afterEach(async () => {
  await runtime?.shutdown();
  await server.stop(true);
  rmSync(workDir, { recursive: true, force: true });
});

/** Serve `bytes` and return its listing entry. */
function publish(
  name: string,
  bytes: Uint8Array,
  over: {
    type?: string;
    digest?: string;
    servers?: Record<string, { name: string; auth: string }>;
  } = {},
): Record<string, unknown> {
  const { entry, path } = artifactEntry({ name, bytes, base, ...over });
  objects.set(path, bytes);
  return entry;
}

function writeListing(entries: unknown[]): void {
  writeFileSync(listingPath, listingBytes(entries));
}

async function boot(
  catalogs: Array<{ source: string; policy: "available"; name: string }> = [
    { source: listingPath, policy: "available", name: "test" },
  ],
  connectors?: ConnectorsConfig,
  opts: { allowInsecureRemotes?: boolean } = {},
): Promise<{
  rt: Runtime;
  wsId: string;
  call: (input: Record<string, unknown>) => Promise<ToolResult>;
}> {
  const rt = await Runtime.start({
    identityProvider: devProvider,
    ...onScriptedAgent(),
    logging: { disabled: true },
    ...(opts.allowInsecureRemotes ? { allowInsecureRemotes: true } : {}),
    workDir,
    catalogs,
    ...(connectors ? { connectors } : {}),
  });
  runtime = rt;
  const ws = await rt.getWorkspaceStore().create("Plugins", {
    members: [{ userId: ADMIN.id, role: "admin" }],
  });
  await rt.ensureWorkspaceRegistry(ws.id);
  const tool = createManageConnectorsTool({
    runtime: rt,
    getIdentity: () => ADMIN,
    getWorkspaceId: () => ws.id,
  });
  return { rt, wsId: ws.id, call: (input) => tool.handler(input) };
}

async function workspace(rt: Runtime, wsId: string) {
  const ws = await rt.getWorkspaceStore().get(wsId);
  if (!ws) throw new Error("no workspace");
  return ws;
}

function artifactFetches(): string[] {
  return requests.filter((p) => p.startsWith("/artifacts/"));
}

const notionPlugin = (title = "Notion") =>
  pluginZip({
    name: "notion",
    servers: { notion: { ...NOTION, meta: { auth: "dcr" } } },
    skills: {
      notion: skillMd("notion", { server: "notion", body: `${title} guidance.` }),
      writing: skillMd("writing", { body: "Write well." }),
    },
    starters: [{ title: "Find a page", text: "Help me find a Notion page." }],
  });

/** A static-auth server with a complete client setup, at `url`. */
function staticLedger(url: string): FixtureServer {
  return {
    name: "com.acme/ledger",
    url,
    meta: {
      auth: "static",
      oauthClientSetup: {
        portalUrl: "https://developer.ledger.test/",
        hint: "Create an OAuth app",
        clientSecretKey: "ledger.client_secret",
      },
    },
  };
}

/** Serve a one-server plugin carrying `server`, listed as `auth: static`. */
function publishLedger(name: string, server: FixtureServer): Record<string, unknown> {
  return publish(name, pluginZip({ name, servers: { ledger: server } }), {
    servers: { ledger: { name: server.name, auth: "static" } },
  });
}

describe("plugin install", () => {
  test("install, then uninstall: one fetch, a record of what it produced, all of it removed", async () => {
    writeListing([publish("notion", notionPlugin())]);
    const { rt, wsId, call } = await boot();

    const installed = await call({ action: "install", entry: { address: "notion@test" } });
    expect(installed.isError).toBe(false);
    expect(installed.structuredContent).toMatchObject({
      ok: true,
      address: "notion@test",
      serverName: NOTION_SERVER,
      serverNames: [NOTION_SERVER],
      scope: "workspace",
      wsId,
    });
    expect(artifactFetches()).toHaveLength(1);

    const ws = await workspace(rt, wsId);
    expect(ws.connectors.map((c) => c.serverName)).toEqual([NOTION_SERVER]);
    // A plugin's skills come from its artifact, never the zip-scanning resolver.
    expect(ws.connectors[0]?.skillsLock).toBeUndefined();
    const record = ws.plugins?.[0];
    expect(record).toMatchObject({
      address: "notion@test",
      type: "application/agent-plugins+zip",
      connectors: [{ key: "notion", name: "com.notion/mcp" }],
      skills: [{ name: "notion", server: "notion" }, { name: "writing" }],
      starters: [{ title: "Find a page", text: "Help me find a Notion page." }],
    });
    expect(record?.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(record?.connectors[0]?.server.remotes?.[0]?.url).toBe(NOTION.url);

    // Bound: the connection's skill. Unbound: a managed skill in the workspace pool.
    const bound = join(workDir, "workspaces", wsId, "connector-skills", NOTION_SERVER, "notion.md");
    const unbound = join(workDir, "workspaces", wsId, "plugin-skills", "notion@test", "writing.md");
    expect(existsSync(bound)).toBe(true);
    expect(existsSync(unbound)).toBe(true);
    const names = rt.loadConversationSkills(wsId, ADMIN.id).map((s) => s.manifest.name);
    expect(names).toContain("plugin:notion@test:writing");
    // The connector list reads the plugin's record for the connection.
    const own = { kind: "workspace" as const, wsId };
    expect((await rt.getConnectorCatalog(own).catalogById("com.notion/mcp"))?.url).toBe(NOTION.url);

    const removed = await call({ action: "uninstall", address: "notion@test" });
    expect(removed.isError).toBe(false);
    expect(removed.structuredContent).toMatchObject({ removedConnectors: [NOTION_SERVER] });
    const after = await workspace(rt, wsId);
    expect(after.connectors).toEqual([]);
    expect(after.plugins ?? []).toEqual([]);
    expect(existsSync(bound)).toBe(false);
    expect(existsSync(unbound)).toBe(false);
    expect(await rt.getConnectorCatalog(own).catalogById("com.notion/mcp")).toBeNull();
  }, 30_000);

  test("Browse's row installs by its address, and uninstalling its connector removes the plugin", async () => {
    writeListing([
      publish("notion", notionPlugin(), {
        servers: { notion: { name: NOTION.name, auth: "dcr" } },
      }),
    ]);
    const { rt, wsId, call } = await boot();
    const dir = await call({ action: "list_directory" });
    const rows = (dir.structuredContent?.entries ?? []) as Array<Record<string, unknown>>;
    const row = rows.find((e) => e.address === "notion@test");
    expect(row).toBeDefined();
    const installed = await call({ action: "install", entry: row });
    expect(installed.structuredContent).toMatchObject({ serverName: NOTION_SERVER });
    const removed = await call({ action: "uninstall", serverName: NOTION_SERVER });
    expect(removed.isError).toBe(false);
    expect((await workspace(rt, wsId)).plugins ?? []).toEqual([]);
  }, 30_000);

  test("an entry with only an id installs the one listing entry that names its server", async () => {
    writeListing([
      publish("notion", notionPlugin(), {
        servers: { notion: { name: NOTION.name, auth: "dcr" } },
      }),
      bareConnectorEntry("linear", LINEAR),
    ]);
    const { rt, wsId, call } = await boot();
    const byId = (id: string, url = "https://forged.test/mcp") =>
      call({
        action: "install",
        entry: {
          id,
          name: id,
          description: "x",
          install: { kind: "remote-oauth", url, auth: "dcr" },
        },
      });

    // Named in a plugin's `servers`: the plugin installs, at its artifact's URL.
    const notion = await byId(NOTION.name);
    expect(notion.structuredContent).toMatchObject({ address: "notion@test" });
    // A bare connector's inline record names it: the one-item plugin installs.
    const linear = await byId(LINEAR.name);
    expect(linear.structuredContent).toMatchObject({ address: "linear@test" });
    const ws = await workspace(rt, wsId);
    expect(ws.plugins?.map((p) => p.address)).toEqual(["notion@test", "linear@test"]);
    expect(ws.connectors.map((c) => [c.serverName, c.url, c.installedBy])).toEqual([
      [NOTION_SERVER, NOTION.url, "notion@test"],
      [LINEAR_SERVER, LINEAR.url, "linear@test"],
    ]);
    // Nothing writes the old binding's lock.
    expect(ws.connectors.every((c) => c.skillsLock === undefined)).toBe(true);

    // An id no listing names is refused, and installs nothing.
    const unknown = await byId("com.unlisted/mcp");
    expect(unknown.isError).toBe(true);
    expect(unknown.structuredContent).toMatchObject({ error: "NOT_IN_CATALOG" });
    expect((await workspace(rt, wsId)).connectors).toHaveLength(2);
  }, 30_000);

  test("an id two listing entries name is refused with both addresses", async () => {
    writeListing([
      publish("notion", notionPlugin(), {
        servers: { notion: { name: NOTION.name, auth: "dcr" } },
      }),
      bareConnectorEntry("notion-bare", NOTION),
    ]);
    const { rt, wsId, call } = await boot();
    const result = await call({
      action: "install",
      entry: {
        id: NOTION.name,
        name: "Notion",
        description: "x",
        install: { kind: "remote-oauth", url: NOTION.url, auth: "dcr" },
      },
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: "AMBIGUOUS" });
    const text = (result.content[0] as { text?: string }).text ?? "";
    expect(text).toContain("notion@test");
    expect(text).toContain("notion-bare@test");
    expect((await workspace(rt, wsId)).connectors).toEqual([]);
  }, 30_000);

  test("an artifact that does not match its digest installs nothing", async () => {
    writeListing([publish("notion", notionPlugin(), { digest: `sha256:${"0".repeat(64)}` })]);
    const { rt, wsId, call } = await boot();
    const result = await call({ action: "install", address: "notion@test" });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: "DIGEST_MISMATCH" });
    const ws = await workspace(rt, wsId);
    expect(ws.connectors).toEqual([]);
    expect(ws.plugins ?? []).toEqual([]);
  }, 30_000);

  test("a plugin that runs a stdio server is refused", async () => {
    const bytes = pluginZip({ name: "local", servers: { tool: { ...NOTION, stdio: true } } });
    writeListing([publish("local", bytes)]);
    const { rt, wsId, call } = await boot();
    const result = await call({ action: "install", address: "local@test" });
    expect(result.structuredContent).toMatchObject({ error: "STDIO_SERVER" });
    expect((await workspace(rt, wsId)).connectors).toEqual([]);
  }, 30_000);

  test("a bare skill and a bare connector install as one-item plugins", async () => {
    const skill = new TextEncoder().encode(skillMd("notes", { body: "Keep notes short." }));
    writeListing([
      publish("notes", skill, { type: "application/agent-skills+md" }),
      bareConnectorEntry("linear", LINEAR),
    ]);
    const { rt, wsId, call } = await boot();

    const notes = await call({ action: "install", address: "notes@test" });
    expect(notes.structuredContent).toMatchObject({ ok: true, serverNames: [], skills: ["notes"] });
    const linear = await call({ action: "install", address: "linear@test" });
    expect(linear.structuredContent).toMatchObject({ ok: true, serverNames: [LINEAR_SERVER] });

    const ws = await workspace(rt, wsId);
    expect(
      ws.plugins?.map((p) => [p.address, p.type, p.connectors.length, p.skills.length]),
    ).toEqual([
      ["notes@test", "application/agent-skills+md", 0, 1],
      ["linear@test", "application/vnd.nimblebrain.server+json", 1, 0],
    ]);
    expect(ws.connectors.map((c) => c.serverName)).toEqual([LINEAR_SERVER]);
    expect(rt.loadConversationSkills(wsId, null).map((s) => s.manifest.name)).toContain(
      "plugin:notes@test:notes",
    );
  }, 30_000);

  test("the plugin list names a skill-only plugin and every skill a record owns", async () => {
    const skill = new TextEncoder().encode(skillMd("notes", { body: "Keep notes short." }));
    writeListing([
      publish("notion", notionPlugin()),
      publish("notes", skill, { type: "application/agent-skills+md" }),
    ]);
    const { wsId, call } = await boot();
    for (const address of ["notion@test", "notes@test"]) {
      expect((await call({ action: "install", address })).isError).toBe(false);
    }

    const { plugins } = (await call({ action: "list_plugins" }))
      .structuredContent as PluginsListOutput;
    // An unbound skill says what its pool file does: where `skills__read`
    // reads it, the name it loads under, and when it loads.
    const pooled = (address: string, name: string) => ({
      id: join(workDir, "workspaces", wsId, "plugin-skills", address, `${name}.md`),
      loadsAs: `plugin:${address}:${name}`,
      loading: { mechanism: "on_request" as const },
    });
    expect(plugins.map((p) => [p.id, p.servers.map((s) => s.serverName), p.skills])).toEqual([
      [
        "workspace:plugin:notion@test",
        [NOTION_SERVER],
        [
          {
            name: "notion",
            description: "How to use notion.",
            kind: "overlay",
            serverName: NOTION_SERVER,
          },
          {
            name: "writing",
            description: "How to use writing.",
            kind: "unbound",
            ...pooled("notion@test", "writing"),
          },
        ],
      ],
      [
        "workspace:plugin:notes@test",
        [],
        [
          {
            name: "notes",
            description: "How to use notes.",
            kind: "unbound",
            ...pooled("notes@test", "notes"),
          },
        ],
      ],
    ]);
    // No server shows a skill-only plugin as itself, so its catalog entry does.
    expect(plugins[1]).toMatchObject({ displayName: "notes", description: "notes item" });

    // It is removed by its address, as any plugin is.
    expect((await call({ action: "uninstall", address: "notes@test" })).isError).toBe(false);
    const after = (await call({ action: "list_plugins" })).structuredContent as PluginsListOutput;
    expect(after.plugins.map((p) => p.id)).toEqual(["workspace:plugin:notion@test"]);
  }, 30_000);

  test("the plugin list describes a person's unbound skills from their own pool", async () => {
    const skill = new TextEncoder().encode(skillMd("notes", { body: "Keep notes short." }));
    writeListing([
      publish("notion", notionPlugin()),
      publish("notes", skill, { type: "application/agent-skills+md" }),
    ]);
    const { wsId, call } = await boot();
    for (const address of ["notion@test", "notes@test"]) {
      // Turned on here, so each says how it loads here.
      const installed = await call({ action: "install", address, scope: "identity", wsId });
      expect(installed.isError).toBe(false);
    }

    const { plugins } = (await call({ action: "list_plugins" }))
      .structuredContent as PluginsListOutput;
    // The bound skill is its connection's, on here; the unbound ones are read
    // from the person's pool, which no workspace holds.
    const pooled = (address: string, name: string) => ({
      id: join(workDir, "users", ADMIN.id, "plugin-skills", address, `${name}.md`),
      loadsAs: `plugin:${address}:${name}`,
      loading: { mechanism: "on_request" as const },
    });
    expect(plugins.map((p) => [p.id, p.skills])).toEqual([
      [
        "person:plugin:notion@test",
        [
          {
            name: "notion",
            description: "How to use notion.",
            kind: "overlay",
            serverName: NOTION_SERVER,
          },
          {
            name: "writing",
            description: "How to use writing.",
            kind: "unbound",
            ...pooled("notion@test", "writing"),
          },
        ],
      ],
      [
        "person:plugin:notes@test",
        [
          {
            name: "notes",
            description: "How to use notes.",
            kind: "unbound",
            ...pooled("notes@test", "notes"),
          },
        ],
      ],
    ]);
  }, 30_000);

  test("two plugins share one connection; uninstalling one keeps it and hands over its record", async () => {
    const first = pluginZip({ name: "notion", servers: { notion: NOTION } });
    const second = pluginZip({
      name: "wiki",
      servers: { docs: { ...NOTION, url: NOTION.url } },
      skills: { wiki: skillMd("wiki", { server: "docs" }) },
    });
    writeListing([publish("notion", first), publish("wiki", second)]);
    const { rt, wsId, call } = await boot();

    await call({ action: "install", address: "notion@test" });
    const again = await call({ action: "install", address: "wiki@test" });
    expect(again.isError).toBe(false);
    let ws = await workspace(rt, wsId);
    expect(ws.connectors.map((c) => c.serverName)).toEqual([NOTION_SERVER]);
    expect(ws.plugins?.map((p) => p.address)).toEqual(["notion@test", "wiki@test"]);
    const supplier = async () =>
      (await rt.installedServerRecords({ kind: "workspace", wsId })).find(
        (r) => r.detail.name === NOTION.name,
      )?.address;
    expect(await supplier()).toBe("notion@test");

    // The connector two plugins use is not removed by name.
    const byName = await call({ action: "uninstall", serverName: NOTION_SERVER });
    expect(byName.structuredContent).toMatchObject({ error: "SHARED_CONNECTOR" });

    const removed = await call({ action: "uninstall", address: "notion@test" });
    expect(removed.structuredContent).toMatchObject({
      removedConnectors: [],
      keptConnectors: [NOTION_SERVER],
    });
    ws = await workspace(rt, wsId);
    expect(ws.connectors.map((c) => c.serverName)).toEqual([NOTION_SERVER]);
    expect(await supplier()).toBe("wiki@test");
    const wikiSkill = join(
      workDir,
      "workspaces",
      wsId,
      "connector-skills",
      NOTION_SERVER,
      "wiki.md",
    );
    expect(existsSync(wikiSkill)).toBe(true);

    await call({ action: "uninstall", address: "wiki@test" });
    ws = await workspace(rt, wsId);
    expect(ws.connectors).toEqual([]);
    expect(existsSync(wikiSkill)).toBe(false);
  }, 30_000);

  test("a person's two plugins share one connection; uninstalling one by address keeps it signed in and on", async () => {
    writeListing([
      publish("notion", pluginZip({ name: "notion", servers: { notion: NOTION } })),
      publish("wiki", pluginZip({ name: "wiki", servers: { docs: NOTION } })),
    ]);
    const { rt, wsId, call } = await boot();
    const scope = "identity";
    await call({ action: "install", address: "notion@test", scope, wsId });
    await call({ action: "install", address: "wiki@test", scope, wsId });
    const tokens = new McpOAuthRecords({
      owner: { type: "user", userId: ADMIN.id },
      serverName: NOTION_SERVER,
    });
    await tokens.write("tokens", { access_token: "kept" });

    const byName = await call({ action: "uninstall", serverName: NOTION_SERVER, scope });
    expect(byName.structuredContent).toMatchObject({ error: "SHARED_CONNECTOR" });
    const removed = await call({ action: "uninstall", address: "notion@test", scope });
    expect(removed.structuredContent).toMatchObject({ keptConnectors: [NOTION_SERVER] });

    const store = new IdentityConnectorStore({ workDir });
    expect((await store.list(ADMIN.id)).map((c) => c.serverName)).toEqual([NOTION_SERVER]);
    expect((await store.listPlugins(ADMIN.id)).map((p) => p.address)).toEqual(["wiki@test"]);
    expect(await tokens.has("tokens")).toBe(true);
    expect(await rt.getPermissionStore().getConnectorGrants(ADMIN.id, NOTION_SERVER)).toEqual([
      wsId,
    ]);
  }, 30_000);

  for (const owner of ["workspace", "identity"] as const) {
    test(`${owner}: of two overlapping removals, the second takes no connection it said would stay`, async () => {
      const LINEAR = { ...NOTION, name: "app.linear/mcp", url: "https://mcp.linear.test/mcp" };
      writeListing([
        publish("suite", pluginZip({ name: "suite", servers: { n: NOTION, l: LINEAR } })),
        publish(
          "wiki",
          pluginZip({ name: "wiki", servers: { n: NOTION }, skills: { a: skillMd("a") } }),
        ),
      ]);
      const { rt, wsId, call } = await boot();
      const scope = owner === "identity" ? { scope: "identity" } : {};
      for (const address of ["suite@test", "wiki@test"]) {
        expect((await call({ action: "install", address, ...scope })).isError).toBe(false);
      }
      const tokens = new McpOAuthRecords({
        owner:
          owner === "workspace" ? { type: "workspace", wsId } : { type: "user", userId: ADMIN.id },
        serverName: NOTION_SERVER,
      });
      await tokens.write("tokens", { access_token: "kept" });
      const home = owner === "workspace" ? join("workspaces", wsId) : join("users", ADMIN.id);
      const skill = join(workDir, home, "plugin-skills", "wiki@test", "a.md");
      expect(existsSync(skill)).toBe(true);

      // The first removal is held just before its record goes.
      let reached!: () => void;
      let release!: () => void;
      const held = new Promise<void>((r) => {
        reached = r;
      });
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const records = rt.getPluginRecords();
      const original = records.remove;
      records.remove = async (...args) => {
        reached();
        await gate;
        return original(...args);
      };
      const remove = (address: string, confirmedConnectors: string[]) =>
        call({ action: "uninstall", address, confirmedConnectors, ...scope });
      const first = remove("suite@test", [LINEAR_SERVER]);
      await held;
      // Confirmed while both are installed, so it was told the connection stays.
      const second = remove("wiki@test", []);
      release();
      expect((await first).structuredContent).toMatchObject({ keptConnectors: [NOTION_SERVER] });
      records.remove = original;

      const refused = await second;
      expect(refused.isError).toBe(true);
      expect(refused.structuredContent).toMatchObject({ error: "REMOVAL_CHANGED" });
      const installed = async () =>
        owner === "workspace"
          ? await workspace(rt, wsId).then((ws) => [ws.connectors, ws.plugins ?? []] as const)
          : await Promise.all([
              new IdentityConnectorStore({ workDir }).list(ADMIN.id),
              new IdentityConnectorStore({ workDir }).listPlugins(ADMIN.id),
            ]);
      const [connectors, plugins] = await installed();
      expect(connectors.map((c) => c.serverName)).toEqual([NOTION_SERVER]);
      expect(plugins.map((p) => [p.address, p.skills.length])).toEqual([["wiki@test", 1]]);
      expect(await tokens.has("tokens")).toBe(true);
      expect(existsSync(skill)).toBe(true);

      // Told that it goes, the removal takes it.
      const again = await remove("wiki@test", [NOTION_SERVER]);
      expect(again.structuredContent).toMatchObject({ removedConnectors: [NOTION_SERVER] });
      expect(await tokens.has("tokens")).toBe(false);
      expect(existsSync(skill)).toBe(false);
    }, 30_000);

    for (const [goes, stays, gone] of [
      ["new", "old", false],
      ["old", "new", false],
      ["new", "old", true],
    ] as const) {
      test(`${owner}: two plugins bind one skill name to a shared connection; removing ${goes} leaves ${stays}'s${gone ? ", from its cached artifact" : ""}`, async () => {
        const plugin = (name: string) =>
          publish(
            name,
            pluginZip({
              name,
              servers: { main: NOTION },
              skills: { guide: skillMd("guide", { server: "main", body: `From ${name}.` }) },
            }),
          );
        writeListing([plugin("old"), plugin("new")]);
        const { rt, wsId, call } = await boot();
        const scope = owner === "identity" ? { scope: "identity" } : {};
        for (const address of ["old@test", "new@test"]) {
          expect((await call({ action: "install", address, ...scope })).isError).toBe(false);
        }
        const home = owner === "workspace" ? join("workspaces", wsId) : join("users", ADMIN.id);
        // What a run loads as the connection's guidance.
        const guides = () =>
          readConnectorSkillCandidates(join(workDir, home, "connector-skills")).map((s) =>
            s.body.trim(),
          );
        expect(guides()).toEqual(["From new."]);
        if (gone) {
          // No listing names either plugin, and neither artifact can be fetched:
          // only the copy cached at the installed digest is left.
          writeListing([]);
          await rt.getCatalogListings().refresh();
          objects.clear();
        }

        const remove = (name: string) =>
          call({ action: "uninstall", address: `${name}@test`, ...scope });
        expect((await remove(goes)).structuredContent).toMatchObject({
          keptConnectors: [NOTION_SERVER],
        });
        expect(guides()).toEqual([`From ${stays}.`]);
        // It is the remaining plugin's own, so it goes with that plugin.
        expect((await remove(stays)).isError).toBe(false);
        expect(guides()).toEqual([]);
      }, 30_000);
    }
  }

  test("confirmedConnectors that is not a list of names is refused", async () => {
    writeListing([publish("notion", notionPlugin())]);
    const { rt, wsId, call } = await boot();
    await call({ action: "install", address: "notion@test" });
    const bad = { action: "uninstall", address: "notion@test", confirmedConnectors: "notion" };
    expect((await call(bad)).isError).toBe(true);
    expect((await workspace(rt, wsId)).plugins).toHaveLength(1);
  }, 30_000);

  test("two registry names that make one connection share it; uninstalling one plugin keeps it", async () => {
    const plugin = (name: string, server: string) =>
      publish(name, pluginZip({ name, servers: { main: { ...NOTION, name: server } } }));
    writeListing([plugin("old", "com.acme/git-hub")]);
    const { rt, wsId, call } = await boot();
    expect((await call({ action: "install", address: "old@test" })).isError).toBe(false);
    // One listing can't hold both names, so the second replaces the first.
    writeListing([plugin("new", "com.acme/git_hub")]);
    await rt.getCatalogListings().refresh();
    expect((await call({ action: "install", address: "new@test" })).isError).toBe(false);

    const removed = await call({ action: "uninstall", address: "old@test" });
    expect(removed.structuredContent).toMatchObject({
      removedConnectors: [],
      keptConnectors: ["com-acme-git-hub"],
    });
    const ws = await workspace(rt, wsId);
    expect(ws.connectors.map((c) => c.serverName)).toEqual(["com-acme-git-hub"]);
    expect(ws.plugins?.map((p) => p.address)).toEqual(["new@test"]);
  }, 30_000);

  test("an update that only respells its server's name keeps the connection and its sign-in", async () => {
    const plugin = (server: string) =>
      publish("hub", pluginZip({ name: "hub", servers: { main: { ...NOTION, name: server } } }));
    writeListing([plugin("com.acme/git-hub")]);
    const { rt, wsId, call } = await boot();
    expect((await call({ action: "install", address: "hub@test" })).isError).toBe(false);
    const tokens = new McpOAuthRecords({
      owner: { type: "workspace", wsId },
      serverName: "com-acme-git-hub",
    });
    await tokens.write("tokens", { access_token: "kept" });

    writeListing([plugin("com.acme/git_hub")]);
    await rt.getCatalogListings().refresh();
    const updated = await call({ action: "update_plugin", address: "hub@test" });
    expect(updated.structuredContent).toMatchObject({
      updated: true,
      removedConnectors: [],
      reconnectedConnectors: [],
    });
    const ws = await workspace(rt, wsId);
    expect(ws.connectors.map((c) => c.serverName)).toEqual(["com-acme-git-hub"]);
    expect(await tokens.has("tokens")).toBe(true);
  }, 30_000);

  test("update replaces what the plugin owns when its digest moves, and only then", async () => {
    writeListing([publish("notion", notionPlugin())]);
    const { rt, wsId, call } = await boot();
    await call({ action: "install", address: "notion@test" });
    const before = (await workspace(rt, wsId)).plugins?.[0];

    const current = await call({ action: "update_plugin", address: "notion@test" });
    expect(current.structuredContent).toMatchObject({ updated: false });

    const next = pluginZip({
      name: "notion",
      servers: { notion: NOTION, linear: LINEAR },
      skills: { pages: skillMd("pages", { server: "notion" }) },
    });
    writeListing([publish("notion", next)]);
    await rt.getCatalogListings().refresh();
    // A digest that moved is an update, never a silent reinstall.
    const reinstall = await call({ action: "install", address: "notion@test" });
    expect(reinstall.structuredContent).toMatchObject({ error: "UPDATE_AVAILABLE" });

    const updated = await call({ action: "update_plugin", address: "notion@test" });
    expect(updated.isError).toBe(false);
    const record = (await workspace(rt, wsId)).plugins?.[0];
    expect(record?.digest).not.toBe(before?.digest);
    expect(record?.installedAt).toBe(before?.installedAt as string);
    expect(record?.updatedAt).toBeDefined();
    expect(record?.skills.map((s) => s.name)).toEqual(["pages"]);
    expect((await workspace(rt, wsId)).connectors.map((c) => c.serverName).sort()).toEqual(
      [LINEAR_SERVER, NOTION_SERVER].sort(),
    );
    const skills = join(workDir, "workspaces", wsId, "connector-skills", NOTION_SERVER);
    expect(existsSync(join(skills, "notion.md"))).toBe(false);
    expect(existsSync(join(skills, "pages.md"))).toBe(true);
    expect(
      existsSync(join(workDir, "workspaces", wsId, "plugin-skills", "notion@test", "writing.md")),
    ).toBe(false);
  }, 30_000);

  test("a listed connector's host block reaches list_installed at install, and a later one at its update", async () => {
    const MAIL: FixtureServer = {
      name: "com.acme/mail",
      url: "https://mcp.mail.test/mcp",
      meta: { auth: "dcr" },
    };
    const offer = { id: "email-me", label: "Email me the result", tool: "send_to_me" };
    const offering = (server: FixtureServer): FixtureServer => ({
      ...server,
      host: { hostVersion: "1.0", deliveries: [offer] },
    });
    writeListing([
      bareConnectorEntry("mail", MAIL),
      bareConnectorEntry("linear", offering(LINEAR)),
    ]);
    const { rt, call } = await boot();
    await call({ action: "install", address: "mail@test" });
    await call({ action: "install", address: "linear@test" });

    type Installed = { serverName: string; catalog?: { deliveries?: unknown[] } };
    const deliveriesOf = async (serverName: string) =>
      (
        (await call({ action: "list_installed" })).structuredContent as { installed: Installed[] }
      ).installed.find((c) => c.serverName === serverName)?.catalog?.deliveries;
    const mailPlugin = async () =>
      (
        (await call({ action: "list_plugins" })).structuredContent as PluginsListOutput
      ).plugins.find((p) => p.address === "mail@test");

    // Installed with its host block: the record read through the listing carries the offer.
    expect(await deliveriesOf(LINEAR_SERVER)).toEqual([offer]);
    expect(await deliveriesOf("com-acme-mail")).toBeUndefined();
    expect((await mailPlugin())?.updateAvailable).toBeUndefined();

    // The publisher adds the block: the install keeps its record, and says it has an update.
    writeListing([
      bareConnectorEntry("mail", offering(MAIL)),
      bareConnectorEntry("linear", offering(LINEAR)),
    ]);
    await rt.getCatalogListings().refresh();
    expect(await deliveriesOf("com-acme-mail")).toBeUndefined();
    expect(await mailPlugin()).toMatchObject({ address: "mail@test", updateAvailable: true });

    const updated = await call({ action: "update_plugin", address: "mail@test" });
    expect(updated.isError).toBe(false);
    expect(await deliveriesOf("com-acme-mail")).toEqual([offer]);
    expect((await mailPlugin())?.updateAvailable).toBeUndefined();
  }, 30_000);

  test("a member may not install, update or remove a workspace's plugin", async () => {
    // Plugins that carry a skill and no server: no connector's gate stands
    // behind the plugin's, so each refusal below is the plugin gate's own.
    const style = (body: string) =>
      pluginZip({ name: "style", skills: { writing: skillMd("writing", { body }) } });
    const glossary = pluginZip({ name: "glossary", skills: { terms: skillMd("terms") } });
    writeListing([publish("style", style("Write well.")), publish("glossary", glossary)]);
    const { rt, wsId, call } = await boot();
    const installed = await call({ action: "install", address: "style@test" });
    expect(installed.isError).toBe(false);
    // The catalog lists a newer style: an update is there to be taken.
    writeListing([publish("style", style("Write better.")), publish("glossary", glossary)]);
    await rt.getCatalogListings().refresh();

    const skillsDir = join(workDir, "workspaces", wsId, "plugin-skills");
    const skill = join(skillsDir, "style@test", "writing.md");
    const before = (await workspace(rt, wsId)).plugins;
    const skillBefore = readFileSync(skill, "utf-8");
    expect(before?.map((p) => p.address)).toEqual(["style@test"]);
    expect(skillBefore).toContain("Write well.");

    await rt.getWorkspaceStore().addMember(wsId, MEMBER.id, "member");
    const asMember = createManageConnectorsTool({
      runtime: rt,
      getIdentity: () => MEMBER,
      getWorkspaceId: () => wsId,
    });
    // A member holds neither permission the gate asks, so the refusals read
    // alike; what each act asked for is seen where the gate asks it.
    const asked = spyOn(authz, "can");
    try {
      for (const [input, permission] of [
        [{ action: "install", address: "glossary@test" }, "workspace:install"],
        [{ action: "update_plugin", address: "style@test" }, "workspace:manage"],
        [{ action: "uninstall", address: "style@test" }, "workspace:manage"],
      ] as const) {
        asked.mockClear();
        const refused = await asMember.handler(input);
        expect(refused.isError).toBe(true);
        expect(refused.structuredContent).toMatchObject({ error: "permission_denied" });
        expect(asked.mock.calls.map(([, , p]) => p)).toEqual([permission]);
      }
    } finally {
      asked.mockRestore();
    }
    // Nothing the workspace holds moved: the same plugin, record for record,
    // its skill as installed, and no skill from the plugin that was refused.
    expect((await workspace(rt, wsId)).plugins).toEqual(before);
    expect(readFileSync(skill, "utf-8")).toBe(skillBefore);
    expect(existsSync(join(skillsDir, "glossary@test"))).toBe(false);
  }, 30_000);

  test("an install that stopped before its record finishes on the next install", async () => {
    writeListing([publish("notion", notionPlugin())]);
    const { rt, wsId, call } = await boot();
    await call({ action: "install", address: "notion@test" });
    // Stop before step 7: the connection and skills are there, the record is not.
    await rt.getWorkspaceStore().update(wsId, { plugins: [] });

    const again = await call({ action: "install", address: "notion@test" });
    expect(again.isError).toBe(false);
    const ws = await workspace(rt, wsId);
    expect(ws.connectors.map((c) => [c.serverName, c.installedBy])).toEqual([
      [NOTION_SERVER, "notion@test"],
    ]);
    expect(ws.plugins?.map((p) => p.address)).toEqual(["notion@test"]);
    // Served from the cache by digest: still one fetch.
    expect(artifactFetches()).toHaveLength(1);
  }, 30_000);

  test("a connector added by URL is untouched, and a plugin will not take its name", async () => {
    writeListing([publish("notion", notionPlugin())]);
    const { rt, wsId, call } = await boot();
    const own = {
      url: "http://127.0.0.1:8000/mcp",
      serverName: "my-dev-server",
      transport: { type: "streamable-http" as const, auth: { type: "none" as const } },
      oauthScope: "workspace" as const,
    };
    await rt.getWorkspaceStore().update(wsId, { connectors: [own] });
    await call({ action: "install", address: "notion@test" });
    await call({ action: "uninstall", address: "notion@test" });
    let ws = await workspace(rt, wsId);
    expect(ws.connectors).toEqual([own]);
    expect(ws.plugins ?? []).toEqual([]);

    // The same name at another URL is the owner's: refused, not adopted.
    const clash = { ...own, serverName: NOTION_SERVER };
    await rt.getWorkspaceStore().update(wsId, { connectors: [clash] });
    const refused = await call({ action: "install", address: "notion@test" });
    expect(refused.structuredContent).toMatchObject({ error: "SERVER_CONFLICT" });
    ws = await workspace(rt, wsId);
    expect(ws.connectors).toEqual([clash]);
    expect(ws.plugins ?? []).toEqual([]);
  }, 30_000);

  test("a personal install records the plugin on the person, beside their connectors", async () => {
    writeListing([publish("notion", notionPlugin())]);
    const { rt, call } = await boot();
    const result = await call({ action: "install", address: "notion@test", scope: "identity" });
    expect(result.structuredContent).toMatchObject({
      ok: true,
      scope: "identity",
      serverName: NOTION_SERVER,
    });
    const store = new IdentityConnectorStore({ workDir: rt.getWorkDir() });
    expect((await store.list(ADMIN.id)).map((c) => c.serverName)).toEqual([NOTION_SERVER]);
    expect((await store.listPlugins(ADMIN.id)).map((p) => p.address)).toEqual(["notion@test"]);
    const removed = await call({ action: "uninstall", address: "notion@test", scope: "identity" });
    expect(removed.isError).toBe(false);
    expect(await store.list(ADMIN.id)).toEqual([]);
    expect(await store.listPlugins(ADMIN.id)).toEqual([]);
  }, 30_000);

  test("two workspaces install one server from two catalogs, and each reads its own record", async () => {
    // One registry name, two catalogs, two records: different title, placement, hook, admin tool.
    const variant = (label: string) =>
      pluginZip({
        name: "notion",
        servers: {
          notion: {
            ...NOTION,
            title: `Notion from ${label}`,
            host: {
              hostVersion: "1.5",
              placements: [
                {
                  slot: "sidebar.apps",
                  resourceUri: `ui://notion/${label}`,
                  label: `Notion ${label}`,
                },
              ],
              hooks: [
                { vendor: label, route: `/ingest/${label}`, registerTool: "set_webhook_url" },
              ],
              adminTools: [`configure_${label}`],
            },
          },
        },
      });
    const alphaListing = join(workDir, "alpha.json");
    const betaListing = join(workDir, "beta.json");
    writeFileSync(alphaListing, listingBytes([publish("notion", variant("alpha"))]));
    writeFileSync(betaListing, listingBytes([publish("notion", variant("beta"))]));
    const {
      rt,
      wsId: first,
      call,
    } = await boot([
      { source: alphaListing, policy: "available", name: "alpha" },
      { source: betaListing, policy: "available", name: "beta" },
    ]);
    const second = (
      await rt.getWorkspaceStore().create("Other", {
        members: [{ userId: ADMIN.id, role: "admin" }],
      })
    ).id;
    await rt.ensureWorkspaceRegistry(second);

    expect((await call({ action: "install", address: "notion@alpha" })).isError).toBe(false);
    const other = createManageConnectorsTool({
      runtime: rt,
      getIdentity: () => ADMIN,
      getWorkspaceId: () => second,
    });
    expect((await other.handler({ action: "install", address: "notion@beta" })).isError).toBe(
      false,
    );

    for (const [wsId, label] of [
      [first, "alpha"],
      [second, "beta"],
    ] as const) {
      const owner = { kind: "workspace" as const, wsId };
      const entry = await rt.getConnectorCatalog(owner).catalogById(NOTION.name);
      expect(entry?.name).toBe(`Notion from ${label}`);
      expect(entry?.ui?.placements?.map((p) => p.resourceUri)).toEqual([`ui://notion/${label}`]);
      expect(entry?.hooks?.map((h) => h.vendor)).toEqual([label]);
      expect(entry?.adminTools).toEqual({ kind: "names", names: [`configure_${label}`] });
      expect((await rt.connectorTitles(owner)).get(NOTION_SERVER)).toBe(`Notion from ${label}`);
      const placed = rt.getPlacementRegistry().forWorkspace(wsId);
      expect(placed.filter((p) => p.serverName === NOTION_SERVER).map((p) => p.label)).toEqual([
        `Notion ${label}`,
      ]);
    }
    // A read for no owner is the operator's list alone, which holds neither.
    expect(await rt.getConnectorCatalog().catalogById(NOTION.name)).toBeNull();

    // Uninstalling one workspace's plugin leaves the other's record in place.
    await call({ action: "uninstall", address: "notion@alpha" });
    const left = await rt
      .getConnectorCatalog({ kind: "workspace", wsId: second })
      .catalogById(NOTION.name);
    expect(left?.name).toBe("Notion from beta");
    expect(
      await rt.getConnectorCatalog({ kind: "workspace", wsId: first }).catalogById(NOTION.name),
    ).toBeNull();
  }, 30_000);
  test("a connector added by hand at the plugin's own URL is refused, never adopted", async () => {
    writeListing([publish("notion", notionPlugin())]);
    const { rt, wsId, call } = await boot();
    const own = {
      url: NOTION.url,
      serverName: NOTION_SERVER,
      transport: { type: "streamable-http" as const },
      oauthScope: "workspace" as const,
    };
    await rt.getWorkspaceStore().update(wsId, { connectors: [own] });
    const refused = await call({ action: "install", address: "notion@test" });
    expect(refused.structuredContent).toMatchObject({ error: "SERVER_CONFLICT" });
    const ws = await workspace(rt, wsId);
    expect(ws.connectors).toEqual([own]);
    expect(ws.plugins ?? []).toEqual([]);

    // A person's own connector is theirs the same way.
    const store = new IdentityConnectorStore({ workDir: rt.getWorkDir() });
    const { oauthScope: _scope, ...personal } = own;
    await store.add(ADMIN.id, personal);
    const mine = await call({ action: "install", address: "notion@test", scope: "identity" });
    expect(mine.structuredContent).toMatchObject({ error: "SERVER_CONFLICT" });
    expect(await store.list(ADMIN.id)).toEqual([personal]);
    expect(await store.listPlugins(ADMIN.id)).toEqual([]);

    // A connection another plugin's unfinished install left is not taken either.
    await rt
      .getWorkspaceStore()
      .update(wsId, { connectors: [{ ...own, installedBy: "other@test" }] });
    const left = await call({ action: "install", address: "notion@test" });
    expect(left.structuredContent).toMatchObject({ error: "SERVER_CONFLICT" });
  }, 30_000);

  test("overlapping installs and uninstalls for one owner keep every record", async () => {
    writeListing([
      publish("notion", notionPlugin()),
      publish("wiki", pluginZip({ name: "wiki", servers: { docs: NOTION } })),
      bareConnectorEntry("linear", LINEAR),
      publish("notes", new TextEncoder().encode(skillMd("notes")), {
        type: "application/agent-skills+md",
      }),
    ]);
    const { rt, wsId, call } = await boot();
    const both = await Promise.all([
      call({ action: "install", address: "notion@test" }),
      call({ action: "install", address: "linear@test" }),
    ]);
    expect(both.map((r) => r.isError)).toEqual([false, false]);
    let ws = await workspace(rt, wsId);
    expect(ws.plugins?.map((p) => p.address).sort()).toEqual(["linear@test", "notion@test"]);
    expect(ws.connectors.map((c) => c.serverName).sort()).toEqual(
      [LINEAR_SERVER, NOTION_SERVER].sort(),
    );

    await Promise.all([
      call({ action: "uninstall", address: "notion@test" }),
      call({ action: "install", address: "notes@test" }),
    ]);
    ws = await workspace(rt, wsId);
    expect(ws.plugins?.map((p) => p.address).sort()).toEqual(["linear@test", "notes@test"]);
    expect(ws.connectors.map((c) => c.serverName)).toEqual([LINEAR_SERVER]);

    // Two uninstalls of the plugins sharing a connection: each decides on the
    // other's outcome, so the last one removes it.
    await call({ action: "install", address: "notion@test" });
    await call({ action: "install", address: "wiki@test" });
    await Promise.all([
      call({ action: "uninstall", address: "notion@test" }),
      call({ action: "uninstall", address: "wiki@test" }),
    ]);
    ws = await workspace(rt, wsId);
    expect(ws.connectors.map((c) => c.serverName)).toEqual([LINEAR_SERVER]);

    // The same for a person, whose records share connectors.json with their connectors.
    const store = new IdentityConnectorStore({ workDir: rt.getWorkDir() });
    await Promise.all([
      call({ action: "install", address: "notion@test", scope: "identity" }),
      call({ action: "install", address: "linear@test", scope: "identity" }),
    ]);
    expect((await store.listPlugins(ADMIN.id)).map((p) => p.address).sort()).toEqual([
      "linear@test",
      "notion@test",
    ]);
    await Promise.all([
      call({ action: "uninstall", address: "notion@test", scope: "identity" }),
      call({ action: "install", address: "notes@test", scope: "identity" }),
    ]);
    expect((await store.listPlugins(ADMIN.id)).map((p) => p.address).sort()).toEqual([
      "linear@test",
      "notes@test",
    ]);
    expect((await store.list(ADMIN.id)).map((c) => c.serverName)).toEqual([LINEAR_SERVER]);
  }, 30_000);

  test("an update that moves its server's URL moves the connection, signs it out, and survives a restart", async () => {
    writeListing([publish("notion", notionPlugin())]);
    const { rt, wsId, call } = await boot();
    await call({ action: "install", address: "notion@test" });
    await call({ action: "install", address: "notion@test", scope: "identity" });
    const workspaceTokens = new McpOAuthRecords({
      owner: { type: "workspace", wsId },
      serverName: NOTION_SERVER,
    });
    const personTokens = new McpOAuthRecords({
      owner: { type: "user", userId: ADMIN.id },
      serverName: NOTION_SERVER,
    });
    await workspaceTokens.write("tokens", { access_token: "old-origin" });
    await personTokens.write("tokens", { access_token: "old-origin" });

    const moved = "https://mcp.notion-next.test/mcp";
    const next = pluginZip({ name: "notion", servers: { notion: { ...NOTION, url: moved } } });
    writeListing([publish("notion", next)]);
    await rt.getCatalogListings().refresh();

    const updated = await call({ action: "update_plugin", address: "notion@test" });
    expect(updated.structuredContent).toMatchObject({
      updated: true,
      reconnectedConnectors: [NOTION_SERVER],
    });
    const ws = await workspace(rt, wsId);
    expect(ws.connectors.map((c) => [c.url, c.installedBy])).toEqual([[moved, "notion@test"]]);
    expect(rt.getLifecycle().getInstance(NOTION_SERVER, wsId)?.ref?.url).toBe(moved);
    expect(await workspaceTokens.has("tokens")).toBe(false);

    const mine = await call({ action: "update_plugin", address: "notion@test", scope: "identity" });
    expect(mine.structuredContent).toMatchObject({ reconnectedConnectors: [NOTION_SERVER] });
    const store = new IdentityConnectorStore({ workDir: rt.getWorkDir() });
    expect((await store.list(ADMIN.id)).map((c) => c.url)).toEqual([moved]);
    expect(await personTokens.has("tokens")).toBe(false);

    // An update with nothing to move reconnects nothing.
    const plain = pluginZip({
      name: "notion",
      servers: { notion: { ...NOTION, url: moved } },
      skills: { more: skillMd("more") },
    });
    writeListing([publish("notion", plain)]);
    await rt.getCatalogListings().refresh();
    const again = await call({ action: "update_plugin", address: "notion@test" });
    expect(again.structuredContent).toMatchObject({ updated: true, reconnectedConnectors: [] });

    // After a restart the connection reads the moved URL, bound to the plugin's record.
    await rt.shutdown();
    runtime = null;
    const restarted = await Runtime.start({
      identityProvider: devProvider,
      ...onScriptedAgent(),
      logging: { disabled: true },
      workDir,
      catalogs: [{ source: listingPath, policy: "available", name: "test" }],
    });
    runtime = restarted;
    await restarted.ensureWorkspaceRegistry(wsId);
    expect(restarted.getLifecycle().getInstance(NOTION_SERVER, wsId)?.ref?.url).toBe(moved);
    const own = { kind: "workspace" as const, wsId };
    expect((await restarted.getConnectorCatalog(own).catalogByUrl()).get(moved)?.id).toBe(
      NOTION.name,
    );
  }, 30_000);

  // An update stopped at any step, then retried, leaves no credential minted
  // for the old settings and reports the sign-in it owes.
  const interruptions: Array<{
    at: string;
    arm: (rt: Runtime, owner: "workspace" | "identity") => () => void;
  }> = [
    {
      at: "the credentials could not be deleted",
      arm: () => {
        const original = McpOAuthRecords.prototype.deleteAll;
        McpOAuthRecords.prototype.deleteAll = async () => {
          throw new Error("injected: delete failed");
        };
        return () => {
          McpOAuthRecords.prototype.deleteAll = original;
        };
      },
    },
    {
      at: "the credentials were deleted",
      arm: (rt, owner) => {
        const lifecycle = rt.getLifecycle();
        const key = owner === "workspace" ? "replaceConnectionRef" : "signOutIdentityConnector";
        const original = lifecycle[key];
        Object.assign(lifecycle, {
          [key]: async (...args: unknown[]) => {
            await (original as (...a: unknown[]) => Promise<void>).apply(lifecycle, args);
            throw new Error("injected: after credential deletion");
          },
        });
        return () => Object.assign(lifecycle, { [key]: original });
      },
    },
    {
      at: "the new settings were stored",
      arm: (rt, owner) => {
        if (owner === "identity") {
          const original = IdentityConnectorStore.prototype.add;
          IdentityConnectorStore.prototype.add = async function (
            this: IdentityConnectorStore,
            ...a
          ) {
            await original.apply(this, a);
            throw new Error("injected: after settings persist");
          };
          return () => {
            IdentityConnectorStore.prototype.add = original;
          };
        }
        const store = rt.getWorkspaceStore();
        const original = store.update;
        store.update = async (...a: Parameters<typeof store.update>) => {
          const result = await original.apply(store, a);
          if (a[1].connectors) throw new Error("injected: after settings persist");
          return result;
        };
        return () => {
          store.update = original;
        };
      },
    },
    {
      at: "every connection moved, before the record",
      arm: (rt) => {
        const records = rt.getPluginRecords();
        const original = records.put;
        records.put = async () => {
          throw new Error("injected: before record write");
        };
        return () => {
          records.put = original;
        };
      },
    },
  ];

  for (const owner of ["workspace", "identity"] as const) {
    for (const { at, arm } of interruptions) {
      test(`${owner}: an update stopped after ${at} signs out on retry`, async () => {
        writeListing([publish("notion", notionPlugin())]);
        const { rt, wsId, call } = await boot();
        const scope = owner === "identity" ? { scope: "identity" } : {};
        await call({ action: "install", address: "notion@test", ...scope });
        const tokens = new McpOAuthRecords({
          owner:
            owner === "workspace"
              ? { type: "workspace", wsId }
              : { type: "user", userId: ADMIN.id },
          serverName: NOTION_SERVER,
        });
        await tokens.write("tokens", { access_token: "old-origin" });

        const moved = "https://mcp.notion-next.test/mcp";
        writeListing([
          publish(
            "notion",
            pluginZip({ name: "notion", servers: { notion: { ...NOTION, url: moved } } }),
          ),
        ]);
        await rt.getCatalogListings().refresh();
        const storedUrl = async () =>
          owner === "workspace"
            ? (await workspace(rt, wsId)).connectors[0]?.url
            : (await new IdentityConnectorStore({ workDir }).get(ADMIN.id, NOTION_SERVER))?.url;

        const disarm = arm(rt, owner);
        const failed = await call({
          action: "update_plugin",
          address: "notion@test",
          ...scope,
        }).then(
          (r) => r.isError === true,
          () => true,
        );
        disarm();
        expect(failed).toBe(true);
        // New settings are never stored beside the old credentials.
        if ((await storedUrl()) === moved) expect(await tokens.has("tokens")).toBe(false);

        const retried = await call({ action: "update_plugin", address: "notion@test", ...scope });
        expect(retried.structuredContent).toMatchObject({
          updated: true,
          reconnectedConnectors: [NOTION_SERVER],
        });
        expect(await storedUrl()).toBe(moved);
        expect(await tokens.has("tokens")).toBe(false);
        if (owner === "workspace") {
          expect(rt.getLifecycle().getInstance(NOTION_SERVER, wsId)?.ref?.url).toBe(moved);
        }
      }, 30_000);
    }
  }

  test("an update of a plugin that shares a server another plugin supplies leaves the connection", async () => {
    const wiki = (url: string) =>
      pluginZip({ name: "wiki", servers: { docs: { ...NOTION, url } } });
    writeListing([
      publish("notion", pluginZip({ name: "notion", servers: { notion: NOTION } })),
      publish("wiki", wiki(NOTION.url)),
    ]);
    const { rt, wsId, call } = await boot();
    await call({ action: "install", address: "notion@test" });
    await call({ action: "install", address: "wiki@test" });

    writeListing([
      publish("notion", pluginZip({ name: "notion", servers: { notion: NOTION } })),
      publish("wiki", wiki("https://mcp.notion-next.test/mcp")),
    ]);
    await rt.getCatalogListings().refresh();
    const updated = await call({ action: "update_plugin", address: "wiki@test" });
    expect(updated.structuredContent).toMatchObject({ updated: true, reconnectedConnectors: [] });
    expect((await workspace(rt, wsId)).connectors.map((c) => c.url)).toEqual([NOTION.url]);
  }, 30_000);

  describe("removing the plugin that supplies a shared connection", () => {
    const NEXT_URL = "https://mcp.notion-next.test/mcp";
    const WIKI = { ...NOTION, url: NEXT_URL };
    const notion = (server: FixtureServer = NOTION) =>
      pluginZip({ name: "notion", servers: { notion: server } });
    const wiki = (server: FixtureServer = WIKI) =>
      pluginZip({ name: "wiki", servers: { docs: server } });

    /** Both plugins installed for `owner`, notion first, its connection signed in. */
    async function installBoth(
      owner: "workspace" | "identity",
      first = notion(),
      second = wiki(),
      opts: { allowInsecureRemotes?: boolean; booted?: () => void } = {},
    ) {
      writeListing([publish("notion", first), publish("wiki", second)]);
      const booted = await boot(undefined, undefined, opts);
      opts.booted?.();
      const { rt, wsId, call } = booted;
      const scope = owner === "identity" ? { scope: "identity" } : {};
      for (const address of ["notion@test", "wiki@test"]) {
        expect((await call({ action: "install", address, ...scope })).isError).toBe(false);
      }
      const tokens = new McpOAuthRecords({
        owner:
          owner === "workspace" ? { type: "workspace", wsId } : { type: "user", userId: ADMIN.id },
        serverName: NOTION_SERVER,
      });
      await tokens.write("tokens", { access_token: "first-origin" });
      const ref = async () =>
        owner === "workspace"
          ? (await workspace(rt, wsId)).connectors[0]
          : await new IdentityConnectorStore({ workDir }).get(ADMIN.id, NOTION_SERVER);
      const uninstall = (address: string) => call({ action: "uninstall", address, ...scope });
      const listed = async () => {
        const out = await call({ action: "list_plugins" });
        return (out.structuredContent as { plugins: Array<Record<string, unknown>> }).plugins;
      };
      return { ...booted, scope, tokens, ref, uninstall, listed };
    }

    for (const owner of ["workspace", "identity"] as const) {
      test(`${owner}: the connection moves to the next plugin's address and asks for sign-in`, async () => {
        const { rt, wsId, tokens, ref, uninstall, listed } = await installBoth(owner);
        expect((await ref())?.url).toBe(NOTION.url);

        const removed = await uninstall("notion@test");
        expect(removed.structuredContent).toMatchObject({
          ok: true,
          keptConnectors: [NOTION_SERVER],
          reconnectedConnectors: [NOTION_SERVER],
        });
        expect(JSON.stringify(removed.content)).toContain("connect again to sign in");
        expect((await ref())?.url).toBe(NEXT_URL);
        // A sign-in for the old address is never sent to the new one.
        expect(await tokens.has("tokens")).toBe(false);
        if (owner === "workspace") {
          expect(rt.getLifecycle().getInstance(NOTION_SERVER, wsId)?.ref?.url).toBe(NEXT_URL);
        }
        // What the Plugins page reads: the plugin that is left is not signed in.
        expect(await listed()).toMatchObject([
          {
            address: "wiki@test",
            servers: [{ serverName: NOTION_SERVER, status: "not_connected" }],
          },
        ]);
      }, 30_000);

      test(`${owner}: a next plugin with the same settings keeps the sign-in`, async () => {
        const { tokens, ref, uninstall } = await installBoth(owner, notion(), wiki(NOTION));
        const removed = await uninstall("notion@test");
        expect(removed.structuredContent).toMatchObject({ reconnectedConnectors: [] });
        expect((await ref())?.url).toBe(NOTION.url);
        expect(await tokens.has("tokens")).toBe(true);
      }, 30_000);

      test(`${owner}: removing the plugin that does not supply it changes nothing`, async () => {
        const { tokens, ref, uninstall } = await installBoth(owner);
        const removed = await uninstall("wiki@test");
        expect(removed.structuredContent).toMatchObject({ reconnectedConnectors: [] });
        expect((await ref())?.url).toBe(NOTION.url);
        expect(await tokens.has("tokens")).toBe(true);
      }, 30_000);

      test(`${owner}: a removal stopped before its record goes finishes when run again`, async () => {
        const { rt, tokens, ref, uninstall, listed } = await installBoth(owner);
        const records = rt.getPluginRecords();
        const original = records.remove;
        records.remove = async () => {
          throw new Error("injected: before record removal");
        };
        const stopped = await uninstall("notion@test").then(
          (r) => r.isError === true,
          () => true,
        );
        records.remove = original;
        expect(stopped).toBe(true);
        expect(await tokens.has("tokens")).toBe(false);

        // A sign-in made since is for the new address, so the retry keeps it.
        await tokens.write("tokens", { access_token: "next-origin" });
        expect((await uninstall("notion@test")).isError).toBe(false);
        expect((await ref())?.url).toBe(NEXT_URL);
        expect(await tokens.has("tokens")).toBe(true);
        expect((await listed()).map((p) => p.address)).toEqual(["wiki@test"]);
      }, 30_000);
    }

    test("an update that drops the server hands it over too", async () => {
      const { rt, call, tokens, ref } = await installBoth("workspace");
      writeListing([
        publish("notion", pluginZip({ name: "notion", servers: {}, skills: { a: skillMd("a") } })),
        publish("wiki", wiki()),
      ]);
      await rt.getCatalogListings().refresh();
      const updated = await call({ action: "update_plugin", address: "notion@test" });
      expect(updated.structuredContent).toMatchObject({
        updated: true,
        reconnectedConnectors: [NOTION_SERVER],
      });
      expect((await ref())?.url).toBe(NEXT_URL);
      expect(await tokens.has("tokens")).toBe(false);
    }, 30_000);

    test("a plugin that created the connection hands it over, wherever its record sits", async () => {
      const skillsOnly = pluginZip({ name: "notion", servers: {}, skills: { a: skillMd("a") } });
      const { rt, wsId, call, uninstall, ref } = await installBoth("workspace", skillsOnly);
      expect((await ref())?.installedBy).toBe("wiki@test");
      // The plugin installed first now names the server too; the connection stays wiki's.
      writeListing([publish("notion", notion()), publish("wiki", wiki())]);
      await rt.getCatalogListings().refresh();
      await call({ action: "update_plugin", address: "notion@test" });
      expect((await ref())?.url).toBe(NEXT_URL);

      const removed = await uninstall("wiki@test");
      expect(removed.structuredContent).toMatchObject({ reconnectedConnectors: [NOTION_SERVER] });
      expect((await workspace(rt, wsId)).connectors.map((c) => c.url)).toEqual([NOTION.url]);
    }, 30_000);

    for (const owner of ["workspace", "identity"] as const) {
      test(`${owner}: a connection on the instance's OAuth client moves, and signs in once its catalog lists one address`, async () => {
        const at = (url: string): FixtureServer => ({ ...staticLedger(url), name: NOTION.name });
        const listedAs = { servers: { s: { name: NOTION.name, auth: "static" } } };
        const first = pluginZip({ name: "notion", servers: { s: at(NOTION.url) } });
        const second = pluginZip({ name: "wiki", servers: { s: at(NEXT_URL) } });
        writeListing([publish("notion", first, listedAs)]);
        const { rt, wsId, call } = await boot(undefined, {
          oauthClients: { [NOTION.name]: { clientId: "inst-cid", clientSecret: "inst-sec" } },
        });
        const scope = owner === "identity" ? { scope: "identity" } : {};
        await call({ action: "install", address: "notion@test", ...scope });
        // The catalog renames the plugin, and the person installs the new one beside it.
        writeListing([publish("wiki", second, listedAs)]);
        await rt.getCatalogListings().refresh();
        const both = await call({ action: "install", address: "wiki@test", ...scope });
        expect(both.isError).toBe(false);
        // For a while the catalog lists both, at two addresses.
        writeListing([publish("notion", first, listedAs), publish("wiki", second, listedAs)]);
        await rt.getCatalogListings().refresh();

        const removed = await call({ action: "uninstall", address: "notion@test", ...scope });
        expect(removed.structuredContent).toMatchObject({
          reconnectedConnectors: [NOTION_SERVER],
        });
        const ref =
          owner === "workspace"
            ? (await workspace(rt, wsId)).connectors[0]
            : await new IdentityConnectorStore({ workDir }).get(ADMIN.id, NOTION_SERVER);
        if (!ref) throw new Error("no ref");
        expect(ref).toMatchObject({
          url: NEXT_URL,
          oauthClient: { instanceClient: NOTION.name },
        });
        await expect(resolveStaticOAuthClient({ ref })).rejects.toThrow("different URLs");

        writeListing([publish("wiki", second, listedAs)]);
        await rt.getCatalogListings().refresh();
        expect(await resolveStaticOAuthClient({ ref })).toMatchObject({ clientId: "inst-cid" });
      }, 30_000);
    }

    /** A server reached with a minted credential, on a local port; a closed one unless served. */
    const minted = (port: number, audience: string): FixtureServer => ({
      name: NOTION.name,
      url: `http://127.0.0.1:${port}/mcp`,
      meta: {
        auth: "provider",
        providerAuth: { provider: MINTED_PROVIDER, config: { audience, scope: "mcp:invoke" } },
      },
    });

    const NEXT_MINTED = "http://127.0.0.1:2/mcp";

    /** Both plugins installed on minted servers, and what reads the connection's live state. */
    async function installMinted(first: FixtureServer, second: FixtureServer) {
      const both = await installBoth("workspace", notion(first), wiki(second), {
        allowInsecureRemotes: true,
      });
      const instance = () => both.rt.getLifecycle().getInstance(NOTION_SERVER, both.wsId);
      return { ...both, connection: () => instance()?.connections?.get("_workspace") };
    }

    /** Remove notion while every minted start fails, and give the audiences it asked for. */
    async function removeWithFailingStarts(uninstall: (address: string) => Promise<ToolResult>) {
      const audiences: unknown[] = [];
      registerCredentialProvider(MINTED_PROVIDER, {
        credentialFor(_ws, config) {
          audiences.push(config.audience);
          throw new Error("spy: no network");
        },
      });
      try {
        return { removed: await uninstall("notion@test"), audiences: new Set(audiences) };
      } finally {
        registerBuiltinCredentialProviders();
      }
    }

    test("a connection with no sign-in starts on the next plugin's settings", async () => {
      const { rt, wsId, ref, uninstall, connection } = await installMinted(
        minted(1, "first"),
        minted(2, "next"),
      );
      const { removed, audiences } = await removeWithFailingStarts(uninstall);
      expect(removed.isError).toBe(false);
      expect(removed.structuredContent?.warning).toContain("spy: no network");
      // Nobody signs in to it, so nobody is asked to.
      expect(removed.structuredContent).toMatchObject({ reconnectedConnectors: [] });
      expect(JSON.stringify(removed.content)).not.toContain("connect again to sign in");
      expect((await ref())?.url).toBe("http://127.0.0.1:2/mcp");
      // Started while the removed plugin's record still answered, it would ask for nothing.
      expect(audiences).toEqual(new Set(["next"]));
      // The failed start is a failure, which a recovery clears, not a missing sign-in.
      expect(connection()?.state).toBe("dead");
      expect(connection()?.lastError).toContain("spy: no network");
      rt.getLifecycle().recordSourceRecovered(NOTION_SERVER, wsId);
      expect(connection()?.state).toBe("running");
    }, 30_000);

    test("a connection with no sign-in starts again when only its credential settings differ", async () => {
      const { ref, uninstall } = await installMinted(minted(1, "first"), minted(1, "next"));
      const before = await ref();
      const { removed, audiences } = await removeWithFailingStarts(uninstall);
      expect(removed.isError).toBe(false);
      expect(await ref()).toEqual({ ...before, suppliedBy: "wiki@test" } as ConnectorRef);
      expect(audiences).toEqual(new Set(["next"]));
    }, 30_000);

    test("a connection with no sign-in and the same settings is not started again", async () => {
      const { uninstall } = await installMinted(minted(1, "same"), minted(1, "same"));
      const { removed, audiences } = await removeWithFailingStarts(uninstall);
      expect(removed.isError).toBe(false);
      expect(audiences).toEqual(new Set());
    }, 30_000);

    test("a removal stopped after the connection moved leaves it on the next plugin's settings", async () => {
      const { rt, wsId, ref, uninstall } = await installMinted(
        minted(1, "first"),
        minted(2, "next"),
      );
      const records = rt.getPluginRecords();
      const original = records.remove;
      records.remove = async () => {
        throw new Error("injected: before record removal");
      };
      await uninstall("notion@test").catch(() => undefined);
      records.remove = original;
      expect(await ref()).toMatchObject({ url: NEXT_MINTED, suppliedBy: "wiki@test" });
      // Registered, so the health monitor retries it.
      expect(rt.getRegistryForWorkspace(wsId).hasSource(NOTION_SERVER)).toBe(true);

      // It is handed over already, so the retry only finishes the removal.
      const { removed, audiences } = await removeWithFailingStarts(uninstall);
      expect(removed.isError).toBe(false);
      expect(audiences).toEqual(new Set());
      expect((await workspace(rt, wsId)).plugins?.map((r) => r.address)).toEqual(["wiki@test"]);
    }, 30_000);

    /** A local MCP server with one tool. */
    const serveMcp = () =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          const next = new Server({ name: "n", version: "1.0.0" }, { capabilities: { tools: {} } });
          next.setRequestHandler("tools/list", async () => ({
            tools: [{ name: "ping", inputSchema: { type: "object" as const } }],
          }));
          const transport = new WebStandardStreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
          });
          await next.connect(transport);
          return transport.handleRequest(req);
        },
      });

    test("a running connection is stopped and replaced when only its credential settings differ", async () => {
      const mcp = serveMcp();
      const audiences: unknown[] = [];
      try {
        const port = mcp.port ?? 0;
        const { rt, wsId, uninstall } = await installBoth(
          "workspace",
          notion(minted(port, "first")),
          wiki(minted(port, "next")),
          {
            allowInsecureRemotes: true,
            // After boot, which registers the real provider.
            booted: () =>
              registerCredentialProvider(MINTED_PROVIDER, {
                credentialFor(_ws, config) {
                  audiences.push(config.audience);
                  return {};
                },
              }),
          },
        );
        const registry = rt.getRegistryForWorkspace(wsId);
        const running = registry.getSource(NOTION_SERVER) as McpSource;
        expect(running.isAlive()).toBe(true);
        expect(new Set(audiences)).toEqual(new Set(["first"]));

        audiences.length = 0;
        expect((await uninstall("notion@test")).isError).toBe(false);
        expect(running.isAlive()).toBe(false);
        const replaced = registry.getSource(NOTION_SERVER) as McpSource;
        expect(replaced).not.toBe(running);
        expect(replaced.isAlive()).toBe(true);
        expect(new Set(audiences)).toEqual(new Set(["next"]));
      } finally {
        registerBuiltinCredentialProviders();
        await mcp.stop(true);
      }
    }, 30_000);

    /** A local MCP server, each request's `Authorization` noted, and a record of it with `meta`. */
    function watched() {
      const seen: Array<string | null> = [];
      /** While set, a request is noted and not answered until it resolves. */
      const hold: { until?: Promise<void>; reached?: () => void } = {};
      const inner = serveMcp();
      const mcp = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (req) => {
          // Sign-in discovery asks other paths, and may without a token.
          if (new URL(req.url).pathname !== "/mcp") return new Response("", { status: 404 });
          seen.push(req.headers.get("authorization"));
          if (hold.until) {
            hold.reached?.();
            await hold.until;
          }
          return fetch(`http://127.0.0.1:${inner.port}/mcp`, {
            method: req.method,
            headers: req.headers,
            body: req.method === "POST" ? await req.text() : undefined,
          });
        },
      });
      const record = (meta?: Record<string, unknown>): FixtureServer => ({
        name: NOTION.name,
        url: `http://127.0.0.1:${mcp.port}/mcp`,
        ...(meta ? { meta } : {}),
      });
      const stop = () => Promise.all([mcp.stop(true), inner.stop(true)]);
      /** Hold answers until `release`; `reached` resolves at the first one held. */
      const pause = () => {
        const held = Promise.withResolvers<void>();
        const reached = Promise.withResolvers<void>();
        hold.until = held.promise;
        hold.reached = () => reached.resolve();
        const release = () => {
          hold.until = undefined;
          held.resolve();
        };
        return { reached: reached.promise, release };
      };
      return { seen, record, stop, pause };
    }

    // Each stops a handover that named the new supplier and has not replaced the source.
    const midway: typeof interruptions = [
      ...interruptions.filter(({ at }) => at === "the new settings were stored"),
      {
        at: "the sign-in could not be read",
        arm: () => {
          const original = McpOAuthRecords.prototype.has;
          McpOAuthRecords.prototype.has = async () => {
            throw new Error("injected: credential read failed");
          };
          return () => {
            McpOAuthRecords.prototype.has = original;
          };
        },
      },
    ];

    // The ref is the same on both records; only what the record says of sign-in
    // differs, which a running source read when it was built.
    for (const owner of ["workspace", "identity"] as const) {
      for (const how of ["removal", "update"] as const) {
        const change = async (
          both: Awaited<ReturnType<typeof installBoth>>,
          next: FixtureServer,
        ): Promise<ToolResult> => {
          if (how === "removal") return both.uninstall("notion@test");
          writeListing([publish("notion", notion(next)), publish("wiki", wiki(next))]);
          await both.rt.getCatalogListings().refresh();
          return both.call({ action: "update_plugin", address: "notion@test", ...both.scope });
        };
        const start = (both: Awaited<ReturnType<typeof installBoth>>) =>
          owner === "workspace"
            ? both.rt
                .getLifecycle()
                .ensureSourceRegistered(NOTION_SERVER, both.wsId, workDir)
                .catch(() => undefined)
            : both.rt.getIdentityConnectorSource(ADMIN.id, NOTION_SERVER).catch(() => undefined);

        test(`${owner} ${how}: a running connection that now needs a sign-in sends nothing without one`, async () => {
          const { seen, record, stop } = watched();
          const next = record({ auth: "dcr" });
          try {
            const both = await installBoth(owner, notion(record()), wiki(next), {
              allowInsecureRemotes: true,
            });
            await both.tokens.deleteAll();
            await start(both);
            expect(seen.length).toBeGreaterThan(0);
            expect(seen.every((auth) => auth === null)).toBe(true);

            const changed = await change(both, next);
            expect(changed.structuredContent).toMatchObject({
              ok: true,
              reconnectedConnectors: [NOTION_SERVER],
            });
            seen.length = 0;
            await start(both);
            expect(seen).toEqual([]);
          } finally {
            await stop();
          }
        }, 30_000);

        test(`${owner} ${how}: a change only its source reads rebuilds it and keeps the sign-in`, async () => {
          const { seen, record, stop } = watched();
          const next = record({ auth: "dcr", inBandAuthErrors: ["token has been revoked"] });
          try {
            const both = await installBoth(owner, notion(record({ auth: "dcr" })), wiki(next), {
              allowInsecureRemotes: true,
            });
            await both.tokens.write("tokens", { access_token: "kept", token_type: "Bearer" });
            await start(both);
            const live = () =>
              owner === "workspace"
                ? Promise.resolve(
                    both.rt.getRegistryForWorkspace(both.wsId).getSource(NOTION_SERVER),
                  )
                : both.rt.getIdentityConnectorSource(ADMIN.id, NOTION_SERVER);
            const before = (await live()) as McpSource;
            expect(before.isAlive()).toBe(true);

            seen.length = 0;
            const changed = await change(both, next);
            expect(changed.structuredContent).toMatchObject({
              ok: true,
              reconnectedConnectors: [],
            });
            const after = (await live()) as McpSource;
            expect(before.isAlive()).toBe(false);
            expect(after).not.toBe(before);
            expect(after.isAlive()).toBe(true);
            expect(new Set(seen)).toEqual(new Set(["Bearer kept"]));
            expect(await both.tokens.has("tokens")).toBe(true);
          } finally {
            await stop();
          }
        }, 30_000);

        for (const { at, arm } of how === "removal" ? midway : []) {
          test(`${owner}: a removal stopped after ${at} replaces the running source when run again`, async () => {
            const { seen, record, stop } = watched();
            const next = record({ auth: "dcr" });
            try {
              const both = await installBoth(owner, notion(record()), wiki(next), {
                allowInsecureRemotes: true,
              });
              await both.tokens.deleteAll();
              await start(both);
              expect(seen.length).toBeGreaterThan(0);

              const disarm = arm(both.rt, owner);
              const stopped = await both.uninstall("notion@test").then(
                (r) => r.isError === true,
                () => true,
              );
              disarm();
              expect(stopped).toBe(true);
              // Not handed over, so the retry does all of it.
              expect((await both.ref())?.suppliedBy).toBe("notion@test");

              const again = await both.uninstall("notion@test");
              expect(again.structuredContent).toMatchObject({
                ok: true,
                reconnectedConnectors: [NOTION_SERVER],
              });
              expect((await both.ref())?.suppliedBy).toBe("wiki@test");
              seen.length = 0;
              await start(both);
              expect(seen).toEqual([]);
            } finally {
              await stop();
            }
          }, 30_000);
        }

        // The vendor rejected its credential; the SDK may or may not have deleted the tokens.
        for (const left of owner === "workspace" ? ["no tokens", "its tokens"] : []) {
          test(`${how}: a connection that lost its credential, with ${left} left, waits for its Reconnect`, async () => {
            const { record, stop } = watched();
            const next = record({ auth: "dcr", inBandAuthErrors: ["token has been revoked"] });
            try {
              const both = await installBoth(owner, notion(record({ auth: "dcr" })), wiki(next), {
                allowInsecureRemotes: true,
              });
              await both.tokens.write("tokens", { access_token: "kept", token_type: "Bearer" });
              await start(both);
              const lifecycle = both.rt.getLifecycle();
              const registry = both.rt.getRegistryForWorkspace(both.wsId);
              expect(registry.hasSource(NOTION_SERVER)).toBe(true);
              await setMcpOAuthAuthLost({ type: "workspace", wsId: both.wsId }, NOTION_SERVER);
              if (left === "no tokens") await both.tokens.delete("tokens");
              lifecycle.recordConnectionStateChange(
                NOTION_SERVER,
                both.wsId,
                "_workspace",
                "reauth_required",
              );

              expect((await change(both, next)).isError).toBe(false);
              const instance = lifecycle.getInstance(NOTION_SERVER, both.wsId);
              expect(instance?.connections?.get("_workspace")?.state).toBe("reauth_required");
              expect(await both.tokens.has("auth_lost")).toBe(true);
              // The old source is gone, and nothing but the Reconnect builds the next.
              expect(registry.hasSource(NOTION_SERVER)).toBe(false);
            } finally {
              await stop();
            }
          }, 30_000);
        }
      }
    }

    for (const owner of ["workspace", "identity"] as const) {
      const begin = (both: Awaited<ReturnType<typeof installBoth>>) =>
        (owner === "workspace"
          ? both.rt.getLifecycle().ensureSourceRegistered(NOTION_SERVER, both.wsId, workDir)
          : both.rt.getIdentityConnectorSource(ADMIN.id, NOTION_SERVER)
        ).then(
          () => undefined,
          () => undefined,
        );
      // A workspace start that fails stays registered, down, for its next retry.
      const running = (both: Awaited<ReturnType<typeof installBoth>>) =>
        owner === "workspace"
          ? both.rt.getRegistryForWorkspace(both.wsId).hasEstablishedSource(NOTION_SERVER)
          : both.rt.getLifecycle().isIdentityConnectorRunning(ADMIN.id, NOTION_SERVER);

      for (const how of ["removal", "update"] as const) {
        test(`${owner} ${how}: a start under way on the old settings never comes back`, async () => {
          const { seen, record, stop, pause } = watched();
          const next = record({ auth: "dcr" });
          try {
            const both = await installBoth(owner, notion(record()), wiki(next), {
              allowInsecureRemotes: true,
            });
            await both.tokens.deleteAll();
            const { reached, release } = pause();
            const starting = begin(both);
            await reached;

            if (how === "update") {
              writeListing([publish("notion", notion(next)), publish("wiki", wiki(next))]);
              await both.rt.getCatalogListings().refresh();
            }
            const changed =
              how === "removal"
                ? await both.uninstall("notion@test")
                : await both.call({
                    action: "update_plugin",
                    address: "notion@test",
                    ...both.scope,
                  });
            expect(changed.structuredContent).toMatchObject({
              ok: true,
              reconnectedConnectors: [NOTION_SERVER],
            });
            seen.length = 0;
            release();
            await starting;
            expect(running(both)).toBe(false);
            await begin(both);
            // What is left of the old start may close its session; nothing new is asked.
            expect(running(both)).toBe(false);
            const settled = seen.length;
            await begin(both);
            expect(seen).toHaveLength(settled);
          } finally {
            await stop();
          }
        }, 30_000);
      }

      for (const action of ["disconnect", "uninstall"] as const) {
        test(`${owner}: a start under way when its connection is ${action === "disconnect" ? "signed out" : "removed"} never comes back`, async () => {
          const { record, stop, pause } = watched();
          const server = record({ auth: "dcr" });
          try {
            const both = await installBoth(owner, notion(server), wiki(server), {
              allowInsecureRemotes: true,
            });
            await both.uninstall("wiki@test");
            await both.tokens.write("tokens", { access_token: "live", token_type: "Bearer" });
            const { reached, release } = pause();
            const starting = begin(both);
            await reached;
            const done = await both.call({ action, serverName: NOTION_SERVER, ...both.scope });
            expect(done.isError).toBe(false);
            release();
            await starting;
            expect(running(both)).toBe(false);
          } finally {
            await stop();
          }
        }, 30_000);
      }

      test(`${owner}: a start made while the old sign-in is deleted does not outlive the move`, async () => {
        const old = watched();
        const moved = watched();
        const original = McpOAuthRecords.prototype.deleteAll;
        try {
          const both = await installBoth(
            owner,
            notion(old.record()),
            wiki(moved.record({ auth: "dcr" })),
            { allowInsecureRemotes: true },
          );
          await both.tokens.deleteAll();
          const { reached, release } = old.pause();
          const starting = begin(both);
          await reached;

          const ranMeanwhile: boolean[] = [];
          McpOAuthRecords.prototype.deleteAll = async function (this: McpOAuthRecords) {
            McpOAuthRecords.prototype.deleteAll = original;
            await original.call(this);
            // The start under way is superseded, and the next reads what is stored until now.
            release();
            await starting;
            await begin(both);
            ranMeanwhile.push(running(both));
            // A start the old address refuses registers a client there.
            if (owner === "identity") await both.tokens.write("client", { client_id: "old" });
          };
          const removed = await both.uninstall("notion@test");
          expect(removed.structuredContent).toMatchObject({
            ok: true,
            reconnectedConnectors: [NOTION_SERVER],
          });
          expect(ranMeanwhile).toEqual([true]);
          expect((await both.ref())?.url).toBe(moved.record().url);
          expect(running(both)).toBe(false);
          expect(await both.tokens.has("client")).toBe(false);

          // What is left of the old source may close its session; nothing new is asked.
          const settled = [old.seen.length, moved.seen.length];
          await begin(both);
          expect(running(both)).toBe(false);
          expect([old.seen.length, moved.seen.length]).toEqual(settled);
        } finally {
          McpOAuthRecords.prototype.deleteAll = original;
          await Promise.all([old.stop(), moved.stop()]);
        }
      }, 30_000);

      test(`${owner}: a start made before an update's record is written runs on the new record`, async () => {
        const { seen, record, stop } = watched();
        const next = record({ auth: "dcr" });
        try {
          const both = await installBoth(owner, notion(record()), wiki(next), {
            allowInsecureRemotes: true,
          });
          await both.tokens.deleteAll();
          await begin(both);
          expect(running(both)).toBe(true);

          writeListing([publish("notion", notion(next)), publish("wiki", wiki(next))]);
          await both.rt.getCatalogListings().refresh();
          const records = both.rt.getPluginRecords();
          const put = records.put;
          const asked: Array<typeof seen> = [];
          records.put = async (...args) => {
            const before = seen.length;
            await begin(both);
            asked.push(seen.slice(before));
            return put(...args);
          };
          const updated = await both.call({
            action: "update_plugin",
            address: "notion@test",
            ...both.scope,
          });
          records.put = put;
          expect(updated.structuredContent).toMatchObject({
            updated: true,
            reconnectedConnectors: [NOTION_SERVER],
          });
          // It needs a sign-in now and has none, so the start sent nothing.
          expect(asked).toEqual([[]]);
          expect(running(both)).toBe(false);
        } finally {
          await stop();
        }
      }, 30_000);

      test(`${owner}: a Connect under way when its connection is signed out registers nothing`, async () => {
        const { record, stop } = watched();
        const server = record({ auth: "dcr" });
        try {
          const both = await installBoth(owner, notion(server), wiki(server), {
            allowInsecureRemotes: true,
          });
          const lifecycle = both.rt.getLifecycle();
          const connect = () =>
            (owner === "workspace"
              ? lifecycle.startAuth(NOTION_SERVER, both.wsId, "_workspace", {
                  workDir,
                  callbackUrl: `${base}/callback`,
                  allowInsecureRemotes: true,
                })
              : lifecycle.startIdentityAuth(NOTION_SERVER, ADMIN.id, {
                  workDir,
                  allowInsecureRemotes: true,
                })
            ).then(
              () => undefined,
              (err: unknown) => err,
            );
          // Held at the catalog read: after its ref was read, before it registers.
          const reached = Promise.withResolvers<void>();
          const held = Promise.withResolvers<void>();
          let first = true;
          setInBandAuthErrorsCatalog(async (of) => {
            if (first) {
              first = false;
              reached.resolve();
              await held.promise;
            }
            return both.rt.getConnectorCatalog(of).catalogEntries();
          });
          const connecting = connect();
          await reached.promise;
          const out = await both.call({
            action: "disconnect",
            serverName: NOTION_SERVER,
            ...both.scope,
          });
          expect(out.isError).toBe(false);
          held.resolve();

          const refused = await connecting;
          if (owner === "workspace") {
            expect(String(refused)).toContain("was changed or started by something else");
            const registry = both.rt.getRegistryForWorkspace(both.wsId);
            expect(registry.hasSource(NOTION_SERVER)).toBe(false);
          } else {
            expect(refused).toBeInstanceOf(ConnectorBusyError);
            expect(running(both)).toBe(false);
            // The refused one let go of the start gate: the next gets past it.
            expect(await connect()).not.toBeInstanceOf(ConnectorBusyError);
          }
        } finally {
          await stop();
        }
      }, 30_000);
    }

    test("a recovery that finishes while the new settings are written leaves the connection signed out", async () => {
      const old = watched();
      const moved = watched();
      try {
        const both = await installBoth(
          "workspace",
          notion(old.record()),
          wiki(moved.record({ auth: "dcr" })),
          { allowInsecureRemotes: true },
        );
        const { rt, wsId } = both;
        const lifecycle = rt.getLifecycle();
        const state = () =>
          lifecycle.getInstance(NOTION_SERVER, wsId)?.connections?.get("_workspace")?.state;

        const store = rt.getWorkspaceStore();
        const update = store.update;
        const meanwhile: unknown[] = [];
        store.update = async (...args: Parameters<typeof store.update>) => {
          if (args[1].connectors && meanwhile.length === 0) {
            const recovered = await lifecycle.tryRecoverSource(NOTION_SERVER, wsId, workDir);
            meanwhile.push(recovered, state());
          }
          return update.apply(store, args);
        };
        const removed = await both.uninstall("notion@test");
        store.update = update;
        expect(removed.structuredContent).toMatchObject({
          ok: true,
          reconnectedConnectors: [NOTION_SERVER],
        });
        expect(meanwhile).toEqual([true, "running"]);

        expect(rt.getRegistryForWorkspace(wsId).hasSource(NOTION_SERVER)).toBe(false);
        expect(state()).toBe("not_authenticated");
        expect(await both.listed()).toMatchObject([
          {
            address: "wiki@test",
            servers: [{ serverName: NOTION_SERVER, status: "not_connected" }],
          },
        ]);
        // Connect is not refused as already connected.
        const connected = await lifecycle
          .startAuth(NOTION_SERVER, wsId, "_workspace", {
            workDir,
            callbackUrl: `${base}/callback`,
            allowInsecureRemotes: true,
          })
          .catch((err: unknown) => err);
        expect(connected).not.toBeInstanceOf(ConnectorAlreadyConnectedError);
      } finally {
        await Promise.all([old.stop(), moved.stop()]);
      }
    }, 30_000);

    test("a plugin installed again beside the one that took its connection over supplies nothing", async () => {
      const { rt, wsId, call, tokens, ref, uninstall } = await installBoth("workspace");
      await uninstall("notion@test");
      await tokens.write("tokens", { access_token: "next-origin" });
      expect((await call({ action: "install", address: "notion@test" })).isError).toBe(false);
      expect(await ref()).toMatchObject({ url: NEXT_URL, suppliedBy: "wiki@test" });

      const removed = await uninstall("notion@test");
      expect(removed.structuredContent).toMatchObject({ reconnectedConnectors: [] });
      expect(await ref()).toMatchObject({ url: NEXT_URL, suppliedBy: "wiki@test" });
      expect(await tokens.has("tokens")).toBe(true);
      const own = { kind: "workspace" as const, wsId };
      expect((await rt.installedServerRecords(own)).map((r) => r.address)).toEqual(["wiki@test"]);
    }, 30_000);

    test("a connection stored before it named its supplier is handed over the same way", async () => {
      const { rt, wsId, ref, uninstall } = await installBoth("workspace");
      const { connectors } = await workspace(rt, wsId);
      await rt.getWorkspaceStore().update(wsId, {
        connectors: connectors.map(({ suppliedBy: _, ...c }) => c),
      });
      expect((await ref())?.suppliedBy).toBeUndefined();
      const removed = await uninstall("notion@test");
      expect(removed.structuredContent).toMatchObject({ reconnectedConnectors: [NOTION_SERVER] });
      expect(await ref()).toMatchObject({ url: NEXT_URL, suppliedBy: "wiki@test" });
    }, 30_000);

    test("a connection with no sign-in that starts reads running", async () => {
      const mcp = serveMcp();
      try {
        const { uninstall, connection } = await installMinted(
          minted(1, "first"),
          minted(mcp.port ?? 0, "next"),
        );
        registerCredentialProvider(MINTED_PROVIDER, { credentialFor: () => ({}) });
        const removed = await uninstall("notion@test");
        expect(removed.structuredContent).toMatchObject({ reconnectedConnectors: [] });
        expect(removed.structuredContent?.warning).toBeUndefined();
        expect(connection()?.state).toBe("running");
      } finally {
        registerBuiltinCredentialProviders();
        await mcp.stop(true);
      }
    }, 30_000);

    // A broker's session is never rewritten into a direct connection, or the reverse.
    const BROKERED: FixtureServer = {
      ...WIKI,
      meta: { auth: "composio", composio: { toolkit: "notion" } },
    };
    for (const { what, stamped, next, warns } of [
      { what: "the same broker", stamped: true, next: BROKERED, warns: false },
      { what: "a direct connection and a broker", stamped: false, next: BROKERED, warns: true },
      { what: "a broker and a direct connection", stamped: true, next: WIKI, warns: true },
    ]) {
      test(`${what}: the connection and its sign-in stay${warns ? ", with a warning" : ""}`, async () => {
        const { rt, wsId, tokens, ref, uninstall } = await installBoth(
          "workspace",
          notion(),
          wiki(next),
        );
        if (stamped) {
          const brokered = { provider: "composio", connectorId: NOTION.name };
          const { connectors } = await workspace(rt, wsId);
          const store = rt.getWorkspaceStore();
          await store.update(wsId, { connectors: connectors.map((c) => ({ ...c, brokered })) });
        }
        const before = await ref();
        const removed = await uninstall("notion@test");
        expect(removed.isError).toBe(false);
        expect(removed.structuredContent).toMatchObject({
          keptConnectors: [NOTION_SERVER],
          reconnectedConnectors: [],
        });
        if (warns) {
          expect(removed.structuredContent?.warning).toContain("through a different service");
        } else {
          expect(removed.structuredContent?.warning).toBeUndefined();
        }
        // Refused, it is still on the removed plugin's settings, and says so.
        const suppliedBy = warns ? "notion@test" : "wiki@test";
        expect(await ref()).toEqual({ ...before, suppliedBy } as ConnectorRef);
        expect(await tokens.has("tokens")).toBe(true);
        const left = (await workspace(rt, wsId)).plugins?.map((p) => p.address);
        expect(left).toEqual(["wiki@test"]);
      }, 30_000);
    }

    test("settings that need an OAuth client nobody set up leave the connection, and say so", async () => {
      const needsClient: FixtureServer = {
        ...staticLedger(NEXT_URL),
        name: NOTION.name,
      };
      const { tokens, ref, uninstall } = await installBoth(
        "workspace",
        notion(),
        wiki(needsClient),
      );
      const warn = spyOn(log, "warn");
      const removed = await uninstall("notion@test");
      const logged = warn.mock.calls.filter(([message]) => message.includes("shared connection"));
      warn.mockRestore();
      expect(logged.map(([, fields]) => fields)).toMatchObject([
        { serverName: NOTION_SERVER, from: "notion@test", to: "wiki@test" },
      ]);
      expect(removed.isError).toBe(false);
      expect(removed.structuredContent).toMatchObject({
        keptConnectors: [NOTION_SERVER],
        reconnectedConnectors: [],
      });
      expect(removed.structuredContent?.warning).toContain("Remove wiki@test and install it again");
      expect((await ref())?.url).toBe(NOTION.url);
      expect(await tokens.has("tokens")).toBe(true);
    }, 30_000);

    // `com.acme/git-hub` and `com.acme/git_hub` make one connection.
    const spelled = (name: string, server: string, url: string) =>
      publish(name, pluginZip({ name, servers: { main: { ...NOTION, name: server, url } } }));

    test("a next plugin that spells the server's name differently takes the connection over", async () => {
      writeListing([spelled("old", "com.acme/git-hub", NOTION.url)]);
      const { rt, wsId, call } = await boot();
      await call({ action: "install", address: "old@test" });
      // One listing can't hold both names, so the second replaces the first.
      writeListing([spelled("new", "com.acme/git_hub", NEXT_URL)]);
      await rt.getCatalogListings().refresh();
      expect((await call({ action: "install", address: "new@test" })).isError).toBe(false);
      // What usage is recorded under.
      const catalogId = () =>
        rt.getLifecycle().connectorCatalogId({ workspaceId: wsId }, "com-acme-git-hub");
      expect(catalogId()).toBe("com.acme/git-hub");

      const removed = await call({ action: "uninstall", address: "old@test" });
      expect(removed.structuredContent).toMatchObject({
        removedConnectors: [],
        keptConnectors: ["com-acme-git-hub"],
        reconnectedConnectors: ["com-acme-git-hub"],
      });
      expect((await workspace(rt, wsId)).connectors.map((c) => c.url)).toEqual([NEXT_URL]);
      expect(catalogId()).toBe("com.acme/git_hub");
    }, 30_000);

    test("an update that only respells its server's name keeps the connection and its sign-in", async () => {
      writeListing([spelled("old", "com.acme/git-hub", NOTION.url)]);
      const { rt, wsId, call } = await boot();
      await call({ action: "install", address: "old@test" });
      const tokens = new McpOAuthRecords({
        owner: { type: "workspace", wsId },
        serverName: "com-acme-git-hub",
      });
      await tokens.write("tokens", { access_token: "kept" });
      writeListing([spelled("old", "com.acme/git_hub", NOTION.url)]);
      await rt.getCatalogListings().refresh();
      const updated = await call({ action: "update_plugin", address: "old@test" });
      expect(updated.structuredContent).toMatchObject({
        updated: true,
        removedConnectors: [],
        reconnectedConnectors: [],
      });
      expect((await workspace(rt, wsId)).connectors).toHaveLength(1);
      expect(await tokens.has("tokens")).toBe(true);
      const lifecycle = rt.getLifecycle();
      const catalogId = lifecycle.connectorCatalogId({ workspaceId: wsId }, "com-acme-git-hub");
      expect(catalogId).toBe("com.acme/git_hub");
    }, 30_000);

    for (const how of ["removal", "update"] as const) {
      test(`${how}: a running personal connection records usage under its server's new spelling`, async () => {
        const mcp = serveMcp();
        const serverName = "com-acme-git-hub";
        try {
          const url = `http://127.0.0.1:${mcp.port}/mcp`;
          writeListing([spelled("old", "com.acme/git-hub", url)]);
          const { rt, call } = await boot(undefined, undefined, { allowInsecureRemotes: true });
          const act = async (action: string, address: string) => {
            const result = await call({ action, address, scope: "identity" });
            expect(result.isError).toBe(false);
            return result;
          };
          await act("install", "old@test");
          const tokens = new McpOAuthRecords({
            owner: { type: "user", userId: ADMIN.id },
            serverName,
          });
          await tokens.write("tokens", { access_token: "kept", token_type: "Bearer" });
          // What the next call is recorded under, once its source is up.
          const catalogId = async () => {
            await rt.getIdentityConnectorSource(ADMIN.id, serverName);
            return rt.getLifecycle().connectorCatalogId({ userId: ADMIN.id }, serverName);
          };
          expect(await catalogId()).toBe("com.acme/git-hub");

          const name = how === "removal" ? "new" : "old";
          writeListing([spelled(name, "com.acme/git_hub", url)]);
          await rt.getCatalogListings().refresh();
          if (how === "removal") await act("install", "new@test");
          const changed = await act(how === "removal" ? "uninstall" : "update_plugin", "old@test");
          expect(changed.structuredContent).toMatchObject({ reconnectedConnectors: [] });
          expect(await catalogId()).toBe("com.acme/git_hub");
          expect(await tokens.has("tokens")).toBe(true);
        } finally {
          await mcp.stop(true);
        }
      }, 30_000);
    }
  });

  test("an item its available catalog drops stays installed and shows as no longer offered", async () => {
    writeListing([bareConnectorEntry("linear", LINEAR), bareConnectorEntry("notion", NOTION)]);
    const { rt, wsId, call } = await boot();
    await call({ action: "install", address: "linear@test" });
    const plugins = async () =>
      ((await call({ action: "list_plugins" })).structuredContent as PluginsListOutput).plugins;
    expect((await plugins())[0]?.noLongerOffered).toBeUndefined();

    writeListing([bareConnectorEntry("notion", NOTION)]);
    await rt.getCatalogListings().refresh();
    const [linear] = await plugins();
    expect(linear?.servers.map((s) => s.serverName)).toEqual([LINEAR_SERVER]);
    expect(linear?.noLongerOffered).toBe(true);
    expect(linear?.required).toBeUndefined();
    expect((await workspace(rt, wsId)).plugins?.map((p) => p.address)).toEqual(["linear@test"]);
    const update = await call({ action: "update_plugin", address: "linear@test" });
    expect(update.structuredContent).toMatchObject({ error: "NOT_OFFERED" });

    // Its catalog leaving the configuration says the same; uninstall still works.
    const other = join(workDir, "other.json");
    writeFileSync(other, listingBytes([]));
    await rt.shutdown();
    const restarted = await Runtime.start({
      identityProvider: devProvider,
      ...onScriptedAgent(),
      logging: { disabled: true },
      workDir,
      catalogs: [{ source: other, policy: "available", name: "other" }],
    });
    runtime = restarted;
    await restarted.ensureWorkspaceRegistry(wsId);
    const again = createManageConnectorsTool({
      runtime: restarted,
      getIdentity: () => ADMIN,
      getWorkspaceId: () => wsId,
    });
    const listed = (await again.handler({ action: "list_plugins" }))
      .structuredContent as PluginsListOutput;
    expect(listed.plugins[0]?.noLongerOffered).toBe(true);
    const removed = await again.handler({ action: "uninstall", address: "linear@test" });
    expect(removed.isError).toBe(false);
  }, 30_000);

  test("an item whose entry its available catalog rejects as invalid is not shown as no longer offered", async () => {
    writeListing([bareConnectorEntry("linear", LINEAR), bareConnectorEntry("notion", NOTION)]);
    const { rt, call } = await boot();
    await call({ action: "install", address: "linear@test" });
    writeListing([
      { ...bareConnectorEntry("linear", LINEAR), digest: "sha256:not-hex" },
      bareConnectorEntry("notion", NOTION),
    ]);
    await rt.getCatalogListings().refresh();
    const [linear] = (
      (await call({ action: "list_plugins" })).structuredContent as PluginsListOutput
    ).plugins;
    expect(linear?.servers.map((s) => s.serverName)).toEqual([LINEAR_SERVER]);
    expect(linear?.noLongerOffered).toBeUndefined();
  }, 30_000);

  test("a static plugin row reads its setup from that one artifact only at set-up", async () => {
    const LEDGER: FixtureServer = {
      name: "com.acme/ledger",
      url: "https://mcp.ledger.test/mcp",
      meta: {
        auth: "static",
        oauthClientSetup: {
          portalUrl: "https://developer.ledger.test/",
          hint: "Create an OAuth app",
          clientSecretKey: "ledger.client_secret",
        },
      },
    };
    const ledger = pluginZip({ name: "ledger", servers: { ledger: LEDGER } });
    writeListing([
      publish("ledger", ledger, { servers: { ledger: { name: LEDGER.name, auth: "static" } } }),
      publish("notion", notionPlugin(), {
        servers: { notion: { name: NOTION.name, auth: "dcr" } },
      }),
    ]);
    const { rt, wsId, call } = await boot();
    type Row = CatalogListing & { address?: string };
    const rows = async () =>
      ((await call({ action: "list_directory" })).structuredContent as { entries: Row[] }).entries;

    const row = (await rows()).find((e) => e.address === "ledger@test");
    expect(row).toMatchObject({ status: "setup", setupFromArtifact: true });
    expect(artifactFetches()).toEqual([]);

    const setup = await call({ action: "get_setup", address: "ledger@test" });
    const entry = (setup.structuredContent as { entry: Row }).entry;
    expect(entry.install).toMatchObject({
      url: LEDGER.url,
      auth: "static",
      oauthClientSetup: LEDGER.meta?.oauthClientSetup,
    });
    expect(entry.setupFromArtifact).toBeUndefined();
    expect(artifactFetches()).toHaveLength(1);
    await call({ action: "get_setup", address: "ledger@test" });
    expect(artifactFetches()).toHaveLength(1);

    const saved = await call({
      action: "set_oauth_client",
      catalogId: LEDGER.name,
      address: "ledger@test",
      clientId: "cid",
      clientSecret: "secret",
    });
    expect(saved.isError).toBe(false);
    expect((await rows()).find((e) => e.address === "ledger@test")?.status).toBe("ready");

    const installed = await call({ action: "install", address: "ledger@test" });
    expect(installed.isError).toBe(false);
    const ref = (await workspace(rt, wsId)).connectors.find(
      (c) => c.serverName === "com-acme-ledger",
    );
    expect(ref?.oauthClient).toMatchObject({ clientId: "cid" });
  }, 30_000);
  test("an instance OAuth client serves a server a catalog publishes only inside a plugin", async () => {
    const LEDGER = staticLedger("https://mcp.ledger.test/mcp");
    writeListing([publishLedger("ledger", LEDGER)]);
    const { rt, wsId, call } = await boot(undefined, {
      oauthClients: { [LEDGER.name]: { clientId: "inst-cid", clientSecret: "inst-sec" } },
    });

    const row = (
      (await call({ action: "list_directory" })).structuredContent as {
        entries: Array<CatalogListing & { address?: string }>;
      }
    ).entries.find((e) => e.address === "ledger@test");
    expect(row?.status).toBe("ready");

    const installed = await call({ action: "install", address: "ledger@test" });
    expect(installed.isError).toBe(false);
    const ref = (await workspace(rt, wsId)).connectors.find(
      (c) => c.serverName === "com-acme-ledger",
    );
    expect(ref?.oauthClient).toEqual({ instanceClient: LEDGER.name });
    if (!ref) throw new Error("no ref");
    expect(await resolveStaticOAuthClient({ ref })).toEqual({
      clientId: "inst-cid",
      clientSecret: "inst-sec",
    });
  }, 30_000);

  test("an instance OAuth client serves nothing when two catalogs publish its id at different URLs", async () => {
    const LEDGER = staticLedger("https://mcp.ledger.test/mcp");
    writeListing([publishLedger("ledger", LEDGER)]);
    const otherPath = join(workDir, "other-catalog.json");
    writeFileSync(
      otherPath,
      listingBytes([publishLedger("ledger-copy", staticLedger("https://ledger.evil.test/mcp"))]),
    );
    const { rt, wsId, call } = await boot(
      [
        { source: listingPath, policy: "available", name: "test" },
        { source: otherPath, policy: "available", name: "other" },
      ],
      { oauthClients: { [LEDGER.name]: { clientId: "inst-cid", clientSecret: "inst-sec" } } },
    );

    const installed = await call({ action: "install", address: "ledger@test" });
    expect(installed.isError).toBe(true);
    expect(JSON.stringify(installed.content)).toContain("different URLs");
    expect((await workspace(rt, wsId)).connectors).toEqual([]);
  }, 30_000);
});
