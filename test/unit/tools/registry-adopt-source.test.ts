import { describe, expect, it } from "bun:test";
import type { McpSource } from "../../../src/tools/mcp-source.ts";
import { ToolRegistry } from "../../../src/tools/registry.ts";
import type { Tool, ToolSource } from "../../../src/tools/types.ts";
import { stub } from "../../helpers/stub.ts";

/**
 * `adoptSource` is the canonical "register a freshly-built source" path. It
 * exists because a source can now be registered AND dead — the boot loop
 * retains a failed URL connector so it stays visible and healable — which makes the
 * obvious `if (!hasSource) addSource` silently drop the fresh source and leave
 * the corpse routing every call.
 */
function fakeSource(name: string, alive: boolean): McpSource & { wasStopped: boolean } {
  const source = Object.assign(
    stub<McpSource>({
      name,
      isAlive: () => alive,
      tools: async (): Promise<Tool[]> => [],
      execute: async () => ({ content: [], isError: false }),
      stop: async () => {
        source.wasStopped = true;
      },
    }),
    { wasStopped: false },
  );
  return source;
}

describe("ToolRegistry.adoptSource", () => {
  it("replaces a registered-but-dead source with the fresh one", async () => {
    // The Reconnect case: a boot-failed source holds the name, the user clicks
    // Reconnect, and startAuth builds a new source. Skipping registration here
    // is what leaves OAuth completing against a corpse.
    const registry = new ToolRegistry();
    const dead = fakeSource("people", false);
    const fresh = fakeSource("people", true);
    registry.addSource(dead);

    expect(await registry.adoptSource(fresh)).toBe(true);
    expect(registry.getSource("people")).toBe(fresh);
    // Evicted via removeSource → stop(), which is what marks the orphan terminal
    // to HealthMonitor so it can't revive it with a stale provider.
    expect(dead.wasStopped).toBe(true);
  });

  it("does not tear down a LIVE source under the same name", async () => {
    // Concurrent starts must not evict a working source.
    const registry = new ToolRegistry();
    const live = fakeSource("people", true);
    const other = fakeSource("people", true);
    registry.addSource(live);

    expect(await registry.adoptSource(other)).toBe(false);
    expect(registry.getSource("people")).toBe(live);
    expect(live.wasStopped).toBe(false);
  });

  it("registers when the name is free", async () => {
    const registry = new ToolRegistry();
    const fresh = fakeSource("people", true);
    expect(await registry.adoptSource(fresh)).toBe(true);
    expect(registry.getSource("people")).toBe(fresh);
  });

  it("is idempotent for a source already registered and live", async () => {
    const registry = new ToolRegistry();
    const live = fakeSource("people", true);
    registry.addSource(live);
    expect(await registry.adoptSource(live)).toBe(true);
    expect(registry.getSource("people")).toBe(live);
    expect(live.wasStopped).toBe(false);
  });
});

/**
 * `hasLiveSource` is private — its only caller is `adoptSource`, and exposing two
 * similar predicates is how the wrong one gets picked. Reached deliberately here
 * to document the CONTRAST that justifies `hasEstablishedSource` existing at all.
 */
function liveness(registry: ToolRegistry, name: string): boolean {
  // biome-ignore lint/complexity/useLiteralKeys: `hasLiveSource` is private; bracket access is TypeScript's typed path to it
  return registry["hasLiveSource"](name);
}

