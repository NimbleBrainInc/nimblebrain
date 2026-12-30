// ---------------------------------------------------------------------------
// PluginUpdatesProvider — tracks actionable catalog updates for the focused
// workspace without nagging members who cannot apply workspace updates.
//
// Pins:
//   1. Workspace admins see actionable workspace + personal updates; members
//      see only personal updates. Required plugins and plugins without an
//      address are never counted.
//   2. Switching workspaces drops any slower response from the previous
//      workspace (request sequence + workspace id guard).
//   3. Live SSE events (connector lifecycle, focused workspace placements,
//      personal grants, reconnect) and explicit refresh() re-read the listing.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { defineHappyDomErrorClasses } from "../../test/happy-dom";
import { realClient } from "../../test/setup";
import type { Plugin } from "../_generated/platform-schemas/plugins";
import type * as ApiClient from "../api/client";
import { __internal__ as eventsClient } from "../api/events-client";
import type { ConnectEventsOptions, EventConnection } from "../api/sse";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

defineHappyDomErrorClasses();

const WS_A = "ws_003eba8844413cd9";
const WS_B = "ws_0071a5bbf40116e6";

const listPlugins = mock<typeof ApiClient.listPlugins>(async (wsId) => ({ wsId, plugins: [] }));

mock.module("../api/client", () => ({
  ...realClient,
  listPlugins,
}));

const ReactDOMClient = await import("react-dom/client");
const { act } = await import("react");
const { PluginUpdatesProvider } = await import("../context/PluginUpdatesProvider");
const { usePluginUpdates } = await import("../context/PluginUpdatesContext");

function plugin(over: Partial<Plugin> & Pick<Plugin, "id" | "displayName" | "owner">): Plugin {
  const serverName = over.id.split(":")[1] ?? over.id;
  return {
    granted: true,
    servers: [{ serverName, status: "ready", account: null }],
    skills: [],
    apps: [],
    ...over,
  };
}

const WS_UPDATE = plugin({
  id: "workspace:plugin:slack@nb",
  displayName: "Slack",
  address: "slack@nb",
  updateAvailable: true,
  owner: { kind: "workspace" },
});
const WS_REQUIRED_UPDATE = plugin({
  id: "workspace:plugin:core@nb",
  displayName: "Core",
  address: "core@nb",
  required: true,
  updateAvailable: true,
  owner: { kind: "workspace" },
});
const WS_NO_ADDRESS_UPDATE = plugin({
  id: "workspace:custom",
  displayName: "Custom",
  updateAvailable: true,
  owner: { kind: "workspace" },
});
const PERSONAL_UPDATE = plugin({
  id: "person:plugin:gmail@nb",
  displayName: "Gmail",
  address: "gmail@nb",
  updateAvailable: true,
  owner: { kind: "person" },
});

interface Snapshot {
  workspaceId: string | undefined;
  updateIds: string[];
  refresh: () => void;
}

let latest: Snapshot = { workspaceId: undefined, updateIds: [], refresh: () => {} };

function Probe() {
  const ctx = usePluginUpdates();
  latest = {
    workspaceId: ctx.workspaceId,
    updateIds: ctx.updates.map((p) => p.id),
    refresh: ctx.refresh,
  };
  return null;
}

let container: HTMLDivElement | null = null;
let root: ReturnType<typeof ReactDOMClient.createRoot> | null = null;
let events: ConnectEventsOptions | null = null;

async function settle(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function renderProvider(props: { workspaceId?: string; viewerRole?: "admin" | "member" }) {
  if (!container) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = ReactDOMClient.createRoot(container);
  }
  await act(async () => {
    root!.render(
      <PluginUpdatesProvider workspaceId={props.workspaceId} viewerRole={props.viewerRole}>
        <Probe />
      </PluginUpdatesProvider>,
    );
  });
  await settle();
}

beforeEach(() => {
  latest = { workspaceId: undefined, updateIds: [], refresh: () => {} };
  listPlugins.mockClear();
  listPlugins.mockImplementation(async (wsId) => ({ wsId, plugins: [] }));
  events = null;
  eventsClient.resetForTest();
  eventsClient.setConnectorForTest((options) => {
    events = options;
    return { close() {} } satisfies EventConnection;
  });
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  eventsClient.resetForTest();
  eventsClient.setConnectorForTest(null);
});

