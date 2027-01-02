// ---------------------------------------------------------------------------
// UninstallConnectorDialog — what Remove takes with it.
//
// An uninstall that removed the connector and left its credentials on the
// volume would leave them where nothing references them and no surface admits
// they exist: the rotation section renders only for an INSTALLED connector, so
// once the connector is gone its secret is unreachable from the UI entirely. In a
// store that is plaintext-on-disk in v1, that orphan is a live outbound
// capability nobody can see.
//
// So this asserts the three things that make the change a decision rather than
// a new silent policy:
//
//   1. the dialog NAMES the keys it will delete, and never a value
//   2. deletion is unconditional, and the client names no key — the call
//      carries the intent and the server reads the declaration
//   3. a connector that declares nothing gets the same dialog with no secrets
//      section — one code path, not two
//
// Same plumbing as workspace-secrets-section.test.tsx: bun:test +
// react-dom/client + happy-dom, no @testing-library/react.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { defineHappyDomErrorClasses } from "../../test/happy-dom";
import { realClient } from "../../test/setup";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

defineHappyDomErrorClasses();

const HOUR_AGO = new Date(Date.now() - 3_600_000).toISOString();

let listResult: (() => Promise<{ keys: Array<{ key: string; updatedAt: string }> }>) | null = null;
let uninstallResult:
  | (() => Promise<{
      ok: boolean;
      scope: "workspace";
      serverName: string;
      deletedSecretKeys?: string[];
      secretDeleteError?: string;
    }>)
  | null = null;

const listWorkspaceSecretKeys = mock(async () => {
  if (!listResult) throw new Error("no stub set");
  return listResult();
});
const uninstallConnector = mock(async (_serverName: string, _scope: "workspace") => {
  if (!uninstallResult) throw new Error("no stub set");
  return uninstallResult();
});

const uninstallPlugin = mock<typeof ApiClient.uninstallPlugin>(async () => {
  if (!uninstallResult) throw new Error("no stub set");
  return uninstallResult();
});

const getInstalledConnector = mock<typeof ApiClient.getInstalledConnector>(async () => ({
  installed: null,
}));

mock.module("../api/client", () => ({
  ...realClient,
  getInstalledConnector,
  listWorkspaceSecretKeys,
  uninstallConnector,
  uninstallPlugin,
}));

const ReactDOMClient = await import("react-dom/client");
const { act } = await import("react");

const { UninstallConnectorDialog } = await import(
  "../components/connectors/UninstallConnectorDialog"
);

import type * as ApiClient from "../api/client";
import type { InstalledConnector } from "../api/client";
import type { PluginRemoval } from "../components/connectors/UninstallConnectorDialog";

const DECLARED: CatalogEntry["secretHeaders"] = {
  "X-Db-Url": { ref: "credential", key: "acme.db_url" },
};
const TWO_DECLARED: CatalogEntry["secretHeaders"] = {
  "X-Db-Url": { ref: "credential", key: "acme.db_url" },
  "X-Api-Key": { ref: "credential", key: "acme.api_key" },
};

/** An installed connector carrying a catalog entry, shaped by the test's needs. */
type CatalogEntry = NonNullable<InstalledConnector["catalog"]>;

function installed(
  overrides: Partial<
    Pick<CatalogEntry, "auth" | "secretHeaders" | "providerAuth" | "oauthClientSetup">
  >,
): InstalledConnector {
  return {
    serverName: "com-acme-db-query",
    connectorName: "https://mcp.acme.test/mcp",
    displayName: "Acme DB Query",
    disconnectable: false,
    version: "1.0.0",
    state: "running",
    scope: "workspace",
    interactive: false,
    toolCount: 1,
    allowedTools: [],
    status: "ready",
    catalog: {
      id: "com.acme/db-query",
      name: "Acme DB Query",
      description: "Read-only queries",
      url: "https://mcp.acme.test/mcp",
      auth: overrides.auth ?? "provider",
      ...(overrides.secretHeaders ? { secretHeaders: overrides.secretHeaders } : {}),
      ...(overrides.providerAuth ? { providerAuth: overrides.providerAuth } : {}),
      ...(overrides.oauthClientSetup ? { oauthClientSetup: overrides.oauthClientSetup } : {}),
    },
  };
}