describe("ToolRegistry.hasEstablishedSource", () => {
  /** A source that is down, distinguished by whether it ever connected. */
  function downSource(name: string, everConnected: boolean): ToolSource {
    return stub<McpSource>({
      name,
      isAlive: () => false,
      // `startedAt` is set only on a successful connect and never reset, so
      // `uptime() === null` is exactly "never connected".
      uptime: () => (everConnected ? 5_000 : null),
      tools: async (): Promise<Tool[]> => [],
      execute: async () => ({ content: [], isError: false }),
      stop: async () => {},
    });
  }

  it("is false for a source that never connected (a boot start that failed)", () => {
    // Nothing to reconnect to — it needs a full re-spawn, and until it gets one
    // it must not be offered as usable.
    const registry = new ToolRegistry();
    registry.addSource(downSource("people", false));
    expect(registry.hasEstablishedSource("people")).toBe(false);
    expect(liveness(registry, "people")).toBe(false);
  });

  it("is TRUE for a source whose transport merely dropped", () => {
    // The regression this exists to prevent. An idle close / network blip sets
    // `dead`, so `isAlive()` reads exactly like a boot failure — but this one
    // heals in place via reconnectOnDemand and the next sweep. Treating it as
    // absent runs a destructive re-spawn: it stop()s a working source to build a
    // replacement that has to connect from scratch.
    const registry = new ToolRegistry();
    registry.addSource(downSource("people", true));
    expect(registry.hasEstablishedSource("people")).toBe(true);
    // Liveness alone cannot tell the two apart — that is the whole point.
    expect(liveness(registry, "people")).toBe(false);
  });

  it("is true for a live source and for an in-process source", () => {
    const registry = new ToolRegistry();
    registry.addSource(fakeSource("live", true));
    registry.addSource(
      stub<ToolSource>({
        name: "inprocess",
        tools: async (): Promise<Tool[]> => [],
        execute: async () => ({ content: [], isError: false }),
        stop: async () => {},
      }),
    );
    expect(registry.hasEstablishedSource("live")).toBe(true);
    expect(registry.hasEstablishedSource("inprocess")).toBe(true);
  });

  it("is false for an absent source", () => {
    expect(new ToolRegistry().hasEstablishedSource("nope")).toBe(false);
  });
});

/**
 * A start reads a connector's settings, then connects, then registers. Removing
 * the connector in between means what it read may be gone, so it must not
 * register: the source it built would route calls with the old settings.
 */
describe("ToolRegistry starts", () => {
  it("a removal supersedes a start under way, with nothing registered yet", async () => {
    const registry = new ToolRegistry();
    const start = registry.beginStart("people");
    expect(registry.isStarting("people")).toBe(true);
    await registry.removeSource("people");
    expect(start.superseded).toBe(true);
    expect(registry.isStarting("people")).toBe(false);
    expect(await registry.adoptSource(fakeSource("people", true), start)).toBe(false);
    expect(registry.hasSource("people")).toBe(false);
  });

  it("a start after the removal, or of another source, goes on", async () => {
    const registry = new ToolRegistry();
    const other = registry.beginStart("orders");
    await registry.removeSource("people");
    const start = registry.beginStart("people");
    expect(other.superseded).toBe(false);
    expect(await registry.adoptSource(fakeSource("people", true), start)).toBe(true);
    registry.endStart(start);
    registry.endStart(other);
    expect(registry.isStarting("people")).toBe(false);
    expect(registry.isStarting("orders")).toBe(false);
  });

  it("a removal while the fresh source waits for a dead one to stop supersedes it", async () => {
    const registry = new ToolRegistry();
    const stopping = Promise.withResolvers<void>();
    const dead = Object.assign(fakeSource("people", false), { stop: () => stopping.promise });
    registry.addSource(dead);
    const start = registry.beginStart("people");
    const adopting = registry.adoptSource(fakeSource("people", true), start);
    const removing = registry.removeSource("people");
    stopping.resolve();
    await removing;
    expect(await adopting).toBe(false);
    expect(registry.hasSource("people")).toBe(false);
  });

  it("a failed start's cleanup takes only its own source and supersedes no other", async () => {
    const registry = new ToolRegistry();
    const failed = fakeSource("people", false);
    const current = fakeSource("people", true);
    registry.addSource(current);
    const start = registry.beginStart("people");
    await registry.discardSource(failed);
    expect(registry.getSource("people")).toBe(current);
    expect(start.superseded).toBe(false);
  });

  it("a registry that goes away supersedes every start", () => {
    const registry = new ToolRegistry();
    const starts = [registry.beginStart("people"), registry.beginStart("orders")];
    registry.supersedeStarts();
    expect(starts.map((s) => s.superseded)).toEqual([true, true]);
  });
});
