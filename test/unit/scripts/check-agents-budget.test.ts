import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditAgentsBudget } from "../../../scripts/check-agents-budget.ts";

const tempDirs: string[] = [];

function makeTree(): string {
  const dir = mkdtempSync(join(tmpdir(), "agents-budget-"));
  tempDirs.push(dir);
  return dir;
}

function writeGuide(root: string, relDir: string, content: string, withSymlink = true): void {
  const dir = relDir ? join(root, relDir) : root;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "AGENTS.md"), content);
  if (withSymlink) symlinkSync("AGENTS.md", join(dir, "CLAUDE.md"));
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("auditAgentsBudget", () => {
  test("passes when root and nested chains are within budget with CLAUDE.md symlinks", () => {
    const dir = makeTree();
    writeGuide(dir, "", "root guide");
    writeGuide(dir, "web", "web guide");
    const res = auditAgentsBudget(dir, {
      maxRootBytes: 100,
      maxChainBytes: 200,
      grandfathered: {},
    });
    expect(res.findings).toEqual([]);
    expect(res.filesChecked).toBe(2);
  });

  test("flags root AGENTS.md exceeding budget", () => {
    const dir = makeTree();
    writeGuide(dir, "", "x".repeat(120));
    const res = auditAgentsBudget(dir, {
      maxRootBytes: 100,
      maxChainBytes: 200,
      grandfathered: {},
    });
    expect(res.findings.map((f) => f.kind)).toEqual(["root-over-budget"]);
  });

  test("flags nested chain exceeding budget", () => {
    const dir = makeTree();
    writeGuide(dir, "", "x".repeat(80));
    writeGuide(dir, "web", "y".repeat(80));
    writeGuide(dir, "web/src/bridge", "z".repeat(60));
    const res = auditAgentsBudget(dir, {
      maxRootBytes: 100,
      maxChainBytes: 200,
      grandfathered: {},
    });
    expect(res.findings).toHaveLength(1);
    expect(res.findings[0]?.kind).toBe("chain-over-budget");
    expect(res.findings[0]?.path).toBe("web/src/bridge/AGENTS.md");
  });

  test("flags missing root AGENTS.md", () => {
    const dir = makeTree();
    writeGuide(dir, "web", "web guide");
    const res = auditAgentsBudget(dir, {
      maxRootBytes: 100,
      maxChainBytes: 200,
      grandfathered: {},
    });
    expect(res.rootBytes).toBe(0);
    expect(res.findings.map((f) => [f.path, f.kind])).toEqual([["AGENTS.md", "missing-root"]]);
  });

  test("enforces shrink-only ratchet across partial trims, regrowth, and stale entries", () => {
    const dir = makeTree();
    writeGuide(dir, "", "x".repeat(80));
    writeGuide(dir, "src/big", "y".repeat(160));
    writeGuide(dir, "src/partial", "p".repeat(130));
    writeGuide(dir, "src/shrunk", "z".repeat(120));

    const first = auditAgentsBudget(dir, {
      maxRootBytes: 100,
      maxChainBytes: 200,
      grandfathered: {
        "src/big/AGENTS.md": 150,
        "src/partial/AGENTS.md": 150,
        "src/shrunk/AGENTS.md": 120,
        "src/gone/AGENTS.md": 150,
      },
    });
    expect(first.findings.map((f) => [f.path, f.kind])).toEqual([
      ["src/big/AGENTS.md", "grandfathered-grew"],
      ["src/partial/AGENTS.md", "grandfathered-stale"],
      ["src/shrunk/AGENTS.md", "grandfathered-stale"],
      ["src/gone/AGENTS.md", "grandfathered-stale"],
    ]);
    expect(first.findings[1]?.message).toContain(
      "lower its entry in GRANDFATHERED_FILE_BYTES to 130",
    );
    expect(first.findings[2]?.message).toContain("remove it from GRANDFATHERED_FILE_BYTES");

    // Once lowered to 130, matching passes and subsequent regrowth to 140 fails.
    const lowered = auditAgentsBudget(dir, {
      maxRootBytes: 100,
      maxChainBytes: 200,
      grandfathered: {
        "src/big/AGENTS.md": 160,
        "src/partial/AGENTS.md": 130,
      },
    });
    expect(lowered.findings).toEqual([]);

    writeGuide(dir, "src/partial", "p".repeat(140), false);
    const regrew = auditAgentsBudget(dir, {
      maxRootBytes: 100,
      maxChainBytes: 200,
      grandfathered: {
        "src/big/AGENTS.md": 160,
        "src/partial/AGENTS.md": 130,
      },
    });
    expect(regrew.findings.map((f) => [f.path, f.kind])).toEqual([
      ["src/partial/AGENTS.md", "grandfathered-grew"],
    ]);
  });

  test("does not exempt unlisted descendants under a grandfathered ancestor", () => {
    const dir = makeTree();
    writeGuide(dir, "", "x".repeat(80));
    writeGuide(dir, "src/platform", "y".repeat(150));
    writeGuide(dir, "src/platform/views", "v".repeat(30));
    writeGuide(dir, "src/platform/new-sub", "n".repeat(10));

    const res = auditAgentsBudget(dir, {
      maxRootBytes: 100,
      maxChainBytes: 200,
      grandfathered: {
        "src/platform/AGENTS.md": 150,
        "src/platform/views/AGENTS.md": 30,
      },
    });
    expect(res.findings.map((f) => [f.path, f.kind])).toEqual([
      ["src/platform/new-sub/AGENTS.md", "chain-over-budget"],
    ]);
  });

  test("ignores nested checkouts under .worktrees", () => {
    const dir = makeTree();
    writeGuide(dir, "", "x".repeat(80));
    writeGuide(dir, "web", "y".repeat(50));
    writeGuide(dir, ".worktrees/other", "r".repeat(150));
    writeGuide(dir, ".worktrees/other/web", "w".repeat(150));

    const res = auditAgentsBudget(dir, {
      maxRootBytes: 100,
      maxChainBytes: 200,
      grandfathered: {},
    });
    expect(res.findings).toEqual([]);
    expect(res.filesChecked).toBe(2);
  });

  test("flags missing or non-symlink CLAUDE.md and inverted symlinks", () => {
    const dir = makeTree();
    writeGuide(dir, "", "root", false);
    writeGuide(dir, "web", "web", false);
    writeFileSync(join(dir, "web", "CLAUDE.md"), "real file");
    mkdirSync(join(dir, "inv"), { recursive: true });
    writeFileSync(join(dir, "inv", "CLAUDE.md"), "real file");
    symlinkSync("CLAUDE.md", join(dir, "inv", "AGENTS.md"));

    const res = auditAgentsBudget(dir, {
      maxRootBytes: 100,
      maxChainBytes: 200,
      grandfathered: {},
    });
    expect(res.findings.map((f) => [f.path, f.kind])).toEqual([
      ["CLAUDE.md", "symlink-parity"],
      ["inv/AGENTS.md", "symlink-parity"],
      ["web/CLAUDE.md", "symlink-parity"],
    ]);
  });
});
