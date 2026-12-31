/**
 * The Plugins page demo's seed (`scripts/lib/plugins-demo/`): seeded twice into
 * one workdir, then booted, the runtime lists every plugin in the state the
 * fixtures name, with nothing duplicated, lists the plugins installed from its
 * catalog with skills that say when they load and can be read, offers the
 * mock's delivery, and serves the scheduled tasks with their runs' delivery
 * outcomes.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { writeDemoListing } from "../../scripts/dev-plugins-demo.ts";
import {
  CATALOG_PLUGINS,
  DEMO_TASKS,
  DEMO_WORKSPACES,
  MOCK_SERVERS,
  PERSONAL_PLUGINS,
} from "../../scripts/lib/plugins-demo/fixtures.ts";
import { type MockFleet, startMockFleet } from "../../scripts/lib/plugins-demo/mock-servers.ts";
import { type SeedSummary, seedPluginsDemo } from "../../scripts/lib/plugins-demo/seed.ts";
import type { ToolCallResponse } from "../../src/api/schemas/responses.ts";
import { type ServerHandle, startServer } from "../../src/api/server.ts";
import type { PluginsListOutput } from "../../src/platform/schemas/plugins.ts";
import type { SkillDetail, SkillsListOutput } from "../../src/platform/schemas/skills.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { WorkspaceStore } from "../../src/workspace/workspace-store.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { fakeFetch } from "../helpers/fake-fetch.ts";
import { readJson } from "../helpers/http.ts";
import { makeTestWorkDir } from "../helpers/test-workdir.ts";

const CATALOG_DIR = join(import.meta.dir, "../../.environments/plugins-demo/catalog");
const { workDir, cleanup } = makeTestWorkDir("plugins-demo-seed");

let fleet: MockFleet | undefined;
let runtime: Runtime | undefined;
let handle: ServerHandle | undefined;
let summary: SeedSummary;
const realFetch = globalThis.fetch;

/**
 * Loopback reaches the mock fleet; anything else is a 404, so the boot stays
 * offline whatever a seeded connector or catalog names.
 */
const offlineFetch = fakeFetch(async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname === "localhost" || url.hostname === "127.0.0.1") return realFetch(input, init);
  return new Response("", { status: 404 });
});

// Two seeds, a mock fleet, and a boot of ~40 connectors: more than bun's 5s
// hook default should be asked to cover when the integration suite loads the machine.
const SETUP_TIMEOUT_MS = 30_000;

beforeAll(async () => {
  globalThis.fetch = offlineFetch;
  fleet = startMockFleet(MOCK_SERVERS);
  writeDemoListing(fleet, join(workDir, "listing"));
  await seedPluginsDemo({ workDir, catalogDir: CATALOG_DIR, fleet });
  summary = await seedPluginsDemo({ workDir, catalogDir: CATALOG_DIR, fleet });
  runtime = await Runtime.start({
    identityProvider: devProvider,
    ...onScriptedAgent(),
    logging: { disabled: true },
    workDir,
    allowInsecureRemotes: true,
    catalogs: [{ source: join(workDir, "listing"), policy: "available", name: "plugins-demo" }],
  });
  handle = startServer({ runtime, port: 0 });
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
  handle?.stop(true);
  await runtime?.shutdown();
  fleet?.close();
  globalThis.fetch = realFetch;
  cleanup();
});

/** A tool call through the REST door, answered with its structured content. */
async function callAs<T = Record<string, unknown>>(
  wsId: string,
  server: string,
  tool: string,
  args: Record<string, unknown>,
): Promise<T> {
  const res = await fetch(`http://localhost:${handle?.port}/v1/workspaces/${wsId}/tools/call`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ server, tool, arguments: args }),
  });
  const body = await readJson<ToolCallResponse>(res);
  return body.structuredContent as T;
}

function listPlugins(wsId: string): Promise<PluginsListOutput> {
  return callAs<PluginsListOutput>(wsId, "nb", "manage_connectors", { action: "list_plugins" });
}

const STATUS_OF = {
  ready: "ready",
  failed: "failed",
  "needs-sign-in": "not_connected",
  "sign-in-expired": "needs_auth",
  "needs-setup": "needs_setup",
} as const;

