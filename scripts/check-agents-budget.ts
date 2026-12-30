#!/usr/bin/env bun
/**
 * Lint: keep `AGENTS.md` files thin so coding agents never truncate global
 * invariants or burn context on subsystem architecture during unrelated edits.
 *
 * Enforces three invariants:
 *   1. Root `AGENTS.md` is at most `MAX_ROOT_BYTES` (12 KiB).
 *   2. Every `root → … → leaf` `AGENTS.md` chain is at most `MAX_CHAIN_BYTES`
 *      (24 KiB — leaving headroom below Codex's 32 KiB instruction cap).
 *      Pre-existing oversized nested guides are held by a shrink-only ratchet
 *      (`GRANDFATHERED_FILE_BYTES`) so they can never grow and must drop out
 *      of the table once moved to `architecture/`.
 *   3. Every `AGENTS.md` is a real file paired with a `CLAUDE.md -> AGENTS.md`
 *      symlink (never inverted or missing).
 *
 * Exports `auditAgentsBudget` for `test/unit/scripts/check-agents-budget.test.ts`.
 */

import { lstatSync, readdirSync, readlinkSync } from "node:fs";
import { join, posix } from "node:path";

const ROOT = join(import.meta.dirname ?? __dirname, "..");

export const MAX_ROOT_BYTES = 12 * 1024;
export const MAX_CHAIN_BYTES = 24 * 1024;
/** Cap on any non-grandfathered child under a grandfathered ancestor. */
export const MAX_CHILD_UNDER_GRANDFATHERED_BYTES = 12 * 1024;

const IGNORED_DIRS = new Set([
  ".claude",
  ".environments",
  ".git",
  ".nimblebrain-worktree",
  ".tasks",
  "dist",
  "node_modules",
]);

/**
 * Pre-existing oversized nested `AGENTS.md` files, locked at their current byte
 * counts as a shrink-only ratchet. Move their architecture prose into
 * `architecture/<area>.md`, trim the guide, and delete its entry here once its
 * chain fits within `MAX_CHAIN_BYTES`.
 */
export const GRANDFATHERED_FILE_BYTES: Readonly<Record<string, number>> = {
  "src/execution/AGENTS.md": 35171,
  "packages/cli/AGENTS.md": 33577,
  "src/api/AGENTS.md": 31300,
  "src/plugins/AGENTS.md": 29899,
  "src/runtime/AGENTS.md": 26825,
  "src/platform/AGENTS.md": 23937,
  "packages/tasks/AGENTS.md": 22010,
  "src/tools/AGENTS.md": 19205,
  "web/src/bridge/AGENTS.md": 17396,
  "packages/files/AGENTS.md": 14986,
};

export interface BudgetFinding {
  path: string;
  kind:
    | "missing-root"
    | "root-over-budget"
    | "chain-over-budget"
    | "grandfathered-grew"
    | "grandfathered-stale"
    | "child-over-budget"
    | "symlink-parity";
  message: string;
}

export interface AuditOptions {
  maxRootBytes?: number;
  maxChainBytes?: number;
  maxChildUnderGrandfatheredBytes?: number;
  grandfathered?: Readonly<Record<string, number>>;
}

export interface AuditResult {
  filesChecked: number;
  rootBytes: number;
  findings: BudgetFinding[];
}

interface DiscoveredGuide {
  relPath: string;
  absPath: string;
  bytes: number;
  isSymlink: boolean;
}

function walkGuides(absDir: string, relDir: string, out: DiscoveredGuide[]): void {
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name)) {
        const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name;
        walkGuides(join(absDir, entry.name), nextRel, out);
      }
      continue;
    }
    if (entry.name !== "AGENTS.md") continue;
    const absPath = join(absDir, entry.name);
    const stat = lstatSync(absPath);
    out.push({
      relPath: relDir ? `${relDir}/AGENTS.md` : "AGENTS.md",
      absPath,
      bytes: stat.size,
      isSymlink: stat.isSymbolicLink(),
    });
  }
}

