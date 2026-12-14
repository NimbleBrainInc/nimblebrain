/**
 * Data an earlier release wrote that this runtime does not read, named once at
 * boot, so an upgrade that leaves conversations, files or tasks behind does not
 * look like an empty install. The runtime never reads or moves it. `archived/`
 * is never removed: the release that wrote it promised to keep it until an
 * operator does. A legacy directory under `workspaces/<ws>/` goes only with its
 * workspace, when a deleted workspace is purged. The warning carries names and
 * counts only, never content.
 */

import { type Dirent, readdirSync } from "node:fs";
import { join } from "node:path";
import { log } from "../observability/log.ts";

/**
 * Where the upgrade notes are: what is not read, how to keep the old data, and
 * how to go back. The anchor is the slug of the CHANGELOG's `Upgrading from
 * v0.87.x` heading, which only this release's section carries, so later
 * releases do not move it; `legacy-data.test.ts` fails when the heading is
 * gone.
 */
export const UPGRADE_NOTES_URL =
  "https://github.com/NimbleBrainInc/nimblebrain/blob/main/CHANGELOG.md#upgrading-from-v087x";

/** The per-workspace directories an earlier release kept and this one does not read. */
const LEGACY_WORKSPACE_DIRS = ["conversations", "files", "tasks"] as const;

function subdirs(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return [];
  }
}

function workspaces(n: number): string {
  return n === 1 ? "1 workspace" : `${n} workspaces`;
}

/**
 * What an earlier release left that this one does not read, one phrase each:
 * `archived/`, each `workspaces/<ws>/{conversations,files,tasks}`, and a set
 * `NB_CURATED_CATALOG_DIR`. Empty when there is none.
 */
export function findLegacyData(workDir: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const found: string[] = [];
  const archived = subdirs(join(workDir, "archived")).length;
  if (archived > 0) found.push(`archived/ (${workspaces(archived)})`);
  const wsDirs = subdirs(join(workDir, "workspaces"));
  for (const name of LEGACY_WORKSPACE_DIRS) {
    const n = wsDirs.filter((ws) =>
      // lint-ok:workspace-path — a read-only listing of an earlier release's layout.
      subdirs(join(workDir, "workspaces", ws.name)).some((e) => e.name === name),
    ).length;
    if (n > 0) found.push(`workspaces/<ws>/${name}/ (${workspaces(n)})`);
  }
  if (env.NB_CURATED_CATALOG_DIR) found.push("NB_CURATED_CATALOG_DIR (set)");
  return found;
}

/** Log one warning naming the legacy data `findLegacyData` finds; nothing when there is none. */
export function warnOfLegacyData(workDir: string, env: NodeJS.ProcessEnv = process.env): void {
  const found = findLegacyData(workDir, env);
  if (found.length === 0) return;
  log.warn(
    `[runtime] An earlier release's data is here and is not read: ${found.join(", ")}. It is left in place; only deleting and purging its workspace removes it, and nothing removes archived/. Upgrade notes: ${UPGRADE_NOTES_URL}`,
  );
}
