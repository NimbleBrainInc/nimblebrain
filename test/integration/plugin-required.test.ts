/**
 * The required reconcile, end to end (ADR-0076, ADR-0077): a runtime booted
 * with a pinned `required` path catalog keeps every one of its items installed
 * in every workspace, a workspace created later included; a person cannot
 * uninstall one, or install one for themselves; an item the catalog drops, or
 * the whole catalog leaving the configuration, is uninstalled everywhere; a
 * catalog turned `available` keeps its items without the mark; a failing item
 * is isolated and retried; a pass with nothing to do changes nothing; an
 * entry the listing rejects as invalid is never taken for one it dropped.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CatalogConfig } from "../../src/config/catalogs.ts";
import type { ToolResult } from "../../src/engine/types.ts";
import type { UserIdentity } from "../../src/identity/provider.ts";
import type { PluginsListOutput } from "../../src/platform/schemas/plugins.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { createManageConnectorsTool } from "../../src/tools/connector-tools.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { listingBytes, sha256Of } from "../helpers/ai-catalog.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { bareConnectorEntry, type FixtureServer } from "../helpers/plugin-artifacts.ts";

const ADMIN: UserIdentity = {
  id: "usr_required_admin",
  email: "admin@example.test",
  displayName: "Admin",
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
const GITHUB: FixtureServer = {
  name: "com.github/mcp",
  url: "https://mcp.github.test/mcp",
  meta: { auth: "dcr" },
};
const NOTION_AT = "notion@acme";
const LINEAR_AT = "linear@acme";
const NOTION_SERVER = "com-notion-mcp";
const LINEAR_SERVER = "app-linear-mcp";

let workDir: string;
let listingPath: string;
let runtime: Runtime | null;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "nb-plugin-required-"));
  listingPath = join(workDir, "ai-catalog.json");
  runtime = null;
});

afterEach(async () => {
  await runtime?.shutdown();
  rmSync(workDir, { recursive: true, force: true });
});

/** Write the listing over `servers` and return the catalog entry that requires it, pinned. */
function requiredListing(
  servers: Record<string, FixtureServer>,
  policy: "required" | "available" = "required",
): CatalogConfig {
  return pinnedListing(
    Object.entries(servers).map(([n, s]) => bareConnectorEntry(n, s)),
    policy,
  );
}

/** Write a listing of `entries` as given and return the catalog entry that pins it. */
function pinnedListing(
  entries: unknown[],
  policy: "required" | "available" = "required",
): CatalogConfig {
  const bytes = listingBytes(entries);
  writeFileSync(listingPath, bytes);
  return { source: listingPath, policy, name: "acme", sha256: sha256Of(bytes) };
}

/** A listing entry for `server` whose digest the listing parser rejects. */
function invalidEntry(name: string, server: FixtureServer): Record<string, unknown> {
  return { ...bareConnectorEntry(name, server), digest: "sha256:not-hex" };
}

async function boot(catalogs: CatalogConfig[]): Promise<Runtime> {
  await runtime?.shutdown();
  runtime = await Runtime.start({
    identityProvider: devProvider,
    ...onScriptedAgent(),
    logging: { disabled: true },
    workDir,
    catalogs,
  });
  return runtime;
}

async function workspace(rt: Runtime, name: string): Promise<string> {
  const ws = await rt.getWorkspaceStore().create(name, {
    members: [{ userId: ADMIN.id, role: "admin" }],
  });
  return ws.id;
}

function tool(rt: Runtime, wsId: string) {
  const t = createManageConnectorsTool({
    runtime: rt,
    getIdentity: () => ADMIN,
    getWorkspaceId: () => wsId,
  });
  return (input: Record<string, unknown>): Promise<ToolResult> => t.handler(input);
}

async function state(rt: Runtime, wsId: string) {
  const ws = await rt.getWorkspaceStore().get(wsId);
  return {
    records: (ws?.plugins ?? []).map((p) => [p.address, p.required === true]),
    connectors: (ws?.connectors ?? []).map((c) => c.serverName).sort(),
  };
}

