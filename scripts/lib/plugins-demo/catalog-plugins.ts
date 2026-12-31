/**
 * The demo's plugins installed from its catalog (`CATALOG_PLUGINS`), as the
 * two things that must agree about each: the listing entry its catalog offers
 * it by, and the address, type, digest and `SKILL.md` files its install
 * recorded. `scripts/dev-plugins-demo.ts` writes the entries into the listing
 * and `seed.ts` writes the records and skills.
 */

import { PLUGIN_TYPES, SKILL_TYPES } from "../../../src/catalogs/listing.ts";
import { projectServerDetailToCatalogListing } from "../../../src/connectors/catalog/projection.ts";
import type { ServerDetail } from "../../../src/connectors/catalog/server-detail.ts";
import { canonicalJsonBytes } from "../../../src/util/jcs.ts";
import { sha256Hex } from "../../../src/util/pinned-fetch.ts";
import {
  CATALOG_PLUGINS,
  type CatalogPlugin,
  DEMO_CATALOG,
  type PluginSkillFixture,
} from "./fixtures.ts";

/** The listing's `host.identifier`, and the publisher in each entry's `urn:air` identifier. */
export const DEMO_PUBLISHER = "plugins-demo.example";

/** `name@catalog`, the address the plugin installs by. */
export function catalogPluginAddress(plugin: CatalogPlugin): string {
  return `${plugin.name}@${DEMO_CATALOG}`;
}

/** The listing type of the plugin's artifact: one `SKILL.md`, or a plugin archive. */
export function catalogPluginType(plugin: CatalogPlugin): string {
  const type = plugin.server ? PLUGIN_TYPES[0] : SKILL_TYPES.find((t) => t.endsWith("+md"));
  if (!type) throw new Error("[plugins-demo] the listing names no such artifact type");
  return type;
}

/** The skill's `SKILL.md`, as its plugin's artifact carries it. */
export function pluginSkillMd(skill: PluginSkillFixture): string {
  const list = (key: string, values: readonly string[] | undefined) =>
    values?.length ? [`    ${key}:`, ...values.map((v) => `      - ${JSON.stringify(v)}`)] : [];
  return [
    "---",
    `name: ${skill.name}`,
    `description: ${JSON.stringify(skill.description)}`,
    "metadata:",
    "  nimblebrain:",
    "    loading-strategy: dynamic",
    ...list("tool-affinity", skill.toolAffinity),
    ...list("triggers", skill.triggers),
    "---",
    "",
    skill.body,
    "",
  ].join("\n");
}

/**
 * The digest the listing names for the plugin and its record is pinned to. A
 * skill on its own is its `SKILL.md`, so this is that file's digest. A plugin
 * archive is not built for the demo, so its digest stands for one: the hash of
 * the fixture, which changes when the fixture does.
 */
export function catalogPluginDigest(plugin: CatalogPlugin): string {
  const only = plugin.server ? undefined : plugin.skills[0];
  const bytes = only ? new TextEncoder().encode(pluginSkillMd(only)) : canonicalJsonBytes(plugin);
  return `sha256:${sha256Hex(bytes)}`;
}

/**
 * The listing entry for each catalog plugin. `servers` are the demo catalog's
 * records, where a plugin's server is found by its registry name.
 */
export function catalogPluginEntries(servers: readonly ServerDetail[]): Record<string, unknown>[] {
  return CATALOG_PLUGINS.map((plugin) => {
    const kind = plugin.server ? "plugin" : "skill";
    return {
      identifier: `urn:air:${DEMO_PUBLISHER}:${plugin.name}:${kind}`,
      displayName: plugin.title,
      description: plugin.description,
      type: catalogPluginType(plugin),
      url: `https://${DEMO_PUBLISHER}/artifacts/${plugin.name}`,
      digest: catalogPluginDigest(plugin),
      extensions: {
        "ai.nimblebrain": { servers: plugin.server ? serverEntry(plugin.server, servers) : {} },
      },
    };
  });
}

function serverEntry(
  server: NonNullable<CatalogPlugin["server"]>,
  servers: readonly ServerDetail[],
): Record<string, { name: string; auth: string }> {
  const detail = catalogServer(server.name, servers);
  const listing = projectServerDetailToCatalogListing(detail);
  if (listing?.install.kind !== "remote-oauth") {
    throw new Error(`[plugins-demo] ${server.name} is not installable as a remote MCP server`);
  }
  return { [server.key]: { name: detail.name, auth: listing.install.auth } };
}

/** The demo catalog's record for a registry name. */
export function catalogServer(name: string, servers: readonly ServerDetail[]): ServerDetail {
  const detail = servers.find((s) => s.name === name);
  if (!detail) throw new Error(`[plugins-demo] the demo catalog has no server "${name}"`);
  return detail;
}