interface Mounted {
  container: HTMLDivElement;
  unmount(): void;
}

let mounted: Mounted | null = null;
let uninstalledWith: Array<{ text: string; tone: "error" | "info" } | undefined> = [];

afterEach(() => {
  mounted?.unmount();
  mounted = null;
});

beforeEach(() => {
  listResult = async () => ({ keys: [{ key: "acme.db_url", updatedAt: HOUR_AGO }] });
  uninstallResult = async () => ({
    ok: true,
    scope: "workspace" as const,
    serverName: "com-acme-db-query",
    deletedSecretKeys: ["acme.db_url"],
  });
  uninstalledWith = [];
  listWorkspaceSecretKeys.mockClear();
  uninstallConnector.mockClear();
  uninstallPlugin.mockClear();
});

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount(element: React.ReactElement): Promise<Mounted> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = ReactDOMClient.createRoot(container);
  await act(async () => {
    root.render(element);
  });
  await flush();
  return {
    container,
    unmount() {
      root.unmount();
      container.remove();
    },
  };
}

/** Mount the dialog already open, the way the Configure page's button leaves it. */
async function open(
  connector: InstalledConnector,
  owner: Pick<Parameters<typeof UninstallConnectorDialog>[0], "plugin"> = {},
): Promise<Mounted> {
  return mount(
    <UninstallConnectorDialog
      installed={connector}
      {...owner}
      open
      onOpenChange={() => {}}
      onUninstalled={(notice) => uninstalledWith.push(notice)}
    />,
  );
}

function popup(): HTMLElement | null {
  return document.body.querySelector('[role="dialog"]');
}

function dialogButton(text: string): HTMLButtonElement | null {
  const el = popup();
  if (!el) return null;
  return (
    Array.from(el.querySelectorAll("button")).find((b) => b.textContent?.includes(text)) ?? null
  );
}

async function click(el: Element | null): Promise<void> {
  const MouseEventCtor = window.MouseEvent;
  await act(async () => {
    el?.dispatchEvent(new MouseEventCtor("click", { bubbles: true }));
  });
  await flush();
}

