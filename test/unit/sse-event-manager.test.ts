import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SseEventManager } from "../../src/api/events.ts";
import { runEvent } from "../helpers/run-events.ts";

/**
 * Drain an SSE ReadableStream into the list of `event: <type>` lines it has
 * emitted so far. We don't need to parse the full SSE frame — the event-name
 * prefix is enough to assert which events landed on which client.
 *
 * Heartbeat is filtered out because the manager is constructed with a long
 * interval in these tests; it should never appear unless one of the cases
 * sleeps past 1s, which they don't.
 */
/** A complete `connector.installed` for one workspace. */
function installed(wsId: string, serverName: string, connectorName: string) {
  return runEvent("connector.installed", {
    wsId,
    serverName,
    connectorName,
    version: "1.0.0",
    ui: null,
    placements: null,
  });
}

function collect(stream: ReadableStream<Uint8Array>): {
  events: string[];
  release: () => void;
} {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const events: string[] = [];
  let stopped = false;

  void (async () => {
    try {
      while (!stopped) {
        const { value, done } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        for (const line of chunk.split("\n")) {
          if (line.startsWith("event: ")) {
            const name = line.slice("event: ".length).trim();
            if (name && name !== "heartbeat") events.push(name);
          }
        }
      }
    } catch {
      // Reader released — fine.
    }
  })();

  return {
    events,
    release: () => {
      stopped = true;
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    },
  };
}

