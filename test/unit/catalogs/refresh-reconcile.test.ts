/**
 * Catalog UI placement reconciliation on the fake clock:
 * - Transient failures reading a changed plugin artifact for a plain connector
 *   are retried by `catalogs.refresh` after `RETRY_MS` even when listing bytes
 *   do not change again, converging with one `placements.changed` event.
 * - Two-pass placement reconciliation unregisters changed connectors before
 *   registering replacements, so route swaps/transfers succeed without
 *   allowing a new claimant to evict an unchanged holder.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NoopEventSink } from "../../../src/adapters/noop-events.ts";
import { listedServerRecords } from "../../../src/catalogs/listed-records.ts";
import { plainConnectorRecords, RETRY_MS } from "../../../src/catalogs/plain-records.ts";
import { createCatalogListings } from "../../../src/catalogs/reader.ts";
import { ConnectorCatalog } from "../../../src/connectors/catalog/catalog.ts";
import { withCatalogUi } from "../../../src/connectors/runtime/catalog-ui.ts";
import { ConnectorLifecycleManager } from "../../../src/connectors/runtime/lifecycle.ts";
import { slugifyServerName } from "../../../src/connectors/runtime/paths.ts";
import type {
  ConnectorInstance,
  ConnectorRef,
  PlacementDeclaration,
} from "../../../src/connectors/runtime/types.ts";
import { PlacementRegistry } from "../../../src/runtime/placement-registry.ts";
import { applyCatalogUiChanges, scheduleCatalogRefresh } from "../../../src/runtime/runtime.ts";
import { createFakeClock } from "../../../src/scheduling/fake-clock.ts";
import { createScheduler } from "../../../src/scheduling/scheduler.ts";
import { listingBytes, urlCatalog } from "../../helpers/ai-catalog.ts";
import { fakeFetch } from "../../helpers/fake-fetch.ts";
import { artifactEntry, pluginZip } from "../../helpers/plugin-artifacts.ts";

const BASE = "https://catalog.test";
const LISTING_URL = `${BASE}/.well-known/ai-catalog.json`;
const SERVER_ID = "ai.example.plain/mcp";
const SERVER_NAME = slugifyServerName(SERVER_ID);
const ENDPOINT = "https://plain.example.test/mcp";
const WS_ID = "ws-plain";

const alphaPlacement: PlacementDeclaration = {
  slot: "sidebar.apps",
  resourceUri: "ui://plain/alpha",
  route: "alpha",
  label: "Alpha",
};
const nextPlacement: PlacementDeclaration = {
  slot: "sidebar.apps",
  resourceUri: "ui://plain/new",
  route: "new",
  label: "New",
};

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "nb-catalog-refresh-reconcile-"));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe("catalogs.refresh retry on transient plain-connector artifact failure", () => {
  test("converges on the next retry window with unchanged listing bytes and emits one event", async () => {
    const clock = createFakeClock(1_000_000);
    const scheduler = createScheduler({ clock });

    const zipV1 = pluginZip({
      name: "plain-retry-plugin",
      servers: {
        plain: {
          name: SERVER_ID,
          url: ENDPOINT,
          meta: { auth: "dcr" },
          host: { hostVersion: "1.4", placements: [alphaPlacement] },
        },
      },
    });
    const zipV2 = pluginZip({
      name: "plain-retry-plugin",
      servers: {
        plain: {
          name: SERVER_ID,
          url: ENDPOINT,
          meta: { auth: "dcr" },
          host: { hostVersion: "1.4", placements: [nextPlacement] },
        },
      },
    });

    const entryV1 = artifactEntry({
      name: "plain-retry-plugin",
      bytes: zipV1,
      base: BASE,
      servers: { plain: { name: SERVER_ID, auth: "dcr" } },
    });
    const entryV2 = artifactEntry({
      name: "plain-retry-plugin",
      bytes: zipV2,
      base: BASE,
      servers: { plain: { name: SERVER_ID, auth: "dcr" } },
    });

    let currentListing = listingBytes([entryV1.entry]);
    let v2Available = false;
    const fetchImpl = fakeFetch(async (input) => {
      const url = String(input);
      if (url === LISTING_URL) return new Response(currentListing, { status: 200 });
      if (url === `${BASE}${entryV1.path}`) return new Response(zipV1, { status: 200 });
      if (url === `${BASE}${entryV2.path}`) {
        return v2Available
          ? new Response(zipV2, { status: 200 })
          : new Response("unavailable", { status: 503 });
      }
      return new Response("not found", { status: 404 });
    });

    const listings = createCatalogListings({
      catalogs: [urlCatalog("test", LISTING_URL, { refreshMs: 15 * 60_000 })],
      cacheDir: join(workDir, "cache", "catalogs"),
      fetchImpl,
      now: () => clock.now(),
    });

    const ref: ConnectorRef = {
      url: ENDPOINT,
      serverName: SERVER_NAME,
      transport: { type: "streamable-http", auth: { type: "bearer", token: "tok" } },
      oauthScope: "workspace",
      ui: { placements: [alphaPlacement] },
    };

    const lifecycle = new ConnectorLifecycleManager(new NoopEventSink());
    const registry = new PlacementRegistry();
    await lifecycle.seedInstance(SERVER_NAME, ENDPOINT, ref, undefined, WS_ID);
    registry.register(SERVER_NAME, [alphaPlacement], WS_ID);

    const events: string[] = [];
    let retryAt: number | null = null;
    let inFlight: Promise<void> | null = null;
    let handle: ReturnType<typeof scheduleCatalogRefresh> = null;

    const reconcile = (): Promise<void> => {
      if (inFlight) return inFlight;
      inFlight = (async () => {
        let nextRetryAt: number | null = null;
        const base = new ConnectorCatalog(async () =>
          listedServerRecords(await listings.snapshots()),
        );
        const ownerCatalog = base.forOwner(
          async () => [],
          () =>
            plainConnectorRecords({
              workDir,
              refs: async () => [ref],
              snapshots: () => listings.snapshots(),
              fetchImpl,
              now: () => clock.now(),
              onArtifactRetryAt: (at) => {
                nextRetryAt = nextRetryAt === null ? at : Math.min(nextRetryAt, at);
              },
            }),
        );
        const entries = await ownerCatalog.catalogEntries();
        const rows = lifecycle
          .getInstances()
          .filter(
            (inst): inst is ConnectorInstance & { ref: ConnectorRef } => inst.ref !== undefined,
          )
          .map((inst) => ({
            wsId: inst.wsId,
            serverName: inst.serverName,
            connector: { ...inst.ref, ui: inst.ui },
            instance: inst,
          }));
        const updated = withCatalogUi(rows, entries);
        const affected = applyCatalogUiChanges(rows, updated, lifecycle, registry);
        for (const wsId of affected) events.push(wsId);
        retryAt = nextRetryAt;
        if (nextRetryAt !== null) handle?.wake({ at: nextRetryAt });
      })().finally(() => {
        inFlight = null;
      });
      return inFlight;
    };

    listings.onChanged(() => {
      void reconcile();
    });

    handle = scheduleCatalogRefresh(scheduler, {
      listings,
      reconcile,
      reconcileIfRunning: async () => {
        await inFlight;
      },
      retryAt: () => retryAt,
      now: () => clock.now(),
    });
    expect(handle).not.toBeNull();

    scheduler.start();
    await clock.flush();
    expect(registry.forWorkspace(WS_ID).map((p) => p.route)).toEqual(["alpha"]);
    expect(events).toEqual([]);

    // Listing changes to v2 while the v2 artifact returns 503.
    currentListing = listingBytes([entryV2.entry]);
    await clock.advance(15 * 60_000);
    expect(registry.forWorkspace(WS_ID).map((p) => p.route)).toEqual(["alpha"]);
    expect(events).toEqual([]);
    expect(retryAt).toBe(clock.now() + RETRY_MS);

    // Artifact recovers without any further change to the listing bytes.
    v2Available = true;
    await clock.advance(RETRY_MS);
    expect(registry.forWorkspace(WS_ID).map((p) => p.route)).toEqual(["new"]);
    expect(events).toEqual([WS_ID]);
    expect(retryAt).toBeNull();

    // Subsequent refresh ticks with unchanged listing bytes emit no more events.
    await clock.advance(15 * 60_000);
    expect(events).toEqual([WS_ID]);

    await scheduler.stop(0);
  });

  test("converges a route swap split across a transient artifact failure and its scheduled retry", async () => {
    const clock = createFakeClock(2_000_000);
    const scheduler = createScheduler({ clock });

    const idA = "ai.example.swap-a/mcp";
    const idB = "ai.example.swap-b/mcp";
    const serverA = slugifyServerName(idA);
    const serverB = slugifyServerName(idB);
    const endpointA = "https://swap-a.example.test/mcp";
    const endpointB = "https://swap-b.example.test/mcp";

    const betaPlacement: PlacementDeclaration = {
      slot: "sidebar.apps",
      resourceUri: "ui://plain/beta",
      route: "beta",
      label: "Beta",
    };

    const zipAv1 = pluginZip({
      name: "swap-a-plugin",
      servers: {
        a: {
          name: idA,
          url: endpointA,
          meta: { auth: "dcr" },
          host: { hostVersion: "1.4", placements: [alphaPlacement] },
        },
      },
    });
    const zipAv2 = pluginZip({
      name: "swap-a-plugin",
      servers: {
        a: {
          name: idA,
          url: endpointA,
          meta: { auth: "dcr" },
          host: { hostVersion: "1.4", placements: [betaPlacement] },
        },
      },
    });
    const zipBv1 = pluginZip({
      name: "swap-b-plugin",
      servers: {
        b: {
          name: idB,
          url: endpointB,
          meta: { auth: "dcr" },
          host: { hostVersion: "1.4", placements: [betaPlacement] },
        },
      },
    });
    const zipBv2 = pluginZip({
      name: "swap-b-plugin",
      servers: {
        b: {
          name: idB,
          url: endpointB,
          meta: { auth: "dcr" },
          host: { hostVersion: "1.4", placements: [alphaPlacement] },
        },
      },
    });

    const entryAv1 = artifactEntry({
      name: "swap-a-plugin",
      bytes: zipAv1,
      base: BASE,
      servers: { a: { name: idA, auth: "dcr" } },
    });
    const entryAv2 = artifactEntry({
      name: "swap-a-plugin",
      bytes: zipAv2,
      base: BASE,
      servers: { a: { name: idA, auth: "dcr" } },
    });
    const entryBv1 = artifactEntry({
      name: "swap-b-plugin",
      bytes: zipBv1,
      base: BASE,
      servers: { b: { name: idB, auth: "dcr" } },
    });
    const entryBv2 = artifactEntry({
      name: "swap-b-plugin",
      bytes: zipBv2,
      base: BASE,
      servers: { b: { name: idB, auth: "dcr" } },
    });

    let currentListing = listingBytes([entryAv1.entry, entryBv1.entry]);
    let bv2Available = false;
    const fetchImpl = fakeFetch(async (input) => {
      const url = String(input);
      if (url === LISTING_URL) return new Response(currentListing, { status: 200 });
      if (url === `${BASE}${entryAv1.path}`) return new Response(zipAv1, { status: 200 });
      if (url === `${BASE}${entryAv2.path}`) return new Response(zipAv2, { status: 200 });
      if (url === `${BASE}${entryBv1.path}`) return new Response(zipBv1, { status: 200 });
      if (url === `${BASE}${entryBv2.path}`) {
        return bv2Available
          ? new Response(zipBv2, { status: 200 })
          : new Response("unavailable", { status: 503 });
      }
      return new Response("not found", { status: 404 });
    });

    const listings = createCatalogListings({
      catalogs: [urlCatalog("swap", LISTING_URL, { refreshMs: 15 * 60_000 })],
      cacheDir: join(workDir, "cache", "catalogs"),
      fetchImpl,
      now: () => clock.now(),
    });

    const refA: ConnectorRef = {
      url: endpointA,
      serverName: serverA,
      transport: { type: "streamable-http", auth: { type: "bearer", token: "tok-a" } },
      oauthScope: "workspace",
      ui: { placements: [alphaPlacement] },
    };
    const refB: ConnectorRef = {
      url: endpointB,
      serverName: serverB,
      transport: { type: "streamable-http", auth: { type: "bearer", token: "tok-b" } },
      oauthScope: "workspace",
      ui: { placements: [betaPlacement] },
    };

    const lifecycle = new ConnectorLifecycleManager(new NoopEventSink());
    const registry = new PlacementRegistry();
    await lifecycle.seedInstance(serverA, endpointA, refA, undefined, WS_ID);
    await lifecycle.seedInstance(serverB, endpointB, refB, undefined, WS_ID);
    registry.register(serverA, [alphaPlacement], WS_ID);
    registry.register(serverB, [betaPlacement], WS_ID);

    const events: string[] = [];
    let retryAt: number | null = null;
    let inFlight: Promise<void> | null = null;
    let handle: ReturnType<typeof scheduleCatalogRefresh> = null;

    const reconcile = (): Promise<void> => {
      if (inFlight) return inFlight;
      inFlight = (async () => {
        let nextRetryAt: number | null = null;
        const base = new ConnectorCatalog(async () =>
          listedServerRecords(await listings.snapshots()),
        );
        const ownerCatalog = base.forOwner(
          async () => [],
          () =>
            plainConnectorRecords({
              workDir,
              refs: async () => [refA, refB],
              snapshots: () => listings.snapshots(),
              fetchImpl,
              now: () => clock.now(),
              onArtifactRetryAt: (at) => {
                nextRetryAt = nextRetryAt === null ? at : Math.min(nextRetryAt, at);
              },
            }),
        );
        const entries = await ownerCatalog.catalogEntries();
        const rows = lifecycle
          .getInstances()
          .filter(
            (inst): inst is ConnectorInstance & { ref: ConnectorRef } => inst.ref !== undefined,
          )
          .map((inst) => ({
            wsId: inst.wsId,
            serverName: inst.serverName,
            connector: { ...inst.ref, ui: inst.ui },
            instance: inst,
          }));
        const updated = withCatalogUi(rows, entries);
        const affected = applyCatalogUiChanges(rows, updated, lifecycle, registry);
        for (const wsId of affected) events.push(wsId);
        retryAt = nextRetryAt;
        if (nextRetryAt !== null) handle?.wake({ at: nextRetryAt });
      })().finally(() => {
        inFlight = null;
      });
      return inFlight;
    };

    listings.onChanged(() => {
      void reconcile();
    });

    handle = scheduleCatalogRefresh(scheduler, {
      listings,
      reconcile,
      reconcileIfRunning: async () => {
        await inFlight;
      },
      retryAt: () => retryAt,
      now: () => clock.now(),
    });
    expect(handle).not.toBeNull();

    const routesByServer = () =>
      registry
        .forWorkspace(WS_ID)
        .map((p) => `${p.serverName}:${p.route}`)
        .sort();

    scheduler.start();
    await clock.flush();
    expect(routesByServer()).toEqual([`${serverA}:alpha`, `${serverB}:beta`]);

    // Listing swaps A->beta and B->alpha while B's new artifact transiently returns 503.
    currentListing = listingBytes([entryAv2.entry, entryBv2.entry]);
    await clock.advance(15 * 60_000);
    expect(routesByServer()).toEqual([`${serverB}:beta`]);
    expect(retryAt).toBe(clock.now() + RETRY_MS);

    // B's artifact recovers with unchanged listing bytes; scheduled retry completes the swap.
    bv2Available = true;
    await clock.advance(RETRY_MS);
    expect(routesByServer()).toEqual([`${serverA}:beta`, `${serverB}:alpha`]);
    expect(retryAt).toBeNull();

    // Subsequent refresh ticks with unchanged listing bytes emit no further events.
    const countAfterRecovery = events.length;
    await clock.advance(15 * 60_000);
    expect(events.length).toBe(countAfterRecovery);

    await scheduler.stop(0);
  });
});

describe("applyCatalogUiChanges", () => {
  test("preserves an unchanged route holder when another connector newly claims its route", async () => {
    const lifecycle = new ConnectorLifecycleManager(new NoopEventSink());
    const registry = new PlacementRegistry();
    const refA: ConnectorRef = {
      url: "https://a.example.test/mcp",
      serverName: "server-a",
      transport: { type: "streamable-http", auth: { type: "bearer", token: "a" } },
      oauthScope: "workspace",
      ui: { placements: [alphaPlacement] },
    };
    const refB: ConnectorRef = {
      url: "https://b.example.test/mcp",
      serverName: "server-b",
      transport: { type: "streamable-http", auth: { type: "bearer", token: "b" } },
      oauthScope: "workspace",
      ui: { placements: [nextPlacement] },
    };
    await lifecycle.seedInstance("server-a", refA.url, refA, undefined, WS_ID);
    await lifecycle.seedInstance("server-b", refB.url, refB, undefined, WS_ID);
    registry.register("server-a", [alphaPlacement], WS_ID);
    registry.register("server-b", [nextPlacement], WS_ID);

    const instA = lifecycle.getInstance("server-a", WS_ID)!;
    const instB = lifecycle.getInstance("server-b", WS_ID)!;
    const prevRows = [
      { wsId: WS_ID, serverName: "server-a", connector: refA, instance: instA },
      { wsId: WS_ID, serverName: "server-b", connector: refB, instance: instB },
    ];
    // Earlier-ordered server-a changes to claim server-b's route "new"; server-b is unchanged.
    const nextRows = [
      {
        ...prevRows[0]!,
        connector: { ...refA, ui: { placements: [nextPlacement] } },
      },
      prevRows[1]!,
    ];

    const affected = applyCatalogUiChanges(prevRows, nextRows, lifecycle, registry);
    expect([...affected]).toEqual([WS_ID]);
    // server-b keeps "new"; server-a's colliding route is dropped.
    expect(registry.forWorkspace(WS_ID).map((p) => `${p.serverName}:${p.route}`)).toEqual([
      "server-b:new",
    ]);
  });
});
