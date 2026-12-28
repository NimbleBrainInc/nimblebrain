// ---------------------------------------------------------------------------
// The task page is told the deliveries the workspace's connectors offer.
//
// `AppWithChat` sends an app in `DELIVERIES_APPS` (the tasks contract's app)
// the `deliveries` host-context key: each offer from an installed connector's
// catalog entry whose tool the viewer may call, its tool qualified with that
// connector's own server name. No other app is sent the key. An install,
// uninstall or role change re-reads the installed list and pushes the new
// offers to the mounted iframe.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { loadAppFrame } from "../../test/app-frame";
import { realClient } from "../../test/setup";
import type * as ApiClient from "../api/client";
import type { InstalledConnector } from "../api/client";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** What the server answers each `list_installed`, by server name; a test sets it. */
let serverAllowed: Record<string, string[]> = {};

const EMAIL_OFFER = {
  id: "email-me",
  label: "Email me the result",
  tool: "send_to_me",
  input: { subject: "{{task}}: {{headline}}", markdown_body: "{{output}}", link: "{{link}}" },
};

function entry(serverName: string, allowedTools: string[]): InstalledConnector {
  const catalog =
    serverName === "mail"
      ? {
          catalog: {
            id: "ai.example/mail",
            name: "Mail",
            description: "Mail",
            url: "https://mail.example.test/mcp",
            auth: "none",
            deliveries: [EMAIL_OFFER],
          },
        }
      : {};
  return {
    ...catalog,
    serverName,
    connectorName: serverName,
    displayName: serverName === "mail" ? "Mail" : serverName,
    disconnectable: false,
    version: "1.0.0",
    state: "running",
    status: "ready",
    scope: "workspace",
    interactive: true,
    toolCount: allowedTools.length,
    allowedTools,
  };
}

const getInstalledConnectors = mock<typeof ApiClient.getInstalledConnectors>(async () => ({
  installed: Object.entries(serverAllowed).map(([name, tools]) => entry(name, [...tools])),
}));

mock.module("../api/client", () => ({
  ...realClient,
  getResources: mock(async () => ({ html: "<p>app</p>" })),
  getInstalledConnectors,
}));

mock.module("../api/conversation-stream", () => ({
  connectConversationStream: () => ({ close() {} }),
}));

const ReactDOMClient = await import("react-dom/client");
const { act } = await import("react");
const { MemoryRouter } = await import("react-router-dom");
const { NoticeProvider } = await import("../components/notices");
const { ChatProvider } = await import("../context/ChatContext");
const { ChatPanelProvider } = await import("../context/ChatPanelContext");
const { ThemeProvider } = await import("../context/ThemeContext");
const { WorkspaceProvider, useWorkspaceContext } = await import("../context/WorkspaceContext");
const { WorkspaceAppIconsProvider } = await import("../context/WorkspaceAppIconsProvider");
const { AppWithChat } = await import("../components/AppWithChat");

import type { ReactNode } from "react";
import type { WorkspaceInfo } from "../context/WorkspaceContext";
import type { PlacementEntry } from "../types";

const WS_ID = "ws_00079598e311c160";

function workspace(userRole?: "admin" | "member"): WorkspaceInfo {
  return {
    id: WS_ID,
    name: "Alpha",
    connectorCount: 2,
    memberCount: 2,
    ...(userRole ? { userRole } : {}),
  };
}

function appPlacement(serverName: string): PlacementEntry {
  return {
    serverName,
    slot: "sidebar.apps",
    resourceUri: `ui://${serverName}/main`,
    route: serverName,
    priority: 0,
  };
}

let setWorkspace: ((ws: WorkspaceInfo) => void) | null = null;
function CaptureSetter() {
  setWorkspace = useWorkspaceContext().setActiveWorkspace;
  return null;
}

/** The shell's wiring (`App.tsx`): the provider follows the active workspace and the viewer's role in it. */
function ConnectorsFromActiveWorkspace({ children }: { children: ReactNode }) {
  const { activeWorkspace } = useWorkspaceContext();
  return (
    <WorkspaceAppIconsProvider
      workspaceId={activeWorkspace?.id}
      viewerRole={activeWorkspace?.userRole}
    >
      {children}
    </WorkspaceAppIconsProvider>
  );
}

let container: HTMLDivElement | null = null;
let root: ReturnType<typeof ReactDOMClient.createRoot> | null = null;

