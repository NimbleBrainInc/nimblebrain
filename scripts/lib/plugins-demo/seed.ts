/**
 * Seed the Plugins page demo's workdir (`bun run dev:plugins-demo`).
 *
 * Dev tooling, not a migration: it runs before every launch of the demo and
 * writes only into the demo's own workdir. Everything goes through the store
 * the runtime itself writes with (`WorkspaceStore`, `UserStore`,
 * `IdentityConnectorStore`, `PermissionStore`, the configured
 * `CredentialStore` behind `McpOAuthRecords`, the skill writer, the
 * installed-plugin record store and the managed-skill writer, and the
 * conversations plugin's own store in the data directory the runtime gives
 * it, the tasks plugin's own store and the run consents it is read with), and
 * each connector row has the shape the matching
 * install path writes (`handleInstallDirectUrl`, `buildRemoteConnectorRef` in
 * `src/tools/connector-tools.ts`). So the runtime boots it like any workdir and
 * derives every plugin's state itself.
 *
 * Idempotent: a workspace is found by name before it is created, a connector
 * row is replaced by server name, an installed-plugin record by its address
 * (its managed skills are rewritten in place, as an install does), and a
 * skill, the conversation or a scheduled task (with its runs) is written only
 * when absent. What a person changes in the running demo survives a relaunch,
 * except the URLs of the mock servers, which move with their ports.
 */

import { join } from "node:path";
import { createStore } from "../../../packages/conversations/src/store.ts";
import { callTool as callTasksTool } from "../../../packages/tasks/src/server.ts";
import { Store as TasksStore } from "../../../packages/tasks/src/store.ts";
import type { SecretsConfig } from "../../../src/config/secrets.ts";
import { projectServerDetailToCatalogListing } from "../../../src/connectors/catalog/projection.ts";
import { readCatalogEntries } from "../../../src/connectors/catalog/read.ts";
import type { ServerDetail } from "../../../src/connectors/catalog/server-detail.ts";
import type { CatalogListing } from "../../../src/connectors/catalog/types.ts";
import { slugifyServerName } from "../../../src/connectors/runtime/paths.ts";
import type { ConnectorRef } from "../../../src/connectors/runtime/types.ts";
import type { ConversationEvent } from "../../../src/conversation/types.ts";
import { IdentityConnectorStore } from "../../../src/identity/connector-store.ts";
import { UserStore } from "../../../src/identity/user.ts";
import { FALLBACK_DEFAULT_MODEL } from "../../../src/model/default-model.ts";
import { PermissionStore } from "../../../src/permissions/permission-store.ts";
import { pluginDataDir } from "../../../src/plugins/index.ts";
import {
  connectionOf,
  createPluginRecordStore,
  type PluginOwner,
} from "../../../src/plugins/installed/record.ts";
import { openRunConsents } from "../../../src/runtime/run-consent.ts";
import { managedSkillRoots, materializeManagedSkill } from "../../../src/skills/managed-skills.ts";
import { readSkill, writeSkill } from "../../../src/skills/writer.ts";
import { type CredentialStore, setCredentialStore } from "../../../src/tools/credential-store.ts";
import {
  createCredentialStore,
  registerBuiltinCredentialStoreBackends,
} from "../../../src/tools/credential-store-backend.ts";
import { McpOAuthRecords, setMcpOAuthAuthLost } from "../../../src/tools/mcp-oauth-records.ts";
import { sha256Hex } from "../../../src/util/pinned-fetch.ts";
import { WorkspaceContext } from "../../../src/workspace/context.ts";
import type { Workspace, WorkspaceOAuthClient } from "../../../src/workspace/types.ts";
import { WorkspaceStore } from "../../../src/workspace/workspace-store.ts";
import {
  catalogPluginAddress,
  catalogPluginDigest,
  catalogPluginType,
  catalogServer,
  pluginSkillMd,
} from "./catalog-plugins.ts";
import {
  CATALOG_PLUGINS,
  type CatalogPlugin,
  DEMO_CONVERSATION_ID,
  DEMO_TASKS,
  DEMO_USER_ID,
  DEMO_WORKSPACES,
  type DemoTask,
  type DemoWorkspace,
  MOCK_SERVERS,
  ORG_SKILLS,
  PERSONAL_ACCOUNT,
  PERSONAL_PLUGINS,
  type SkillFixture,
  USER_SKILLS,
  type WorkspacePlugin,
} from "./fixtures.ts";
import { appResourceUri, type MockFleet } from "./mock-servers.ts";

