import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PermissionStore } from "../../src/permissions/permission-store.ts";

function freshStore(): { store: PermissionStore; dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "nb-permstore-"));
  const store = new PermissionStore(dir);
  return { store, dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("PermissionStore", () => {
  test("get returns 'allow' for a tool with no recorded policy", async () => {
    const { store, cleanup } = freshStore();
    try {
      const policy = await store.get({ scope: "user", userId: "u1" }, "gmail", "search");
      expect(policy).toBe("allow");
    } finally {
      cleanup();
    }
  });

  test("setConnector + get round-trips a disallow policy", async () => {
    const { store, cleanup } = freshStore();
    try {
      await store.setConnector({ scope: "user", userId: "u1" }, "gmail", {
        send_email: "disallow",
      });
      expect(await store.get({ scope: "user", userId: "u1" }, "gmail", "send_email")).toBe(
        "disallow",
      );
      expect(await store.get({ scope: "user", userId: "u1" }, "gmail", "search")).toBe("allow");
    } finally {
      cleanup();
    }
  });

  test("setting a tool to 'allow' deletes it from the store (default state)", async () => {
    const { store, cleanup } = freshStore();
    try {
      await store.setConnector({ scope: "user", userId: "u1" }, "gmail", {
        send_email: "disallow",
      });
      await store.setConnector({ scope: "user", userId: "u1" }, "gmail", { send_email: "allow" });
      const tools = await store.getConnector({ scope: "user", userId: "u1" }, "gmail");
      expect(tools).toEqual({});
    } finally {
      cleanup();
    }
  });

  test("setConnector merges — tools omitted from input are preserved", async () => {
    const { store, cleanup } = freshStore();
    try {
      await store.setConnector({ scope: "user", userId: "u1" }, "gmail", {
        send_email: "disallow",
        trash: "disallow",
      });
      await store.setConnector({ scope: "user", userId: "u1" }, "gmail", { send_email: "allow" });
      const tools = await store.getConnector({ scope: "user", userId: "u1" }, "gmail");
      expect(tools).toEqual({ trash: "disallow" });
    } finally {
      cleanup();
    }
  });

  test("user and workspace scopes are isolated", async () => {
    const { store, cleanup } = freshStore();
    try {
      await store.setConnector({ scope: "user", userId: "u1" }, "gmail", {
        send_email: "disallow",
      });
      // Workspace scope at the same name should not see the user's policy.
      expect(
        await store.get({ scope: "workspace", wsId: "ws_00547d5d5b3d95e2" }, "gmail", "send_email"),
      ).toBe("allow");
    } finally {
      cleanup();
    }
  });

  test("different users are isolated", async () => {
    const { store, cleanup } = freshStore();
    try {
      await store.setConnector({ scope: "user", userId: "u1" }, "gmail", {
        send_email: "disallow",
      });
      expect(await store.get({ scope: "user", userId: "u2" }, "gmail", "send_email")).toBe("allow");
    } finally {
      cleanup();
    }
  });

  test("deleteConnector removes all policies for a connector", async () => {
    const { store, cleanup } = freshStore();
    try {
      await store.setConnector({ scope: "user", userId: "u1" }, "gmail", {
        send_email: "disallow",
        trash: "disallow",
      });
      await store.deleteConnector({ scope: "user", userId: "u1" }, "gmail");
      const tools = await store.getConnector({ scope: "user", userId: "u1" }, "gmail");
      expect(tools).toEqual({});
    } finally {
      cleanup();
    }
  });

  test("rejects user ids that don't match the safety regex (path-traversal defense)", async () => {
    const { store, cleanup } = freshStore();
    try {
      // Pathological id should resolve to a null path → set throws,
      // get returns the default ("allow") because no record can be loaded.
      const bad = { scope: "user" as const, userId: "../../etc/passwd" };
      expect(await store.get(bad, "gmail", "send_email")).toBe("allow");
      await expect(store.setConnector(bad, "gmail", { send_email: "disallow" })).rejects.toThrow();
    } finally {
      cleanup();
    }
  });
});

describe("PermissionStore — personal-connector grants", () => {
  const WS = "ws_003eba8844413cd9";
  const WS2 = "ws_000f7ed6658f9d30";

  test("isConnectorGranted is false (deny) with no grant recorded", async () => {
    const { store, cleanup } = freshStore();
    try {
      expect(await store.isConnectorGranted("u1", "granola", WS)).toBe(false);
      expect(await store.getConnectorGrants("u1", "granola")).toEqual([]);
    } finally {
      cleanup();
    }
  });

  test("grant + isConnectorGranted round-trips, scoped to the granted workspace", async () => {
    const { store, cleanup } = freshStore();
    try {
      await store.grantConnector("u1", "granola", WS);
      expect(await store.isConnectorGranted("u1", "granola", WS)).toBe(true);
      // Not granted to a different workspace.
      expect(await store.isConnectorGranted("u1", "granola", WS2)).toBe(false);
      expect(await store.getConnectorGrants("u1", "granola")).toEqual([WS]);
    } finally {
      cleanup();
    }
  });

  test("grantConnector is idempotent — no duplicate workspace ids", async () => {
    const { store, cleanup } = freshStore();
    try {
      await store.grantConnector("u1", "granola", WS);
      await store.grantConnector("u1", "granola", WS);
      expect(await store.getConnectorGrants("u1", "granola")).toEqual([WS]);
    } finally {
      cleanup();
    }
  });

  test("revokeConnector removes one workspace and prunes empty keys", async () => {
    const { store, dir, cleanup } = freshStore();
    try {
      await store.grantConnector("u1", "granola", WS);
      await store.grantConnector("u1", "granola", WS2);
      await store.revokeConnector("u1", "granola", WS);
      expect(await store.getConnectorGrants("u1", "granola")).toEqual([WS2]);
      // Removing the last grant prunes the connector key AND the whole
      // `grants` block, so the file stays small. Read the file directly to
      // pin that on-disk shape (not just the behavioural empty).
      await store.revokeConnector("u1", "granola", WS2);
      expect(await store.getConnectorGrants("u1", "granola")).toEqual([]);
      const onDisk = JSON.parse(
        readFileSync(join(dir, "users", "u1", "permissions.json"), "utf-8"),
      );
      expect(onDisk.grants).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  test("revokeConnector on a non-existent grant is a no-op", async () => {
    const { store, cleanup } = freshStore();
    try {
      await store.revokeConnector("u1", "granola", WS); // never granted
      expect(await store.getConnectorGrants("u1", "granola")).toEqual([]);
    } finally {
      cleanup();
    }
  });

  test("grants are isolated per user", async () => {
    const { store, cleanup } = freshStore();
    try {
      await store.grantConnector("u1", "granola", WS);
      expect(await store.isConnectorGranted("u2", "granola", WS)).toBe(false);
    } finally {
      cleanup();
    }
  });

  test("grants and tool policies coexist in the same record", async () => {
    const { store, cleanup } = freshStore();
    try {
      await store.setConnector({ scope: "user", userId: "u1" }, "granola", {
        delete_note: "disallow",
      });
      await store.grantConnector("u1", "granola", WS);
      // Both survive round-trips through the shared file.
      expect(await store.get({ scope: "user", userId: "u1" }, "granola", "delete_note")).toBe(
        "disallow",
      );
      expect(await store.isConnectorGranted("u1", "granola", WS)).toBe(true);
      // And a tool-policy edit doesn't clobber the grant.
      await store.setConnector({ scope: "user", userId: "u1" }, "granola", {
        delete_note: "allow",
      });
      expect(await store.isConnectorGranted("u1", "granola", WS)).toBe(true);
    } finally {
      cleanup();
    }
  });

  test("write is strict — malformed connector name or workspace id throws", async () => {
    const { store, cleanup } = freshStore();
    try {
      await expect(store.grantConnector("u1", "bad name!", WS)).rejects.toThrow();
      await expect(store.grantConnector("u1", "granola", "../../etc")).rejects.toThrow();
    } finally {
      cleanup();
    }
  });

  test("read fails closed — malformed workspace id is not granted", async () => {
    const { store, cleanup } = freshStore();
    try {
      await store.grantConnector("u1", "granola", WS);
      expect(await store.isConnectorGranted("u1", "granola", "not-a-ws")).toBe(false);
    } finally {
      cleanup();
    }
  });

  test("connectorsGrantedTo returns the connectors granted to one workspace", async () => {
    const { store, cleanup } = freshStore();
    try {
      await store.grantConnector("u1", "granola", WS);
      await store.grantConnector("u1", "gmail", WS);
      await store.grantConnector("u1", "notion", WS2); // a different room
      const granted = (await store.connectorsGrantedTo("u1", WS)).sort();
      expect(granted).toEqual(["gmail", "granola"]);
      // Scoped to the workspace — notion (granted to WS2) is absent.
      expect(granted).not.toContain("notion");
    } finally {
      cleanup();
    }
  });

  test("listConnectorGrants returns the whole grant map in one read", async () => {
    const { store, cleanup } = freshStore();
    try {
      expect(await store.listConnectorGrants("u1")).toEqual({});
      await store.grantConnector("u1", "granola", WS);
      await store.grantConnector("u1", "granola", WS2);
      await store.grantConnector("u1", "gmail", WS);
      expect(await store.listConnectorGrants("u1")).toEqual({
        granola: [WS, WS2],
        gmail: [WS],
      });
    } finally {
      cleanup();
    }
  });

  test("connectorsGrantedTo is empty with no grants and fails closed on a bad wsId", async () => {
    const { store, cleanup } = freshStore();
    try {
      expect(await store.connectorsGrantedTo("u1", WS)).toEqual([]);
      await store.grantConnector("u1", "granola", WS);
      expect(await store.connectorsGrantedTo("u1", "not-a-ws")).toEqual([]);
    } finally {
      cleanup();
    }
  });

  test("load preserves grants when the connectors block is malformed", async () => {
    const { store, dir, cleanup } = freshStore();
    try {
      // A file whose `connectors` is garbage must still yield its grants —
      // normalization resets connectors without discarding the grant ledger.
      const userDir = join(dir, "users", "u1");
      mkdirSync(userDir, { recursive: true });
      writeFileSync(
        join(userDir, "permissions.json"),
        JSON.stringify({ connectors: "garbage", grants: { granola: [WS] } }),
      );
      expect(await store.isConnectorGranted("u1", "granola", WS)).toBe(true);
      expect(await store.getConnectorGrants("u1", "granola")).toEqual([WS]);
    } finally {
      cleanup();
    }
  });

  test("overlapping writes of one record keep both: a policy save never restores a revoked grant", async () => {
    const { store, cleanup } = freshStore();
    const owner = { scope: "user", userId: "u1" } as const;
    try {
      await store.grantConnector("u1", "granola", WS);
      await Promise.all([
        store.revokeConnector("u1", "granola", WS),
        store.setConnector(owner, "granola", { send: "disallow" }),
      ]);
      expect(await store.getConnectorGrants("u1", "granola")).toEqual([]);
      expect(await store.getConnector(owner, "granola")).toEqual({ send: "disallow" });
    } finally {
      cleanup();
    }
  });

  test("a grant that races its owner leaving never outlives the seat, whichever is first", async () => {
    for (const first of ["grant", "leave"]) {
      const { store, cleanup } = freshStore();
      let seated = true;
      const grant = () => store.grantConnector("u1", "granola", WS, async () => seated);
      const leave = () =>
        store.revokeWorkspace("u1", WS, async () => {
          // The seat goes some time after the grants do.
          await new Promise((r) => setTimeout(r, 5));
          seated = false;
        });
      try {
        await Promise.all(first === "grant" ? [grant(), leave()] : [leave(), grant()]);
        expect([first, await store.getConnectorGrants("u1", "granola")]).toEqual([first, []]);
      } finally {
        cleanup();
      }
    }
  });
});