describe("the plugins demo seed", () => {
  it("creates each workspace once, however often it runs", async () => {
    const all = await new WorkspaceStore(workDir).list();
    expect(all.map((w) => w.name).sort()).toEqual(DEMO_WORKSPACES.map((w) => w.name).sort());
    for (const ws of all) {
      const demo = DEMO_WORKSPACES.find((d) => d.name === ws.name);
      expect(ws.connectors).toHaveLength(demo?.plugins.length ?? -1);
    }
  });

  it("boots every workspace plugin into the state the fixture names", async () => {
    for (const ws of summary.workspaces) {
      const demo = DEMO_WORKSPACES.find((d) => d.name === ws.name);
      const { plugins } = await listPlugins(ws.id);
      const counts: Record<string, number> = {};
      for (const p of plugins.filter((p) => p.owner.kind === "workspace")) {
        const status = p.servers[0]?.status ?? "missing";
        counts[status] = (counts[status] ?? 0) + 1;
      }
      const expected: Record<string, number> = {};
      for (const p of demo?.plugins ?? []) {
        expected[STATUS_OF[p.state]] = (expected[STATUS_OF[p.state]] ?? 0) + 1;
      }
      expect({ ws: ws.name, counts }).toEqual({ ws: ws.name, counts: expected });
    }
  });

  it("lists the personal plugins, signed in and granted as the fixture names", async () => {
    const support = summary.workspaces.find((w) => w.name === "Acme Support");
    const { plugins } = await listPlugins(support?.id ?? "");
    // A personal connector each; the skill installed on its own has no server.
    const personal = plugins.filter((p) => p.owner.kind === "person" && p.servers.length > 0);
    expect(personal).toHaveLength(PERSONAL_PLUGINS.length);
    const signedIn = personal.filter((p) => p.servers[0]?.status === "ready").length;
    expect(signedIn).toBe(PERSONAL_PLUGINS.filter((p) => p.connected).length);
    const granted = personal.filter((p) => p.granted).length;
    expect(granted).toBe(
      PERSONAL_PLUGINS.filter((p) => p.grantedIn.includes("Acme Support")).length,
    );
  });

  it("shows the views and published skills of the connected mock servers", async () => {
    const support = summary.workspaces.find((w) => w.name === "Acme Support");
    const { plugins } = await listPlugins(support?.id ?? "");
    const helpdesk = plugins.find((p) => p.id === "workspace:helpdesk");
    expect(helpdesk?.apps.map((a) => a.label)).toEqual(["Ticket Queue"]);
    expect(helpdesk?.skills.map((s) => `${s.kind}:${s.name}`).sort()).toEqual([
      "published:reply-tone",
      "published:triage-playbook",
    ]);
    expect(helpdesk?.servers[0]?.account).toEqual({ email: "support@acme.example" });
    const billing = plugins.find((p) => p.id === "workspace:billing-desk");
    expect(billing?.servers[0]?.account).toBeNull();
  });
});