describe("PluginUpdatesProvider", () => {
  test("gates workspace updates on workspace admin role while keeping personal updates for members", async () => {
    listPlugins.mockImplementation(async (wsId) => ({
      wsId,
      plugins: [WS_UPDATE, WS_REQUIRED_UPDATE, WS_NO_ADDRESS_UPDATE, PERSONAL_UPDATE],
    }));

    await renderProvider({ workspaceId: WS_A, viewerRole: "admin" });
    expect(latest.workspaceId).toBe(WS_A);
    expect(latest.updateIds).toEqual([WS_UPDATE.id, PERSONAL_UPDATE.id]);

    // Switching to member drops workspace updates immediately and still keeps personal updates.
    await renderProvider({ workspaceId: WS_A, viewerRole: "member" });
    expect(latest.updateIds).toEqual([PERSONAL_UPDATE.id]);
  });

  test("ignores a slower response from the previous workspace after switching workspaces", async () => {
    let resolveA!: (value: { wsId: string; plugins: Plugin[] }) => void;
    let resolveB!: (value: { wsId: string; plugins: Plugin[] }) => void;
    listPlugins.mockImplementation((wsId) => {
      if (wsId === WS_A) {
        return new Promise((r) => {
          resolveA = r;
        });
      }
      return new Promise((r) => {
        resolveB = r;
      });
    });

    await renderProvider({ workspaceId: WS_A, viewerRole: "admin" });
    await renderProvider({ workspaceId: WS_B, viewerRole: "admin" });

    // Workspace B resolves first.
    await act(async () => {
      resolveB({ wsId: WS_B, plugins: [PERSONAL_UPDATE] });
    });
    await settle();
    expect(latest.workspaceId).toBe(WS_B);
    expect(latest.updateIds).toEqual([PERSONAL_UPDATE.id]);

    // Workspace A's older request resolves late and must not overwrite B.
    await act(async () => {
      resolveA({ wsId: WS_A, plugins: [WS_UPDATE] });
    });
    await settle();
    expect(latest.workspaceId).toBe(WS_B);
    expect(latest.updateIds).toEqual([PERSONAL_UPDATE.id]);
  });

  test("refreshes on lifecycle, focused placements, grant, reconnect, and explicit refresh()", async () => {
    let current: Plugin[] = [WS_UPDATE];
    listPlugins.mockImplementation(async (wsId) => ({ wsId, plugins: current }));

    await renderProvider({ workspaceId: WS_A, viewerRole: "admin" });
    expect(latest.updateIds).toEqual([WS_UPDATE.id]);
    const callsAfterMount = listPlugins.mock.calls.length;

    // Placements changed for another workspace is ignored.
    await act(async () => {
      events?.onEvent("placements.changed", { wsId: WS_B });
    });
    await settle();
    expect(listPlugins.mock.calls.length).toBe(callsAfterMount);

    // Focused workspace placements.changed refreshes.
    current = [];
    await act(async () => {
      events?.onEvent("placements.changed", { wsId: WS_A });
    });
    await settle();
    expect(latest.updateIds).toEqual([]);

    // connector.grant_changed refreshes.
    current = [PERSONAL_UPDATE];
    await act(async () => {
      events?.onEvent("connector.grant_changed", {
        userId: "usr_pat",
        serverName: "gmail",
        wsId: WS_A,
        granted: true,
      });
    });
    await settle();
    expect(latest.updateIds).toEqual([PERSONAL_UPDATE.id]);

    // connector.installed (lifecycle) refreshes.
    current = [WS_UPDATE, PERSONAL_UPDATE];
    await act(async () => {
      events?.onEvent("connector.installed", {
        wsId: WS_A,
        serverName: "slack",
        connectorName: "slack",
        version: "1.0.0",
        ui: null,
        placements: null,
      });
    });
    await settle();
    expect(latest.updateIds).toEqual([WS_UPDATE.id, PERSONAL_UPDATE.id]);

    // SSE reconnect refreshes.
    current = [WS_UPDATE];
    await act(async () => {
      events?.onReconnect?.();
    });
    await settle();
    expect(latest.updateIds).toEqual([WS_UPDATE.id]);

    // Explicit refresh() re-reads for the focused workspace.
    current = [];
    await act(async () => {
      latest.refresh();
    });
    await settle();
    expect(latest.updateIds).toEqual([]);
  });
});