beforeEach(() => {
  getInstalledConnectors.mockClear();
  serverAllowed = {};
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  setWorkspace = null;
});

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mountApp(ws: WorkspaceInfo, placement: PlacementEntry): Promise<HTMLDivElement> {
  const el = document.createElement("div");
  document.body.appendChild(el);
  container = el;
  root = ReactDOMClient.createRoot(el);
  await act(async () => {
    root?.render(
      <NoticeProvider>
        <MemoryRouter initialEntries={[`/w/00079598e311c160/app/${placement.route}`]}>
          <ThemeProvider>
            <WorkspaceProvider initialWorkspaces={[ws]} initialActiveId={WS_ID}>
              <CaptureSetter />
              <ConnectorsFromActiveWorkspace>
                <ChatProvider currentUserId="u1" initialConfig={{ configuredProviders: [] }}>
                  <ChatPanelProvider>
                    <AppWithChat placement={placement} />
                  </ChatPanelProvider>
                </ChatProvider>
              </ConnectorsFromActiveWorkspace>
            </WorkspaceProvider>
          </ThemeProvider>
        </MemoryRouter>
      </NoticeProvider>,
    );
  });
  await settle();
  return el;
}

// ── The app's side of the bridge ────────────────────────────────────

interface AppSide {
  inbox: Array<Record<string, unknown>>;
  send(data: unknown): void;
}

/** Stand in for the app inside the one iframe in `el`. */
function appSide(el: HTMLElement): AppSide {
  const iframes = el.getElementsByTagName("iframe");
  expect(iframes.length).toBe(1);
  const iframe = iframes[0] as HTMLIFrameElement;
  const inbox: Array<Record<string, unknown>> = [];
  const stubWindow = {
    postMessage(data: Record<string, unknown>) {
      inbox.push(data);
    },
  } as Window;
  return { inbox, send: loadAppFrame(iframe, stubWindow).post };
}

async function handshake(app: AppSide): Promise<Record<string, unknown>> {
  await act(async () => {
    app.send({
      jsonrpc: "2.0",
      id: "init",
      method: "ui/initialize",
      params: {
        protocolVersion: "2026-01-26",
        clientInfo: { name: "iframe", version: "1.0.0" },
        capabilities: {},
      },
    });
  });
  const reply = app.inbox.find((m) => m.id === "init") as {
    result: { hostContext: Record<string, unknown> };
  };
  expect(reply).toBeDefined();
  await act(async () => {
    app.send({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
  });
  return reply.result.hostContext;
}

function lastHostContextChange(app: AppSide): Record<string, unknown> | undefined {
  const pushes = app.inbox.filter((m) => m.method === "ui/notifications/host-context-changed");
  return pushes.at(-1)?.params as Record<string, unknown> | undefined;
}

// ── Tests ───────────────────────────────────────────────────────────

const OFFERED = {
  id: "mail/email-me",
  connector: "Mail",
  label: "Email me the result",
  tool: "mail__send_to_me",
  input: EMAIL_OFFER.input,
};

describe("AppWithChat — the deliveries the task page is offered", () => {
  test("the tasks app is sent each offer its viewer may call, qualified with its server", async () => {
    serverAllowed = { mail: ["send_to_me"], crm: ["search"] };
    const el = await mountApp(workspace("member"), appPlacement("tasks"));
    expect((await handshake(appSide(el))).deliveries).toEqual([OFFERED]);
  });

  test("an offer whose tool the viewer may not call is left out", async () => {
    serverAllowed = { mail: [] };
    const el = await mountApp(workspace("member"), appPlacement("tasks"));
    expect((await handshake(appSide(el))).deliveries).toEqual([]);
  });

  test("no other app is sent the key", async () => {
    serverAllowed = { mail: ["send_to_me"] };
    const el = await mountApp(workspace("member"), appPlacement("mail"));
    expect(await handshake(appSide(el))).not.toHaveProperty("deliveries");
  });

  test("a re-read of the installed list pushes the new offers to the mounted page", async () => {
    serverAllowed = { crm: ["search"] };
    const el = await mountApp(workspace("member"), appPlacement("tasks"));
    const app = appSide(el);
    expect((await handshake(app)).deliveries).toEqual([]);

    serverAllowed = { crm: ["search"], mail: ["send_to_me"] };
    await act(async () => {
      setWorkspace?.(workspace("admin"));
    });
    await settle();
    expect(lastHostContextChange(app)?.deliveries).toEqual([OFFERED]);
  });
});