export interface SeedOptions {
  workDir: string;
  catalogDir: string;
  fleet: Pick<MockFleet, "urls" | "failing">;
  /** The `secrets` block of the demo's config, so the seed writes to the backend the runtime reads. */
  secrets?: SecretsConfig;
}

export interface SeedSummary {
  workspaces: { id: string; name: string; plugins: Record<WorkspacePlugin["state"], number> }[];
  personal: number;
  /** Plugins recorded as installed from the demo's catalog, with their managed skills. */
  catalogPlugins: number;
  skills: { org: number; workspace: number; user: number };
  /** Scheduled tasks in the first workspace. */
  tasks: number;
}

const SEEDED_AT = "2026-11-02T09:00:00.000Z";
const MODEL = FALLBACK_DEFAULT_MODEL;

export async function seedPluginsDemo(opts: SeedOptions): Promise<SeedSummary> {
  registerBuiltinCredentialStoreBackends();
  const credentials = createCredentialStore({ workDir: opts.workDir, secrets: opts.secrets });
  // `McpOAuthRecords` reaches the installed store, as it does inside the runtime.
  setCredentialStore(credentials);

  // The demo's connector list, the converter's input: each installable server's listing.
  const catalog = new Map<string, CatalogListing>();
  const servers = readCatalogEntries(opts.catalogDir).entries.map((e) => e.detail);
  for (const detail of servers) {
    const listing = projectServerDetailToCatalogListing(detail);
    if (listing && !catalog.has(listing.id)) catalog.set(listing.id, listing);
  }

  await ensureDevUser(opts.workDir);
  const workspaces = new WorkspaceStore(opts.workDir);
  const summary: SeedSummary = {
    workspaces: [],
    personal: 0,
    catalogPlugins: 0,
    skills: { org: 0, workspace: 0, user: 0 },
    tasks: 0,
  };
  const ids = new Map<string, string>();
  for (const demo of DEMO_WORKSPACES) {
    const ws = await ensureWorkspace(workspaces, demo);
    ids.set(demo.name, ws.id);
    await seedWorkspacePlugins(workspaces, ws, demo, { ...opts, credentials, catalog });
    summary.skills.workspace += writeSkills(
      new WorkspaceContext({ wsId: ws.id, workDir: opts.workDir }).getDataPath("skills"),
      demo.skills,
    );
    summary.workspaces.push({ id: ws.id, name: ws.name, plugins: countStates(demo.plugins) });
  }

  summary.personal = await seedPersonalPlugins(opts.workDir, catalog, ids);
  summary.catalogPlugins = await seedCatalogPlugins(opts.workDir, workspaces, servers, ids);
  summary.skills.org = writeSkills(join(opts.workDir, "skills"), ORG_SKILLS);
  summary.skills.user = writeSkills(
    join(opts.workDir, "users", DEMO_USER_ID, "skills"),
    USER_SKILLS,
  );

  const first = summary.workspaces[0];
  if (first) {
    await seedConversation(opts.workDir, first.id);
    summary.tasks = await seedTasks(opts.workDir, first.id);
  }
  return summary;
}

function countStates(
  plugins: readonly WorkspacePlugin[],
): SeedSummary["workspaces"][number]["plugins"] {
  const counts = {
    ready: 0,
    failed: 0,
    "needs-sign-in": 0,
    "sign-in-expired": 0,
    "needs-setup": 0,
  };
  for (const p of plugins) counts[p.state] += 1;
  return counts;
}

/** The dev identity's profile, which the dev provider would otherwise create on first request. */
async function ensureDevUser(workDir: string): Promise<void> {
  const users = new UserStore(workDir);
  if (await users.get(DEMO_USER_ID)) return;
  await users.create({
    id: DEMO_USER_ID,
    email: "dev@localhost",
    displayName: "Dev",
    orgRole: "admin",
  });
}

async function ensureWorkspace(store: WorkspaceStore, demo: DemoWorkspace): Promise<Workspace> {
  const existing = (await store.list()).find((ws) => ws.name === demo.name);
  if (existing) return existing;
  return store.create(demo.name, {
    about: demo.about,
    members: [{ userId: DEMO_USER_ID, role: "admin" }],
  });
}

