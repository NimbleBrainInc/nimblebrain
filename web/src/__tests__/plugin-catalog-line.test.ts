import { describe, expect, test } from "bun:test";
import type { Plugin } from "../_generated/platform-schemas/plugins";
import { catalogLine, isActionableUpdate } from "../lib/plugins";

function plugin(over: Partial<Plugin> = {}): Plugin {
  return {
    id: "workspace:plugin:notion@acme",
    displayName: "Notion",
    owner: { kind: "workspace" },
    granted: true,
    servers: [],
    skills: [],
    apps: [],
    ...over,
  };
}

describe("catalogLine", () => {
  test("a required plugin says it cannot be removed here", () => {
    expect(catalogLine(plugin({ required: true }))).toContain("cannot be removed");
  });

  test("a plugin its catalog no longer offers says it stays installed", () => {
    expect(catalogLine(plugin({ noLongerOffered: true }))).toContain("No longer offered");
  });

  test("a plugin whose catalog has an update says it runs as installed until updated", () => {
    expect(catalogLine(plugin({ updateAvailable: true }))).toContain("has an update");
  });

  test("an ordinary plugin has no line", () => {
    expect(catalogLine(plugin())).toBeNull();
  });
});

describe("isActionableUpdate", () => {
  test("workspace plugin updates are actionable for admins only", () => {
    const p = plugin({ address: "notion@acme", updateAvailable: true });
    expect(isActionableUpdate(p, true)).toBe(true);
    expect(isActionableUpdate(p, false)).toBe(false);
  });

  test("personal plugin updates are always actionable for their owner", () => {
    const p = plugin({
      owner: { kind: "person" },
      address: "gmail@acme",
      updateAvailable: true,
    });
    expect(isActionableUpdate(p, false)).toBe(true);
    expect(isActionableUpdate(p, true)).toBe(true);
  });

  test("required plugins or plugins without an address are never actionable", () => {
    expect(
      isActionableUpdate(
        plugin({ address: "p@acme", updateAvailable: true, required: true }),
        true,
      ),
    ).toBe(false);
    expect(isActionableUpdate(plugin({ updateAvailable: true }), true)).toBe(false);
    expect(isActionableUpdate(plugin({ address: "p@acme", updateAvailable: false }), true)).toBe(
      false,
    );
  });
});
