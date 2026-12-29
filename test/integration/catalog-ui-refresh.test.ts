/**
 * Installed workspace connectors refresh their UI placements when an unpinned
 * AI Catalog listing changes on disk — without a pod restart or reinstall.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aiCatalogFromServers } from "../../scripts/lib/connector-list-to-ai-catalog.ts";
import { readCatalogEntries } from "../../src/connectors/catalog/read.ts";
import { slugifyServerName } from "../../src/connectors/runtime/paths.ts";
import type { ConnectorRef, PlacementDeclaration } from "../../src/connectors/runtime/types.ts";
import type { EventSink, RunEvent } from "../../src/run/types.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { WorkspaceStore } from "../../src/workspace/workspace-store.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { devProvider } from "../helpers/dev-provider.ts";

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
      await runtime.reconcileCatalogUi();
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
      await runtime.reconcileCatalogUi();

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
});