/**
 * Yield to the event loop so the per-client reader's pending `await
 * reader.read()` resolves and the chunk lands in the collector. One
 * `setTimeout(0)` is enough — chunks are enqueued synchronously by the
 * manager and the reader is drained by a microtask continuation.
 */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("SseEventManager — routing table", () => {
  let mgr: SseEventManager;
  const released: Array<() => void> = [];

  beforeEach(() => {
    // Long heartbeat so it doesn't pollute event collectors during async
    // assertions. Manager is started so the heartbeat timer is owned and
    // `stop()` cleans it up — same as production wiring.
    mgr = new SseEventManager(1_000_000);
    mgr.start();
  });

  afterEach(() => {
    for (const r of released.splice(0)) r();
    mgr.stop();
  });

  test("connection.state_changed is forwarded to the matching workspace only", async () => {
    const wsA = collect(mgr.addIdentityClient("usr_a", new Set(["ws_00079598e311c160"])));
    const wsB = collect(mgr.addIdentityClient("usr_b", new Set(["ws_001c32f121060ff3"])));
    released.push(wsA.release, wsB.release);

    mgr.emit({
      type: "connection.state_changed",
      data: {
        wsId: "ws_00079598e311c160",
        serverName: "granola",
        connectorName: "https://granola.test/",
        principalId: "_workspace",
        state: "running",
      },
    });
    await flush();

    expect(wsA.events).toContain("connection.state_changed");
    expect(wsB.events).not.toContain("connection.state_changed");
  });

  test("a person's own connection.state_changed reaches that person alone", async () => {
    // Shared workspace: routing by a workspace the plugin is on in would tell
    // every member which plugins this person uses.
    const owner = collect(mgr.addIdentityClient("usr_a", new Set(["ws_00079598e311c160"])));
    const member = collect(mgr.addIdentityClient("usr_b", new Set(["ws_00079598e311c160"])));
    released.push(owner.release, member.release);

    mgr.emit({
      type: "connection.state_changed",
      data: {
        userId: "usr_a",
        serverName: "granola",
        connectorName: "granola",
        principalId: "usr_a",
        state: "not_authenticated",
      },
    });
    await flush();

    expect(owner.events).toContain("connection.state_changed");
    expect(member.events).not.toContain("connection.state_changed");
  });

  test("connector.* events are workspace-scoped", async () => {
    const wsA = collect(mgr.addIdentityClient("usr_a", new Set(["ws_00079598e311c160"])));
    const wsB = collect(mgr.addIdentityClient("usr_b", new Set(["ws_001c32f121060ff3"])));
    released.push(wsA.release, wsB.release);

    mgr.emit(installed("ws_00079598e311c160", "ipinfo", "@nb/ipinfo"));
    mgr.emit({
      type: "connector.uninstalled",
      data: { wsId: "ws_001c32f121060ff3", serverName: "granola", connectorName: "https://x" },
    });
    await flush();

    expect(wsA.events).toEqual(["connector.installed"]);
    expect(wsB.events).toEqual(["connector.uninstalled"]);
  });

  test("workspace-scoped event with an empty wsId is dropped (no global fan-out)", async () => {
    const wsA = collect(mgr.addIdentityClient("usr_a", new Set(["ws_00079598e311c160"])));
    const wsB = collect(mgr.addIdentityClient("usr_b", new Set(["ws_001c32f121060ff3"])));
    released.push(wsA.release, wsB.release);

    // An empty wsId on a workspace-scoped event — emitter bug. The
    // alternative (broadcast to all) leaks one workspace's signals to its
    // neighbors, so the manager refuses.
    mgr.emit(installed("", "x", "y"));
    await flush();

    expect(wsA.events).toEqual([]);
    expect(wsB.events).toEqual([]);
  });

  test("notification.created reaches the item's workspace only", async () => {
    const wsA = collect(mgr.addIdentityClient("usr_a", new Set(["ws_00079598e311c160"])));
    const wsB = collect(mgr.addIdentityClient("usr_b", new Set(["ws_001c32f121060ff3"])));
    released.push(wsA.release, wsB.release);

    mgr.emit({
      type: "notification.created",
      data: {
        workspaceId: "ws_00079598e311c160",
        id: "acme:evt_01",
        seq: 1,
        source: "acme",
        name: "domain.active",
        level: "attention",
        title: "acme-outreach.test is active",
        receivedAt: "2026-09-01T18:42:11.000Z",
        unread: 1,
      },
    });
    await flush();

    expect(wsA.events).toEqual(["notification.created"]);
    expect(wsB.events).toEqual([]);
  });

  test("notification.read reaches the item's workspace only", async () => {
    const wsA = collect(mgr.addIdentityClient("usr_a", new Set(["ws_00079598e311c160"])));
    const wsB = collect(mgr.addIdentityClient("usr_b", new Set(["ws_001c32f121060ff3"])));
    released.push(wsA.release, wsB.release);

    mgr.emit({
      type: "notification.read",
      data: { workspaceId: "ws_00079598e311c160", ids: ["acme:evt_01"], unread: 0 },
    });
    await flush();

    expect(wsA.events).toEqual(["notification.read"]);
    expect(wsB.events).toEqual([]);
  });

  test("notification.* with an empty workspaceId is dropped, not fanned out", async () => {
    const wsA = collect(mgr.addIdentityClient("usr_a", new Set(["ws_00079598e311c160"])));
    const wsB = collect(mgr.addIdentityClient("usr_b", new Set(["ws_001c32f121060ff3"])));
    released.push(wsA.release, wsB.release);

    // The inbox is per workspace and a notification carries a connector's own
    // words, so an unscoped one would put one workspace's business in front of
    // its neighbours. The router refuses rather than guessing.
    mgr.emit(
      runEvent("notification.created", {
        workspaceId: "",
        id: "acme:evt_01",
        seq: 1,
        source: "acme",
        name: "domain.active",
        level: "info",
        title: "t",
        unread: 1,
        receivedAt: "2026-09-01T18:42:11.000Z",
      }),
    );
    mgr.emit(
      runEvent("notification.delivery_failed", {
        workspaceId: "",
        id: "acme:evt_01",
        seq: 1,
        routeId: "rt_1",
        target: "slack",
        attempts: 1,
        outcome: "failed",
      }),
    );
    await flush();

    expect(wsA.events).toEqual([]);
    expect(wsB.events).toEqual([]);
  });

  test("global-scope events reach all clients regardless of workspace", async () => {
    const wsA = collect(mgr.addIdentityClient("usr_a", new Set(["ws_00079598e311c160"])));
    const wsB = collect(mgr.addIdentityClient("usr_b", new Set(["ws_001c32f121060ff3"])));
    const noWs = collect(mgr.addIdentityClient("usr_c", new Set()));
    released.push(wsA.release, wsB.release, noWs.release);

    mgr.emit(runEvent("config.changed", { fields: ["models.default"] }));
    await flush();

    expect(wsA.events).toEqual(["config.changed"]);
    expect(wsB.events).toEqual(["config.changed"]);
    expect(noWs.events).toEqual(["config.changed"]);
  });

  test("unrouted event types (tool.progress, tool.task_status, connector.health) are dropped", async () => {
    const ws = collect(mgr.addIdentityClient("usr_a", new Set(["ws_00079598e311c160"])));
    released.push(ws.release);

    mgr.emit(runEvent("tool.progress", { runId: "r1", id: "c1", message: "working" }));
    mgr.emit(
      runEvent("tool.task_status", {
        source: "x",
        tool: "y",
        taskId: "t1",
        status: "working",
        message: undefined,
      }),
    );
    mgr.emit(runEvent("connector.health", { source: "x", event: "source.crashed", error: "boom" }));
    await flush();

    expect(ws.events).toEqual([]);
  });

  test("events no client reads (skill.*, bridge.tool.*) are not sent", async () => {
    const ws = collect(mgr.addIdentityClient("usr_a", new Set(["ws_00079598e311c160"])));
    released.push(ws.release);

    mgr.emit(runEvent("skill.created", { id: "/skills/x", name: "x", scope: "user" }));
    mgr.emit(
      runEvent("bridge.tool.call", {
        name: "x__y",
        id: "api_1",
        server: "x",
        userId: null,
        workspaceId: "ws_00079598e311c160",
      }),
    );
    await flush();

    expect(ws.events).toEqual([]);
  });
});

