import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFilesystemRunConsents } from "../../../../src/providers/consent/filesystem.ts";
import type { RunConsents } from "../../../../src/providers/consent/types.ts";
import { describeRunConsentsConformance } from "../../../helpers/run-consents-conformance.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "nb-run-consents-"));
}

// Durable, and one process per directory.
describeRunConsentsConformance(
  "filesystem",
  async () => {
    const dir = tempDir();
    const opened: RunConsents[] = [createFilesystemRunConsents({ dir })];
    return {
      consents: opened[0] as RunConsents,
      reopen: async () => {
        for (const c of opened) await c.close();
        const again = createFilesystemRunConsents({ dir });
        opened.push(again);
        return again;
      },
      cleanup: async () => {
        for (const c of opened) await c.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  },
  { durable: true },
);

describe("filesystem run consents", () => {
  const key = { contract: "ai.example.work", workspaceId: "ws-a", subject: "task-1" };

  test("serves one process", () => {
    const dir = tempDir();
    try {
      expect(createFilesystemRunConsents({ dir }).multiProcess).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a temp file left by a crash is removed at open, and never read as a record", async () => {
    const dir = tempDir();
    try {
      const first = createFilesystemRunConsents({ dir });
      await first.put(key, { ownerId: "u", tools: ["a"] });
      const [wsDir] = readdirSync(dir);
      const stray = join(dir, wsDir as string, "half-written.json.123.tmp");
      writeFileSync(stray, "{");
      const again = createFilesystemRunConsents({ dir });
      expect(readdirSync(join(dir, wsDir as string)).some((n) => n.endsWith(".tmp"))).toBe(false);
      expect(await again.get(key)).toEqual({ ownerId: "u", tools: ["a"] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ids that are not file names are stored under hashed names", async () => {
    const dir = tempDir();
    try {
      mkdirSync(dir, { recursive: true });
      const consents = createFilesystemRunConsents({ dir });
      const odd = { contract: "../x", workspaceId: "../../ws", subject: "a/b\\c" };
      await consents.put(odd, { ownerId: "u", tools: ["a"] });
      expect(await consents.get(odd)).toEqual({ ownerId: "u", tools: ["a"] });
      expect(readdirSync(dir).every((n) => /^[0-9a-f]{64}$/.test(n))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
