// ---------------------------------------------------------------------------
// PluginDetailPage — one plugin, by whose it is.
//
// A workspace plugin shows the connector's configuration sections, its skills
// and its apps, with Sign out and Remove for a workspace admin only. A person's plugin
// shows the account it signs in as, Use here or Stop using here for this
// workspace, and every workspace the person belongs to, each on or off with
// the change that flips it. The settings
// page's old address sends a bookmark on to the plugin's page.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { defineHappyDomErrorClasses } from "../../test/happy-dom";
import { realClient } from "../../test/setup";
import type { Plugin } from "../_generated/platform-schemas/plugins";
import type * as ApiClient from "../api/client";
import type { InstalledConnector, PersonalConnector } from "../api/client";
import { __internal__ as eventsClient } from "../api/events-client";
import type { ConnectEventsOptions, EventConnection } from "../api/sse";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

defineHappyDomErrorClasses();

const WS_ID = "ws_003eba8844413cd9";
const OTHER_WS_ID = "ws_0071a5bbf40116e6";
const THIRD_WS_ID = "ws_00c1d2e3f4a5b6c7";

let plugins: Plugin[] = [];
let personal: PersonalConnector[] = [];
let storedKeys: { key: string; updatedAt: string }[] = [];

function installed(): InstalledConnector {
  return {
    serverName: "github",
    connectorName: "github",
    displayName: "GitHub",
    disconnectable: true,
    version: "1.0.0",
    state: "running",
    status: "ready",
    scope: "workspace",
    interactive: false,
    toolCount: 1,
    allowedTools: ["search"],
  } as InstalledConnector;
}

const listPlugins = mock<typeof ApiClient.listPlugins>(async (wsId) => ({ wsId, plugins }));
const getInstalledConnector = mock<typeof ApiClient.getInstalledConnector>(async () => ({
  installed: installed(),
}));
const listPersonalConnectors = mock<typeof ApiClient.listPersonalConnectors>(async () => ({
  connectors: personal,
}));
const grantConnector = mock<typeof ApiClient.grantConnector>(async () => {});
const revokeConnector = mock<typeof ApiClient.revokeConnector>(async () => {});
const setPluginOn = mock<typeof ApiClient.setPluginOn>(async () => {});
const readSkillBody = mock<typeof ApiClient.readSkillBody>(async (_wsId, id) => ({
  body: `Body of ${id}`,
}));
const listConnectorSkills = mock<typeof ApiClient.listConnectorSkills>(async () => ({
  overlays: [
    { server: "github", name: "usage", toolAffinity: ["github__search"] },
    // Another plugin's skill, which this plugin's page leaves out.
    { server: "linear", name: "triage", toolAffinity: ["linear__search"] },
  ],
  published: [],
}));
// Connected without an interactive flow, so Connect stays on the page and the
// test reads which route it took.
const initiateIdentityConnect = mock<typeof ApiClient.initiateIdentityConnect>(
  async () => ({}) as Awaited<ReturnType<typeof ApiClient.initiateIdentityConnect>>,
);
const initiateComposioIdentityConnect = mock<typeof ApiClient.initiateComposioIdentityConnect>(
  async () => ({}) as Awaited<ReturnType<typeof ApiClient.initiateComposioIdentityConnect>>,
);
const signOutPersonalConnector = mock<typeof ApiClient.signOutPersonalConnector>(
  async () => ({}) as Awaited<ReturnType<typeof ApiClient.signOutPersonalConnector>>,
);
const removePersonalConnector = mock<typeof ApiClient.removePersonalConnector>(
  async () => ({}) as Awaited<ReturnType<typeof ApiClient.removePersonalConnector>>,
);
const uninstallConnector = mock<typeof ApiClient.uninstallConnector>(async () => ({
  ok: true,
  scope: "workspace",
  serverName: "github",
}));
const uninstallPlugin = mock<typeof ApiClient.uninstallPlugin>(async () => ({ ok: true }));
const updatePlugin = mock<typeof ApiClient.updatePlugin>(async (address) => ({
  ok: true,
  address,
  updated: true,
}));
const SEARCH_TOOL = { name: "search", description: "Search.", inputSchema: {} };

const listConnectorToolsWithPermissions = mock<typeof ApiClient.listConnectorToolsWithPermissions>(
  async (serverName, scope) => ({
    scope: scope === "identity" ? "user" : "workspace",
    serverName,
    tools: [SEARCH_TOOL],
    permissions: {},
  }),
);
const setConnectorPermissions = mock<typeof ApiClient.setConnectorPermissions>(
  async (serverName, scope) => ({
    ok: true,
    scope: scope === "identity" ? "user" : "workspace",
    serverName,
  }),
);

mock.module("../api/client", () => ({
  ...realClient,
  listPlugins,
  getInstalledConnector,
  listPersonalConnectors,
  grantConnector,
  revokeConnector,
  setPluginOn,
  listConnectorSkills,
  readSkillBody,
  initiateIdentityConnect,
  initiateComposioIdentityConnect,
  signOutPersonalConnector,
  removePersonalConnector,
  uninstallConnector,
  uninstallPlugin,
  updatePlugin,
  listConnectorToolsWithPermissions,
  setConnectorPermissions,
  listWorkspaceSecretKeys: async () => ({ keys: storedKeys }),
}));

const ReactDOMClient = await import("react-dom/client");
const { act } = await import("react");
const { MemoryRouter, Route, Routes, useLocation } = await import("react-router-dom");
const { WorkspaceProvider } = await import("../context/WorkspaceContext");
const { PluginUpdatesProvider } = await import("../context/PluginUpdatesProvider");
const { usePluginUpdates } = await import("../context/PluginUpdatesContext");
const { NoticeProvider, NoticeViewport } = await import("../components/notices");
const { toSlug } = await import("../lib/workspace-slug");
const { ConnectorPageRedirect, PluginDetailPage } = await import("../pages/PluginDetailPage");

const SLUG = toSlug(WS_ID);

const GITHUB: Plugin = {
  id: "workspace:github",
  displayName: "GitHub",
  owner: { kind: "workspace" },
  granted: true,
  servers: [{ serverName: "github", status: "ready", account: null }],
  skills: [{ name: "usage", kind: "overlay", serverName: "github" }],
  apps: [
    { label: "Issues", serverName: "github", resourceUri: "ui://github/issues", route: "issues" },
  ],
};

function granola(granted: boolean): Plugin {
  return {
    id: "person:granola",
    displayName: "Granola",
    owner: { kind: "person" },
    granted,
    servers: [{ serverName: "granola", status: "ready", account: { email: "pat@acme.test" } }],
    skills: [],
    apps: [],
  };
}

function granolaConnector(grantedWorkspaces: string[]): PersonalConnector {
  return {
    serverName: "granola",
    displayName: "Granola",
    description: null,
    state: "running",
    auth: "dcr",
    identity: { email: "pat@acme.test" },
    grantedWorkspaces,
  };
}

interface Mounted {
  container: HTMLDivElement;
  unmount(): void;
}

let mounted: Mounted | null = null;
let location = "";
afterEach(() => {
  mounted?.unmount();
  mounted = null;
});

beforeEach(() => {
  plugins = [];
  personal = [];
  storedKeys = [];
  location = "";
  for (const m of [
    listPlugins,
    getInstalledConnector,
    listPersonalConnectors,
    grantConnector,
    revokeConnector,
    setPluginOn,
    initiateIdentityConnect,
    initiateComposioIdentityConnect,
    signOutPersonalConnector,
    removePersonalConnector,
    uninstallConnector,
    uninstallPlugin,
    updatePlugin,
    listConnectorToolsWithPermissions,
    setConnectorPermissions,
    readSkillBody,
  ]) {
    m.mockClear();
  }
  readSkillBody.mockImplementation(async (_wsId, id) => ({ body: `Body of ${id}` }));
  uninstallPlugin.mockImplementation(async () => ({ ok: true }));
  listPlugins.mockImplementation(async (wsId) => ({ wsId, plugins }));
  getInstalledConnector.mockImplementation(async () => ({ installed: installed() }));
  updatePlugin.mockImplementation(async (address) => ({ ok: true, address, updated: true }));
  uninstallConnector.mockImplementation(async () => ({
    ok: true,
    scope: "workspace",
    serverName: "github",
  }));
  listPersonalConnectors.mockImplementation(async () => ({ connectors: personal }));
  signOutPersonalConnector.mockImplementation(
    async () => ({}) as Awaited<ReturnType<typeof ApiClient.signOutPersonalConnector>>,
  );
  removePersonalConnector.mockImplementation(
    async () => ({}) as Awaited<ReturnType<typeof ApiClient.removePersonalConnector>>,
  );
  listConnectorToolsWithPermissions.mockImplementation(async (serverName, scope) => ({
    scope: scope === "identity" ? "user" : "workspace",
    serverName,
    tools: [SEARCH_TOOL],
    permissions: {},
  }));
  setConnectorPermissions.mockImplementation(async (serverName, scope) => ({
    ok: true,
    scope: scope === "identity" ? "user" : "workspace",
    serverName,
  }));
});

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

function Where() {
  location = useLocation().pathname;
  return null;
}

let sidebarUpdateCount = -1;
function UpdatesProbe() {
  sidebarUpdateCount = usePluginUpdates().updates.length;
  return null;
}

