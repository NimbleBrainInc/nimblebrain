import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishedServerRecords } from "../../../src/catalogs/published-records.ts";
import { createCatalogListings } from "../../../src/catalogs/reader.ts";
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

/** Snapshots of path catalogs, each listing `entries`. */
async function snapshotsOf(catalogs: Record<string, unknown[]>) {
  const resolved = Object.entries(catalogs).map(([name, entries]) => {
    const dir = join(workDir, "listings", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ai-catalog.json"), JSON.stringify(listingDocument(entries)));
    return pathCatalog(name, dir);
  });
  return createCatalogListings({
    catalogs: resolved,
    cacheDir: join(workDir, "cache"),
  }).snapshots();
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
