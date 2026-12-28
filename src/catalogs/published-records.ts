/**
 * Every server record the configured catalogs publish under one registry name,
 * wherever each carries it: inline on a bare connector's entry
 * (`listed-records.ts`), or inside a plugin entry's verified artifact
 * (`plain-records.ts` reads it the same way).
 *
 * The question an instance OAuth client asks before its secret is sent: which
 * server do the operator's catalogs say this id is? Every publication counts,
 * not the first, so a caller can refuse when catalogs disagree. A publication
 * that cannot be read is reported, never skipped, for the same reason: an
 * entry nobody could read might name another server. So is a catalog whose
 * latest read failed, even when the reader keeps an older copy of it.
 *
 * Lazy and bounded: only entries that name `name` are opened, each artifact
 * once per digest. A throw means the listings themselves cannot be read, and
 * the caller refuses on it as on an unreadable publication.
 */

import type { PublishedServers } from "../connectors/runtime/instance-oauth-clients.ts";
import type { ListedEntry } from "./claims.ts";
import { listedServerRecords } from "./listed-records.ts";
import { SERVER_RECORD_TYPE } from "./listing.ts";
import { listedArtifactContents, type PlainRecordDeps } from "./plain-records.ts";
import type { CatalogSnapshot } from "./reader.ts";

type Deps = Pick<PlainRecordDeps, "workDir" | "fetchImpl">;
type Inline = Awaited<ReturnType<typeof listedServerRecords>>;

/** Every record `snapshots` publish under registry name `name`. */
export async function publishedServerRecords(
  snapshots: readonly CatalogSnapshot[],
  name: string,
  deps: Deps,
): Promise<PublishedServers> {
  const out: PublishedServers = { records: [], unreadable: [] };
  const inline = await listedServerRecords(snapshots);
  for (const snapshot of snapshots) {
    // A failed read leaves `error` set even when an older copy is kept: that copy
    // cannot say what the catalog publishes now, so it counts as unreadable.
    if (snapshot.origin === "none" || snapshot.error !== undefined) {
      out.unreadable.push(`catalog "${snapshot.catalog.name}" (${snapshot.error ?? "never read"})`);
      continue;
    }
    for (const entry of snapshot.entries) await collect(entry, name, inline, deps, out);
  }
  return out;
}

/** Add what `entry` publishes under `name` to `out`, or why it cannot be read. */
async function collect(
  entry: ListedEntry,
  name: string,
  inline: Inline,
  deps: Deps,
  out: PublishedServers,
): Promise<void> {
  if (entry.type === SERVER_RECORD_TYPE) {
    if ((entry.data as { name?: unknown } | undefined)?.name !== name) return;
    const found = inline.find((r) => r.address === entry.address);
    if (found) out.records.push(found);
    else out.unreadable.push(`${entry.address} (its inline record is not usable)`);
    return;
  }
  if (!Object.values(entry.servers).some((s) => s.name === name)) return;
  const contents = await listedArtifactContents(entry, deps);
  if (!contents) {
    out.unreadable.push(`${entry.address} (its artifact cannot be read)`);
    return;
  }
  for (const server of contents.servers) {
    if (server.name === name) out.records.push({ address: entry.address, detail: server.detail });
  }
}