describe("UninstallConnectorDialog — what it names", () => {
  test("names the connector and each stored key it will delete", async () => {
    mounted = await open(installed({ secretHeaders: DECLARED }));
    const text = popup()?.textContent ?? "";
    expect(text).toContain("Remove Acme DB Query?");
    expect(text).toContain("acme.db_url");
    expect(text).toContain("will be deleted");
  });

  test("a declared key that is not stored is not named — there is nothing to delete", async () => {
    listResult = async () => ({ keys: [{ key: "acme.db_url", updatedAt: HOUR_AGO }] });
    mounted = await open(installed({ secretHeaders: TWO_DECLARED }));
    const text = popup()?.textContent ?? "";
    expect(text).toContain("acme.db_url");
    expect(text).not.toContain("acme.api_key");
  });

  test("when the key list can't be read, every declared key is named and the gap is said", async () => {
    // An empty list would claim every key is unset. Naming them all and
    // admitting the check failed is the honest shape — and deleting an absent
    // key is a no-op either way.
    listResult = async () => {
      throw new Error("permission_denied");
    };
    mounted = await open(installed({ secretHeaders: TWO_DECLARED }));
    const text = popup()?.textContent ?? "";
    expect(text).toContain("acme.db_url");
    expect(text).toContain("acme.api_key");
    expect(text).toContain("Couldn't check which of these are stored");
  });

  test("a connector declaring no secrets gets the same dialog with no secrets section", async () => {
    mounted = await open(installed({}));
    const text = popup()?.textContent ?? "";
    expect(text).toContain("Remove Acme DB Query?");
    expect(text).not.toContain("will be deleted");
    expect(dialogButton("Remove")).not.toBeNull();
  });

  test("a connector whose only credential is providerAuth.config.key names it", async () => {
    // The second declaration site, and the one with no header behind it. An
    // entry using it declares no `secretHeaders` at all, so reading only those
    // would show no secrets section while the server deleted its one credential
    // — a silent delete, which is the shape this dialog exists to replace.
    listResult = async () => ({ keys: [{ key: "acme.db_url", updatedAt: HOUR_AGO }] });
    mounted = await open(
      installed({ providerAuth: { provider: "credential", config: { key: "acme.db_url" } } }),
    );
    const text = popup()?.textContent ?? "";
    expect(text).toContain("acme.db_url");
    expect(text).toContain("will be deleted");
  });

  test("a `minted` providerAuth names nothing — its config carries no store key", async () => {
    mounted = await open(
      installed({
        providerAuth: { provider: "minted", config: { audience: "mcp-fleet" } },
      }),
    );
    expect(popup()?.textContent).not.toContain("will be deleted");
  });

  test("a static-auth connector names its OAuth client secret", async () => {
    listResult = async () => ({ keys: [{ key: "acme.client_secret", updatedAt: HOUR_AGO }] });
    mounted = await open(
      installed({
        auth: "static",
        oauthClientSetup: {
          portalUrl: "https://developer.acme.test",
          hint: "Register an app",
          clientSecretKey: "acme.client_secret",
        },
      }),
    );
    const text = popup()?.textContent ?? "";
    expect(text).toContain("will be deleted");
    expect(text).toContain("acme.client_secret");
  });

  test("a non-provider connector declaring secretHeaders names nothing", async () => {
    // Only a `provider`-auth install wires the header, so on any other kind the
    // declaration is inert and nothing was ever written against it. Naming a
    // key uninstall does not delete would make the dialog a worse lie than the
    // silence it replaces.
    mounted = await open(installed({ auth: "dcr", secretHeaders: DECLARED }));
    const text = popup()?.textContent ?? "";
    expect(text).not.toContain("acme.db_url");
    expect(text).not.toContain("will be deleted");
  });
});

describe("UninstallConnectorDialog — deciding", () => {
  test("deletion is unconditional — there is no opt-out to offer", async () => {
    // A connector declaring `secretHeaders` cannot be installed without
    // supplying every value, so a reinstall re-collects and overwrites. A
    // keep-them control would preserve a value the next install replaces, and
    // leave behind the orphan this dialog exists to prevent.
    mounted = await open(installed({ secretHeaders: DECLARED }));
    expect(popup()?.querySelector('input[type="checkbox"]')).toBeNull();

    await click(dialogButton("Remove"));
    expect(uninstallConnector).toHaveBeenCalledTimes(1);
    expect(uninstallConnector.mock.calls[0]).toEqual(["com-acme-db-query", "workspace"]);
  });

  test("cancelling uninstalls nothing", async () => {
    mounted = await open(installed({ secretHeaders: DECLARED }));
    await click(dialogButton("Cancel"));
    expect(uninstallConnector).not.toHaveBeenCalled();
  });

  test("no value and no key ever leaves the client", async () => {
    // The connector names the key; the value has no path to this dialog at all.
    // `list_secret_keys` returns no value, and the uninstall call carries the
    // intent rather than a key — a client-supplied key would be a delete
    // pointed at any secret in the workspace.
    mounted = await open(installed({ secretHeaders: DECLARED }));
    await click(dialogButton("Remove"));
    expect(JSON.stringify(uninstallConnector.mock.calls)).not.toContain("acme.db_url");
  });
});