// ── Owner-scoped events (server.notification) ─────────────────────

describe("SseEventManager — server.notification follows its one owner", () => {
  let mgr: SseEventManager;
  const released: Array<() => void> = [];

  beforeEach(() => {
    mgr = new SseEventManager(1_000_000);
    mgr.start();
  });

  afterEach(() => {
    for (const r of released.splice(0)) r();
    mgr.stop();
  });

  const LIST_CHANGED = "notifications/resources/list_changed";

  test("a person's own notification reaches that person alone, not their workspace's other members", async () => {
    const alice = collect(mgr.addIdentityClient("usr_alice", new Set(["ws_0071a5bbf40116e6"])));
    const bob = collect(mgr.addIdentityClient("usr_bob", new Set(["ws_0071a5bbf40116e6"])));
    released.push(alice.release, bob.release);

    mgr.emit({
      type: "server.notification",
      data: { server: "files", userId: "usr_alice", method: LIST_CHANGED },
    });
    await flush();

    expect(alice.events).toEqual(["server.notification"]);
    expect(bob.events).toEqual([]);
  });

  test("a workspace's notification still reaches only that workspace's members", async () => {
    const member = collect(mgr.addIdentityClient("usr_alice", new Set(["ws_00079598e311c160"])));
    const outsider = collect(mgr.addIdentityClient("usr_bob", new Set(["ws_001c32f121060ff3"])));
    released.push(member.release, outsider.release);

    mgr.emit({
      type: "server.notification",
      data: { server: "notes", workspaceId: "ws_00079598e311c160", method: LIST_CHANGED },
    });
    await flush();

    expect(member.events).toEqual(["server.notification"]);
    expect(outsider.events).toEqual([]);
  });

  test("a notification naming no owner, or both, reaches no one", async () => {
    const alice = collect(mgr.addIdentityClient("usr_alice", new Set(["ws_00079598e311c160"])));
    released.push(alice.release);

    mgr.emit(
      runEvent("server.notification", {
        server: "notes",
        workspaceId: "",
        method: LIST_CHANGED,
      }),
    );
    mgr.emit({
      type: "server.notification",
      data: {
        server: "notes",
        workspaceId: "ws_00079598e311c160",
        userId: "usr_alice",
        method: LIST_CHANGED,
      },
    });
    await flush();

    expect(alice.events).toEqual([]);
  });
});

// ── Identity-scoped clients (the /v1/events route) ────────────────

/**
 * Minimal stand-in for the bits of `WorkspaceStore` the manager touches:
 * `getWorkspacesForUser` and `onMembershipChanged`. Avoids spinning up a
 * full store + temp dir for routing-only assertions.
 *
 * `setMemberships` mutates the per-user table and synchronously fires
 * the registered handlers, mirroring how the real store does it post-
 * write — that's the precise contract the manager depends on.
 */