interface WorkspaceSeedDeps extends SeedOptions {
  credentials: CredentialStore;
  catalog: Map<string, CatalogListing>;
}

/** Write the workspace's connector rows, then the credential records that decide each one's state. */
async function seedWorkspacePlugins(
  store: WorkspaceStore,
  ws: Workspace,
  demo: DemoWorkspace,
  deps: WorkspaceSeedDeps,
): Promise<void> {
  const rows = demo.plugins
    .map((plugin) => workspaceRow(plugin, deps))
    .map((row) => withInstaller(row, demo.name));
  const seeded = new Set(rows.map((r) => r.serverName));
  const oauthClients: Record<string, WorkspaceOAuthClient> = { ...ws.oauthClients };
  for (const plugin of demo.plugins) {
    if (plugin.state !== "needs-setup") continue;
    oauthClients[plugin.catalogId] ??= {
      clientId: `${slugifyServerName(plugin.catalogId)}-client`,
      configuredAt: SEEDED_AT,
      configuredBy: DEMO_USER_ID,
    };
  }
  await store.update(ws.id, {
    connectors: [...ws.connectors.filter((r) => !seeded.has(r.serverName)), ...rows],
    oauthClients,
  });

  for (const plugin of demo.plugins) {
    const owner = { type: "workspace", wsId: ws.id } as const;
    if (plugin.state === "ready" && plugin.account === "api-key") {
      await deps.credentials.put(
        { kind: "workspace", wsId: ws.id },
        apiKeyName(plugin.serverName),
        `demo-${plugin.serverName}-key`,
      );
    } else if (plugin.state === "ready") {
      await new McpOAuthRecords({ owner, serverName: plugin.serverName }).write(
        "identity",
        plugin.account,
      );
    } else if (plugin.state === "sign-in-expired") {
      // What the OAuth provider records when the vendor rejects a refresh: the
      // flag, and no tokens. Boot reads it as `reauth_required`.
      await setMcpOAuthAuthLost(owner, slugifyServerName(plugin.catalogId));
    }
    // `needs-setup` leaves the OAuth client secret out of the store, and
    // `needs-sign-in` writes no tokens: their absence is the state.
  }
}

/**
 * The row as an install of a catalog plugin leaves it: a connection one of the
 * workspace's catalog plugins brings carries the plugin's address in
 * `installedBy`. Any other row is returned as it is.
 */
function withInstaller(row: ConnectorRef, workspace: string): ConnectorRef {
  const plugin = CATALOG_PLUGINS.find(
    (p) =>
      p.owner !== "person" &&
      p.owner.workspace === workspace &&
      p.server !== undefined &&
      connectionOf(p.server) === row.serverName,
  );
  return plugin ? { ...row, installedBy: catalogPluginAddress(plugin) } : row;
}

function apiKeyName(serverName: string): string {
  return `${serverName}.api-key`;
}

/** The connector row the matching install path writes for `plugin`. */
function workspaceRow(plugin: WorkspacePlugin, deps: WorkspaceSeedDeps): ConnectorRef {
  if (plugin.state === "ready")
    return mockRow(plugin.serverName, plugin.account === "api-key", deps);
  if (plugin.state === "failed") {
    const url = {
      closed: deps.fleet.failing.closed,
      error: deps.fleet.failing.error,
      "wrong-path": deps.fleet.failing.wrongPath,
    }[plugin.failure];
    return {
      url,
      serverName: plugin.serverName,
      transport: { type: "streamable-http", auth: { type: "none" } },
      oauthScope: "workspace",
      display: { title: plugin.title },
      addedBy: "owner",
    };
  }
  const entry = catalogEntry(deps.catalog, plugin.catalogId);
  const ref = catalogRow(entry);
  if (plugin.state === "needs-setup") {
    const setup =
      entry.install.kind === "remote-oauth" ? entry.install.oauthClientSetup : undefined;
    if (!setup) throw new Error(`[plugins-demo] ${plugin.catalogId} is not a static-auth entry`);
    ref.oauthClient = {
      clientId: `${slugifyServerName(plugin.catalogId)}-client`,
      clientSecret: { ref: "credential", key: setup.clientSecretKey },
    };
  }
  return { ...ref, oauthScope: "workspace" };
}

