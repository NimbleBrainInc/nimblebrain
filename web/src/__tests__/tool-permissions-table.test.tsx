// ---------------------------------------------------------------------------
// ToolPermissionsTable — the read/write split on workspace tool policy.
//
// Tool policy decides what the workspace's agent may call, for every member,
// so `set_permissions` is admin-gated server-side (#748). Reading stays open —
// a member should be able to see what their agent is allowed to do — so this
// table renders for everyone and withholds only the controls.
// ---------------------------------------------------------------------------

import { afterEach, describe, expect, mock, test } from "bun:test";
import { defineHappyDomErrorClasses } from "../../test/happy-dom";
import { realClient } from "../../test/setup";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

defineHappyDomErrorClasses();

const TOOLS = [
  { name: "search", description: "Search things." },
  { name: "write", description: "Write things." },
];
let listedTools = TOOLS;
const listCalls: Array<[string, string | undefined]> = [];
const setCalls: Array<[string, string, Record<string, string>]> = [];

mock.module("../api/client", () => ({
  ...realClient,
  listConnectorToolsWithPermissions: async (serverName: string, scope?: string) => {
    listCalls.push([serverName, scope]);
    return { tools: listedTools, permissions: { search: "allow", write: "disallow" } };
  },
  setConnectorPermissions: async (
    serverName: string,
    scope: string,
    tools: Record<string, string>,
  ) => {
    setCalls.push([serverName, scope, tools]);
    return { ok: true, scope: scope === "identity" ? "user" : "workspace", serverName };
  },
}));

const ReactDOMClient = await import("react-dom/client");
const { act } = await import("react");
const { ToolPermissionsTable } = await import("../components/connectors/ToolPermissionsTable");

interface Mounted {
  container: HTMLDivElement;
  unmount(): void;
}

let mounted: Mounted | null = null;
afterEach(() => {
  mounted?.unmount();
  mounted = null;
  listedTools = TOOLS;
  listCalls.length = 0;
  setCalls.length = 0;
});

/** Mounted as each page mounts it: inside the plugin's Permissions tab, always expanded. */
async function mount(
  canManage: boolean,
  { scope = "workspace" }: { scope?: "workspace" | "identity" } = {},
): Promise<Mounted> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = ReactDOMClient.createRoot(container);
  await act(async () => {
    root.render(<ToolPermissionsTable serverName="acme" scope={scope} canManage={canManage} />);
  });
  await act(async () => {
    await Promise.resolve();
  });
  return {
    container,
    unmount() {
      root.unmount();
      container.remove();
    },
  };
}

function buttonsNamed(container: HTMLElement, text: string): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll("button")).filter((b) =>
    b.textContent?.includes(text),
  ) as HTMLButtonElement[];
}

function policyButtons(container: HTMLElement): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll("button[aria-pressed]")) as HTMLButtonElement[];
}

describe("ToolPermissionsTable — a member", () => {
  test("still sees the policy, because reading is not gated", async () => {
    mounted = await mount(false);
    expect(mounted.container.textContent).toContain("search");
    expect(mounted.container.textContent).toContain("write");
    expect(policyButtons(mounted.container).length).toBeGreaterThan(0);
  });

  test("cannot change it — every control is disabled and says why", async () => {
    mounted = await mount(false);
    const controls = policyButtons(mounted.container);
    expect(controls.length).toBe(4); // allow + disallow, two tools
    expect(controls.every((b) => b.disabled)).toBe(true);
    expect(
      controls.every((b) => b.getAttribute("aria-label")?.includes("workspace admin required")),
    ).toBe(true);
  });

  test("gets no bulk actions", async () => {
    mounted = await mount(false);
    expect(buttonsNamed(mounted.container, "Allow all")).toHaveLength(0);
    expect(buttonsNamed(mounted.container, "Disallow all")).toHaveLength(0);
  });

  test("is told who does choose", async () => {
    mounted = await mount(false);
    expect(mounted.container.textContent).toContain("Workspace admins choose");
  });
});

describe("ToolPermissionsTable — a workspace admin", () => {
  // The negatives above are worthless without these: a table that rendered
  // nothing would satisfy every one of them.
  test("gets live controls", async () => {
    mounted = await mount(true);
    const controls = policyButtons(mounted.container);
    expect(controls.length).toBe(4);
    expect(controls.some((b) => b.disabled)).toBe(false);
  });

  test("gets the bulk actions", async () => {
    mounted = await mount(true);
    expect(buttonsNamed(mounted.container, "Allow all")).toHaveLength(1);
    expect(buttonsNamed(mounted.container, "Disallow all")).toHaveLength(1);
  });

  test("says why the section is empty when no tools could be listed", async () => {
    listedTools = [];
    mounted = await mount(true);
    expect(mounted.container.textContent).toContain("No tools to show right now.");
  });
});

describe("ToolPermissionsTable — a personal connector", () => {
  test("reads and writes the viewer's own policy", async () => {
    mounted = await mount(true, { scope: "identity" });
    expect(listCalls).toEqual([["acme", "identity"]]);
    const allowAll = buttonsNamed(mounted.container, "Allow all")[0];
    await act(async () => {
      allowAll?.click();
    });
    expect(setCalls).toEqual([["acme", "identity", { search: "allow", write: "allow" }]]);
  });

  test("says why the section is empty when no tools could be listed", async () => {
    listedTools = [];
    mounted = await mount(true, { scope: "identity" });
    expect(mounted.container.textContent).toContain("No tools to show right now");
  });
});

describe("ToolPermissionsTable — tool filter", () => {
  const win = globalThis.window;

  async function typeFilter(container: HTMLElement, value: string) {
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Filter tools"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, value);
      input.dispatchEvent(new win.Event("input", { bubbles: true }));
    });
  }

  test("omits the filter at 8 tools and shows it at 9 tools", async () => {
    listedTools = Array.from({ length: 8 }, (_, i) => ({
      name: `tool_${i + 1}`,
      description: `Runs action ${i + 1}.`,
    }));
    mounted = await mount(true, { scope: "identity" });
    expect(mounted.container.querySelector('input[aria-label="Filter tools"]')).toBeNull();
    mounted.unmount();

    listedTools = Array.from({ length: 9 }, (_, i) => ({
      name: `tool_${i + 1}`,
      description: `Runs action ${i + 1}.`,
    }));
    mounted = await mount(true, { scope: "identity" });
    expect(mounted.container.querySelector('input[aria-label="Filter tools"]')).not.toBeNull();
  });

  test("filters by tool name and description, and shows a no-match message", async () => {
    listedTools = [
      { name: "create_issue", description: "Open a new ticket." },
      { name: "list_repos", description: "Browse organization repositories." },
      ...Array.from({ length: 7 }, (_, i) => ({
        name: `extra_${i + 1}`,
        description: `Auxiliary operation ${i + 1}.`,
      })),
    ];
    mounted = await mount(true, { scope: "identity" });

    // Match by name.
    await typeFilter(mounted.container, "create_issue");
    expect(mounted.container.querySelectorAll("li")).toHaveLength(1);
    expect(mounted.container.textContent).toContain("create_issue");

    // Match by description.
    await typeFilter(mounted.container, "repositories");
    expect(mounted.container.querySelectorAll("li")).toHaveLength(1);
    expect(mounted.container.textContent).toContain("list_repos");

    // No match.
    await typeFilter(mounted.container, "nonexistent");
    expect(mounted.container.querySelectorAll("li")).toHaveLength(0);
    expect(mounted.container.textContent).toContain("No tools match \u201cnonexistent\u201d.");
  });
});
