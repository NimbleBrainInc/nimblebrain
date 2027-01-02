/**
 * Installed workspace connectors refresh their UI placements when an unpinned
 * AI Catalog listing changes on disk — without a pod restart or reinstall.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aiCatalogFromServers } from "../../scripts/lib/connector-list-to-ai-catalog.ts";
import { RETRY_MS } from "../../src/catalogs/plain-records.ts";
import { readCatalogEntries } from "../../src/connectors/catalog/read.ts";
import { slugifyServerName } from "../../src/connectors/runtime/paths.ts";
import type { ConnectorRef, PlacementDeclaration } from "../../src/connectors/runtime/types.ts";
import type { EventSink, RunEvent } from "../../src/run/types.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { createManageConnectorsTool } from "../../src/tools/connector-tools.ts";
import { WorkspaceStore } from "../../src/workspace/workspace-store.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { listingBytes } from "../helpers/ai-catalog.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { artifactEntry, pluginZip } from "../helpers/plugin-artifacts.ts";

const ID = "ai.example.outbound/mcp";
const SERVER_NAME = slugifyServerName(ID);
const UNREACHABLE = "http://127.0.0.1:1/mcp";
const OTHER_URL = "http://127.0.0.1:2/mcp";

function catalogYaml(
  placements: PlacementDeclaration[],
  opts: { url?: string; description?: string } = {},
): string {
  const placementLines =
    placements.length === 0
      ? ""
      : `        placements:\n${placements
          .map(
            (p) =>
              `          - slot: ${p.slot}\n            resourceUri: ${p.resourceUri}` +
              (p.route ? `\n            route: ${p.route}` : "") +
              (p.label ? `\n            label: ${p.label}` : "") +
              (p.priority !== undefined ? `\n            priority: ${p.priority}` : ""),
          )
          .join("\n")}\n`;
  return `servers:
  - name: ${ID}
    title: Outbound
    description: ${opts.description ?? "Test connector"}
    version: "1.0.0"
    remotes:
      - type: streamable-http
        url: ${opts.url ?? UNREACHABLE}
    _meta:
      ai.nimblebrain/connector:
        auth: dcr
      ai.nimblebrain/host:
        hostVersion: "1.4"
${placementLines}`;
}

function writeListing(yamlDir: string, listingDir: string, yaml: string): string {
  mkdirSync(yamlDir, { recursive: true });
  mkdirSync(listingDir, { recursive: true });
  writeFileSync(join(yamlDir, "platform.yaml"), yaml);
  const servers = readCatalogEntries(yamlDir).entries.map((e) => e.detail);
  const json = JSON.stringify(aiCatalogFromServers(servers, { publisher: "catalog.test" }));
  const path = join(listingDir, "ai-catalog.json");
  writeFileSync(path, json);
  return createHash("sha256").update(json).digest("hex");
}

function connectorRef(placements: PlacementDeclaration[]): ConnectorRef {
  return {
    url: UNREACHABLE,
    serverName: SERVER_NAME,
    transport: { type: "streamable-http", auth: { type: "bearer", token: "test-token" } },
    oauthScope: "workspace",
    ui: { placements },
  };
}

const mainPlacement: PlacementDeclaration = {
  slot: "sidebar.apps",
  resourceUri: "ui://outbound/main",
  route: "outbound",
  label: "Outbound",
};
const companiesPlacement: PlacementDeclaration = {
  slot: "sidebar.apps",
  resourceUri: "ui://outbound/companies",
  route: "companies",
  label: "Companies",
};
const contactsPlacement: PlacementDeclaration = {
  slot: "sidebar.apps",
  resourceUri: "ui://outbound/contacts",
  route: "contacts",
  label: "Contacts",
};

let workDir: string;
let yamlDir: string;
let listingDir: string;

beforeEach(() => {
  workDir = join(
    tmpdir(),
    `nb-catalog-ui-refresh-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  yamlDir = join(workDir, "catalog-yaml");
  listingDir = join(workDir, "listing");
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe("live catalog UI placement refresh", () => {
  test("adds, reorders, removes, preserves uncatalogued, clears mismatched, and suppresses no-op events", async () => {
    writeListing(yamlDir, listingDir, catalogYaml([mainPlacement]));

    const store = new WorkspaceStore(workDir);
    const wsWithConnector = await store.create("With Outbound");
    const wsWithoutConnector = await store.create("Without Outbound");
    await store.update(wsWithConnector.id, { connectors: [connectorRef([mainPlacement])] });

    const placementEvents: string[] = [];
    const sink: EventSink = {
      emit(event: RunEvent) {
        if (event.type === "placements.changed") placementEvents.push(event.data.wsId);
      },
    };

    const runtime = await Runtime.start({
      catalogs: [{ source: listingDir, policy: "available", name: "test", refreshMinutes: 1 }],
      events: [sink],
      identityProvider: devProvider,
      ...onScriptedAgent(),
      logging: { disabled: true },
      allowInsecureRemotes: true,
      workDir,
    });

    const urisFor = (wsId: string) =>
      runtime
        .getPlacementRegistry()
        .forWorkspace(wsId)
        .filter((p) => p.serverName === SERVER_NAME)
        .map((p) => p.resourceUri);

    const refreshAndReconcile = async () => {
      await runtime.getCatalogListings().refresh();
      await runtime.reconcileCatalogUiIfRunning();
    };

    try {
      // Unpinned catalog schedules the periodic refresh job.
      expect(
        runtime
          .getScheduler()
          .status()
          .some((j) => j.name === "catalogs.refresh"),
      ).toBe(true);
      expect(urisFor(wsWithConnector.id)).toEqual(["ui://outbound/main"]);
      expect(placementEvents).toEqual([]);

      // 1. Add placements.
      writeListing(
        yamlDir,
        listingDir,
        catalogYaml([mainPlacement, companiesPlacement, contactsPlacement]),
      );
      await refreshAndReconcile();
      expect(urisFor(wsWithConnector.id)).toEqual([
        "ui://outbound/main",
        "ui://outbound/companies",
        "ui://outbound/contacts",
      ]);
      expect(placementEvents).toEqual([wsWithConnector.id]);
      expect(runtime.getLifecycle().getInstance(SERVER_NAME, wsWithConnector.id)?.ui).toEqual({
        placements: [mainPlacement, companiesPlacement, contactsPlacement],
      });

      // 2. Unchanged listing bytes produce no event.
      placementEvents.length = 0;
      await refreshAndReconcile();
      expect(placementEvents).toEqual([]);

      // 3. Changed listing bytes with identical placements produce no event.
      writeListing(
        yamlDir,
        listingDir,
        catalogYaml([mainPlacement, companiesPlacement, contactsPlacement], {
          description: "Updated description only",
        }),
      );
      await refreshAndReconcile();
      expect(placementEvents).toEqual([]);

      // 4. Reorder placements.
      writeListing(
        yamlDir,
        listingDir,
        catalogYaml([contactsPlacement, mainPlacement, companiesPlacement]),
      );
      await refreshAndReconcile();
      expect(urisFor(wsWithConnector.id)).toEqual([
        "ui://outbound/contacts",
        "ui://outbound/main",
        "ui://outbound/companies",
      ]);
      expect(placementEvents).toEqual([wsWithConnector.id]);

      // 5. Remove one placement.
      placementEvents.length = 0;
      writeListing(yamlDir, listingDir, catalogYaml([contactsPlacement, companiesPlacement]));
      await refreshAndReconcile();
      expect(urisFor(wsWithConnector.id)).toEqual([
        "ui://outbound/contacts",
        "ui://outbound/companies",
      ]);
      expect(placementEvents).toEqual([wsWithConnector.id]);

      // 6. Uncatalogued connector keeps its stored UI and emits no event.
      placementEvents.length = 0;
      writeFileSync(
        join(listingDir, "ai-catalog.json"),
        JSON.stringify(aiCatalogFromServers([], { publisher: "catalog.test" })),
      );
      await refreshAndReconcile();
      expect(urisFor(wsWithConnector.id)).toEqual([
        "ui://outbound/contacts",
        "ui://outbound/companies",
      ]);
      expect(placementEvents).toEqual([]);

      // 7. Mismatched catalog entry (same name, different URL) clears UI and emits once.
      writeListing(yamlDir, listingDir, catalogYaml([mainPlacement], { url: OTHER_URL }));
      await refreshAndReconcile();
      expect(urisFor(wsWithConnector.id)).toEqual([]);
      expect(runtime.getLifecycle().getInstance(SERVER_NAME, wsWithConnector.id)?.ui).toBeNull();
      expect(placementEvents).toEqual([wsWithConnector.id]);

      // Workspace without the connector never received an event.
      expect(placementEvents).not.toContain(wsWithoutConnector.id);
    } finally {
      await runtime.shutdown();
    }
  }, 30_000);

  test("removes all placements when a bound catalog entry drops its host UI", async () => {
    writeListing(yamlDir, listingDir, catalogYaml([mainPlacement]));

    const store = new WorkspaceStore(workDir);
    const ws = await store.create("Fleet");
    await store.update(ws.id, { connectors: [connectorRef([mainPlacement])] });

    const placementEvents: string[] = [];
    const runtime = await Runtime.start({
      catalogs: [{ source: listingDir, policy: "available", name: "test", refreshMinutes: 1 }],
      events: [
        {
          emit(event: RunEvent) {
            if (event.type === "placements.changed") placementEvents.push(event.data.wsId);
          },
        },
      ],
      identityProvider: devProvider,
      ...onScriptedAgent(),
      logging: { disabled: true },
      allowInsecureRemotes: true,
      workDir,
    });

    try {
      writeListing(yamlDir, listingDir, catalogYaml([]));
      await runtime.getCatalogListings().refresh();
      await runtime.reconcileCatalogUiIfRunning();

      expect(
        runtime
          .getPlacementRegistry()
          .forWorkspace(ws.id)
          .filter((p) => p.serverName === SERVER_NAME),
      ).toEqual([]);
      expect(runtime.getLifecycle().getInstance(SERVER_NAME, ws.id)?.ui).toBeNull();
      expect(placementEvents).toEqual([ws.id]);
    } finally {
      await runtime.shutdown();
    }
  }, 30_000);

  test("does not register catalogs.refresh when every catalog is pinned", async () => {
    const pin = writeListing(yamlDir, listingDir, catalogYaml([mainPlacement]));
    const runtime = await Runtime.start({
      catalogs: [{ source: listingDir, policy: "available", name: "test", sha256: pin }],
      identityProvider: devProvider,
      ...onScriptedAgent(),
      logging: { disabled: true },
      allowInsecureRemotes: true,
      workDir,
    });
    try {
      expect(
        runtime
          .getScheduler()
          .status()
          .some((j) => j.name === "catalogs.refresh"),
      ).toBe(false);
    } finally {
      await runtime.shutdown();
    }
  }, 30_000);

  test("swaps and transfers routes between workspace connectors in one edit and emits one event", async () => {
    const idA = "ai.example.alpha/mcp";
    const idB = "ai.example.beta/mcp";
    const serverA = slugifyServerName(idA);
    const serverB = slugifyServerName(idB);
    const urlA = "http://127.0.0.1:11/mcp";
    const urlB = "http://127.0.0.1:12/mcp";

    const routeAlpha: PlacementDeclaration = {
      slot: "sidebar.apps",
      resourceUri: "ui://app/alpha",
      route: "alpha",
      label: "Alpha",
    };
    const routeBeta: PlacementDeclaration = {
      slot: "sidebar.apps",
      resourceUri: "ui://app/beta",
      route: "beta",
      label: "Beta",
    };

    const twoServerYaml = (
      placementsA: PlacementDeclaration[],
      placementsB: PlacementDeclaration[],
    ) => {
      const render = (
        id: string,
        title: string,
        url: string,
        placements: PlacementDeclaration[],
      ) => {
        const lines =
          placements.length === 0
            ? ""
            : `        placements:\n${placements
                .map(
                  (p) =>
                    `          - slot: ${p.slot}\n            resourceUri: ${p.resourceUri}` +
                    (p.route ? `\n            route: ${p.route}` : "") +
                    (p.label ? `\n            label: ${p.label}` : ""),
                )
                .join("\n")}\n`;
        return `  - name: ${id}
    title: ${title}
    description: Test connector
    version: "1.0.0"
    remotes:
      - type: streamable-http
        url: ${url}
    _meta:
      ai.nimblebrain/connector:
        auth: dcr
      ai.nimblebrain/host:
        hostVersion: "1.4"
${lines}`;
      };
      return `servers:\n${render(idA, "Alpha", urlA, placementsA)}${render(idB, "Beta", urlB, placementsB)}`;
    };

    writeListing(yamlDir, listingDir, twoServerYaml([routeAlpha], [routeBeta]));

    const store = new WorkspaceStore(workDir);
    const ws = await store.create("Swap");
    await store.update(ws.id, {
      connectors: [
        {
          url: urlA,
          serverName: serverA,
          transport: { type: "streamable-http", auth: { type: "bearer", token: "tok-a" } },
          oauthScope: "workspace",
          ui: { placements: [routeAlpha] },
        },
        {
          url: urlB,
          serverName: serverB,
          transport: { type: "streamable-http", auth: { type: "bearer", token: "tok-b" } },
          oauthScope: "workspace",
          ui: { placements: [routeBeta] },
        },
      ],
    });

    const placementEvents: string[] = [];
    const runtime = await Runtime.start({
      catalogs: [{ source: listingDir, policy: "available", name: "test", refreshMinutes: 1 }],
      events: [
        {
          emit(event: RunEvent) {
            if (event.type === "placements.changed") placementEvents.push(event.data.wsId);
          },
        },
      ],
      identityProvider: devProvider,
      ...onScriptedAgent(),
      logging: { disabled: true },
      allowInsecureRemotes: true,
      workDir,
    });

    const routesByServer = () =>
      runtime
        .getPlacementRegistry()
        .forWorkspace(ws.id)
        .filter((p) => p.serverName === serverA || p.serverName === serverB)
        .map((p) => `${p.serverName}:${p.route}`)
        .sort();

    try {
      expect(routesByServer()).toEqual([`${serverA}:alpha`, `${serverB}:beta`]);

      // 1. Swap routes between A and B in a single listing edit.
      writeListing(yamlDir, listingDir, twoServerYaml([routeBeta], [routeAlpha]));
      await runtime.getCatalogListings().refresh();
      await runtime.reconcileCatalogUiIfRunning();
      expect(routesByServer()).toEqual([`${serverA}:beta`, `${serverB}:alpha`]);
      expect(placementEvents).toEqual([ws.id]);

      // 2. Transfer alpha from later-ordered B to earlier-ordered A in one edit.
      placementEvents.length = 0;
      writeListing(yamlDir, listingDir, twoServerYaml([routeBeta, routeAlpha], []));
      await runtime.getCatalogListings().refresh();
      await runtime.reconcileCatalogUiIfRunning();
      expect(routesByServer()).toEqual([`${serverA}:alpha`, `${serverA}:beta`]);
      expect(placementEvents).toEqual([ws.id]);

      // 3. Split route swap across two reconciles: A moves to B's route while B still holds it,
      // then B releases that route on the next reconcile and A claims it.
      writeListing(yamlDir, listingDir, twoServerYaml([routeAlpha], [routeBeta]));
      await runtime.getCatalogListings().refresh();
      await runtime.reconcileCatalogUiIfRunning();
      expect(routesByServer()).toEqual([`${serverA}:alpha`, `${serverB}:beta`]);

      // First pass: B is temporarily absent (keeps beta); A switches to beta and loses to B.
      placementEvents.length = 0;
      writeListing(
        yamlDir,
        listingDir,
        `servers:\n  - name: ${idA}\n    title: Alpha\n    description: Test connector\n    version: "1.0.0"\n    remotes:\n      - type: streamable-http\n        url: ${urlA}\n    _meta:\n      ai.nimblebrain/connector:\n        auth: dcr\n      ai.nimblebrain/host:\n        hostVersion: "1.4"\n        placements:\n          - slot: ${routeBeta.slot}\n            resourceUri: ${routeBeta.resourceUri}\n            route: ${routeBeta.route}\n            label: ${routeBeta.label}\n`,
      );
      await runtime.getCatalogListings().refresh();
      await runtime.reconcileCatalogUiIfRunning();
      expect(routesByServer()).toEqual([`${serverB}:beta`]);

      // Second pass: B switches to alpha, releasing beta so A re-registers beta.
      writeListing(yamlDir, listingDir, twoServerYaml([routeBeta], [routeAlpha]));
      await runtime.getCatalogListings().refresh();
      await runtime.reconcileCatalogUiIfRunning();
      expect(routesByServer()).toEqual([`${serverA}:beta`, `${serverB}:alpha`]);
    } finally {
      await runtime.shutdown();
    }
  }, 30_000);

  test("wakes catalogs.refresh within RETRY_MS when a plain connector's plugin artifact fails after a listing edit", async () => {
    const plainId = "ai.example.plain-wake/mcp";
    const plainServer = slugifyServerName(plainId);
    const plainEndpoint = "http://127.0.0.1:19/mcp";

    const zipV1 = pluginZip({
      name: "plain-wake-plugin",
      servers: {
        plain: {
          name: plainId,
          url: plainEndpoint,
          meta: { auth: "dcr" },
          host: { hostVersion: "1.4", placements: [mainPlacement] },
        },
      },
    });
    const zipV2 = pluginZip({
      name: "plain-wake-plugin",
      servers: {
        plain: {
          name: plainId,
          url: plainEndpoint,
          meta: { auth: "dcr" },
          host: { hostVersion: "1.4", placements: [companiesPlacement] },
        },
      },
    });

    let currentListing: Uint8Array = new Uint8Array();
    let entryV1Path = "";
    let entryV2Path = "";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/.well-known/ai-catalog.json") {
          return new Response(currentListing, {
            headers: { "content-type": "application/ai-catalog+json" },
          });
        }
        if (path === entryV1Path) return new Response(zipV1, { status: 200 });
        if (path === entryV2Path) return new Response("unavailable", { status: 503 });
        return new Response("not found", { status: 404 });
      },
    });

    const base = `http://127.0.0.1:${server.port}`;
    const entryV1 = artifactEntry({
      name: "plain-wake-plugin",
      bytes: zipV1,
      base,
      servers: { plain: { name: plainId, auth: "dcr" } },
    });
    const entryV2 = artifactEntry({
      name: "plain-wake-plugin",
      bytes: zipV2,
      base,
      servers: { plain: { name: plainId, auth: "dcr" } },
    });
    entryV1Path = entryV1.path;
    entryV2Path = entryV2.path;
    currentListing = listingBytes([entryV1.entry]);

    const store = new WorkspaceStore(workDir);
    const ws = await store.create("Plain Retry");
    await store.update(ws.id, {
      connectors: [
        {
          url: plainEndpoint,
          serverName: plainServer,
          transport: { type: "streamable-http", auth: { type: "bearer", token: "tok" } },
          oauthScope: "workspace",
          ui: { placements: [mainPlacement] },
        },
      ],
    });

    const placementEvents: string[] = [];
    const runtime = await Runtime.start({
      catalogs: [
        {
          source: `${base}/.well-known/ai-catalog.json`,
          policy: "available",
          name: "test",
          refreshMinutes: 15,
        },
      ],
      events: [
        {
          emit(event: RunEvent) {
            if (event.type === "placements.changed") placementEvents.push(event.data.wsId);
          },
        },
      ],
      identityProvider: devProvider,
      ...onScriptedAgent(),
      logging: { disabled: true },
      allowInsecureRemotes: true,
      workDir,
    });

    try {
      const initialJob = runtime
        .getScheduler()
        .status()
        .find((j) => j.name === "catalogs.refresh");
      expect(initialJob?.nextAt).toBeDefined();
      expect(initialJob!.nextAt!).toBeGreaterThan(Date.now() + RETRY_MS * 2);

      // Listing updates to v2 whose artifact returns 503; runtime must wake catalogs.refresh within RETRY_MS.
      currentListing = listingBytes([entryV2.entry]);
      const before = Date.now();
      await runtime.getCatalogListings().refresh();
      await runtime.reconcileCatalogUiIfRunning();

      const afterJob = runtime
        .getScheduler()
        .status()
        .find((j) => j.name === "catalogs.refresh");
      expect(afterJob?.nextAt).toBeDefined();
      expect(afterJob!.nextAt!).toBeGreaterThanOrEqual(before);
      expect(afterJob!.nextAt!).toBeLessThanOrEqual(Date.now() + RETRY_MS);
      expect(placementEvents).toEqual([]);
    } finally {
      await runtime.shutdown();
      await server.stop(true);
    }
  }, 30_000);

  test("reconciles live UI placements immediately when update_plugin updates an installed available plugin", async () => {
    writeListing(yamlDir, listingDir, catalogYaml([mainPlacement]));

    const admin = {
      id: "user-admin",
      email: "admin@example.com",
      displayName: "Admin",
      orgRole: "member" as const,
      preferences: {},
    };
    const store = new WorkspaceStore(workDir);
    const ws = await store.create("Plugin Update", {
      members: [{ userId: admin.id, role: "admin" }],
    });

    const placementEvents: string[] = [];
    const runtime = await Runtime.start({
      catalogs: [{ source: listingDir, policy: "available", name: "test", refreshMinutes: 1 }],
      events: [
        {
          emit(event: RunEvent) {
            if (event.type === "placements.changed") placementEvents.push(event.data.wsId);
          },
        },
      ],
      identityProvider: devProvider,
      ...onScriptedAgent(),
      logging: { disabled: true },
      allowInsecureRemotes: true,
      workDir,
    });

    const address = `${SERVER_NAME}@test`;
    const tool = createManageConnectorsTool({
      runtime,
      getIdentity: () => admin,
      getWorkspaceId: () => ws.id,
    });
    const urisFor = () =>
      runtime
        .getPlacementRegistry()
        .forWorkspace(ws.id)
        .filter((p) => p.serverName === SERVER_NAME)
        .map((p) => p.resourceUri);

    try {
      const installed = await tool.handler({ action: "install", address });
      expect(installed.isError).toBe(false);
      expect(urisFor()).toEqual(["ui://outbound/main"]);
      placementEvents.length = 0;

      // Catalog adds Companies and Contacts while keeping the same URL and auth.
      // Because the plugin is installed from an `available` catalog, refreshing the
      // listing alone leaves the installed placements unchanged until Update runs.
      writeListing(
        yamlDir,
        listingDir,
        catalogYaml([mainPlacement, companiesPlacement, contactsPlacement]),
      );
      await runtime.getCatalogListings().refresh();
      await runtime.reconcileCatalogUiIfRunning();
      expect(urisFor()).toEqual(["ui://outbound/main"]);
      expect(placementEvents).toEqual([]);

      // Admin applies update_plugin: placements, instance.ui, list_plugins apps, and
      // placements.changed SSE all update immediately without a restart.
      const updated = await tool.handler({ action: "update_plugin", address });
      expect(updated.isError).toBe(false);
      expect(urisFor()).toEqual([
        "ui://outbound/main",
        "ui://outbound/companies",
        "ui://outbound/contacts",
      ]);
      expect(runtime.getLifecycle().getInstance(SERVER_NAME, ws.id)?.ui).toEqual({
        placements: [mainPlacement, companiesPlacement, contactsPlacement],
      });
      expect(placementEvents).toEqual([ws.id]);

      const listed = await tool.handler({ action: "list_plugins" });
      expect(listed.isError).toBe(false);
      const plugins = (
        listed.structuredContent as {
          plugins: Array<{ address?: string; apps: Array<{ resourceUri: string }> }>;
        }
      ).plugins;
      expect(plugins.find((p) => p.address === address)?.apps.map((a) => a.resourceUri)).toEqual([
        "ui://outbound/main",
        "ui://outbound/companies",
        "ui://outbound/contacts",
      ]);

      // Updating for a non-UI metadata change suppresses placements.changed.
      placementEvents.length = 0;
      writeListing(
        yamlDir,
        listingDir,
        catalogYaml([mainPlacement, companiesPlacement, contactsPlacement], {
          description: "Description tweak only",
        }),
      );
      await runtime.getCatalogListings().refresh();
      await runtime.reconcileCatalogUiIfRunning();
      const updatedNoUiChange = await tool.handler({ action: "update_plugin", address });
      expect(updatedNoUiChange.isError).toBe(false);
      expect(placementEvents).toEqual([]);
    } finally {
      await runtime.shutdown();
    }
  }, 30_000);

  test("switches a shared connector's live UI placements to the remaining plugin when the first supplier uninstalls", async () => {
    const sharedId = "ai.example.shared-ui/mcp";
    const sharedServer = slugifyServerName(sharedId);
    const sharedEndpoint = "http://127.0.0.1:29/mcp";

    const zipA = pluginZip({
      name: "plugin-a",
      servers: {
        shared: {
          name: sharedId,
          url: sharedEndpoint,
          meta: { auth: "dcr" },
          host: { hostVersion: "1.4", placements: [mainPlacement] },
        },
      },
    });
    const zipB = pluginZip({
      name: "plugin-b",
      servers: {
        shared: {
          name: sharedId,
          url: sharedEndpoint,
          meta: { auth: "dcr" },
          host: { hostVersion: "1.4", placements: [companiesPlacement, contactsPlacement] },
        },
      },
    });

    let pathA = "";
    let pathB = "";
    let currentListing: Uint8Array = new Uint8Array();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/.well-known/ai-catalog.json") {
          return new Response(currentListing, {
            headers: { "content-type": "application/ai-catalog+json" },
          });
        }
        if (path === pathA) return new Response(zipA, { status: 200 });
        if (path === pathB) return new Response(zipB, { status: 200 });
        return new Response("not found", { status: 404 });
      },
    });

    const base = `http://127.0.0.1:${server.port}`;
    const entryA = artifactEntry({
      name: "plugin-a",
      bytes: zipA,
      base,
      servers: { shared: { name: sharedId, auth: "dcr" } },
    });
    const entryB = artifactEntry({
      name: "plugin-b",
      bytes: zipB,
      base,
      servers: { shared: { name: sharedId, auth: "dcr" } },
    });
    pathA = entryA.path;
    pathB = entryB.path;
    currentListing = listingBytes([entryA.entry, entryB.entry]);

    const admin = {
      id: "user-admin",
      email: "admin@example.com",
      displayName: "Admin",
      orgRole: "member" as const,
      preferences: {},
    };
    const store = new WorkspaceStore(workDir);
    const ws = await store.create("Shared Uninstall", {
      members: [{ userId: admin.id, role: "admin" }],
    });

    const placementEvents: string[] = [];
    const runtime = await Runtime.start({
      catalogs: [
        {
          source: `${base}/.well-known/ai-catalog.json`,
          policy: "available",
          name: "test",
          refreshMinutes: 15,
        },
      ],
      events: [
        {
          emit(event: RunEvent) {
            if (event.type === "placements.changed") placementEvents.push(event.data.wsId);
          },
        },
      ],
      identityProvider: devProvider,
      ...onScriptedAgent(),
      logging: { disabled: true },
      allowInsecureRemotes: true,
      workDir,
    });

    const tool = createManageConnectorsTool({
      runtime,
      getIdentity: () => admin,
      getWorkspaceId: () => ws.id,
    });
    const urisFor = () =>
      runtime
        .getPlacementRegistry()
        .forWorkspace(ws.id)
        .filter((p) => p.serverName === sharedServer)
        .map((p) => p.resourceUri);

    try {
      expect((await tool.handler({ action: "install", address: "plugin-a@test" })).isError).toBe(
        false,
      );
      expect((await tool.handler({ action: "install", address: "plugin-b@test" })).isError).toBe(
        false,
      );
      // Plugin A was installed first, so its server record supplies the shared connector's UI.
      expect(urisFor()).toEqual(["ui://outbound/main"]);
      placementEvents.length = 0;

      // Uninstalling Plugin A keeps the shared connector for Plugin B and switches its
      // live UI placements to Plugin B's record immediately.
      const removed = await tool.handler({ action: "uninstall", address: "plugin-a@test" });
      expect(removed.isError).toBe(false);
      expect(urisFor()).toEqual(["ui://outbound/companies", "ui://outbound/contacts"]);
      expect(runtime.getLifecycle().getInstance(sharedServer, ws.id)?.ui).toEqual({
        placements: [companiesPlacement, contactsPlacement],
      });
      expect(placementEvents).toEqual([ws.id]);
    } finally {
      await runtime.shutdown();
      await server.stop(true);
    }
  }, 30_000);

  test("reconciles live UI placements when retrying an interrupted install whose artifact placements changed", async () => {
    const pluginId = "ai.example.interrupted-ui/mcp";
    const pluginServer = slugifyServerName(pluginId);
    const pluginEndpoint = "http://127.0.0.1:31/mcp";

    const zipV1 = pluginZip({
      name: "interrupted-ui",
      servers: {
        main: {
          name: pluginId,
          url: pluginEndpoint,
          meta: { auth: "dcr" },
          host: { hostVersion: "1.4", placements: [mainPlacement] },
        },
      },
    });
    const zipV2 = pluginZip({
      name: "interrupted-ui",
      servers: {
        main: {
          name: pluginId,
          url: pluginEndpoint,
          meta: { auth: "dcr" },
          host: { hostVersion: "1.4", placements: [companiesPlacement, contactsPlacement] },
        },
      },
    });

    let pathV1 = "";
    let pathV2 = "";
    let currentListing: Uint8Array = new Uint8Array();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/.well-known/ai-catalog.json") {
          return new Response(currentListing, {
            headers: { "content-type": "application/ai-catalog+json" },
          });
        }
        if (path === pathV1) return new Response(zipV1, { status: 200 });
        if (path === pathV2) return new Response(zipV2, { status: 200 });
        return new Response("not found", { status: 404 });
      },
    });

    const base = `http://127.0.0.1:${server.port}`;
    const entryV1 = artifactEntry({
      name: "interrupted-ui",
      bytes: zipV1,
      base,
      servers: { main: { name: pluginId, auth: "dcr" } },
    });
    const entryV2 = artifactEntry({
      name: "interrupted-ui",
      bytes: zipV2,
      base,
      servers: { main: { name: pluginId, auth: "dcr" } },
    });
    pathV1 = entryV1.path;
    pathV2 = entryV2.path;
    currentListing = listingBytes([entryV1.entry]);

    const admin = {
      id: "user-admin",
      email: "admin@example.com",
      displayName: "Admin",
      orgRole: "member" as const,
      preferences: {},
    };
    const store = new WorkspaceStore(workDir);
    const ws = await store.create("Interrupted Install", {
      members: [{ userId: admin.id, role: "admin" }],
    });

    const placementEvents: string[] = [];
    const runtime = await Runtime.start({
      catalogs: [
        {
          source: `${base}/.well-known/ai-catalog.json`,
          policy: "available",
          name: "test",
          refreshMinutes: 15,
        },
      ],
      events: [
        {
          emit(event: RunEvent) {
            if (event.type === "placements.changed") placementEvents.push(event.data.wsId);
          },
        },
      ],
      identityProvider: devProvider,
      ...onScriptedAgent(),
      logging: { disabled: true },
      allowInsecureRemotes: true,
      workDir,
    });

    const tool = createManageConnectorsTool({
      runtime,
      getIdentity: () => admin,
      getWorkspaceId: () => ws.id,
    });
    const urisFor = () =>
      runtime
        .getPlacementRegistry()
        .forWorkspace(ws.id)
        .filter((p) => p.serverName === pluginServer)
        .map((p) => p.resourceUri);

    try {
      const first = await tool.handler({ action: "install", address: "interrupted-ui@test" });
      expect(first.isError).toBe(false);
      expect(urisFor()).toEqual(["ui://outbound/main"]);

      // Simulate an install that stopped after creating the connector but before writing the
      // plugin record, while the catalog updates the plugin's artifact placements.
      await runtime.getWorkspaceStore().update(ws.id, { plugins: [] });
      placementEvents.length = 0;
      currentListing = listingBytes([entryV2.entry]);
      await runtime.getCatalogListings().refresh();
      await runtime.reconcileCatalogUiIfRunning();
      expect(urisFor()).toEqual(["ui://outbound/main"]);
      expect(placementEvents).toEqual([]);

      // Retrying install takes the duplicate-connector path, writes the new record, and
      // immediately reconciles live placements and emits placements.changed.
      const retried = await tool.handler({ action: "install", address: "interrupted-ui@test" });
      expect(retried.isError).toBe(false);
      expect(urisFor()).toEqual(["ui://outbound/companies", "ui://outbound/contacts"]);
      expect(runtime.getLifecycle().getInstance(pluginServer, ws.id)?.ui).toEqual({
        placements: [companiesPlacement, contactsPlacement],
      });
      expect(placementEvents).toEqual([ws.id]);
    } finally {
      await runtime.shutdown();
      await server.stop(true);
    }
  }, 30_000);

  test("scopes plugin-mutation UI reconciliation to the changed workspace without sweeping unrelated workspaces or clearing retry deadlines", async () => {
    const ownedId = "ai.example.scoped-owned/mcp";
    const ownedServer = slugifyServerName(ownedId);
    const ownedEndpoint = "http://127.0.0.1:32/mcp";

    const plainId = "ai.example.scoped-plain-503/mcp";
    const plainServer = slugifyServerName(plainId);
    const plainEndpoint = "http://127.0.0.1:33/mcp";

    const zipV1 = pluginZip({
      name: "scoped-owned",
      servers: {
        owned: {
          name: ownedId,
          url: ownedEndpoint,
          meta: { auth: "dcr" },
          host: { hostVersion: "1.4", placements: [mainPlacement] },
        },
      },
    });
    const zipV2 = pluginZip({
      name: "scoped-owned",
      servers: {
        owned: {
          name: ownedId,
          url: ownedEndpoint,
          meta: { auth: "dcr" },
          host: { hostVersion: "1.4", placements: [mainPlacement, companiesPlacement] },
        },
      },
    });
    const zipPlain = pluginZip({
      name: "scoped-plain-503",
      servers: {
        plain: {
          name: plainId,
          url: plainEndpoint,
          meta: { auth: "dcr" },
          host: { hostVersion: "1.4", placements: [contactsPlacement] },
        },
      },
    });

    let pathV1 = "";
    let pathV2 = "";
    let pathPlain = "";
    let plainFetches = 0;
    let currentListing: Uint8Array = new Uint8Array();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/.well-known/ai-catalog.json") {
          return new Response(currentListing, {
            headers: { "content-type": "application/ai-catalog+json" },
          });
        }
        if (path === pathV1) return new Response(zipV1, { status: 200 });
        if (path === pathV2) return new Response(zipV2, { status: 200 });
        if (path === pathPlain) {
          plainFetches += 1;
          return new Response("unavailable", { status: 503 });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const base = `http://127.0.0.1:${server.port}`;
    const entryV1 = artifactEntry({
      name: "scoped-owned",
      bytes: zipV1,
      base,
      servers: { owned: { name: ownedId, auth: "dcr" } },
    });
    const entryV2 = artifactEntry({
      name: "scoped-owned",
      bytes: zipV2,
      base,
      servers: { owned: { name: ownedId, auth: "dcr" } },
    });
    const entryPlain = artifactEntry({
      name: "scoped-plain-503",
      bytes: zipPlain,
      base,
      servers: { plain: { name: plainId, auth: "dcr" } },
    });
    pathV1 = entryV1.path;
    pathV2 = entryV2.path;
    pathPlain = entryPlain.path;
    currentListing = listingBytes([entryV1.entry, entryPlain.entry]);

    const admin = {
      id: "user-admin",
      email: "admin@example.com",
      displayName: "Admin",
      orgRole: "member" as const,
      preferences: {},
    };
    const store = new WorkspaceStore(workDir);
    const wsA = await store.create("Mutated Workspace", {
      members: [{ userId: admin.id, role: "admin" }],
    });
    const wsB = await store.create("Unrelated Retry Workspace");
    const wsC = await store.create("Unrelated Idle Workspace");
    const wsD = await store.create("Second Unrelated Idle Workspace");
    await store.update(wsB.id, {
      connectors: [
        {
          url: plainEndpoint,
          serverName: plainServer,
          transport: { type: "streamable-http", auth: { type: "bearer", token: "tok" } },
          oauthScope: "workspace",
          ui: { placements: [mainPlacement] },
        },
      ],
    });
    await store.update(wsC.id, {
      connectors: [connectorRef([mainPlacement])],
    });
    await store.update(wsD.id, {
      connectors: [connectorRef([mainPlacement])],
    });

    const placementEvents: string[] = [];
    const runtime = await Runtime.start({
      catalogs: [
        {
          source: `${base}/.well-known/ai-catalog.json`,
          policy: "available",
          name: "test",
          refreshMinutes: 15,
        },
      ],
      events: [
        {
          emit(event: RunEvent) {
            if (event.type === "placements.changed") placementEvents.push(event.data.wsId);
          },
        },
      ],
      identityProvider: devProvider,
      ...onScriptedAgent(),
      logging: { disabled: true },
      allowInsecureRemotes: true,
      workDir,
    });

    const toolA = createManageConnectorsTool({
      runtime,
      getIdentity: () => admin,
      getWorkspaceId: () => wsA.id,
    });
    const urisForA = () =>
      runtime
        .getPlacementRegistry()
        .forWorkspace(wsA.id)
        .filter((p) => p.serverName === ownedServer)
        .map((p) => p.resourceUri);

    try {
      // Boot recorded a retry deadline for wsB's unreachable plain artifact.
      const bootRetryAt = Reflect.get(runtime, "_uiReconcileRetryAt") as number | null;
      expect(bootRetryAt).not.toBeNull();
      expect(plainFetches).toBeGreaterThanOrEqual(1);

      expect(
        (await toolA.handler({ action: "install", address: "scoped-owned@test" })).isError,
      ).toBe(false);
      expect(urisForA()).toEqual(["ui://outbound/main"]);

      // Publish v2 and refresh the catalog listing before spying on wsA's update_plugin.
      currentListing = listingBytes([entryV2.entry, entryPlain.entry]);
      await runtime.getCatalogListings().refresh();
      await runtime.reconcileCatalogUiIfRunning();
      const retryBeforeUpdate = Reflect.get(runtime, "_uiReconcileRetryAt") as number | null;
      expect(retryBeforeUpdate).not.toBeNull();

      placementEvents.length = 0;
      const plainFetchesBefore = plainFetches;
      const getSpy = spyOn(runtime.getWorkspaceStore(), "get");
      try {
        const updated = await toolA.handler({
          action: "update_plugin",
          address: "scoped-owned@test",
        });
        expect(updated.isError).toBe(false);
        expect(urisForA()).toEqual(["ui://outbound/main", "ui://outbound/companies"]);
        expect(placementEvents).toEqual([wsA.id]);

        const readWsIds = getSpy.mock.calls.map(([id]) => id);
        expect(readWsIds).not.toContain(wsB.id);
        expect(readWsIds).not.toContain(wsC.id);
        expect(readWsIds).not.toContain(wsD.id);
        expect(plainFetches).toBe(plainFetchesBefore);
        expect(Reflect.get(runtime, "_uiReconcileRetryAt")).toBe(retryBeforeUpdate);

        const origGet = WorkspaceStore.prototype.get.bind(runtime.getWorkspaceStore());
        const countReads = (id: string) => getSpy.mock.calls.filter(([ws]) => ws === id).length;
        const holdFirstRead = (targetWsId: string) => {
          const paused = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          let held = false;
          getSpy.mockImplementation(async (id: string) => {
            if (id === targetWsId && !held) {
              held = true;
              paused.resolve();
              await release.promise;
            }
            return origGet(id);
          });
          return { paused: paused.promise, release: () => release.resolve() };
        };

        // Queueing multiple distinct scoped workspaces (plus a duplicate) behind an in-flight
        // global pass retains every distinct workspace and coalesces duplicates into one pass.
        getSpy.mockClear();
        const holdB = holdFirstRead(wsB.id);
        const globalPass = runtime.reconcileCatalogUi();
        await holdB.paused;
        expect(runtime.reconcileCatalogUi(wsA.id)).toBe(globalPass);
        expect(runtime.reconcileCatalogUi(wsC.id)).toBe(globalPass);
        expect(runtime.reconcileCatalogUi(wsA.id)).toBe(globalPass);
        holdB.release();
        await globalPass;
        expect(countReads(wsA.id)).toBe(4);
        expect(countReads(wsB.id)).toBe(2);
        expect(countReads(wsC.id)).toBe(4);
        expect(countReads(wsD.id)).toBe(2);

        // Queueing a global refresh behind an in-flight scoped pass supersedes previously
        // queued workspaces and is not downgraded by later scoped requests, so idle wsD runs.
        getSpy.mockClear();
        const holdA = holdFirstRead(wsA.id);
        const scopedPass = runtime.reconcileCatalogUi(wsA.id);
        await holdA.paused;
        expect(runtime.reconcileCatalogUi(wsB.id)).toBe(scopedPass);
        expect(runtime.reconcileCatalogUi()).toBe(scopedPass);
        expect(runtime.reconcileCatalogUi(wsC.id)).toBe(scopedPass);
        holdA.release();
        await scopedPass;
        expect(countReads(wsA.id)).toBe(4);
        expect(countReads(wsB.id)).toBe(2);
        expect(countReads(wsC.id)).toBe(2);
        expect(countReads(wsD.id)).toBe(2);
        getSpy.mockImplementation(origGet);

        // Uninstalling wsA's only connector leaves wsA with zero instances; the scoped pass
        // must neither read unrelated workspaces nor clear wsB's retry deadline.
        getSpy.mockClear();
        const removed = await toolA.handler({
          action: "uninstall",
          address: "scoped-owned@test",
        });
        expect(removed.isError).toBe(false);
        const uninstallReadWsIds = getSpy.mock.calls.map(([id]) => id);
        expect(uninstallReadWsIds).not.toContain(wsB.id);
        expect(uninstallReadWsIds).not.toContain(wsC.id);
        expect(uninstallReadWsIds).not.toContain(wsD.id);
        expect(Reflect.get(runtime, "_uiReconcileRetryAt")).toBe(retryBeforeUpdate);
      } finally {
        getSpy.mockRestore();
      }
    } finally {
      await runtime.shutdown();
      await server.stop(true);
    }
  }, 30_000);
});
