import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { log } from "../../../src/observability/log.ts";
import {
  findLegacyData,
  UPGRADE_NOTES_URL,
  warnOfLegacyData,
} from "../../../src/runtime/legacy-data.ts";

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "nb-legacy-data-"));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function dir(...parts: string[]): void {
  mkdirSync(join(workDir, ...parts), { recursive: true });
}

test("a work directory with no earlier release's data finds nothing and logs nothing", () => {
  dir("workspaces", "ws_a", "skills");
  dir("plugin-data", "conversations");
  const warn = spyOn(log, "warn");
  try {
    expect(findLegacyData(workDir, {})).toEqual([]);
    warnOfLegacyData(workDir, {});
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

test("each legacy directory and a set catalog directory are named with counts, once", () => {
  dir("archived", "ws_old");
  dir("workspaces", "ws_a", "conversations", "user_1");
  dir("workspaces", "ws_a", "tasks");
  dir("workspaces", "ws_b", "conversations");
  dir("workspaces", "ws_b", "files");
  writeFileSync(join(workDir, "workspaces", "ws_b", "conversations", "secret.jsonl"), "private");
  const env = { NB_CURATED_CATALOG_DIR: "/mnt/catalog" };

  expect(findLegacyData(workDir, env)).toEqual([
    "archived/ (1 workspace)",
    "workspaces/<ws>/conversations/ (2 workspaces)",
    "workspaces/<ws>/files/ (1 workspace)",
    "workspaces/<ws>/tasks/ (1 workspace)",
    "NB_CURATED_CATALOG_DIR (set)",
  ]);

  const warn = spyOn(log, "warn");
  try {
    warnOfLegacyData(workDir, env);
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0]?.[0]);
    expect(message).toContain(UPGRADE_NOTES_URL);
    expect(message).not.toContain("private");
    expect(message).not.toContain("/mnt/catalog");
    expect(message).not.toContain("ws_a");
  } finally {
    warn.mockRestore();
  }
});

/** GitHub's anchor for a Markdown heading: lowercased, punctuation dropped, spaces as hyphens. */
function githubSlug(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, "")
    .replace(/ /g, "-");
}

test("the upgrade notes link names a heading the CHANGELOG on main carries", () => {
  const url = new URL(UPGRADE_NOTES_URL);
  expect(url.pathname).toBe("/NimbleBrainInc/nimblebrain/blob/main/CHANGELOG.md");
  const changelog = readFileSync(join(import.meta.dir, "..", "..", "..", "CHANGELOG.md"), "utf-8");
  const anchors = changelog
    .split("\n")
    .filter((line) => /^#{1,6} /.test(line))
    .map((line) => githubSlug(line.replace(/^#+ /, "").trim()));
  expect(anchors).toContain(url.hash.slice(1));
  expect(anchors.filter((a) => a === url.hash.slice(1))).toHaveLength(1);
});
