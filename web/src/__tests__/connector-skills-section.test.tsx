// ---------------------------------------------------------------------------
// ConnectorSkillsSection — the read-only list of skills a workspace's
// connectors put into the agent's context (Settings → Skills, workspace
// vantage). Lists through `listConnectorSkills`, reads a body through
// `readConnectorSkill` only when its row opens. bun:test + happy-dom.
// ---------------------------------------------------------------------------

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { realClient } from "../../test/setup";
import type * as ApiClient from "../api/client";
import type { ConnectorOverlaySkill, PublishedConnectorSkill } from "../api/client";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let nextOverlays: ConnectorOverlaySkill[] = [];
let nextPublished: PublishedConnectorSkill[] = [];
const listConnectorSkills = mock<typeof ApiClient.listConnectorSkills>(async () => ({
  overlays: nextOverlays,
  published: nextPublished,
}));
const readConnectorSkill = mock<typeof ApiClient.readConnectorSkill>(async (_ws, server, name) => ({
  kind: "published",
  body: `Body of ${server}/${name}.`,
}));

mock.module("../api/client", () => ({
  ...realClient,
  listConnectorSkills,
  readConnectorSkill,
}));

const React = await import("react");
const ReactDOMClient = await import("react-dom/client");
const { act } = await import("react");
const { ConnectorSkillsSection, connectorSkillGroups } = await import(
  "../pages/settings/ConnectorSkillsSection"
);

const ALWAYS: PublishedConnectorSkill = {
  server: "acme-docs",
  name: "house-style",
  description: "Formatting rules",
  uri: "skill://house-style/SKILL.md",
  loadingStrategy: "always",
  priority: 20,
  toolAffinity: ["acme-docs__*"],
  mechanism: "always",
};

const DYNAMIC: PublishedConnectorSkill = {
  server: "acme-docs",
  name: "publishing",
  description: "How to publish",
  uri: "skill://publishing/SKILL.md",
  loadingStrategy: "dynamic",
  priority: 60,
  toolAffinity: ["acme-docs__publish"],
  triggers: ["publish this"],
  mechanism: "tool_affinity",
};

const OVERLAY: ConnectorOverlaySkill = {
  server: "acme-mail",
  name: "mail-usage",
  description: "Mail guidance",
  source: "connector:acme-mail@v0.1.0",
  toolAffinity: ["acme-mail__*"],
};

let unmount: (() => void) | null = null;

type SectionProps = Parameters<typeof ConnectorSkillsSection>[0];

