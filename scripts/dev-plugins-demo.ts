#!/usr/bin/env bun
/**
 * `bun run dev:plugins-demo` — the platform on a seeded workdir for judging the
 * Plugins page at scale and in every state, with no sign-in anywhere.
 *
 * Local developer tooling. It starts the mock MCP servers the connected
 * plugins point at (`scripts/lib/plugins-demo/mock-servers.ts`), seeds
 * `.environments/plugins-demo/` through the runtime's own stores
 * (`scripts/lib/plugins-demo/seed.ts`), writes the demo catalog
 * (`catalog/plugins-demo.yaml`) as the AI Catalog listing its config names
 * (`listing/ai-catalog.json`, a path catalog), then runs `scripts/dev.ts`
 * against it. The mock servers live in this process, so they stop
 * when the demo does.
 *
 * Ports: API 27255, Web 27254 (override via `NB_API_PORT` / `NB_WEB_PORT`).
 * Reset: `git clean -fdX .environments/plugins-demo && bun run dev:plugins-demo`.
 *
 * The demo owns its workdir: `NB_WORK_DIR` is pinned to the demo directory for
 * the seed and the runtime alike, so neither an exported value nor one in a
 * `.env` (which `scripts/dev.ts` applies only to keys not already set) can send
 * either one to another workdir.
 */

import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/cli/config.ts";
import { readCatalogEntries, validateCatalog } from "../src/connectors/catalog/read.ts";
import { log } from "../src/observability/log.ts";
import { aiCatalogFromServers, ConnectorListError } from "./lib/connector-list-to-ai-catalog.ts";
import { catalogPluginEntries, DEMO_PUBLISHER } from "./lib/plugins-demo/catalog-plugins.ts";
import { MOCK_SERVERS } from "./lib/plugins-demo/fixtures.ts";
import {
  deliveryCatalogServers,
  type MockFleet,
  startMockFleet,
} from "./lib/plugins-demo/mock-servers.ts";
import { seedPluginsDemo } from "./lib/plugins-demo/seed.ts";

const ROOT = dirname(import.meta.dir);
const ENV_DIR = join(ROOT, ".environments", "plugins-demo");
const CONFIG_PATH = join(ENV_DIR, "nimblebrain.json");
const CATALOG_DIR = join(ENV_DIR, "catalog");
/** The path catalog the demo's config names. */
const LISTING_DIR = join(ENV_DIR, "listing");

/**
 * Write the demo catalog's servers as the bare-connector listing at `dir`,
 * with an entry for each running mock that offers deliveries
 * (`deliveryCatalogServers`), at its URL in `fleet`, and one for each plugin
 * the seed records as installed from the catalog (`catalogPluginEntries`).
 */
export function writeDemoListing(fleet: Pick<MockFleet, "urls">, dir: string = LISTING_DIR): void {
  mkdirSync(dir, { recursive: true });
  const problems = validateCatalog(CATALOG_DIR).map((d) => d.message);
  if (problems.length > 0) throw new ConnectorListError(problems);
  const listed = readCatalogEntries(CATALOG_DIR).entries.map((e) => e.detail);
  const doc = aiCatalogFromServers(
    [...listed, ...deliveryCatalogServers(MOCK_SERVERS, fleet.urls)],
    { publisher: DEMO_PUBLISHER },
  );
  (doc.entries as unknown[]).push(...catalogPluginEntries(listed));
  writeFileSync(join(dir, "ai-catalog.json"), `${JSON.stringify(doc, null, 2)}\n`);
}

/** The demo's ports: `NB_API_PORT` / `NB_WEB_PORT` from `env`, else 27255 / 27254. */
export function demoPorts(env: NodeJS.ProcessEnv): { api: string; web: string } {
  return { api: env.NB_API_PORT || "27255", web: env.NB_WEB_PORT || "27254" };
}

/**
 * The environment the seed and the runtime both run under: `base` with the
 * demo's workdir and ports. `scripts/dev.ts` builds the origins from
 * these ports.
 */
export function demoEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const ports = demoPorts(base);
  return {
    ...base,
    NB_WORK_DIR: ENV_DIR,
    NB_API_PORT: ports.api,
    NB_WEB_PORT: ports.web,
  };
}

async function main(): Promise<void> {
  const ports = demoPorts(process.env);
  const env = demoEnv(process.env);
  process.env.NB_WORK_DIR = env.NB_WORK_DIR;
  const { workDir, secrets } = loadConfig({ config: CONFIG_PATH });
  if (workDir !== ENV_DIR) throw new Error(`workDir resolved to ${workDir}, not ${ENV_DIR}`);

  const fleet = startMockFleet(MOCK_SERVERS);
  writeDemoListing(fleet);
  const summary = await seedPluginsDemo({ workDir, catalogDir: CATALOG_DIR, fleet, secrets });
  log.info(`[plugins-demo] Seeded ${workDir}`);
  for (const ws of summary.workspaces) {
    log.info(`[plugins-demo]   ${ws.name} (${ws.id}): ${JSON.stringify(ws.plugins)}`);
  }
  log.info(
    `[plugins-demo]   ${summary.personal} personal plugins; ${summary.catalogPlugins} installed from the catalog; skills ${JSON.stringify(summary.skills)}`,
  );
  log.info(
    `[plugins-demo]   ${summary.tasks} scheduled tasks; Scheduled page: http://localhost:${ports.web}/w/${(summary.workspaces[0]?.id ?? "").replace(/^ws_/, "")}/tasks`,
  );
  log.info(`[plugins-demo]   Web: http://localhost:${ports.web}`);

  const child = spawn(
    "bun",
    [
      "--no-env-file",
      join(ROOT, "scripts", "dev.ts"),
      "--port",
      ports.api,
      "--config",
      CONFIG_PATH,
      // Extra arguments (`--no-web`) pass through to the launcher.
      ...process.argv.slice(2),
    ],
    {
      cwd: ROOT,
      stdio: "inherit",
      env,
    },
  );
  // `scripts/dev.ts` shuts its own children down on these; keep the mocks up until it has.
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => child.kill(signal));
  }
  child.on("exit", (code) => {
    fleet.close();
    process.exit(code ?? 0);
  });
}

if (import.meta.main) {
  main().catch((err) => {
    log.error(`[plugins-demo] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