const BOTH = { notion: NOTION, linear: LINEAR };

describe("a required catalog", () => {
  test("installs every item into every workspace, one created later included", async () => {
    const first = await boot([]);
    const a = await workspace(first, "A");
    const b = await workspace(first, "B");
    const rt = await boot([requiredListing(BOTH)]);
    const pass = await rt.reconcileRequiredPlugins();
    expect(pass.failed).toEqual([]);
    for (const wsId of [a, b]) {
      expect(await state(rt, wsId)).toEqual({
        records: [
          [NOTION_AT, true],
          [LINEAR_AT, true],
        ],
        connectors: [LINEAR_SERVER, NOTION_SERVER],
      });
    }
    const c = await workspace(rt, "C");
    // Creating it wakes the job's slot for it, which runs its pass.
    const ran = () =>
      rt
        .getScheduler()
        .status()
        .find((slot) => slot.name === "plugins.required" && slot.key === c)?.outcome;
    for (let i = 0; i < 500 && ran() !== "ok"; i++) await Bun.sleep(10);
    expect(ran()).toBe("ok");
    expect((await state(rt, c)).connectors).toEqual([LINEAR_SERVER, NOTION_SERVER]);
  });

  test("a pass with nothing to do changes nothing", async () => {
    const rt = await boot([requiredListing(BOTH)]);
    const wsId = await workspace(rt, "A");
    await rt.reconcileRequiredPlugins();
    const before = await rt.getWorkspaceStore().get(wsId);
    const again = await rt.reconcileRequiredPlugins();
    expect(again).toEqual({ installed: [], updated: [], removed: [], demoted: [], failed: [] });
    // A restart's boot pass is the same no-op.
    const restarted = await boot([requiredListing(BOTH)]);
    expect(await restarted.reconcileRequiredPlugins()).toMatchObject({
      installed: [],
      removed: [],
    });
    expect((await restarted.getWorkspaceStore().get(wsId))?.plugins).toEqual(before?.plugins);
  });

  test("passes that share a workspace run one after another; a disjoint one does not wait", async () => {
    const first = await boot([]);
    const a = await workspace(first, "A");
    const b = await workspace(first, "B");
    const rt = await boot([requiredListing(BOTH)]);
    // The job's boot pass for each workspace ends before the test's passes,
    // and its next one is a backstop away, so every pass counted is the test's.
    const booted = () =>
      rt
        .getScheduler()
        .status()
        .filter((slot) => slot.name === "plugins.required" && !slot.running && slot.outcome)
        .map((slot) => slot.key)
        .sort();
    for (let i = 0; i < 500 && booted().length < 2; i++) await Bun.sleep(10);
    expect(booted()).toEqual([a, b].sort());

    // Each pass reads the listings once as it starts; the first read holds until released.
    const listings = rt.getCatalogListings();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = 0;
    rt.getCatalogListings = () => {
      started++;
      if (started > 1) return listings;
      return {
        ...listings,
        snapshots: async () => {
          await gate;
          return listings.snapshots();
        },
      };
    };

    const held = rt.reconcileRequiredPlugins({ wsIds: [a] });
    let queued: ReturnType<Runtime["reconcileRequiredPlugins"]> | undefined;
    try {
      for (let i = 0; i < 500 && started === 0; i++) await Bun.sleep(1);
      expect(started).toBe(1);
      queued = rt.reconcileRequiredPlugins({ wsIds: [a] });
      const disjoint = await rt.reconcileRequiredPlugins({ wsIds: [b] });
      expect(disjoint.failed).toEqual([]);
      // The disjoint pass ran to its end; the one sharing A has not started.
      expect(started).toBe(2);
    } finally {
      release();
    }
    expect((await held).failed).toEqual([]);
    expect((await queued)?.failed).toEqual([]);
    expect(started).toBe(3);
  });

  test("a person cannot uninstall a required item, by address or by its connector", async () => {
    const rt = await boot([requiredListing(BOTH)]);
    const wsId = await workspace(rt, "A");
    await rt.reconcileRequiredPlugins();
    const call = tool(rt, wsId);
    const byAddress = await call({ action: "uninstall", address: NOTION_AT });
    expect(byAddress.isError).toBe(true);
    expect(byAddress.structuredContent).toMatchObject({ error: "REQUIRED" });
    const byServer = await call({ action: "uninstall", serverName: NOTION_SERVER });
    expect(byServer.structuredContent).toMatchObject({ error: "REQUIRED" });
    expect((await state(rt, wsId)).connectors).toContain(NOTION_SERVER);
  });

  test("a person cannot install a required item for themselves", async () => {
    const rt = await boot([requiredListing(BOTH)]);
    const wsId = await workspace(rt, "A");
    const result = await tool(
      rt,
      wsId,
    )({ action: "install", address: NOTION_AT, scope: "identity" });
    expect(result.structuredContent).toMatchObject({ error: "REQUIRED" });
  });

  test("an item that signs in is present, awaiting sign-in, on the plugin list", async () => {
    const rt = await boot([requiredListing(BOTH)]);
    const wsId = await workspace(rt, "A");
    await rt.reconcileRequiredPlugins();
    const listed = (await tool(rt, wsId)({ action: "list_plugins" }))
      .structuredContent as PluginsListOutput;
    const notion = listed.plugins.find((p) => p.servers[0]?.serverName === NOTION_SERVER);
    expect(notion?.required).toBe(true);
    expect(notion?.servers[0]?.status).toBe("not_connected");
  });

  test("an item dropped from the catalog is uninstalled from every workspace", async () => {
    const first = await boot([requiredListing(BOTH)]);
    const a = await workspace(first, "A");
    const b = await workspace(first, "B");
    await first.reconcileRequiredPlugins();
    const rt = await boot([requiredListing({ notion: NOTION })]);
    const pass = await rt.reconcileRequiredPlugins();
    expect(pass.failed).toEqual([]);
    for (const wsId of [a, b]) {
      expect(await state(rt, wsId)).toEqual({
        records: [[NOTION_AT, true]],
        connectors: [NOTION_SERVER],
      });
    }
  });

  test("an item whose entry the listing rejects as invalid stays installed, unchanged", async () => {
    const first = await boot([requiredListing(BOTH)]);
    const a = await workspace(first, "A");
    await first.reconcileRequiredPlugins();
    const before = await first.getWorkspaceStore().get(a);
    const rt = await boot([
      pinnedListing([bareConnectorEntry("notion", NOTION), invalidEntry("linear", LINEAR)]),
    ]);
    const [snapshot] = await rt.getCatalogListings().snapshots();
    expect(snapshot?.diagnostics).toHaveLength(1);
    const pass = await rt.reconcileRequiredPlugins();
    expect(pass).toMatchObject({ removed: [], updated: [], failed: [] });
    expect(await state(rt, a)).toEqual({
      records: [
        [NOTION_AT, true],
        [LINEAR_AT, true],
      ],
      connectors: [LINEAR_SERVER, NOTION_SERVER],
    });
    expect((await rt.getWorkspaceStore().get(a))?.plugins).toEqual(before?.plugins);
  });

  test("a listing that rejects one entry holds its removals and still installs and updates", async () => {
    const first = await boot([requiredListing({ ...BOTH, github: GITHUB })]);
    const a = await workspace(first, "A");
    await first.reconcileRequiredPlugins();
    const digestOf = async (r: Runtime) =>
      (await r.getWorkspaceStore().get(a))?.plugins?.find((p) => p.address === NOTION_AT)?.digest;
    const before = await digestOf(first);

    // Notion's pin moves, Linear's entry is invalid, GitHub is dropped.
    const moved = { ...NOTION, url: "https://mcp2.notion.test/mcp" };
    const rt = await boot([
      pinnedListing([bareConnectorEntry("notion", moved), invalidEntry("linear", LINEAR)]),
    ]);
    const pass = await rt.reconcileRequiredPlugins();
    expect(pass.failed).toEqual([]);
    expect(pass.removed).toEqual([]);
    expect(await digestOf(rt)).not.toBe(before);
    expect((await state(rt, a)).connectors).toEqual([
      LINEAR_SERVER,
      "com-github-mcp",
      NOTION_SERVER,
    ]);

    // Once the listing is clean, the dropped item goes and the rest stay.
    const clean = await boot([
      pinnedListing([bareConnectorEntry("notion", moved), bareConnectorEntry("linear", LINEAR)]),
    ]);
    await clean.reconcileRequiredPlugins();
    expect(await state(clean, a)).toEqual({
      records: [
        [NOTION_AT, true],
        [LINEAR_AT, true],
      ],
      connectors: [LINEAR_SERVER, NOTION_SERVER],
    });
  });

  test("a pin that moves an item's digest updates it in every workspace", async () => {
    const first = await boot([requiredListing(BOTH)]);
    const a = await workspace(first, "A");
    await first.reconcileRequiredPlugins();
    const digestOf = async (r: Runtime) =>
      (await r.getWorkspaceStore().get(a))?.plugins?.find((p) => p.address === NOTION_AT)?.digest;
    const before = await digestOf(first);
    const moved = { ...NOTION, url: "https://mcp2.notion.test/mcp" };
    const rt = await boot([requiredListing({ notion: moved, linear: LINEAR })]);
    // The boot pass applies it; a pass after it finds nothing left to do.
    expect((await rt.reconcileRequiredPlugins()).failed).toEqual([]);
    expect(await digestOf(rt)).not.toBe(before);
    const ws = await rt.getWorkspaceStore().get(a);
    expect(ws?.connectors.find((c) => c.serverName === NOTION_SERVER)?.url).toBe(moved.url);
  });

  test("a required catalog removed from the configuration is uninstalled everywhere", async () => {
    const first = await boot([requiredListing(BOTH)]);
    const a = await workspace(first, "A");
    await first.reconcileRequiredPlugins();
    const rt = await boot([]);
    await rt.reconcileRequiredPlugins();
    expect(await state(rt, a)).toEqual({ records: [], connectors: [] });
  });

  test("a catalog turned available keeps its items, no longer required", async () => {
    const first = await boot([requiredListing(BOTH)]);
    const a = await workspace(first, "A");
    await first.reconcileRequiredPlugins();
    const rt = await boot([requiredListing(BOTH, "available")]);
    await rt.reconcileRequiredPlugins();
    expect((await state(rt, a)).records).toEqual([
      [NOTION_AT, false],
      [LINEAR_AT, false],
    ]);
    const removed = await tool(rt, a)({ action: "uninstall", address: NOTION_AT });
    expect(removed.isError).toBe(false);
  });

  test("a failing item is isolated, logged, and installed on a later pass", async () => {
    // Workspaces made before the catalog is required, so nothing is installed yet.
    const first = await boot([]);
    const a = await workspace(first, "A");
    const b = await workspace(first, "B");
    // A connector added by hand under Linear's name: no plugin takes it over.
    await first.getWorkspaceStore().update(a, {
      connectors: [{ url: "https://hand.test/mcp", serverName: LINEAR_SERVER }],
    });
    const rt = await boot([requiredListing(BOTH)]);
    const pass = await rt.reconcileRequiredPlugins();
    expect(pass.failed.map((f) => [f.wsId, f.address])).toEqual([[a, LINEAR_AT]]);
    expect(pass.failed[0]?.error).toContain("added here by hand");
    expect((await state(rt, a)).records).toEqual([[NOTION_AT, true]]);
    expect((await state(rt, b)).connectors).toEqual([LINEAR_SERVER, NOTION_SERVER]);

    expect((await rt.reconcileRequiredPlugins()).failed).toHaveLength(1);
    await tool(rt, a)({ action: "uninstall", serverName: LINEAR_SERVER });
    const healed = await rt.reconcileRequiredPlugins();
    expect(healed.failed).toEqual([]);
    expect(healed.installed).toEqual([{ wsId: a, address: LINEAR_AT }]);
    expect((await state(rt, a)).records).toEqual([
      [NOTION_AT, true],
      [LINEAR_AT, true],
    ]);
  });
});