function fakeWorkspaceStore() {
  const byUser = new Map<string, string[]>();
  const handlers = new Set<(userId: string) => void>();
  return {
    setMemberships(userId: string, wsIds: string[]): void {
      byUser.set(userId, wsIds);
      for (const h of handlers) h(userId);
    },
    // Subset of WorkspaceStore that SseEventManager uses. Cast at the
    // injection site to avoid pulling the real store's full surface
    // into the test.
    async getWorkspacesForUser(userId: string) {
      const ids = byUser.get(userId) ?? [];
      return ids.map((id) => ({ id }) as { id: string });
    },
    onMembershipChanged(handler: (userId: string) => void): () => void {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
  };
}

describe("SseEventManager — identity-scoped clients", () => {
  let store: ReturnType<typeof fakeWorkspaceStore>;
  let mgr: SseEventManager;
  const released: Array<() => void> = [];

  beforeEach(() => {
    store = fakeWorkspaceStore();
    // biome-ignore lint/suspicious/noExplicitAny: minimal store stub, see fakeWorkspaceStore docblock
    mgr = new SseEventManager(1_000_000, store as any);
    mgr.start();
  });

  afterEach(() => {
    for (const r of released.splice(0)) r();
    mgr.stop();
  });

  test("identity client receives workspace-scoped events only for member workspaces", async () => {
    // Alice is in ws_00079598e311c160; Bob is in ws_001c32f121060ff3. Each opens an identity-scoped
    // /v1/events stream. The fan-out gate is the cached membership set.
    const alice = collect(mgr.addIdentityClient("usr_alice", new Set(["ws_00079598e311c160"])));
    const bob = collect(mgr.addIdentityClient("usr_bob", new Set(["ws_001c32f121060ff3"])));
    released.push(alice.release, bob.release);

    mgr.emit(installed("ws_00079598e311c160", "ipinfo", "@nb/ipinfo"));
    mgr.emit(installed("ws_001c32f121060ff3", "granola", "@nb/granola"));
    await flush();

    expect(alice.events).toEqual(["connector.installed"]);
    expect(bob.events).toEqual(["connector.installed"]);
  });

  test("multi-workspace identity client receives events for any member workspace", async () => {
    // A user with membership in both workspaces — the everyday case for
    // an operator with a personal and a team workspace.
    const both = collect(
      mgr.addIdentityClient("usr_op", new Set(["ws_00079598e311c160", "ws_001c32f121060ff3"])),
    );
    released.push(both.release);

    mgr.emit(installed("ws_00079598e311c160", "ipinfo", "@nb/ipinfo"));
    mgr.emit({
      type: "connection.state_changed",
      data: {
        wsId: "ws_001c32f121060ff3",
        serverName: "granola",
        connectorName: "https://granola.test/",
        principalId: "_workspace",
        state: "running",
      },
    });
    await flush();

    expect(both.events).toEqual(["connector.installed", "connection.state_changed"]);
  });

  test("a broadcast given a wsId reaches members of that workspace only", async () => {
    // `broadcast`'s third argument is the membership gate, independent of the
    // event's route. Without it the payload lands on every signed-in
    // identity's tab, since /v1/events is identity-scoped and they all share
    // this manager.
    const alice = collect(mgr.addIdentityClient("usr_alice", new Set(["ws_00079598e311c160"])));
    const bob = collect(mgr.addIdentityClient("usr_bob", new Set(["ws_001c32f121060ff3"])));
    released.push(alice.release, bob.release);

    mgr.broadcast("config.changed", { key: "model" }, "ws_00079598e311c160");
    await flush();

    expect(alice.events).toEqual(["config.changed"]);
    expect(bob.events).toEqual([]);
  });

  test("a broadcast with NO wsId reaches everyone", async () => {
    const alice = collect(mgr.addIdentityClient("usr_alice", new Set(["ws_00079598e311c160"])));
    const bob = collect(mgr.addIdentityClient("usr_bob", new Set(["ws_001c32f121060ff3"])));
    released.push(alice.release, bob.release);

    mgr.broadcast("config.changed", { key: "model" }, undefined);
    await flush();

    expect(alice.events).toEqual(["config.changed"]);
    expect(bob.events).toEqual(["config.changed"]);
  });

  test("global events still reach identity clients regardless of memberships", async () => {
    // Even a client with an empty membership set sees global broadcasts —
    // global events have no `wsId` and skip the membership filter.
    const empty = collect(mgr.addIdentityClient("usr_x", new Set()));
    released.push(empty.release);

    mgr.emit(runEvent("config.changed", { fields: ["models.default"] }));
    await flush();

    expect(empty.events).toEqual(["config.changed"]);
  });

  test("membership-change refresh delivers events for newly-added workspaces", async () => {
    // Alice starts with no workspaces. Workspace add → manager re-queries
    // and the next emit reaches her. This is the workspace-switch /
    // newly-invited path, without an SSE reconnect.
    store.setMemberships("usr_alice", []);
    const alice = collect(mgr.addIdentityClient("usr_alice", new Set()));
    released.push(alice.release);

    mgr.emit(installed("ws_00079598e311c160", "x", "y"));
    await flush();
    expect(alice.events).toEqual([]); // not yet a member

    // The workspace store fires a membership change — manager refreshes.
    store.setMemberships("usr_alice", ["ws_00079598e311c160"]);
    // Refresh is async (awaits getWorkspacesForUser); flush twice so the
    // promise-then microtask runs before the next emit.
    await flush();
    await flush();

    mgr.emit(installed("ws_00079598e311c160", "x", "z"));
    await flush();

    expect(alice.events).toEqual(["connector.installed"]);
  });

  test("membership-change refresh drops events for removed workspaces", async () => {
    // Alice was a member; removal → manager re-queries to an empty set;
    // subsequent emits for ws_00079598e311c160 no longer reach her.
    store.setMemberships("usr_alice", ["ws_00079598e311c160"]);
    const alice = collect(mgr.addIdentityClient("usr_alice", new Set(["ws_00079598e311c160"])));
    released.push(alice.release);

    store.setMemberships("usr_alice", []);
    await flush();
    await flush();

    mgr.emit(installed("ws_00079598e311c160", "x", "y"));
    await flush();

    expect(alice.events).toEqual([]);
  });

  test("identity client unaffected by other identities' membership changes", async () => {
    // Membership-change fires per-userId; the manager scans only matching
    // clients. Alice's set must not be churned by Bob's mutations.
    store.setMemberships("usr_alice", ["ws_00079598e311c160"]);
    store.setMemberships("usr_bob", ["ws_001c32f121060ff3"]);
    const alice = collect(mgr.addIdentityClient("usr_alice", new Set(["ws_00079598e311c160"])));
    released.push(alice.release);

    store.setMemberships("usr_bob", []);
    await flush();
    await flush();

    mgr.emit(installed("ws_00079598e311c160", "x", "y"));
    await flush();

    expect(alice.events).toEqual(["connector.installed"]);
  });
});

describe("SseEventManager — connector.grant_changed reaches the granter alone", () => {
  let mgr: SseEventManager;
  const released: Array<() => void> = [];

  beforeEach(() => {
    mgr = new SseEventManager(1_000_000);
    mgr.start();
  });

  afterEach(() => {
    for (const r of released.splice(0)) r();
    mgr.stop();
  });

  test("a member of the same workspace does not learn of another's personal grant", async () => {
    const ws = "ws_0071a5bbf40116e6";
    const alice = collect(mgr.addIdentityClient("usr_alice", new Set([ws])));
    const bob = collect(mgr.addIdentityClient("usr_bob", new Set([ws])));
    released.push(alice.release, bob.release);

    mgr.emit({
      type: "connector.grant_changed",
      data: { userId: "usr_alice", serverName: "granola", wsId: ws, granted: false },
    });
    await flush();

    expect(alice.events).toEqual(["connector.grant_changed"]);
    expect(bob.events).toEqual([]);
  });
});

describe("SseEventManager — placements.changed is workspace-scoped", () => {
  let mgr: SseEventManager;
  const released: Array<() => void> = [];

  beforeEach(() => {
    mgr = new SseEventManager(1_000_000);
    mgr.start();
  });

  afterEach(() => {
    for (const r of released.splice(0)) r();
    mgr.stop();
  });

  test("reaches members of the affected workspace only", async () => {
    const wsA = "ws_00079598e311c160";
    const wsB = "ws_0071a5bbf40116e6";
    const alice = collect(mgr.addIdentityClient("usr_alice", new Set([wsA])));
    const bob = collect(mgr.addIdentityClient("usr_bob", new Set([wsB])));
    released.push(alice.release, bob.release);

    mgr.emit({
      type: "placements.changed",
      data: { wsId: wsA },
    });
    await flush();

    expect(alice.events).toEqual(["placements.changed"]);
    expect(bob.events).toEqual([]);
  });
});