async function mount(
  path: string,
  role: "admin" | "member" = "admin",
  opts: { withUpdatesProvider?: boolean } = {},
): Promise<Mounted> {
  sidebarUpdateCount = -1;
  const workspaces = [
    { id: WS_ID, name: "Helix", memberCount: 2, connectorCount: 0, userRole: role },
    { id: OTHER_WS_ID, name: "Orbit", memberCount: 2, connectorCount: 0, userRole: role },
    { id: THIRD_WS_ID, name: "Quarry", memberCount: 1, connectorCount: 0, userRole: role },
  ];
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = ReactDOMClient.createRoot(container);
  const router = (
    <MemoryRouter initialEntries={[path]}>
      <Where />
      <Routes>
        <Route path="/w/:slug/plugins" element={<p>Plugins list</p>} />
        <Route path="/w/:slug/plugins/:pluginRef" element={<PluginDetailPage />} />
        <Route
          path="/w/:slug/settings/connectors/:serverName"
          element={<ConnectorPageRedirect />}
        />
      </Routes>
    </MemoryRouter>
  );
  await act(async () => {
    root.render(
      <NoticeProvider>
        <WorkspaceProvider initialWorkspaces={workspaces} initialActiveId={WS_ID}>
          {opts.withUpdatesProvider ? (
            <PluginUpdatesProvider workspaceId={WS_ID} viewerRole={role}>
              <UpdatesProbe />
              {router}
            </PluginUpdatesProvider>
          ) : (
            router
          )}
        </WorkspaceProvider>
        <NoticeViewport />
      </NoticeProvider>,
    );
  });
  await settle();
  return {
    container,
    unmount() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

const pagePath = (id: string, slug = SLUG) => `/w/${slug}/plugins/${encodeURIComponent(id)}`;

function button(scope: ParentNode, text: string): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
}

/** Every button's label on the page, trimmed. */
function buttonLabels(scope: ParentNode): string[] {
  return [...scope.querySelectorAll("button")].map((b) => b.textContent?.trim() ?? "");
}

async function click(el: Element | null | undefined): Promise<void> {
  await act(async () => {
    el?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await Promise.resolve();
  });
  await settle();
}

function testId(scope: ParentNode, id: string): HTMLElement | null {
  return scope.querySelector(`[data-testid="${id}"]`);
}

/** Each workspace row's name, whether it is marked as this one, and its state. */
function workspaceRows(scope: ParentNode): { name: string; current: boolean; state: string }[] {
  return [...scope.querySelectorAll('[data-testid="plugin-workspace-row"]')].map((r) => ({
    name: r.querySelector("a")?.textContent ?? "",
    current: testId(r, "plugin-workspace-current") !== null,
    state: testId(r, "plugin-workspace-state")?.textContent ?? "",
  }));
}

function row(scope: ParentNode, name: string): HTMLElement {
  const found = [
    ...scope.querySelectorAll<HTMLElement>('[data-testid="plugin-workspace-row"]'),
  ].find((r) => r.querySelector("a")?.textContent === name);
  if (!found) throw new Error(`no row for ${name}`);
  return found;
}

const dialog = () => document.body.querySelector<HTMLElement>('[role="dialog"]');

/** Open a plugin's ⋯ menu and read what it offers. */
async function menuItems(container: HTMLElement, name = "GitHub"): Promise<string[]> {
  await click(container.querySelector(`[aria-label="${name} options"]`));
  return [...document.body.querySelectorAll('[role="menuitem"]')].map(
    (el) => el.textContent?.trim() ?? "",
  );
}

/** Open a plugin's ⋯ menu and click the item matching `label`. */
async function clickMenuItem(container: HTMLElement, name: string, label: string): Promise<void> {
  await click(container.querySelector(`[aria-label="${name} options"]`));
  const item = [...document.body.querySelectorAll('[role="menuitem"]')].find(
    (el) => el.textContent?.trim() === label,
  );
  await click(item);
}

describe("PluginDetailPage — a workspace plugin", () => {
  test("shows its apps, skills, and tool permissions across focused underline tabs", async () => {
    plugins = [GITHUB];
    mounted = await mount(pagePath(GITHUB.id));

    expect(getInstalledConnector).toHaveBeenCalledWith("github");
    expect(mounted.container.querySelector("h1")?.textContent).toBe("GitHub");
    expect(testId(mounted.container, "plugin-owner")?.textContent).toBe(
      "Uses the workspace's account",
    );
    // Opens on Apps when the plugin has no settings placement.
    const app = testId(mounted.container, "plugin-apps")?.querySelector("a");
    expect(app?.textContent).toContain("Issues");
    expect(app?.getAttribute("href")).toBe(`/w/${SLUG}/app/issues`);

    // Switching to Skills reads the plugin's own skills for this workspace.
    await click(mounted.container.querySelector('[data-tab="skills"]'));
    expect(listConnectorSkills).toHaveBeenCalledWith(WS_ID);
    expect(mounted.container.textContent).toContain("Usage");
    expect(mounted.container.querySelector('[data-skill-name="usage"]')).not.toBeNull();
    expect(mounted.container.querySelector('[data-skill-name="triage"]')).toBeNull();

    // Switching to Permissions renders the tool permissions table expanded.
    await click(mounted.container.querySelector('[data-tab="permissions"]'));
    expect(mounted.container.textContent).toContain("Tool permissions");
  });

  test("tabs wire tabpanel, aria-controls, aria-labelledby, and arrow-key focus movement", async () => {
    plugins = [GITHUB];
    mounted = await mount(pagePath(GITHUB.id));

    const appsTab = mounted.container.querySelector<HTMLButtonElement>('[data-tab="apps"]')!;
    const skillsTab = mounted.container.querySelector<HTMLButtonElement>('[data-tab="skills"]')!;
    const panelId = appsTab.getAttribute("aria-controls");
    expect(panelId).toBeTruthy();
    const panel = mounted.container.querySelector<HTMLElement>(`#${CSS.escape(panelId!)}`);
    expect(panel?.getAttribute("role")).toBe("tabpanel");
    expect(panel?.getAttribute("aria-labelledby")).toBe(appsTab.id);

    // ArrowRight moves keyboard focus from Apps to Skills.
    await act(async () => {
      appsTab.focus();
      appsTab.dispatchEvent(
        new window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(skillsTab);
  });

  test("a workspace admin may remove it", async () => {
    plugins = [GITHUB];
    mounted = await mount(pagePath(GITHUB.id), "admin");
    expect(await menuItems(mounted.container)).toContain("Remove…");
  });

  test("a member sees its permissions tab without Remove", async () => {
    plugins = [GITHUB];
    mounted = await mount(pagePath(GITHUB.id), "member");
    await click(mounted.container.querySelector('[data-tab="permissions"]'));
    expect(mounted.container.textContent).toContain("Tool permissions");
    expect(await menuItems(mounted.container)).not.toContain("Remove…");
  });

  test("an id the listing does not hold says so", async () => {
    plugins = [GITHUB];
    mounted = await mount(pagePath("workspace:linear"));
    expect(mounted.container.textContent).toContain(
      "This plugin is not installed in this workspace.",
    );
    expect(getInstalledConnector).not.toHaveBeenCalledWith("linear");
  });

  test("Permissions tab stays lazy before activation and keeps an in-flight permission write across tab switches", async () => {
    const stored: { policy: "allow" | "disallow" } = { policy: "disallow" };
    listConnectorToolsWithPermissions.mockImplementation(async (serverName) => ({
      scope: "workspace",
      serverName,
      tools: [SEARCH_TOOL],
      permissions: { search: stored.policy },
    }));
    let resolveWrite!: () => void;
    setConnectorPermissions.mockImplementation(
      (serverName, _scope, tools) =>
        new Promise((resolve) => {
          resolveWrite = () => {
            if (tools.search) stored.policy = tools.search;
            resolve({ ok: true, scope: "workspace", serverName });
          };
        }),
    );

    plugins = [GITHUB];
    mounted = await mount(pagePath(GITHUB.id), "admin");
    expect(listConnectorToolsWithPermissions).not.toHaveBeenCalled();

    await click(mounted.container.querySelector('[data-tab="permissions"]'));
    expect(listConnectorToolsWithPermissions).toHaveBeenCalledTimes(1);
    const allowBtn = () =>
      mounted!.container.querySelector<HTMLButtonElement>('button[aria-label="Allow"]')!;
    const disallowBtn = () =>
      mounted!.container.querySelector<HTMLButtonElement>('button[aria-label="Disallow"]')!;
    expect(disallowBtn().getAttribute("aria-pressed")).toBe("true");

    // Start the write, switch away and back before it resolves.
    await act(async () => {
      allowBtn().dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await click(mounted.container.querySelector('[data-tab="apps"]'));
    await click(mounted.container.querySelector('[data-tab="permissions"]'));
    expect(listConnectorToolsWithPermissions).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveWrite();
      await Promise.resolve();
    });
    await settle();

    expect(stored.policy).toBe("allow");
    expect(allowBtn().getAttribute("aria-pressed")).toBe("true");
    expect(disallowBtn().getAttribute("aria-pressed")).toBe("false");
  });

  test("Permissions tab preserves a rejected permission write error across tab switches", async () => {
    let rejectWrite!: (err: Error) => void;
    setConnectorPermissions.mockImplementation(
      () =>
        new Promise<Awaited<ReturnType<typeof ApiClient.setConnectorPermissions>>>(
          (_resolve, reject) => {
            rejectWrite = reject;
          },
        ),
    );

    plugins = [GITHUB];
    mounted = await mount(pagePath(GITHUB.id), "admin");
    await click(mounted.container.querySelector('[data-tab="permissions"]'));

    const disallowBtn = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Disallow"]',
    )!;
    await act(async () => {
      disallowBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await click(mounted.container.querySelector('[data-tab="apps"]'));

    await act(async () => {
      rejectWrite(new Error("permission write refused"));
      await Promise.resolve();
    });
    await settle();

    await click(mounted.container.querySelector('[data-tab="permissions"]'));
    expect(mounted.container.textContent).toContain("permission write refused");
  });

  test("workspace Permissions tab explains why tools are absent when not signed in or zero-tool", async () => {
    const barePlugin: Plugin = {
      ...GITHUB,
      servers: [{ serverName: "github", status: "not_connected", account: null }],
      skills: [],
      apps: [],
    };
    getInstalledConnector.mockImplementation(async () => ({
      installed: {
        ...installed(),
        status: "not_connected",
        state: "not_authenticated",
        toolCount: 0,
      },
    }));
    plugins = [barePlugin];
    mounted = await mount(pagePath(GITHUB.id), "admin");

    expect(mounted.container.textContent).toContain("Tools appear here once GitHub is connected.");
    expect(listConnectorToolsWithPermissions).not.toHaveBeenCalled();
    mounted.unmount();

    // A connector that needs reconnecting but still lists cached tools keeps its
    // tool permissions table accessible.
    getInstalledConnector.mockImplementation(async () => ({
      installed: {
        ...installed(),
        status: "needs_auth",
        state: "reauth_required",
        toolCount: 1,
      },
    }));
    plugins = [
      {
        ...GITHUB,
        servers: [{ serverName: "github", status: "needs_auth", account: null }],
        skills: [],
        apps: [],
      },
    ];
    mounted = await mount(pagePath(GITHUB.id), "admin");
    expect(mounted.container.textContent).toContain("Tool permissions");
    expect(mounted.container.textContent).toContain("search");
    expect(listConnectorToolsWithPermissions).toHaveBeenCalledTimes(1);
    mounted.unmount();

    // Ready connector exposing zero tools still renders an explicit empty state.
    getInstalledConnector.mockImplementation(async () => ({
      installed: { ...installed(), toolCount: 0 },
    }));
    listConnectorToolsWithPermissions.mockImplementation(async (serverName) => ({
      scope: "workspace",
      serverName,
      tools: [],
      permissions: {},
    }));
    plugins = [{ ...GITHUB, skills: [], apps: [] }];
    mounted = await mount(pagePath(GITHUB.id), "admin");
    expect(mounted.container.textContent).toContain("No tools to show right now.");
  });
});

describe("PluginDetailPage — skills bound to no server", () => {
  const NOTES: Plugin = {
    id: "workspace:plugin:notes@acme",
    displayName: "Notes",
    description: "Short notes",
    address: "notes@acme",
    owner: { kind: "workspace" },
    granted: true,
    servers: [],
    skills: [
      {
        name: "notes",
        description: "How to take notes",
        kind: "unbound",
        id: "/work/plugin-skills/notes@acme/notes.md",
        loadsAs: "plugin:notes@acme:notes",
        loading: { mechanism: "on_request" },
      },
    ],
    apps: [],
  };
  const ownSkills = (scope: ParentNode) =>
    [...scope.querySelectorAll('[data-testid="plugin-own-skill"]')].map((el) => el.textContent);

  test("a plugin with no server shows its skills, with no connection to read", async () => {
    plugins = [NOTES];
    mounted = await mount(pagePath(NOTES.id));

    expect(mounted.container.querySelector("h1")?.textContent).toBe("Notes");
    expect(testId(mounted.container, "plugin-owner")?.textContent).toBe(
      "Skills for everyone in Helix",
    );
    expect(ownSkills(mounted.container)).toEqual([
      "NotesHow to take notesWhen the agent asks for itRead",
    ]);
    expect(mounted.container.textContent).toContain("notes@acme");
    expect(getInstalledConnector).not.toHaveBeenCalled();
    expect(testId(mounted.container, "plugin-tabs")).toBeNull();
  });

  test("a skill says when it loads and opens to its body, read by the id its listing gives", async () => {
    const pooled = (name: string) => ({
      id: `/work/plugin-skills/suite@acme/${name}.md`,
      loadsAs: `plugin:suite@acme:${name}`,
    });
    plugins = [
      {
        ...NOTES,
        id: "workspace:plugin:suite@acme",
        address: "suite@acme",
        skills: [
          {
            name: "notes",
            description: "How to take notes",
            kind: "unbound",
            ...pooled("notes"),
            loading: { mechanism: "on_request" },
          },
          {
            name: "pr-style",
            kind: "unbound",
            ...pooled("pr-style"),
            loading: { mechanism: "tool_affinity" },
            toolAffinity: ["github__*"],
          },
          {
            name: "tone",
            kind: "unbound",
            ...pooled("tone"),
            loading: { mechanism: "trigger" },
            triggers: ["write"],
          },
          // Its file is not in its owner's pool: nothing to say or to read.
          { name: "stray", kind: "unbound" },
        ],
      },
      GITHUB,
    ];
    mounted = await mount(pagePath("workspace:plugin:suite@acme"));
    const row = (name: string) =>
      mounted!.container.querySelector<HTMLElement>(
        `[data-testid="plugin-own-skill"][data-skill-name="${name}"]`,
      )!;
    const loads = (name: string) => testId(row(name), "connector-skill-loads")?.textContent;
    // On its plugin's page the default is said too, and a tool pattern is
    // named by the plugin it reaches, as an authored skill's is.
    expect(loads("notes")).toBe("When the agent asks for it");
    expect(loads("pr-style")).toBe("When GitHub is used");
    expect(loads("tone")).toBe('On trigger "write"');
    expect(row("stray").querySelector("button")).toBeNull();
    expect(readSkillBody).not.toHaveBeenCalled();

    await click(row("pr-style").querySelector("button"));
    await settle();
    expect(readSkillBody).toHaveBeenCalledWith(WS_ID, "/work/plugin-skills/suite@acme/pr-style.md");
    expect(row("pr-style").textContent).toContain(
      "Body of /work/plugin-skills/suite@acme/pr-style.md",
    );
    // Beneath the body: the name it is listed under, and its tool patterns.
    expect(row("pr-style").textContent).toContain("listed as plugin:suite@acme:pr-style");
    expect(row("pr-style").textContent).toContain("tools github__*");
    // Read-only: a row offers only to read or close.
    expect(buttonLabels(mounted.container).some((l) => /edit|delete/i.test(l))).toBe(false);

    // One row is open at a time; a body already read is not read again.
    await click(row("notes").querySelector("button"));
    await settle();
    expect(row("pr-style").querySelector("button")?.getAttribute("aria-expanded")).toBe("false");
    await click(row("pr-style").querySelector("button"));
    await settle();
    expect(readSkillBody).toHaveBeenCalledTimes(2);
  });

  test("an update replaces a body already read, on every kind of plugin page", async () => {
    const skill = {
      name: "notes",
      kind: "unbound",
      id: "/work/plugin-skills/notes@acme/notes.md",
      loadsAs: "plugin:notes@acme:notes",
      loading: { mechanism: "on_request" },
    } as const;
    const pages: Plugin[] = [
      { ...NOTES, skills: [skill] },
      { ...GITHUB, address: "notes@acme", skills: [...GITHUB.skills, skill] },
      { ...granola(true), address: "notes@acme", skills: [skill] },
    ];
    personal = [granolaConnector([WS_ID])];
    for (const page of pages) {
      let version = "first";
      readSkillBody.mockImplementation(async () => ({ body: `The ${version} body` }));
      plugins = [{ ...page, updateAvailable: true }];
      mounted = await mount(pagePath(page.id), "admin");
      const row = () => testId(mounted!.container, "plugin-own-skill")!;
      const toggle = async () => {
        await click(row().querySelector("button"));
        await settle();
      };
      const update = async (next: string, updateAvailable: boolean) => {
        version = next;
        plugins = [{ ...page, updateAvailable }];
        await click(testId(mounted!.container, "plugin-update"));
        await settle();
      };
      await toggle();
      expect(row().textContent).toContain("The first body");

      // A row closed before the update is read again when it next opens. The
      // update keeps the skill's name and file, and replaces what the file holds.
      await toggle();
      await update("second", true);
      await toggle();
      expect([page.id, row().textContent?.includes("The second body")]).toEqual([page.id, true]);

      // A row open through the update shows the new body without being reopened.
      await update("third", false);
      expect([page.id, row().textContent?.includes("The third body")]).toEqual([page.id, true]);
      expect(row().textContent).not.toContain("The second body");
      mounted.unmount();
      mounted = null;
    }
  });

  test("a skill named like an object's own property opens like any other", async () => {
    plugins = [
      {
        ...NOTES,
        skills: [
          {
            name: "constructor",
            kind: "unbound",
            id: "/work/plugin-skills/notes@acme/constructor.md",
            loadsAs: "plugin:notes@acme:constructor",
            loading: { mechanism: "on_request" },
          },
        ],
      },
    ];
    mounted = await mount(pagePath(NOTES.id));
    const row = testId(mounted.container, "plugin-own-skill")!;
    await click(row.querySelector("button"));
    await settle();
    expect(row.textContent).toContain("Body of /work/plugin-skills/notes@acme/constructor.md");
  });

  test("a body longer than the platform delivers says so in place of a token cost", async () => {
    plugins = [
      {
        ...NOTES,
        skills: [
          {
            name: "notes",
            kind: "unbound",
            id: "/work/plugin-skills/notes@acme/notes.md",
            loadsAs: "plugin:notes@acme:notes",
            loading: { mechanism: "always" },
          },
        ],
      },
    ];
    readSkillBody.mockImplementation(async () => ({ body: "A long body", overLimitBy: 1036 }));
    mounted = await mount(pagePath(NOTES.id));
    const row = testId(mounted.container, "plugin-own-skill")!;
    await click(row.querySelector("button"));
    await settle();
    expect(testId(row, "skill-over-limit")?.textContent).toBe(
      "1,036 characters past the limit: its last sections are cut when it loads",
    );
    expect(row.textContent).not.toContain("tokens");
  });

  test("a body that cannot be read says why on its row", async () => {
    plugins = [
      {
        ...NOTES,
        skills: [
          {
            name: "notes",
            kind: "unbound",
            id: "/work/plugin-skills/notes@acme/notes.md",
            loadsAs: "plugin:notes@acme:notes",
            loading: { mechanism: "always" },
          },
        ],
      },
    ];
    readSkillBody.mockImplementationOnce(async () => {
      throw new Error("Skill not found.");
    });
    mounted = await mount(pagePath(NOTES.id));
    const row = testId(mounted.container, "plugin-own-skill")!;
    expect(testId(row, "connector-skill-loads")?.textContent).toBe("Always on");
    await click(row.querySelector("button"));
    await settle();
    expect(row.textContent).toContain("Skill not found.");
  });

  test("a workspace admin removes it by its address and returns to Plugins", async () => {
    plugins = [NOTES];
    mounted = await mount(pagePath(NOTES.id), "admin");
    await click(testId(mounted.container, "plugin-remove"));
    expect(dialog()?.textContent).toContain("Removes its skills for everyone in Helix.");
    expect(uninstallPlugin).not.toHaveBeenCalled();
    await click(button(dialog()!, "Remove"));
    expect(uninstallPlugin).toHaveBeenCalledWith("notes@acme", "workspace", WS_ID, []);
    expect(location).toBe(`/w/${SLUG}/plugins`);
  });

  test("a member, and anyone on a required one, is offered no Remove", async () => {
    // With no action beside it, the name stays beside the icon on a narrow column.
    const titleRow = (c: HTMLElement) =>
      c.getElementsByTagName("h1")[0]?.parentElement?.parentElement?.className;
    plugins = [NOTES];
    mounted = await mount(pagePath(NOTES.id), "member");
    expect(testId(mounted.container, "plugin-remove")).toBeNull();
    expect(titleRow(mounted.container)).not.toContain("flex-wrap");
    mounted.unmount();

    plugins = [{ ...NOTES, required: true }];
    mounted = await mount(pagePath(NOTES.id), "admin");
    expect(testId(mounted.container, "plugin-remove")).toBeNull();
    expect(titleRow(mounted.container)).not.toContain("flex-wrap");
  });

  test("a person removes their own from their identity", async () => {
    const mine: Plugin = { ...NOTES, id: "person:plugin:notes@acme", owner: { kind: "person" } };
    plugins = [mine];
    mounted = await mount(pagePath(mine.id), "member");
    expect(testId(mounted.container, "plugin-owner")?.textContent).toBe(
      "Skills for you, where you turn them on",
    );
    expect(
      mounted.container.getElementsByTagName("h1")[0]?.parentElement?.parentElement?.className,
    ).toContain("@max-[40rem]/main:flex-wrap");
    await click(testId(mounted.container, "plugin-remove"));
    await click(button(dialog()!, "Remove"));
    expect(uninstallPlugin).toHaveBeenCalledWith("notes@acme", "person", WS_ID, []);
    expect(listPersonalConnectors).not.toHaveBeenCalled();
  });

  test("a plugin with servers lists them beneath its connections, apart from a server's own", async () => {
    plugins = [
      {
        ...GITHUB,
        address: "github@acme",
        skills: [
          ...GITHUB.skills,
          {
            name: "writing",
            description: "Write well",
            kind: "unbound",
            id: "/work/plugin-skills/github@acme/writing.md",
            loadsAs: "plugin:github@acme:writing",
            loading: { mechanism: "always" },
          },
        ],
      },
      {
        ...granola(true),
        skills: [{ name: "meeting-recaps", kind: "unbound" }],
      },
    ];
    personal = [granolaConnector([WS_ID])];
    mounted = await mount(pagePath(GITHUB.id));
    expect(ownSkills(mounted.container)).toEqual(["WritingWrite wellAlways onRead"]);
    // The server's Skills tab counts its own skill only.
    expect(mounted.container.querySelector('[data-tab="skills"]')?.textContent).toBe("Skills1");
    // The plugin's address line closes the page, beneath its skills.
    const footer = mounted.container.querySelector("footer");
    expect(footer?.textContent).toBe("github@acme");
    expect(
      testId(mounted.container, "plugin-own-skills")!.compareDocumentPosition(footer!) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    mounted.unmount();

    mounted = await mount(pagePath("person:granola"));
    expect(ownSkills(mounted.container)).toEqual(["Meeting recaps"]);
  });

  test("a person turns their own on here and off again, and its skills say where they load", async () => {
    const skill = { ...NOTES.skills[0]!, loading: undefined };
    const mine: Plugin = { ...NOTES, id: "person:plugin:notes@acme", owner: { kind: "person" } };
    plugins = [{ ...mine, granted: false, skills: [skill] }];
    mounted = await mount(pagePath(mine.id), "member");
    const here = () => testId(mounted!.container, "plugin-here")!;
    expect(here().textContent).toContain("until you turn it on");
    expect(ownSkills(mounted.container)[0]).toContain("Off here");

    plugins = [mine];
    await click(button(here(), "Use here"));
    await settle();
    expect(setPluginOn).toHaveBeenLastCalledWith("notes@acme", WS_ID, true);
    expect(here().textContent).toContain("On here.");
    expect(ownSkills(mounted.container)[0]).not.toContain("Off here");

    // A failed change leaves it as it was.
    setPluginOn.mockImplementationOnce(async () => {
      throw new Error("no");
    });
    await click(button(here(), "Stop using here"));
    await settle();
    expect(setPluginOn).toHaveBeenLastCalledWith("notes@acme", WS_ID, false);
    expect(here().textContent).toContain("On here.");
  });

  test("a workspace's skills-only plugin has nothing to turn on", async () => {
    plugins = [NOTES];
    mounted = await mount(pagePath(NOTES.id), "admin");
    expect(testId(mounted.container, "plugin-here")).toBeNull();
  });
});

describe("PluginDetailPage — a person's plugin", () => {
  test("shows the account it signs in as, and that it uses yours", async () => {
    plugins = [granola(true)];
    personal = [granolaConnector([WS_ID])];
    mounted = await mount(pagePath("person:granola"));
    expect(testId(mounted.container, "plugin-status")?.textContent).toBe(
      "Connected as pat@acme.test",
    );
    expect(testId(mounted.container, "plugin-owner")?.textContent).toBe("Uses your account");
  });

  test("Use here grants it here only after the confirm", async () => {
    plugins = [granola(false)];
    personal = [granolaConnector([])];
    mounted = await mount(pagePath("person:granola"));

    await click(button(testId(mounted.container, "plugin-here")!, "Use here"));
    expect(grantConnector).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Use Granola (pat@acme.test) in Helix?");
    expect(document.body.textContent).toContain("Only you can use it here; other members can't.");

    plugins = [granola(true)];
    personal = [granolaConnector([WS_ID])];
    await click(button(document.body.querySelector('[role="dialog"]')!, "Use here"));
    expect(grantConnector).toHaveBeenCalledWith("granola", WS_ID);
    expect(button(testId(mounted.container, "plugin-here")!, "Stop using here")).toBeDefined();
  });

  test("Stop using here revokes it in this workspace after the same confirm as the row menu's", async () => {
    plugins = [granola(true)];
    personal = [granolaConnector([WS_ID])];
    mounted = await mount(pagePath("person:granola"));
    await click(button(testId(mounted.container, "plugin-here")!, "Stop using here"));
    expect(revokeConnector).not.toHaveBeenCalled();
    const confirm = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(confirm.textContent).toContain("Stop using Granola here?");
    expect(confirm.textContent).toContain(
      "Your agent can't use it in Helix until you turn it back on. It stays connected to your account.",
    );
    await click(button(confirm, "Stop using here"));
    expect(revokeConnector).toHaveBeenCalledWith("granola", WS_ID);
  });

  test("cancelling the Stop using confirm changes nothing", async () => {
    plugins = [granola(true)];
    personal = [granolaConnector([WS_ID])];
    mounted = await mount(pagePath("person:granola"));
    await click(button(testId(mounted.container, "plugin-here")!, "Stop using here"));
    await click(button(document.body.querySelector('[role="dialog"]')!, "Cancel"));
    expect(revokeConnector).not.toHaveBeenCalled();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });

  test("Workspaces lists every workspace the person belongs to, each with its state", async () => {
    plugins = [granola(true)];
    personal = [granolaConnector([WS_ID, THIRD_WS_ID])];
    mounted = await mount(pagePath("person:granola"));
    expect(workspaceRows(mounted.container)).toEqual([
      { name: "Helix", current: true, state: "On" },
      { name: "Orbit", current: false, state: "Off" },
      { name: "Quarry", current: false, state: "On" },
    ]);
    const orbit = row(mounted.container, "Orbit");
    expect(button(orbit, "Use in Orbit")?.getAttribute("aria-label")).toBe("Use Granola in Orbit");
    expect(orbit.querySelector('[aria-label="Stop using Granola in Orbit"]')).toBeNull();
    expect(
      row(mounted.container, "Quarry").querySelector('[aria-label="Stop using Granola in Quarry"]'),
    ).not.toBeNull();
  });

  test("a workspace where only some of its connections are granted reads Partly on, and can be turned on or off", async () => {
    const both = granola(true);
    plugins = [
      { ...both, servers: [...both.servers, { ...both.servers[0]!, serverName: "calendar" }] },
    ];
    personal = [
      granolaConnector([WS_ID, OTHER_WS_ID, THIRD_WS_ID]),
      { ...granolaConnector([WS_ID, THIRD_WS_ID]), serverName: "calendar" },
    ];
    mounted = await mount(pagePath("person:granola"));
    expect(workspaceRows(mounted.container)).toEqual([
      { name: "Helix", current: true, state: "On" },
      { name: "Orbit", current: false, state: "Partly on" },
      { name: "Quarry", current: false, state: "On" },
    ]);
    const orbit = row(mounted.container, "Orbit");
    expect(button(orbit, "Use in Orbit")).toBeDefined();
    await click(button(orbit, "Stop using"));
    await click(button(dialog()!, "Stop using"));
    expect(revokeConnector.mock.calls).toEqual([
      ["granola", OTHER_WS_ID],
      ["calendar", OTHER_WS_ID],
    ]);
  });

  test("partly on in this workspace, it says so and offers both", async () => {
    const both = granola(false);
    plugins = [
      { ...both, servers: [...both.servers, { ...both.servers[0]!, serverName: "calendar" }] },
    ];
    personal = [granolaConnector([WS_ID]), { ...granolaConnector([]), serverName: "calendar" }];
    mounted = await mount(pagePath("person:granola"));
    const here = testId(mounted.container, "plugin-here")!;
    expect(here.textContent).toContain("only some of Granola's connections in Helix");
    expect(button(here, "Use here")).toBeDefined();
    expect(button(here, "Stop using here")).toBeDefined();
  });

  test("the workspace the page is in comes first", async () => {
    plugins = [granola(false)];
    personal = [granolaConnector([])];
    mounted = await mount(pagePath("person:granola", toSlug(THIRD_WS_ID)));
    expect(workspaceRows(mounted.container).map((r) => [r.name, r.current])).toEqual([
      ["Quarry", true],
      ["Helix", false],
      ["Orbit", false],
    ]);
  });

  test("Use in grants that workspace only after the confirm, and says so", async () => {
    plugins = [granola(true)];
    personal = [granolaConnector([WS_ID])];
    mounted = await mount(pagePath("person:granola"));

    await click(button(row(mounted.container, "Orbit"), "Use in Orbit"));
    expect(grantConnector).not.toHaveBeenCalled();
    const confirm = dialog()!;
    expect(confirm.textContent).toContain("Use Granola (pat@acme.test) in Orbit?");
    expect(confirm.textContent).toContain(
      "Only you can use it in Orbit; other members can't. What your agent does with it is saved in Orbit",
    );

    personal = [granolaConnector([WS_ID, OTHER_WS_ID])];
    await click(button(confirm, "Use in Orbit"));
    expect(grantConnector).toHaveBeenCalledTimes(1);
    expect(grantConnector).toHaveBeenCalledWith("granola", OTHER_WS_ID);
    expect(initiateIdentityConnect).not.toHaveBeenCalled();
    expect(row(mounted.container, "Orbit").dataset.on).toBe("true");
    expect(document.body.textContent).toContain("Granola is on in Orbit");
  });

  test("Stop using revokes that workspace only after the confirm", async () => {
    plugins = [granola(true)];
    personal = [granolaConnector([WS_ID, OTHER_WS_ID])];
    mounted = await mount(pagePath("person:granola"));

    await click(
      row(mounted.container, "Orbit").querySelector('[aria-label="Stop using Granola in Orbit"]'),
    );
    expect(revokeConnector).not.toHaveBeenCalled();
    const confirm = dialog()!;
    expect(confirm.textContent).toContain("Stop using Granola in Orbit?");

    personal = [granolaConnector([WS_ID])];
    await click(button(confirm, "Stop using"));
    expect(revokeConnector).toHaveBeenCalledTimes(1);
    expect(revokeConnector).toHaveBeenCalledWith("granola", OTHER_WS_ID);
    expect(row(mounted.container, "Orbit").dataset.on).toBe("false");
    expect(document.body.textContent).toContain("Granola is off in Orbit");
  });

  test("a change that fails puts the row back and says why", async () => {
    plugins = [granola(true)];
    personal = [granolaConnector([WS_ID])];
    grantConnector.mockImplementationOnce(async () => {
      throw new Error("Grant refused");
    });
    mounted = await mount(pagePath("person:granola"));

    await click(button(row(mounted.container, "Orbit"), "Use in Orbit"));
    await click(button(dialog()!, "Use in Orbit"));
    expect(grantConnector).toHaveBeenCalledWith("granola", OTHER_WS_ID);
    expect(row(mounted.container, "Orbit").dataset.on).toBe("false");
    expect(button(row(mounted.container, "Orbit"), "Use in Orbit")?.disabled).toBe(false);
    expect(document.body.textContent).toContain("Couldn't turn Granola on in Orbit");
    expect(document.body.textContent).toContain("Grant refused");
  });

  test("a plugin that is not signed in still turns on elsewhere, and the row says so", async () => {
    plugins = [
      {
        ...granola(false),
        servers: [{ serverName: "granola", status: "not_connected", account: null }],
      },
    ];
    personal = [{ ...granolaConnector([]), state: "not_authenticated", identity: undefined }];
    mounted = await mount(pagePath("person:granola"));

    await click(button(row(mounted.container, "Orbit"), "Use in Orbit"));
    expect(dialog()?.textContent).toContain("It won't work there until you sign in to Granola.");
    personal = [
      { ...granolaConnector([OTHER_WS_ID]), state: "not_authenticated", identity: undefined },
    ];
    await click(button(dialog()!, "Use in Orbit"));
    expect(grantConnector).toHaveBeenCalledWith("granola", OTHER_WS_ID);
    // Only the grant: signing in stays a step the person takes.
    expect(initiateIdentityConnect).not.toHaveBeenCalled();
    expect(testId(row(mounted.container, "Orbit"), "plugin-workspace-state")?.textContent).toBe(
      "On · Not signed in",
    );
  });

  test("a sign-in that is not ready offers Connect", async () => {
    plugins = [
      {
        ...granola(false),
        servers: [{ serverName: "granola", status: "not_connected", account: null }],
      },
    ];
    personal = [{ ...granolaConnector([]), state: "not_authenticated", identity: undefined }];
    mounted = await mount(pagePath("person:granola"));
    expect(testId(mounted.container, "plugin-status")?.textContent).toBe("Not signed in");
    expect(button(mounted.container, "Connect")).toBeDefined();
  });

  test("Connect waits for the connector record, then takes its route", async () => {
    plugins = [
      {
        ...granola(false),
        servers: [{ serverName: "granola", status: "not_connected", account: null }],
      },
    ];
    let resolve: (v: { connectors: PersonalConnector[] }) => void = () => {};
    listPersonalConnectors.mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    mounted = await mount(pagePath("person:granola"));

    const connect = button(mounted.container, "Connect");
    expect(connect?.disabled).toBe(true);
    await click(connect);
    expect(initiateIdentityConnect).not.toHaveBeenCalled();
    expect(initiateComposioIdentityConnect).not.toHaveBeenCalled();

    await act(async () => {
      resolve({
        connectors: [
          {
            ...granolaConnector([]),
            state: "not_authenticated",
            identity: undefined,
            auth: "composio",
            connectorId: "ai.granola/granola",
          },
        ],
      });
    });
    await settle();
    await click(button(mounted.container, "Connect"));
    // Named with the workspace it is pressed in, so the sign-in returns to its Plugins page.
    expect(initiateComposioIdentityConnect).toHaveBeenCalledWith("ai.granola/granola", WS_ID);
    expect(initiateIdentityConnect).not.toHaveBeenCalled();
  });

  test("Connect on a DCR connector keys on the server name", async () => {
    plugins = [
      {
        ...granola(false),
        servers: [{ serverName: "granola", status: "not_connected", account: null }],
      },
    ];
    personal = [{ ...granolaConnector([]), state: "not_authenticated", identity: undefined }];
    mounted = await mount(pagePath("person:granola"));
    await click(button(mounted.container, "Connect"));
    expect(initiateIdentityConnect).toHaveBeenCalledWith("granola", WS_ID);
    expect(initiateComposioIdentityConnect).not.toHaveBeenCalled();
  });

  test("on here and connected reads In use here, with Stop using here beside it", async () => {
    plugins = [granola(true)];
    personal = [granolaConnector([WS_ID])];
    mounted = await mount(pagePath("person:granola"));
    const here = testId(mounted.container, "plugin-here")!;
    expect(testId(here, "plugin-in-use")?.textContent).toBe("In use here");
    expect(button(here, "Stop using here")).toBeDefined();
    expect(button(here, "Use here")).toBeUndefined();
  });

  test("on here but not signed in says to connect, and offers no In use here", async () => {
    plugins = [
      {
        ...granola(true),
        servers: [{ serverName: "granola", status: "not_connected", account: null }],
      },
    ];
    personal = [{ ...granolaConnector([WS_ID]), state: "not_authenticated", identity: undefined }];
    mounted = await mount(pagePath("person:granola"));
    const here = testId(mounted.container, "plugin-here")!;
    expect(here.textContent).toContain("Connect to sign in to Granola");
    expect(testId(here, "plugin-in-use")).toBeNull();
    expect(button(mounted.container, "Connect")).toBeDefined();
    expect(button(here, "Stop using here")).toBeDefined();
  });

  test("Use here on a plugin with no sign-in turns it on, then signs in back to Plugins", async () => {
    plugins = [
      {
        ...granola(false),
        servers: [{ serverName: "granola", status: "not_connected", account: null }],
      },
    ];
    personal = [{ ...granolaConnector([]), state: "not_authenticated", identity: undefined }];
    mounted = await mount(pagePath("person:granola"));

    await click(button(testId(mounted.container, "plugin-here")!, "Use here"));
    expect(document.body.textContent).toContain("You'll sign in to Granola next.");
    await click(button(document.body.querySelector('[role="dialog"]')!, "Use here"));

    expect(grantConnector).toHaveBeenCalledWith("granola", WS_ID);
    expect(initiateIdentityConnect).toHaveBeenCalledWith("granola", WS_ID);
    expect(grantConnector.mock.invocationCallOrder[0]).toBeLessThan(
      initiateIdentityConnect.mock.invocationCallOrder[0]!,
    );
  });

  test("Sign out asks first, says the plugin stays, and Cancel leaves it signed in", async () => {
    plugins = [granola(true)];
    personal = [granolaConnector([WS_ID])];
    mounted = await mount(pagePath("person:granola"));
    await clickMenuItem(mounted.container, "Granola", "Sign out");
    const dialog = document.body.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Sign out of Granola?");
    expect(dialog.textContent).toContain(
      "Granola stays in your account and on in every workspace it is on in. The agent can't use it until you sign in again.",
    );
    expect(dialog.textContent).toContain("Sign out on Granola's own website too");

    await click(button(dialog, "Cancel"));
    expect(signOutPersonalConnector).not.toHaveBeenCalled();
    expect(removePersonalConnector).not.toHaveBeenCalled();
  });

  test("Sign out keeps it on the page, reading Not signed in with Connect", async () => {
    plugins = [granola(true)];
    personal = [granolaConnector([WS_ID])];
    signOutPersonalConnector.mockImplementation(async (serverName) => {
      plugins = [
        {
          ...granola(true),
          servers: [{ serverName: "granola", status: "not_connected", account: null }],
        },
      ];
      personal = [
        { ...granolaConnector([WS_ID]), state: "not_authenticated", identity: undefined },
      ];
      return { ok: true, scope: "identity", serverName };
    });
    mounted = await mount(pagePath("person:granola"));
    await clickMenuItem(mounted.container, "Granola", "Sign out");
    await click(button(document.body.querySelector('[role="dialog"]')!, "Sign out"));
    await settle();

    expect(signOutPersonalConnector).toHaveBeenCalledWith("granola");
    expect(removePersonalConnector).not.toHaveBeenCalled();
    expect(location).toBe(pagePath("person:granola"));
    expect(testId(mounted.container, "plugin-status")?.textContent).toBe("Not signed in");
    expect(buttonLabels(mounted.container)).toContain("Connect");
    // Nothing left to sign out of; Remove still is.
    const items = await menuItems(mounted.container, "Granola");
    expect(items).not.toContain("Sign out");
    expect(items).toContain("Remove…");
  });

  test("Remove asks first, naming the workspaces it turns off in, and Cancel leaves it", async () => {
    plugins = [granola(true)];
    personal = [granolaConnector([WS_ID])];
    mounted = await mount(pagePath("person:granola"));
    await clickMenuItem(mounted.container, "Granola", "Remove…");
    const dialog = document.body.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Remove Granola?");
    expect(dialog.textContent).toContain("It turns off in the 1 workspace it is on in.");

    await click(button(dialog, "Cancel"));
    expect(removePersonalConnector).not.toHaveBeenCalled();
    expect(location).toBe(pagePath("person:granola"));
  });

  test("Remove removes it and returns to Plugins", async () => {
    plugins = [granola(true)];
    personal = [granolaConnector([WS_ID])];
    mounted = await mount(pagePath("person:granola"));
    await clickMenuItem(mounted.container, "Granola", "Remove…");
    await click(button(document.body.querySelector('[role="dialog"]')!, "Remove"));
    expect(removePersonalConnector).toHaveBeenCalledWith("granola");
    expect(signOutPersonalConnector).not.toHaveBeenCalled();
    expect(location).toBe(`/w/${SLUG}/plugins`);
  });

  describe("a plugin that shares its connection with another", () => {
    const shared = (serverName: string) =>
      new Error(`"${serverName}" is used by github-direct@acme and github@acme`);

    test("a person's is removed by its address, and the dialog says the connection stays", async () => {
      const old: Plugin = {
        ...granola(true),
        id: "person:plugin:granola-direct@acme",
        address: "granola-direct@acme",
      };
      plugins = [old, { ...old, id: "person:plugin:granola@acme", address: "granola@acme" }];
      personal = [granolaConnector([WS_ID])];
      removePersonalConnector.mockImplementation(async (serverName) => {
        throw shared(serverName);
      });
      mounted = await mount(pagePath(old.id));
      await clickMenuItem(mounted.container, "Granola", "Remove…");
      expect(dialog()?.textContent).toContain(
        "Removes granola-direct@acme from your account. Its connection stays, because granola@acme uses it too.",
      );
      expect(dialog()?.textContent).not.toContain("Signs out");
      await click(button(dialog()!, "Remove"));
      expect(uninstallPlugin).toHaveBeenCalledWith("granola-direct@acme", "person", WS_ID, []);
      expect(location).toBe(`/w/${SLUG}/plugins`);
    });

    test("a workspace's is removed by its address, and its update leaves the sidebar count", async () => {
      const old: Plugin = {
        ...GITHUB,
        id: "workspace:plugin:github-direct@acme",
        address: "github-direct@acme",
        updateAvailable: true,
      };
      const next: Plugin = {
        ...GITHUB,
        id: "workspace:plugin:github@acme",
        address: "github@acme",
      };
      plugins = [old, next];
      uninstallConnector.mockImplementation(async (serverName) => {
        throw shared(serverName);
      });
      uninstallPlugin.mockImplementation(async () => {
        plugins = [next];
        return { ok: true };
      });
      mounted = await mount(pagePath(old.id), "admin", { withUpdatesProvider: true });
      expect(sidebarUpdateCount).toBe(1);
      await clickMenuItem(mounted.container, "GitHub", "Remove…");
      expect(dialog()?.textContent).toContain(
        "Removes github-direct@acme for everyone in this workspace. Its connection stays, because github@acme uses it too.",
      );
      await click(button(dialog()!, "Remove"));
      expect(uninstallPlugin).toHaveBeenCalledWith("github-direct@acme", "workspace", WS_ID, []);
      expect(location).toBe(`/w/${SLUG}/plugins`);
      expect(sidebarUpdateCount).toBe(0);
    });

    test("a plugin that shares one of two connections names the one that stays", async () => {
      const old: Plugin = {
        ...granola(true),
        address: "suite@acme",
        servers: [
          { serverName: "granola", status: "ready", account: null },
          { serverName: "calendar", status: "ready", account: null },
        ],
      };
      plugins = [
        old,
        { ...granola(true), id: "person:plugin:granola@acme", address: "granola@acme" },
      ];
      personal = [granolaConnector([])];
      mounted = await mount(pagePath(old.id));
      await clickMenuItem(mounted.container, "Granola", "Remove…");
      expect(dialog()?.textContent).toContain(
        "Signs out and removes it from your account. granola stays, because granola@acme uses it too.",
      );
      await click(button(dialog()!, "Remove"));
      expect(uninstallPlugin.mock.calls).toEqual([["suite@acme", "person", WS_ID, ["calendar"]]]);
      expect(removePersonalConnector).not.toHaveBeenCalled();
    });

    test("a person's Remove counts only the workspaces of the connections that go", async () => {
      const suite: Plugin = {
        ...granola(true),
        address: "suite@acme",
        servers: [
          { serverName: "granola", status: "ready", account: null },
          { serverName: "calendar", status: "ready", account: null },
        ],
      };
      plugins = [
        suite,
        { ...granola(true), id: "person:plugin:granola@acme", address: "granola@acme" },
      ];
      const removeText = async (calendarGrants: string[]) => {
        personal = [
          granolaConnector([WS_ID, OTHER_WS_ID]),
          { ...granolaConnector(calendarGrants), serverName: "calendar" },
        ];
        const page = await mount(pagePath(suite.id));
        mounted = page;
        await clickMenuItem(page.container, "Granola", "Remove…");
        const text = dialog()?.textContent ?? "";
        page.unmount();
        mounted = null;
        return text;
      };
      // On only through the connection that stays, so nothing turns off.
      const none = await removeText([]);
      expect(none).toContain("granola stays");
      expect(none).not.toContain("It turns off");
      expect(await removeText([WS_ID])).toContain("It turns off in the 1 workspace it is on in.");
    });

    test("a workspace plugin's Remove, opened from the connection that stays, names what goes and its credentials", async () => {
      const suite: Plugin = {
        ...GITHUB,
        id: "workspace:plugin:suite@acme",
        address: "suite@acme",
        displayName: "Acme Suite",
        servers: [...GITHUB.servers, { serverName: "db-query", status: "ready", account: null }],
      };
      plugins = [suite, { ...GITHUB, id: "workspace:plugin:github@acme", address: "github@acme" }];
      getInstalledConnector.mockImplementation(async (serverName) => ({
        installed:
          serverName === "github"
            ? installed()
            : {
                ...installed(),
                serverName,
                displayName: "DB Query",
                catalog: {
                  id: "com.acme/db-query",
                  name: "DB Query",
                  description: "Read-only queries",
                  url: "https://mcp.acme.test/mcp",
                  auth: "provider",
                  secretHeaders: { "X-Db-Url": { ref: "credential", key: "acme.db_url" } },
                },
              },
      }));
      storedKeys = [{ key: "acme.db_url", updatedAt: "2026-12-01T00:00:00.000Z" }];
      mounted = await mount(pagePath(suite.id));
      await clickMenuItem(mounted.container, "GitHub", "Remove…");
      const text = dialog()?.textContent ?? "";
      expect(text).toContain("Remove Acme Suite?");
      expect(text).toContain(
        "Removes suite@acme for everyone in this workspace, along with its tool permissions and its connection db-query. github stays, because github@acme uses it too.",
      );
      expect(text).toContain("acme.db_url");
      await click(button(dialog()!, "Remove"));
      expect(uninstallPlugin.mock.calls).toEqual([
        ["suite@acme", "workspace", WS_ID, ["db-query"]],
      ]);
    });

    for (const owner of ["person", "workspace"] as const) {
      test(`a ${owner}'s stops when the connection it said stays would now go, and says so first`, async () => {
        const base = owner === "person" ? granola(true) : GITHUB;
        const old: Plugin = { ...base, id: `${owner}:plugin:old@acme`, address: "old@acme" };
        plugins = [old, { ...base, id: `${owner}:plugin:new@acme`, address: "new@acme" }];
        personal = [granolaConnector([])];
        mounted = await mount(pagePath(old.id));
        await clickMenuItem(mounted.container, base.displayName, "Remove…");
        expect(dialog()?.textContent).toContain("Its connection stays");

        // The other plugin is removed in another tab, which emits no event, so
        // the server refuses to take the connection this dialog said stays.
        plugins = [old];
        uninstallPlugin.mockImplementationOnce(async () => {
          throw new Error("Nothing was removed.");
        });
        await click(button(dialog()!, "Remove"));
        await settle();
        expect(uninstallPlugin.mock.calls).toEqual([["old@acme", owner, WS_ID, []]]);
        expect(dialog()?.textContent).toContain("Nothing was removed.");
        expect(dialog()?.textContent).not.toContain("stays");

        await click(button(dialog()!, "Remove"));
        const goes = base.servers.map((s) => s.serverName);
        expect(uninstallPlugin.mock.calls[1]).toEqual(["old@acme", owner, WS_ID, goes]);
      });
    }

    for (const owner of ["person", "workspace"] as const) {
      test(`a ${owner}'s says what the connection that stayed needs, and says nothing when it needs nothing`, async () => {
        const base = owner === "person" ? granola(true) : GITHUB;
        const old: Plugin = { ...base, id: `${owner}:plugin:old@acme`, address: "old@acme" };
        const next: Plugin = { ...base, id: `${owner}:plugin:new@acme`, address: "new@acme" };
        const serverName = base.servers[0]!.serverName;
        const remove = async (changes: ApiClient.KeptConnectionChanges) => {
          plugins = [old, next];
          personal = [granolaConnector([])];
          uninstallPlugin.mockImplementationOnce(async () => ({ ok: true, ...changes }));
          const page = await mount(pagePath(old.id));
          mounted = page;
          await clickMenuItem(page.container, base.displayName, "Remove…");
          await click(button(dialog()!, "Remove"));
          await settle();
          const text = document.body.textContent ?? "";
          page.unmount();
          mounted = null;
          return text;
        };
        expect(await remove({ reconnectedConnectors: [] })).not.toContain("was removed");
        const moved = await remove({ reconnectedConnectors: [serverName] });
        expect(moved).toContain(`${base.displayName} was removed`);
        expect(moved).toContain(`${serverName} uses updated connection settings — sign in again`);
        const kept = await remove({ reconnectedConnectors: [], warning: "It keeps its settings." });
        expect(kept).toContain("It keeps its settings.");
      });
    }

    test("another owner's plugin with the same server shares nothing", async () => {
      const mine: Plugin = { ...granola(true), address: "granola@acme" };
      plugins = [
        { ...mine, id: "workspace:plugin:granola@acme", owner: { kind: "workspace" } },
        mine,
      ];
      personal = [granolaConnector([WS_ID])];
      mounted = await mount(pagePath(mine.id));
      await clickMenuItem(mounted.container, "Granola", "Remove…");
      expect(dialog()?.textContent).toContain("Signs out and removes it from your account.");
      expect(dialog()?.textContent).not.toContain("stays");
    });
  });

  test("removing an ungranted personal plugin with a pending update clears the sidebar update count", async () => {
    plugins = [{ ...granola(false), address: "granola@acme", updateAvailable: true }];
    personal = [granolaConnector([])];
    uninstallPlugin.mockImplementation(async () => {
      plugins = [];
      personal = [];
      return { ok: true };
    });
    mounted = await mount(pagePath("person:granola"), "member", { withUpdatesProvider: true });
    expect(sidebarUpdateCount).toBe(1);

    await clickMenuItem(mounted.container, "Granola", "Remove…");
    await click(button(document.body.querySelector('[role="dialog"]')!, "Remove"));

    expect(location).toBe(`/w/${SLUG}/plugins`);
    expect(sidebarUpdateCount).toBe(0);
  });

  test("a failed Remove stays on the page and says why", async () => {
    plugins = [granola(true)];
    personal = [granolaConnector([WS_ID])];
    removePersonalConnector.mockImplementation(async () => {
      throw new Error("Remove failed");
    });
    mounted = await mount(pagePath("person:granola"));
    await clickMenuItem(mounted.container, "Granola", "Remove…");
    await click(button(document.body.querySelector('[role="dialog"]')!, "Remove"));
    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain("Remove failed");
    expect(location).toBe(pagePath("person:granola"));
  });

  test("personal Permissions tab stays lazy before activation and keeps an in-flight write across tab switches", async () => {
    const stored: { policy: "allow" | "disallow" } = { policy: "disallow" };
    listConnectorToolsWithPermissions.mockImplementation(async (serverName) => ({
      scope: "user",
      serverName,
      tools: [SEARCH_TOOL],
      permissions: { search: stored.policy },
    }));
    let resolveWrite!: () => void;
    setConnectorPermissions.mockImplementation(
      (serverName, _scope, tools) =>
        new Promise((resolve) => {
          resolveWrite = () => {
            if (tools.search) stored.policy = tools.search;
            resolve({ ok: true, scope: "user", serverName });
          };
        }),
    );

    plugins = [granola(true)];
    personal = [granolaConnector([WS_ID])];
    mounted = await mount(pagePath("person:granola"));
    expect(listConnectorToolsWithPermissions).not.toHaveBeenCalled();

    await click(mounted.container.querySelector('[data-tab="permissions"]'));
    expect(listConnectorToolsWithPermissions).toHaveBeenCalledTimes(1);
    const allowBtn = () =>
      mounted!.container.querySelector<HTMLButtonElement>('button[aria-label="Allow"]')!;
    const disallowBtn = () =>
      mounted!.container.querySelector<HTMLButtonElement>('button[aria-label="Disallow"]')!;
    expect(disallowBtn().getAttribute("aria-pressed")).toBe("true");

    await act(async () => {
      allowBtn().dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await click(mounted.container.querySelector('[data-tab="workspaces"]'));
    await click(mounted.container.querySelector('[data-tab="permissions"]'));
    expect(listConnectorToolsWithPermissions).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveWrite();
      await Promise.resolve();
    });
    await settle();

    expect(stored.policy).toBe("allow");
    expect(allowBtn().getAttribute("aria-pressed")).toBe("true");
    expect(disallowBtn().getAttribute("aria-pressed")).toBe("false");
  });

  test("personal Permissions tab preserves a rejected permission write error across tab switches", async () => {
    let rejectWrite!: (err: Error) => void;
    setConnectorPermissions.mockImplementation(
      () =>
        new Promise<Awaited<ReturnType<typeof ApiClient.setConnectorPermissions>>>(
          (_resolve, reject) => {
            rejectWrite = reject;
          },
        ),
    );

    plugins = [granola(true)];
    personal = [granolaConnector([WS_ID])];
    mounted = await mount(pagePath("person:granola"));
    await click(mounted.container.querySelector('[data-tab="permissions"]'));

    const disallowBtn = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Disallow"]',
    )!;
    await act(async () => {
      disallowBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await click(mounted.container.querySelector('[data-tab="workspaces"]'));

    await act(async () => {
      rejectWrite(new Error("personal write refused"));
      await Promise.resolve();
    });
    await settle();

    await click(mounted.container.querySelector('[data-tab="permissions"]'));
    expect(mounted.container.textContent).toContain("personal write refused");
  });
});

describe("PluginDetailPage — a grant changed elsewhere", () => {
  // The events stream is driven through the real events-client singleton's
  // `setConnectorForTest` seam, as chat-plugins-provider.test.tsx does.
  let events: ConnectEventsOptions | null = null;
  beforeEach(() => {
    events = null;
    eventsClient.resetForTest();
    eventsClient.setConnectorForTest((options) => {
      events = options;
      return { close() {} } satisfies EventConnection;
    });
  });
  afterEach(() => {
    eventsClient.resetForTest();
    eventsClient.setConnectorForTest(null);
  });

  test("re-reads the plugin and its connector record, so here and Workspaces both update", async () => {
    plugins = [granola(false)];
    personal = [granolaConnector([])];
    mounted = await mount(pagePath("person:granola"));
    expect(workspaceRows(mounted.container).map((r) => r.state)).toEqual(["Off", "Off", "Off"]);
    const listings = listPlugins.mock.calls.length;
    const records = listPersonalConnectors.mock.calls.length;

    plugins = [granola(true)];
    personal = [granolaConnector([WS_ID, OTHER_WS_ID])];
    await act(async () => {
      events?.onEvent("connector.grant_changed", {
        userId: "usr_pat",
        serverName: "granola",
        wsId: OTHER_WS_ID,
        granted: true,
      });
    });
    await settle();

    expect(listPlugins.mock.calls.length).toBe(listings + 1);
    expect(listPersonalConnectors.mock.calls.length).toBe(records + 1);
    expect(workspaceRows(mounted.container).map((r) => r.state)).toEqual(["On", "On", "Off"]);
  });

  test("when a personal plugin loses its apps while Apps is selected, it falls back to Workspaces", async () => {
    const withApps: Plugin = {
      ...granola(true),
      apps: [{ label: "Notes", serverName: "granola", resourceUri: "ui://granola/notes" }],
    };
    plugins = [withApps];
    personal = [granolaConnector([WS_ID])];
    mounted = await mount(pagePath("person:granola"));

    await click(mounted.container.querySelector('[data-tab="apps"]'));
    expect(
      mounted.container.querySelector('[data-tab="apps"]')?.getAttribute("aria-selected"),
    ).toBe("true");
    expect(testId(mounted.container, "plugin-apps")).not.toBeNull();

    // Grant revoked elsewhere: apps disappear from the listing.
    plugins = [granola(false)];
    personal = [granolaConnector([])];
    await act(async () => {
      events?.onEvent("connector.grant_changed", {
        userId: "usr_pat",
        serverName: "granola",
        wsId: WS_ID,
        granted: false,
      });
    });
    await settle();

    expect(mounted.container.querySelector('[data-tab="apps"]')).toBeNull();
    expect(
      mounted.container.querySelector('[data-tab="workspaces"]')?.getAttribute("aria-selected"),
    ).toBe("true");
    expect(testId(mounted.container, "plugin-workspaces")).not.toBeNull();
  });

  test("workspace uninstall credential warning survives connector.uninstalled in both orderings", async () => {
    // Ordering 1: uninstall response resolves first, then connector.uninstalled SSE arrives.
    plugins = [GITHUB];
    uninstallConnector.mockImplementation(async () => {
      plugins = [];
      return {
        ok: true,
        scope: "workspace",
        serverName: "github",
        secretDeleteError: "store unavailable",
        failedSecretKeys: ["example.key"],
      };
    });
    mounted = await mount(pagePath(GITHUB.id), "admin");

    await clickMenuItem(mounted.container, "GitHub", "Remove…");
    await click(button(dialog()!, "Remove"));
    expect(mounted.container.textContent).toContain("example.key is still stored");

    await act(async () => {
      events?.onEvent("connector.uninstalled", {
        serverName: "github",
        connectorName: "github",
        wsId: WS_ID,
      });
    });
    await settle();
    expect(mounted.container.textContent).toContain("example.key is still stored");
    expect(mounted.container.textContent).not.toContain("not installed in this workspace");
    mounted.unmount();

    // Ordering 2: connector.uninstalled SSE arrives before uninstall response resolves.
    plugins = [GITHUB];
    let resolveUninstall!: (v: Awaited<ReturnType<typeof ApiClient.uninstallConnector>>) => void;
    uninstallConnector.mockImplementation(
      () =>
        new Promise((r) => {
          resolveUninstall = r;
        }),
    );
    mounted = await mount(pagePath(GITHUB.id), "admin");
    await clickMenuItem(mounted.container, "GitHub", "Remove…");

    // Start uninstall without awaiting resolution.
    await act(async () => {
      button(dialog()!, "Remove")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    plugins = [];
    await act(async () => {
      events?.onEvent("connector.uninstalled", {
        serverName: "github",
        connectorName: "github",
        wsId: WS_ID,
      });
    });
    await settle();

    await act(async () => {
      resolveUninstall({
        ok: true,
        scope: "workspace",
        serverName: "github",
        secretDeleteError: "store unavailable",
        failedSecretKeys: ["example.key"],
      });
    });
    await settle();
    expect(mounted.container.textContent).toContain("example.key is still stored");
  });

  test("an older SSE listing resolving after an update refresh does not restore the update banner", async () => {
    const githubUpdate: Plugin = { ...GITHUB, address: "github@acme", updateAvailable: true };
    plugins = [githubUpdate];
    mounted = await mount(pagePath(GITHUB.id), "admin");
    expect(testId(mounted.container, "plugin-update")).not.toBeNull();

    let resolveStale!: (v: { wsId: string; plugins: Plugin[] }) => void;
    let calls = 0;
    listPlugins.mockImplementation((wsId) => {
      calls += 1;
      if (calls === 1) {
        return new Promise((r) => {
          resolveStale = r;
        });
      }
      return Promise.resolve({
        wsId,
        plugins: [{ ...GITHUB, address: "github@acme", updateAvailable: false }],
      });
    });

    await act(async () => {
      events?.onEvent("placements.changed", { wsId: WS_ID });
    });

    await click(testId(mounted.container, "plugin-update"));
    expect(testId(mounted.container, "plugin-update")).toBeNull();

    await act(async () => {
      resolveStale({ wsId: WS_ID, plugins: [githubUpdate] });
    });
    await settle();
    expect(testId(mounted.container, "plugin-update")).toBeNull();
  });

  test("connection.state_changed refreshes a workspace connector in place so Permissions shows tools", async () => {
    const disconnected: Plugin = {
      ...GITHUB,
      servers: [{ serverName: "github", status: "not_connected", account: null }],
    };
    plugins = [disconnected];
    getInstalledConnector.mockImplementation(async () => ({
      installed: {
        ...installed(),
        status: "not_connected",
        state: "not_authenticated",
        toolCount: 0,
      },
    }));
    mounted = await mount(pagePath(GITHUB.id), "admin");
    await click(mounted.container.querySelector('[data-tab="skills"]'));
    expect(
      mounted.container.querySelector('[data-tab="skills"]')?.getAttribute("aria-selected"),
    ).toBe("true");
    expect(listPlugins).toHaveBeenCalledTimes(1);
    expect(getInstalledConnector).toHaveBeenCalledTimes(1);
    expect(listConnectorToolsWithPermissions).not.toHaveBeenCalled();

    // Sign-in completes elsewhere: listing status flips to ready.
    plugins = [GITHUB];
    getInstalledConnector.mockImplementation(async () => ({
      installed: installed(),
    }));
    await act(async () => {
      events?.onEvent("connection.state_changed", {
        serverName: "github",
        connectorName: "github",
        principalId: "workspace",
        wsId: WS_ID,
        state: "running",
      });
    });
    await settle();

    // Re-read in place without remounting the connector view (Skills stays active).
    expect(listPlugins).toHaveBeenCalledTimes(2);
    expect(getInstalledConnector).toHaveBeenCalledTimes(2);
    expect(
      mounted.container.querySelector('[data-tab="skills"]')?.getAttribute("aria-selected"),
    ).toBe("true");

    await click(mounted.container.querySelector('[data-tab="permissions"]'));
    expect(listConnectorToolsWithPermissions).toHaveBeenCalledTimes(1);
    expect(mounted.container.textContent).toContain("Tool permissions");
    expect(mounted.container.textContent).toContain("search");
  });
});

describe("PluginDetailPage — a catalog update", () => {
  const githubUpdate: Plugin = { ...GITHUB, address: "github@acme", updateAvailable: true };
  const granolaUpdate: Plugin = {
    ...granola(true),
    address: "granola@acme",
    updateAvailable: true,
  };

  test("a workspace admin updates a workspace plugin in this workspace, and the page reads it again", async () => {
    plugins = [githubUpdate];
    mounted = await mount(pagePath(GITHUB.id), "admin");
    const listings = listPlugins.mock.calls.length;
    const reads = getInstalledConnector.mock.calls.length;

    expect(testId(mounted.container, "plugin-catalog")?.textContent).not.toContain("stay intact");
    expect(testId(mounted.container, "plugin-catalog")?.textContent).toContain("sign in again");

    plugins = [{ ...GITHUB, address: "github@acme", updateAvailable: false }];
    updatePlugin.mockImplementation(async (address) => ({
      ok: true,
      address,
      updated: true,
      reconnectedConnectors: ["github"],
    }));
    await click(testId(mounted.container, "plugin-update"));

    expect(updatePlugin).toHaveBeenCalledWith("github@acme", "workspace", WS_ID);
    expect(document.body.textContent).toContain("GitHub is updated");
    expect(document.body.textContent).toContain(
      "github uses updated connection settings — sign in again to reconnect.",
    );
    expect(listPlugins.mock.calls.length).toBeGreaterThan(listings);
    expect(getInstalledConnector.mock.calls.length).toBeGreaterThan(reads);
    expect(testId(mounted.container, "plugin-update")).toBeNull();
  });

  test("a member sees the update line without Update", async () => {
    plugins = [githubUpdate];
    mounted = await mount(pagePath(GITHUB.id), "member");
    expect(testId(mounted.container, "plugin-catalog")?.textContent).toContain("has an update");
    expect(testId(mounted.container, "plugin-update")).toBeNull();
  });

  test("a required plugin never offers Update", async () => {
    plugins = [{ ...githubUpdate, required: true }];
    mounted = await mount(pagePath(GITHUB.id), "admin");
    expect(testId(mounted.container, "plugin-update")).toBeNull();
  });

  test("the owner updates a personal plugin on their identity", async () => {
    plugins = [granolaUpdate];
    personal = [granolaConnector([WS_ID])];
    mounted = await mount(pagePath("person:granola"), "member");
    const records = listPersonalConnectors.mock.calls.length;

    await click(testId(mounted.container, "plugin-update"));

    expect(updatePlugin).toHaveBeenCalledWith("granola@acme", "person", WS_ID);
    expect(document.body.textContent).toContain("Granola is updated");
    expect(listPersonalConnectors.mock.calls.length).toBeGreaterThan(records);
  });

  test("a failed update says why and leaves Update on the page", async () => {
    updatePlugin.mockImplementation(async () => {
      throw new Error("catalog unreachable");
    });
    plugins = [githubUpdate];
    mounted = await mount(pagePath(GITHUB.id), "admin");

    await click(testId(mounted.container, "plugin-update"));

    expect(document.body.textContent).toContain("Couldn't update GitHub");
    expect(document.body.textContent).toContain("catalog unreachable");
    expect(testId(mounted.container, "plugin-update")?.textContent).toBe("Update");
  });
});

describe("the settings page's old address", () => {
  test("sends a workspace connector on to its plugin's page", async () => {
    plugins = [granola(true), GITHUB];
    mounted = await mount(`/w/${SLUG}/settings/connectors/github`);
    expect(location).toBe(pagePath(GITHUB.id));
  });

  test("never sends it to a person's plugin of the same server", async () => {
    plugins = [{ ...granola(true), id: "person:github", servers: GITHUB.servers }];
    mounted = await mount(`/w/${SLUG}/settings/connectors/github`);
    expect(location).toBe(`/w/${SLUG}/plugins`);
  });
});