describe("UninstallConnectorDialog — a plugin's connector", () => {
  const plugin: PluginRemoval = {
    address: "db-query@acme",
    displayName: "Acme DB Query",
    wsId: "ws_1",
    leaving: ["com-acme-db-query"],
    kept: null,
    onRemoved: () => {},
    onFailed: () => {},
  };

  test("it is removed by the plugin's address, and a stranded key is still reported", async () => {
    uninstallResult = async () => ({
      ok: true,
      scope: "workspace" as const,
      serverName: "com-acme-db-query",
      failedSecretKeys: ["acme.db_url"],
      secretDeleteError: "EACCES",
    });
    mounted = await open(installed({ secretHeaders: DECLARED }), { plugin });
    expect(popup()?.textContent).toContain("acme.db_url");
    await click(dialogButton("Remove"));
    expect(uninstallPlugin.mock.calls).toEqual([
      ["db-query@acme", "workspace", "ws_1", ["com-acme-db-query"]],
    ]);
    expect(uninstallConnector).not.toHaveBeenCalled();
    expect(uninstalledWith[0]?.text).toContain("acme.db_url is still stored");
  });

  test("a connection that stays names no credential as deleted", async () => {
    const note = "Its connection stays, because db@acme uses it too.";
    mounted = await open(installed({ secretHeaders: DECLARED }), {
      plugin: {
        ...plugin,
        leaving: [],
        kept: { serverNames: ["com-acme-db-query"], all: true, note },
      },
    });
    expect(popup()?.textContent).toContain(note);
    expect(popup()?.textContent).not.toContain("acme.db_url");
    expect(listWorkspaceSecretKeys).not.toHaveBeenCalled();
  });

  test("when another connection that goes can't be read, its credentials are still said to go", async () => {
    getInstalledConnector.mockImplementationOnce(async () => {
      throw new Error("unavailable");
    });
    mounted = await open(installed({ secretHeaders: DECLARED }), {
      plugin: { ...plugin, leaving: ["com-acme-db-query", "com-acme-crm"] },
    });
    const text = popup()?.textContent ?? "";
    expect(text).toContain("its connections com-acme-db-query, com-acme-crm.");
    expect(text).toContain("acme.db_url");
    expect(text).toContain("Any credentials stored for com-acme-crm will be deleted too.");
  });
});

describe("UninstallConnectorDialog — reporting", () => {
  test("a clean uninstall reports no warning", async () => {
    mounted = await open(installed({ secretHeaders: DECLARED }));
    await click(dialogButton("Remove"));
    expect(uninstalledWith).toEqual([undefined]);
  });

  test("a key that outlived the connector is reported BY NAME, not swallowed", async () => {
    // The Configure page goes with the connector, so this notice is the last
    // surface on which a stranded key can be identified at all. A plural
    // "its stored credentials" naming none is the actionable half dropped.
    uninstallResult = async () => ({
      ok: true,
      scope: "workspace" as const,
      serverName: "com-acme-db-query",
      deletedSecretKeys: [],
      failedSecretKeys: ["acme.db_url"],
      secretDeleteError: "EACCES",
    });
    mounted = await open(installed({ secretHeaders: DECLARED }));
    await click(dialogButton("Remove"));
    expect(uninstalledWith).toHaveLength(1);
    expect(uninstalledWith[0]?.tone).toBe("error");
    expect(uninstalledWith[0]?.text).toContain("acme.db_url");
    expect(uninstalledWith[0]?.text).toContain("still stored");
    expect(uninstalledWith[0]?.text).toContain("EACCES");
  });

  test("a key kept for a sibling is named too, and not as a failure", async () => {
    // The dialog has already said this key would be deleted, so silence would
    // leave that standing as the last word. It is not the stranded case: the
    // key is still owned by an installed connector, so reporting it in the
    // destructive tone would make the safe outcome read as the failure.
    uninstallResult = async () => ({
      ok: true,
      scope: "workspace" as const,
      serverName: "com-acme-db-query",
      deletedSecretKeys: [],
      retainedSecretKeys: ["acme.db_url"],
    });
    mounted = await open(installed({ secretHeaders: DECLARED }));
    await click(dialogButton("Remove"));
    expect(uninstalledWith).toHaveLength(1);
    expect(uninstalledWith[0]?.tone).toBe("info");
    expect(uninstalledWith[0]?.text).toContain("acme.db_url");
    expect(uninstalledWith[0]?.text).toContain("was kept");
  });

  test("a failed uninstall keeps the dialog open with the reason", async () => {
    uninstallResult = async () => {
      throw new Error("connector is busy");
    };
    mounted = await open(installed({ secretHeaders: DECLARED }));
    await click(dialogButton("Remove"));
    expect(popup()?.textContent).toContain("connector is busy");
    expect(uninstalledWith).toEqual([]);
  });
});