/** A mock server added by URL (`handleInstallDirectUrl`), or with an API key in place of no auth. */
function mockRow(serverName: string, apiKey: boolean, deps: WorkspaceSeedDeps): ConnectorRef {
  const mock = MOCK_SERVERS.find((m) => m.serverName === serverName);
  const url = deps.fleet.urls.get(serverName);
  if (!mock || !url) throw new Error(`[plugins-demo] no mock server named ${serverName}`);
  return {
    url,
    serverName,
    transport: {
      type: "streamable-http",
      auth: apiKey
        ? { type: "bearer", token: { ref: "credential", key: apiKeyName(serverName) } }
        : { type: "none" },
    },
    oauthScope: "workspace",
    ...(mock.app
      ? {
          ui: {
            placements: [
              {
                slot: "sidebar.apps",
                resourceUri: appResourceUri(mock),
                label: mock.app.label,
                route: mock.app.route,
              },
            ],
          },
        }
      : {}),
    display: { title: mock.title, description: mock.description },
    addedBy: "owner",
  };
}

function catalogEntry(catalog: Map<string, CatalogListing>, id: string): CatalogListing {
  const entry = catalog.get(id);
  if (entry?.install.kind !== "remote-oauth") {
    throw new Error(`[plugins-demo] the demo catalog has no remote entry "${id}"`);
  }
  return entry;
}

/** A remote catalog entry's row with no workspace scope: the personal shape (`handleInstallIdentity`). */
function catalogRow(entry: CatalogListing): ConnectorRef {
  if (entry.install.kind !== "remote-oauth")
    throw new Error(`[plugins-demo] ${entry.id} is not remote`);
  return {
    url: entry.install.url,
    serverName: slugifyServerName(entry.id),
    transport: { type: entry.install.transportType },
  };
}

/** The dev user's personal plugins, their sign-ins, and their grants. */
async function seedPersonalPlugins(
  workDir: string,
  catalog: Map<string, CatalogListing>,
  workspaceIds: Map<string, string>,
): Promise<number> {
  const identity = new IdentityConnectorStore({ workDir });
  const permissions = new PermissionStore(workDir);
  const owner = { type: "user", userId: DEMO_USER_ID } as const;
  for (const plugin of PERSONAL_PLUGINS) {
    const ref = catalogRow(catalogEntry(catalog, plugin.catalogId));
    const serverName = ref.serverName;
    if (!(await identity.get(DEMO_USER_ID, serverName))) await identity.add(DEMO_USER_ID, ref);
    if (plugin.connected) {
      // A completed sign-in: the token pair and the account it named. The
      // tokens are placeholders, so using the plugin in chat fails at the
      // fictional host; the listing reads only their presence.
      const records = new McpOAuthRecords({ owner, serverName });
      if (!(await records.has("tokens"))) {
        await records.write("tokens", {
          access_token: `demo-${serverName}-token`,
          token_type: "Bearer",
          refresh_token: `demo-${serverName}-refresh`,
        });
      }
      await records.write("identity", plugin.account ?? { email: PERSONAL_ACCOUNT });
    }
    for (const name of plugin.grantedIn) {
      const wsId = workspaceIds.get(name);
      if (!wsId) throw new Error(`[plugins-demo] no demo workspace named ${name}`);
      await permissions.grantConnector(DEMO_USER_ID, serverName, wsId);
    }
  }
  return PERSONAL_PLUGINS.length;
}

/**
 * The plugins installed from the demo's catalog: each one's managed skills in
 * its owner's `plugin-skills/`, then its record, in the order an install
 * writes them. A plugin's server is a connection its workspace's fixture
 * already seeded, which the record takes.
 */
async function seedCatalogPlugins(
  workDir: string,
  workspaces: WorkspaceStore,
  servers: readonly ServerDetail[],
  workspaceIds: Map<string, string>,
): Promise<number> {
  const records = createPluginRecordStore({ workspaces, workDir });
  for (const plugin of CATALOG_PLUGINS) {
    const owner = catalogPluginOwner(plugin, workspaceIds);
    const address = catalogPluginAddress(plugin);
    const roots = managedSkillRoots(workDir, owner);
    const skills = plugin.skills.map((skill) => {
      const body = pluginSkillMd(skill);
      const written = materializeManagedSkill({
        roots,
        address,
        skill: skill.name,
        body,
        now: SEEDED_AT,
      });
      if (!written)
        throw new Error(`[plugins-demo] ${address}: skill ${skill.name} does not parse`);
      return { name: written.name, sha: sha256Hex(new TextEncoder().encode(body)) };
    });
    const installed = await records.get(owner, address);
    await records.put(owner, {
      address,
      digest: catalogPluginDigest(plugin),
      type: catalogPluginType(plugin),
      installedAt: installed?.installedAt ?? SEEDED_AT,
      connectors: plugin.server
        ? [{ ...plugin.server, server: catalogServer(plugin.server.name, servers) }]
        : [],
      skills,
      starters: [],
    });
    for (const name of plugin.grantedIn ?? []) {
      const wsId = workspaceIds.get(name);
      if (!wsId) throw new Error(`[plugins-demo] no demo workspace named ${name}`);
      await new IdentityConnectorStore({ workDir }).setPluginGrant(
        DEMO_USER_ID,
        address,
        wsId,
        true,
      );
    }
  }
  return CATALOG_PLUGINS.length;
}

