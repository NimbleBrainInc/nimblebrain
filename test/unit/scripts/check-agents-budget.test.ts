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

  test("enforces shrink-only ratchet and flags stale grandfathered entries", () => {
    const dir = makeTree();
    writeGuide(dir, "", "x".repeat(80));
    writeGuide(dir, "src/big", "y".repeat(160));
    writeGuide(dir, "src/shrunk", "z".repeat(50));

    const grown = auditAgentsBudget(dir, {
      maxRootBytes: 100,
      maxChainBytes: 200,
      grandfathered: {
        "src/big/AGENTS.md": 150,
        "src/shrunk/AGENTS.md": 150,
      },
    });
    expect(grown.findings.map((f) => [f.path, f.kind])).toEqual([
      ["src/big/AGENTS.md", "grandfathered-grew"],
      ["src/shrunk/AGENTS.md", "grandfathered-stale"],
    ]);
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