async function mount(
  plugin: Pick<SectionProps, "skills" | "address"> = {},
): Promise<HTMLDivElement> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = ReactDOMClient.createRoot(container);
  await act(async () => {
    root.render(
      React.createElement(ConnectorSkillsSection, {
        workspaceId: "ws_a",
        servers: ["acme-docs", "acme-mail"],
        ...plugin,
      }),
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
  unmount = () => {
    root.unmount();
    container.remove();
  };
  return container;
}

/** Let the body read and the markdown renderer finish inside `act`. */
function settle(): Promise<void> {
  return act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function click(el: Element | null | undefined): Promise<void> {
  return act(async () => {
    el?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await Promise.resolve();
  });
}

beforeEach(() => {
  unmount?.();
  unmount = null;
  nextOverlays = [];
  nextPublished = [];
  listConnectorSkills.mockClear();
  readConnectorSkill.mockClear();
});

describe("connectorSkillGroups", () => {
  const SERVERS = ["acme-docs", "acme-mail"];

  test("groups by server in name order and states how each skill loads", () => {
    const groups = connectorSkillGroups(
      { overlays: [OVERLAY], published: [DYNAMIC, ALWAYS] },
      SERVERS,
    );
    expect(groups.map((g) => g.server)).toEqual(["acme-docs", "acme-mail"]);
    const [docs, mail] = groups;
    expect(docs!.skills.map((s) => s.name)).toEqual(["house-style", "publishing"]);
    expect(docs!.skills[0]!.loads).toBe("Always on");
    // The plugin's own tool, by its short name: never the wire name.
    expect(docs!.skills[1]!.loads).toBe("When publish is used");
    expect(docs!.skills[1]!.details).toContain('triggers "publish this"');
    // Bound to every tool the plugin has.
    expect(mail!.skills[0]!.loads).toBe("On the first call to one of this plugin's tools");
    expect(mail!.skills[0]!.details).toEqual(["curated overlay", "connector:acme-mail@v0.1.0"]);
  });

  test("names only the tools a skill waits for, and the plugin's tools when it waits for all", () => {
    const some: PublishedConnectorSkill = {
      ...DYNAMIC,
      toolAffinity: ["acme-docs__publish", "acme-docs__draft"],
    };
    const all: PublishedConnectorSkill = {
      ...DYNAMIC,
      name: "all",
      toolAffinity: ["acme-docs__*"],
    };
    const [docs] = connectorSkillGroups({ overlays: [], published: [some, all] }, SERVERS);
    const loads = Object.fromEntries(docs!.skills.map((s) => [s.name, s.loads]));
    expect(loads.publishing).toBe("When publish or draft is used");
    expect(loads.all).toBe("When this plugin's tools are used");
    for (const text of Object.values(loads)) expect(text).not.toContain("__");
  });
});

describe("ConnectorSkillsSection", () => {
  test("says so when the plugin brings no skills", async () => {
    const container = await mount();
    expect(listConnectorSkills).toHaveBeenCalledWith("ws_a");
    expect(container.textContent).toContain("This plugin brings no skills.");
  });

  test("lists each server's skills without reading a body until a row opens", async () => {
    nextPublished = [ALWAYS, DYNAMIC];
    nextOverlays = [OVERLAY];
    const container = await mount();
    const text = container.textContent ?? "";
    expect(text).toContain("acme-docs");
    expect(text).toContain("acme-mail");
    expect(text).toContain("house-style");
    expect(text).toContain("Always on");
    expect(readConnectorSkill).not.toHaveBeenCalled();
    // Read-only: nothing on the section offers to change a skill.
    const labels = [...container.querySelectorAll("button")].map((b) => b.textContent ?? "");
    expect(labels.some((l) => /edit|delete|turn (on|off)/i.test(l))).toBe(false);

    const row = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("publishing"),
    );
    await click(row);
    await settle();
    expect(readConnectorSkill).toHaveBeenCalledWith("ws_a", "acme-docs", "publishing");
    expect(row?.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("Body of acme-docs/publishing.");
    expect(container.textContent).toContain("skill://publishing/SKILL.md");
  });

  test("two plugins' skills of one name on a shared connection: each page reads its own copy only", async () => {
    // The connection holds one overlay per name: the last one installed.
    nextOverlays = [
      {
        server: "acme-mail",
        name: "usage",
        description: "Guidance from wiki.",
        source: "plugin:wiki@acme-eu:usage",
        toolAffinity: ["acme-mail__*"],
      },
    ];
    const skills = [{ name: "usage", kind: "overlay", serverName: "acme-mail" }] as const;
    const rows = (scope: ParentNode) => [...scope.querySelectorAll("li")];

    // Another plugin lists the name and none of that copy, and so does one
    // whose address the owner's only starts with.
    for (const address of ["notes@acme", "wiki@acme"]) {
      const other = await mount({ skills, address });
      expect(rows(other).map((li) => li.textContent)).toEqual(["usage"]);
      expect(other.querySelector("li button")).toBeNull();
      await act(async () => unmount?.());
    }
    expect(readConnectorSkill).not.toHaveBeenCalled();

    const wiki = await mount({ skills, address: "wiki@acme-eu" });
    expect(rows(wiki)).toHaveLength(1);
    expect(wiki.textContent).toContain("Guidance from wiki.");
    await click(wiki.querySelector("li button"));
    await settle();
    expect(readConnectorSkill).toHaveBeenCalledWith("ws_a", "acme-mail", "usage");
    expect(wiki.textContent).toContain("plugin:wiki@acme-eu:usage");
    await act(async () => unmount?.());
    unmount = null;
  });

  test("a connector no record names shows the overlays its listing names, whatever their provenance", async () => {
    nextOverlays = [OVERLAY];
    const container = await mount({
      skills: [{ name: "mail-usage", kind: "overlay", serverName: "acme-mail" }],
    });
    expect(container.textContent).toContain("Mail guidance");
    expect(container.querySelector("li button")).not.toBeNull();
  });

  test("shows a read failure on the row", async () => {
    nextPublished = [ALWAYS];
    readConnectorSkill.mockImplementationOnce(async () => {
      throw new Error("acme-docs did not return house-style.");
    });
    const container = await mount();
    const row = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("house-style"),
    );
    await click(row);
    await settle();
    expect(container.textContent).toContain("did not return house-style");
  });
});