function catalogPluginOwner(plugin: CatalogPlugin, workspaceIds: Map<string, string>): PluginOwner {
  if (plugin.owner === "person") return { kind: "person", userId: DEMO_USER_ID };
  const wsId = workspaceIds.get(plugin.owner.workspace);
  if (!wsId) throw new Error(`[plugins-demo] no demo workspace named ${plugin.owner.workspace}`);
  return { kind: "workspace", wsId };
}

/** Write each skill into `dir` unless one of that name is there. Returns how many the tier holds. */
function writeSkills(dir: string, skills: readonly SkillFixture[]): number {
  for (const s of skills) {
    if (readSkill(dir, s.name)) continue;
    writeSkill(
      dir,
      s.name,
      {
        name: s.name,
        description: s.description,
        loadingStrategy: s.loading,
        priority: s.priority ?? 50,
        status: s.disabled ? "disabled" : "active",
        ...(s.toolAffinity ? { toolAffinity: s.toolAffinity } : {}),
        ...(s.triggers ? { triggers: s.triggers } : {}),
        provenance: { origin: "admin", createdBy: DEMO_USER_ID, createdAt: SEEDED_AT },
      },
      `# ${s.description}\n\nDemo guidance for the plugins demo.`,
    );
  }
  return skills.length;
}

/**
 * One conversation whose tool calls name workspace plugins, a personal plugin,
 * and a skill a plugin publishes, so the chat's plugin labels show.
 */
async function seedConversation(workDir: string, wsId: string): Promise<void> {
  const store = createStore(pluginDataDir(workDir, "conversations"));
  const scope = { workspaceId: wsId, ownerId: DEMO_USER_ID };
  if (await store.find(scope, DEMO_CONVERSATION_ID)) return;
  await store.create(scope, { id: DEMO_CONVERSATION_ID }, SEEDED_AT);

  const calls: { id: string; name: string; input: Record<string, unknown>; output: string }[] = [
    {
      id: "call_demo_1",
      name: "nb__use_skill",
      input: { name: "connector:helpdesk:triage-playbook" },
      output: "# Triage playbook\n\nUrgent first, then oldest. Billing goes to the billing group.",
    },
    {
      id: "call_demo_2",
      name: "helpdesk__list_tickets",
      input: { status: "open" },
      output: "3 open tickets: #4182 (urgent, billing), #4179 (shipping), #4175 (login)",
    },
    {
      id: "call_demo_3",
      name: "acme-crm__find_account",
      input: { query: "Globex" },
      output: "Globex Corporation, enterprise plan, renewal in 41 days",
    },
    {
      id: "call_demo_4",
      name: "my_com-google-calendar-mcp__list_events",
      input: { day: "today" },
      output: "10:00 Support standup; 14:30 Globex renewal check-in",
    },
  ];
  const at = (minute: number) => `2026-11-02T09:${String(minute).padStart(2, "0")}:00.000Z`;
  const runId = "run_pluginsdemo01";
  const usage = { inputTokens: 1800, outputTokens: 120 };
  const events: ConversationEvent[] = [
    { ts: at(0), type: "metadata.title", title: "Triage the overnight queue" },
    {
      ts: at(0),
      type: "user.message",
      userId: DEMO_USER_ID,
      content: [
        { type: "text", text: "Triage the overnight queue and check my calendar for Globex." },
      ],
    },
    { ts: at(1), type: "run.start", runId, model: MODEL },
    {
      ts: at(1),
      type: "llm.response",
      runId,
      model: MODEL,
      content: calls.map((c) => ({
        type: "tool-call" as const,
        toolCallId: c.id,
        toolName: c.name,
        input: JSON.stringify(c.input),
      })),
      usage,
      llmMs: 900,
      finishReason: "tool-calls",
    },
    ...calls.flatMap((c): ConversationEvent[] => [
      { ts: at(2), type: "tool.start", runId, name: c.name, id: c.id },
      {
        ts: at(2),
        type: "tool.done",
        runId,
        name: c.name,
        id: c.id,
        ok: true,
        ms: 140,
        output: c.output,
      },
    ]),
    {
      ts: at(3),
      type: "llm.response",
      runId,
      model: MODEL,
      content: [
        {
          type: "text",
          text: "Three tickets are open overnight. #4182 is urgent billing for Globex, which renews in 41 days, so I'd take it first; you have a Globex check-in at 14:30.",
        },
      ],
      usage,
      llmMs: 1200,
      finishReason: "stop",
    },
    { ts: at(3), type: "run.done", runId, stopReason: "complete", totalMs: 2400 },
  ];
  await store.append(
    scope,
    DEMO_CONVERSATION_ID,
    events.map((e) => ({ ...e })),
  );
}