function collectGuides(rootDir: string): DiscoveredGuide[] {
  const out: DiscoveredGuide[] = [];
  walkGuides(rootDir, "", out);
  return out.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

function checkSymlinkParity(rootDir: string, guide: DiscoveredGuide): BudgetFinding | null {
  if (guide.isSymlink) {
    return {
      path: guide.relPath,
      kind: "symlink-parity",
      message: `${guide.relPath} is a symlink; AGENTS.md must be the real file and CLAUDE.md a symlink to it`,
    };
  }
  const dir = posix.dirname(guide.relPath);
  const claudeRel = dir === "." ? "CLAUDE.md" : `${dir}/CLAUDE.md`;
  const claudeAbs = dir === "." ? join(rootDir, "CLAUDE.md") : join(rootDir, dir, "CLAUDE.md");
  try {
    const stat = lstatSync(claudeAbs);
    if (!stat.isSymbolicLink()) {
      return {
        path: claudeRel,
        kind: "symlink-parity",
        message: `${claudeRel} must be a symlink to AGENTS.md, not a regular file`,
      };
    }
    const target = readlinkSync(claudeAbs);
    if (target !== "AGENTS.md") {
      return {
        path: claudeRel,
        kind: "symlink-parity",
        message: `${claudeRel} points to "${target}", expected "AGENTS.md"`,
      };
    }
  } catch {
    return {
      path: claudeRel,
      kind: "symlink-parity",
      message: `missing ${claudeRel} -> AGENTS.md symlink`,
    };
  }
  return null;
}

function buildChain(relPath: string, byPath: ReadonlyMap<string, DiscoveredGuide>): string[] {
  if (relPath === "AGENTS.md") return ["AGENTS.md"];
  const parts = relPath.split("/").slice(0, -1);
  const chain: string[] = [];
  if (byPath.has("AGENTS.md")) chain.push("AGENTS.md");
  for (let i = 1; i <= parts.length; i++) {
    const candidate = `${parts.slice(0, i).join("/")}/AGENTS.md`;
    if (byPath.has(candidate)) chain.push(candidate);
  }
  return chain;
}

function fmtKiB(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KiB (${bytes} B)`;
}

function chainTotalBytes(chain: string[], byPath: ReadonlyMap<string, DiscoveredGuide>): number {
  let total = 0;
  for (const p of chain) total += byPath.get(p)?.bytes ?? 0;
  return total;
}

function auditGrandfathered(
  byPath: ReadonlyMap<string, DiscoveredGuide>,
  grandfathered: Readonly<Record<string, number>>,
  maxChain: number,
  findings: BudgetFinding[],
): void {
  for (const [relPath, ceiling] of Object.entries(grandfathered)) {
    const guide = byPath.get(relPath);
    if (!guide) {
      findings.push({
        path: relPath,
        kind: "grandfathered-stale",
        message: `${relPath} is listed in GRANDFATHERED_FILE_BYTES but no longer exists — remove it`,
      });
      continue;
    }
    if (guide.bytes > ceiling) {
      findings.push({
        path: relPath,
        kind: "grandfathered-grew",
        message: `${relPath} grew to ${fmtKiB(guide.bytes)} (ratchet ceiling ${fmtKiB(ceiling)}) — extract architecture prose to architecture/ instead of growing AGENTS.md`,
      });
    }
    const chainBytes = chainTotalBytes(buildChain(relPath, byPath), byPath);
    if (chainBytes <= maxChain) {
      findings.push({
        path: relPath,
        kind: "grandfathered-stale",
        message: `${relPath} now fits within ${fmtKiB(maxChain)} (chain ${fmtKiB(chainBytes)}) — remove it from GRANDFATHERED_FILE_BYTES`,
      });
    }
  }
}

function auditChains(
  guides: DiscoveredGuide[],
  byPath: ReadonlyMap<string, DiscoveredGuide>,
  grandfathered: Readonly<Record<string, number>>,
  maxChain: number,
  maxChild: number,
  findings: BudgetFinding[],
): void {
  for (const guide of guides) {
    if (guide.relPath === "AGENTS.md") continue;
    const chain = buildChain(guide.relPath, byPath);
    const hasGrandfatheredInChain = chain.some((p) => p in grandfathered);
    if (!hasGrandfatheredInChain) {
      const chainBytes = chainTotalBytes(chain, byPath);
      if (chainBytes > maxChain) {
        findings.push({
          path: guide.relPath,
          kind: "chain-over-budget",
          message: `chain [${chain.join(" + ")}] is ${fmtKiB(chainBytes)}, exceeding ${fmtKiB(maxChain)} — extract deep architecture into architecture/`,
        });
      }
      continue;
    }
    if (!(guide.relPath in grandfathered) && guide.bytes > maxChild) {
      findings.push({
        path: guide.relPath,
        kind: "child-over-budget",
        message: `${guide.relPath} is ${fmtKiB(guide.bytes)}, exceeding child cap ${fmtKiB(maxChild)}`,
      });
    }
  }
}

/** Audit all `AGENTS.md` files under `rootDir`. Pure w.r.t. process globals, for tests. */
export function auditAgentsBudget(rootDir: string, opts: AuditOptions = {}): AuditResult {
  const maxRoot = opts.maxRootBytes ?? MAX_ROOT_BYTES;
  const maxChain = opts.maxChainBytes ?? MAX_CHAIN_BYTES;
  const maxChild = opts.maxChildUnderGrandfatheredBytes ?? MAX_CHILD_UNDER_GRANDFATHERED_BYTES;
  const grandfathered = opts.grandfathered ?? GRANDFATHERED_FILE_BYTES;

  const guides = collectGuides(rootDir);
  const byPath = new Map(guides.map((g) => [g.relPath, g]));
  const findings: BudgetFinding[] = [];

  const rootGuide = byPath.get("AGENTS.md");
  if (!rootGuide) {
    return {
      filesChecked: guides.length,
      rootBytes: 0,
      findings: [
        { path: "AGENTS.md", kind: "missing-root", message: "missing root AGENTS.md file" },
      ],
    };
  }

  for (const guide of guides) {
    const sym = checkSymlinkParity(rootDir, guide);
    if (sym) findings.push(sym);
  }

  if (rootGuide.bytes > maxRoot) {
    findings.push({
      path: "AGENTS.md",
      kind: "root-over-budget",
      message: `root AGENTS.md is ${fmtKiB(rootGuide.bytes)}, exceeding budget ${fmtKiB(maxRoot)} — move details to architecture/ or CONTRIBUTING.md`,
    });
  }

  auditGrandfathered(byPath, grandfathered, maxChain, findings);
  auditChains(guides, byPath, grandfathered, maxChain, maxChild, findings);

  return { filesChecked: guides.length, rootBytes: rootGuide.bytes, findings };
}

function main(): void {
  const result = auditAgentsBudget(ROOT);
  if (result.findings.length > 0) {
    console.error(`✗ AGENTS.md budget check failed (${result.findings.length} finding(s)):\n`);
    for (const f of result.findings) {
      console.error(`  [${f.kind}] ${f.message}`);
    }
    process.exit(1);
  }
  console.log(
    `✓ AGENTS.md budget ok (${result.filesChecked} guides; root ${fmtKiB(result.rootBytes)} / ${fmtKiB(MAX_ROOT_BYTES)})`,
  );
}

if (import.meta.main) {
  main();
}