describe("the plugins installed from the catalog", () => {
  const supportId = () => summary.workspaces.find((w) => w.name === "Acme Support")?.id ?? "";
  const fixture = (name: string) => {
    const found = CATALOG_PLUGINS.find((p) => p.name === name);
    if (!found) throw new Error(`no catalog plugin fixture named ${name}`);
    return found;
  };

  it("records each once, installed and current, however often the seed runs", async () => {
    expect(summary.catalogPlugins).toBe(CATALOG_PLUGINS.length);
    const { plugins } = await listPlugins(supportId());
    const seeded = CATALOG_PLUGINS.map((p) => `${p.name}@plugins-demo`);
    const recorded = plugins.filter((p) => p.address && seeded.includes(p.address));
    expect(recorded.map((p) => p.id).sort()).toEqual([
      "person:plugin:meeting-recaps@plugins-demo",
      "workspace:plugin:asana-playbooks@plugins-demo",
    ]);
    // Its catalog lists each at the digest its record is pinned to.
    for (const p of recorded) {
      expect([p.id, p.noLongerOffered, p.updateAvailable]).toEqual([p.id, undefined, undefined]);
    }
  });

  it("lists a skill installed on its own as a plugin with no server, saying when it loads", async () => {
    const { plugins } = await listPlugins(supportId());
    const recaps = plugins.find((p) => p.id === "person:plugin:meeting-recaps@plugins-demo");
    const skill = fixture("meeting-recaps").skills[0];
    expect(recaps).toMatchObject({
      displayName: "Meeting recaps",
      owner: { kind: "person" },
      granted: true,
      servers: [],
    });
    expect(recaps?.skills).toEqual([
      {
        name: "meeting-recaps",
        description: skill?.description,
        kind: "unbound",
        id: join(
          workDir,
          "users",
          "usr_default",
          "plugin-skills",
          "meeting-recaps@plugins-demo",
          "meeting-recaps.md",
        ),
        loadsAs: "plugin:meeting-recaps@plugins-demo:meeting-recaps",
        loading: { mechanism: "trigger" },
        triggers: skill?.triggers,
      },
    ]);
  });

  it("lists a plugin with a server and its unbound skills beside its connection", async () => {
    const { plugins } = await listPlugins(supportId());
    const asana = plugins.find((p) => p.id === "workspace:plugin:asana-playbooks@plugins-demo");
    // One connection is the plugin to the person, so it shows as itself.
    expect(asana?.displayName).toBe("Asana");
    expect(asana?.servers.map((s) => [s.serverName, s.status])).toEqual([
      ["com-asana-mcp", "not_connected"],
    ]);
    expect(
      asana?.skills.map((s) => [s.name, s.kind, s.loading?.mechanism, s.toolAffinity]),
    ).toEqual([
      ["ticket-to-task", "unbound", "tool_affinity", ["helpdesk__get_ticket"]],
      ["handoff-notes", "unbound", "on_request", undefined],
    ]);
  });

  it("reads each skill's body by the id its listing gives, which is the one skills__list reports", async () => {
    const { plugins } = await listPlugins(supportId());
    const listed = plugins.flatMap((p) => p.skills).filter((s) => s.kind === "unbound");
    expect(listed).toHaveLength(CATALOG_PLUGINS.flatMap((p) => p.skills).length);
    const all = await callAs<SkillsListOutput>(supportId(), "skills", "list", {});
    for (const skill of listed) {
      const body = CATALOG_PLUGINS.flatMap((p) => p.skills).find((s) => s.name === skill.name);
      const read = await callAs<SkillDetail>(supportId(), "skills", "read", { id: skill.id });
      expect(read.content).toContain(body?.body ?? "no such fixture");
      // The listing repeats what the skill listing says of the same file.
      const same = all.skills.find((s) => s.name === skill.loadsAs);
      expect([same?.id, same?.loading]).toEqual([skill.id, skill.loading]);
    }
  });
});

describe("the scheduled tasks and the delivery offer", () => {
  const supportId = () => summary.workspaces.find((w) => w.name === "Acme Support")?.id ?? "";

  it("lists the mailbox with the delivery its host block offers, for the dev user to call", async () => {
    const out = await callAs(supportId(), "nb", "manage_connectors", { action: "list_installed" });
    const mailbox = (
      out.installed as {
        serverName: string;
        allowedTools: string[];
        catalog?: { deliveries?: unknown[] };
      }[]
    ).find((c) => c.serverName === "mailbox");
    expect(mailbox?.allowedTools).toContain("send_to_me");
    expect(mailbox?.catalog?.deliveries).toEqual(
      MOCK_SERVERS.find((m) => m.serverName === "mailbox")?.deliveries,
    );
  });

  it("seeds each task once, with its runs and how each run's deliveries ended", async () => {
    expect(summary.tasks).toBe(DEMO_TASKS.length);
    const { tasks } = (await callAs(supportId(), "tasks", "list", {})) as {
      tasks: { id: string; name: string }[];
    };
    expect(tasks.map((t) => t.name).sort()).toEqual(DEMO_TASKS.map((t) => t.name).sort());
    const brief = DEMO_TASKS[0];
    const id = tasks.find((t) => t.name === brief?.name)?.id;
    const { runs } = (await callAs(supportId(), "tasks", "runs", { taskId: id })) as {
      runs: { id: string; execution: string }[];
    };
    expect(runs.map((r) => r.execution)).toEqual(brief?.runs.map(() => "completed"));
    const outcomes = [];
    for (const run of runs) {
      const read = (await callAs(supportId(), "tasks", "run_result", { runId: run.id })) as {
        result: { deliveries: { status: string }[] };
      };
      outcomes.push(read.result.deliveries.map((d) => d.status));
    }
    // Newest first.
    expect(outcomes).toEqual(
      [...(brief?.runs ?? [])].reverse().map((r) => r.deliveries.map((d) => d.status)),
    );
  });
});
