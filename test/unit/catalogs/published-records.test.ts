import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishedServerRecords } from "../../../src/catalogs/published-records.ts";
import { createCatalogListings } from "../../../src/catalogs/reader.ts";
import {
  _resetConnectorsConfigForTest,
  setConnectorsConfig,
} from "../../../src/connectors/providers/config.ts";
import {
  _resetInstanceOAuthClientsForTest,
  declareInstanceOAuthClients,
  InstanceOAuthClientRefusedError,
  resolveInstanceOAuthClient,
} from "../../../src/connectors/runtime/instance-oauth-clients.ts";
import { listingDocument, pathCatalog } from "../../helpers/ai-catalog.ts";
import {
  artifactEntry,
  bareConnectorEntry,
  type FixtureServer,
  pluginZip,
} from "../../helpers/plugin-artifacts.ts";

const ID = "com.example/static";
const URL_A = "https://mcp.example.com/mcp";
const STATIC = {
  auth: "static",
  oauthClientSetup: {
    portalUrl: "https://developer.example.com",
    hint: "Create a client.",
    clientSecretKey: "example.client_secret",
  },
};
const BASE = "https://artifacts.test";

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "nb-published-records-"));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
  _resetConnectorsConfigForTest();
  _resetInstanceOAuthClientsForTest();
});

/** A plugin entry carrying `server` in its archive, and the bytes it is served with. */
function plugin(name: string, server: FixtureServer) {
  const bytes = pluginZip({ name, servers: { main: server } });
  const { entry, path } = artifactEntry({
    name,
    bytes,
    base: BASE,
    servers: { main: { name: server.name, auth: "static" } },
  });
  return { entry, path, bytes };
}

/** Path catalogs, each listing `entries`, written under the work directory. */
function pathCatalogs(catalogs: Record<string, unknown[]>) {
  return Object.entries(catalogs).map(([name, entries]) => {
    const dir = join(workDir, "listings", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ai-catalog.json"), JSON.stringify(listingDocument(entries)));
    return pathCatalog(name, dir);
  });
}

/** A reader over `catalogs`, caching under the work directory. */
function listingsOf(catalogs: ReturnType<typeof pathCatalogs>) {
  return createCatalogListings({ catalogs, cacheDir: join(workDir, "cache") });
}

/** Snapshots of path catalogs, each listing `entries`. */
async function snapshotsOf(catalogs: Record<string, unknown[]>) {
  return listingsOf(pathCatalogs(catalogs)).snapshots();
}

/** A fetch that serves each artifact at its path, and refuses everything else. */
function serving(artifacts: Array<{ path: string; bytes: Uint8Array }>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const found = artifacts.find((a) => a.path === url.pathname);
    return found ? new Response(found.bytes) : new Response("no", { status: 404 });
  }) as typeof fetch;
}

describe("publishedServerRecords", () => {
  test("reads a record a catalog publishes only inside a plugin archive", async () => {
    const p = plugin("example", { name: ID, url: URL_A, meta: STATIC });
    const result = await publishedServerRecords(await snapshotsOf({ nb: [p.entry] }), ID, {
      workDir,
      fetchImpl: serving([p]),
    });
    expect(result.unreadable).toEqual([]);
    expect(result.records.map((r) => r.detail.remotes?.[0]?.url)).toEqual([URL_A]);
  });

  test("reads a bare connector's inline record", async () => {
    const entry = bareConnectorEntry("example", { name: ID, url: URL_A, meta: STATIC });
    const result = await publishedServerRecords(await snapshotsOf({ nb: [entry] }), ID, {
      workDir,
      fetchImpl: serving([]),
    });
    expect(result.records.map((r) => r.detail.name)).toEqual([ID]);
  });

  test("returns every publication across catalogs, not the first", async () => {
    const a = plugin("example", { name: ID, url: URL_A, meta: STATIC });
    const b = bareConnectorEntry("example", { name: ID, url: "https://other.test/mcp" });
    const result = await publishedServerRecords(
      await snapshotsOf({ nb: [a.entry], other: [b] }),
      ID,
      { workDir, fetchImpl: serving([a]) },
    );
    expect(result.records.map((r) => r.detail.remotes?.[0]?.url).sort()).toEqual([
      URL_A,
      "https://other.test/mcp",
    ]);
  });

  test("reports an archive it cannot read rather than skipping it", async () => {
    // Its own name: a read is memoized per address and digest for the process.
    const p = plugin("unreachable", { name: ID, url: URL_A, meta: STATIC });
    const result = await publishedServerRecords(await snapshotsOf({ nb: [p.entry] }), ID, {
      workDir,
      fetchImpl: serving([]),
    });
    expect(result.records).toEqual([]);
    expect(result.unreadable).toHaveLength(1);
  });

  test("opens no archive that does not name the id", async () => {
    const p = plugin("other", { name: "com.example/other", url: URL_A, meta: STATIC });
    let fetched = false;
    const result = await publishedServerRecords(await snapshotsOf({ nb: [p.entry] }), ID, {
      workDir,
      fetchImpl: (async (_input: string | URL | Request) => {
        fetched = true;
        return new Response("no", { status: 404 });
      }) as typeof fetch,
    });
    expect(fetched).toBe(false);
    expect(result).toEqual({ records: [], unreadable: [] });
  });
});

describe("a catalog whose latest read failed", () => {
  const entry = () => bareConnectorEntry("example", { name: ID, url: URL_A, meta: STATIC });

  test("is unreadable even when the reader keeps the copy read before", async () => {
    const catalogs = pathCatalogs({ nb: [entry()] });
    const listings = listingsOf(catalogs);
    await listings.snapshots();
    rmSync(join(workDir, "listings", "nb"), { recursive: true, force: true });
    const snapshots = await listings.refresh();
    expect(snapshots[0]?.origin).toBe("source");
    expect(snapshots[0]?.error).toBeDefined();

    const result = await publishedServerRecords(snapshots, ID, { workDir, fetchImpl: serving([]) });
    expect(result.records).toEqual([]);
    expect(result.unreadable).toHaveLength(1);
  });

  test("is unreadable when only its cached copy is left", async () => {
    const catalogs = pathCatalogs({ nb: [entry()] });
    await listingsOf(catalogs).snapshots();
    rmSync(join(workDir, "listings", "nb"), { recursive: true, force: true });
    const snapshots = await listingsOf(catalogs).snapshots();
    expect(snapshots[0]?.origin).toBe("cache");

    const result = await publishedServerRecords(snapshots, ID, { workDir, fetchImpl: serving([]) });
    expect(result.records).toEqual([]);
    expect(result.unreadable).toHaveLength(1);
  });

  test("refuses the instance OAuth client its kept copy would have served", async () => {
    const listings = listingsOf(pathCatalogs({ nb: [entry()] }));
    setConnectorsConfig({ oauthClients: { [ID]: { clientId: "cid", clientSecret: "sec" } } });
    declareInstanceOAuthClients(async (id) =>
      publishedServerRecords(await listings.snapshots(), id, { workDir, fetchImpl: serving([]) }),
    );
    expect((await resolveInstanceOAuthClient(ID, URL_A)).clientId).toBe("cid");

    rmSync(join(workDir, "listings", "nb"), { recursive: true, force: true });
    await listings.refresh();
    const err = await resolveInstanceOAuthClient(ID, URL_A).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(InstanceOAuthClientRefusedError);
  });
});