/** The tasks contract's id, which its run consents are recorded under. */
const TASKS_CONTRACT = "ai.nimblebrain.tasks";

/**
 * The scheduled tasks in `wsId`, each with the runs its fixture names, written
 * through the tasks plugin's own calls on the store the runtime gives it, in
 * the order the host makes them: the owner's `create`, the run consent the
 * host records for it, then each run asked for, claimed, ended complete, and
 * its deliveries recorded. A task already there is left as it is.
 */
async function seedTasks(workDir: string, wsId: string): Promise<number> {
  const store = new TasksStore(pluginDataDir(workDir, "tasks"));
  const consents = openRunConsents(workDir);
  try {
    let token = 1;
    for (const task of DEMO_TASKS) {
      const call = async (
        tool: string,
        args: Record<string, unknown>,
        now: string,
        principal: "host" | "person" = "person",
      ) => {
        const ctx =
          principal === "host"
            ? { principal, workspaceId: wsId, now }
            : { principal, workspaceId: wsId, ownerId: DEMO_USER_ID, now };
        const r = (await callTasksTool({ store }, tool, args, ctx)) as {
          isError?: boolean;
          structuredContent?: Record<string, unknown>;
          content?: { text?: string }[];
        };
        if (r.isError) throw new Error(`[plugins-demo] tasks ${tool}: ${r.content?.[0]?.text}`);
        return r.structuredContent ?? {};
      };
      const listed = (await call("list", {}, SEEDED_AT)).tasks as { name: string }[] | undefined;
      if (listed?.some((t) => t.name === task.name)) continue;
      const created = await call("create", createArgs(task), SEEDED_AT);
      const taskId = String((created.task as { id: string }).id);
      await consents.put(
        { contract: TASKS_CONTRACT, workspaceId: wsId, ownerId: DEMO_USER_ID, subject: taskId },
        { tools: [...task.allowedTools] },
      );
      for (const run of task.runs) {
        const { runId } = (await call("run", { taskId }, run.startedAt)) as { runId: string };
        const t = token++;
        await call("begin_run", { ref: `r:${runId}`, token: t }, run.startedAt, "host");
        const endedAt = new Date(Date.parse(run.startedAt) + 90_000).toISOString();
        await call(
          "end_run",
          {
            runId,
            token: t,
            outcome: {
              startedAt: run.startedAt,
              endedAt,
              output: run.output,
              stopReason: "complete",
              usage: { inputTokens: 2400, outputTokens: 180 },
              costUsd: 0.01,
              toolCalls: [],
              filesWritten: [],
            },
          },
          endedAt,
          "host",
        );
        for (const [index, d] of run.deliveries.entries()) {
          const target = task.deliver?.[index];
          if (!target) throw new Error(`[plugins-demo] ${task.name} has no deliver[${index}]`);
          await call("record_delivery", { runId, index, tool: target.tool, ...d }, endedAt, "host");
        }
      }
    }
  } finally {
    await consents.close();
  }
  return DEMO_TASKS.length;
}

function createArgs(task: DemoTask): Record<string, unknown> {
  return {
    manifest: {
      name: task.name,
      allowedTools: task.allowedTools,
      ...(task.deliver ? { deliver: task.deliver } : {}),
    },
    body: task.body,
  };
}
