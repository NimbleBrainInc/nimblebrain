// ---------------------------------------------------------------------------
// Chat plugin labels — the timeline names the plugin behind a call or skill.
//
// Pins:
//   1. A workspace connector's call (`gmail__send`) carries its plugin's label.
//   2. A personal connector's call (`my_gmail__send`) carries the caller's own
//      plugin, with the person badge titled "Yours" — never the workspace's
//      same-named plugin.
//   3. A kernel tool (`nb__search`) and a server the listing lacks render with
//      no label, as they did before attribution.
//   4. A plugin request (`nb__request_plugin`, or `nb__manage_tools`
//      `request_plugin` in an older conversation) reads "Asked to use" with
//      the requested plugin's label, not the tool or server name.
//   5. A loaded skill that comes with a plugin is labeled with it: in the
//      ledger line, and on the `nb__use_skill` / `skills__activate` call that
//      loads or un-mutes it. An authored skill is not.
//
// The listing is provided straight through `ChatPluginsContext`, so no fetch
// runs. Rendering goes through react-dom/client and the DOM is walked by tag +
// classList, as the BlockTimeline and LedgerLine suites do (happy-dom's
// selector engine throws on these class names).
// ---------------------------------------------------------------------------

import { describe, expect, test } from "bun:test";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const React = await import("react");
const ReactDOMClient = await import("react-dom/client");
const { act } = await import("react");
const { MemoryRouter } = await import("react-router-dom");
const { BlockTimeline } = await import("../components/BlockTimeline");
const { LedgerLine } = await import("../components/LedgerLine");
const { ChatPluginsContext } = await import("../context/ChatPluginsContext");
type ContentBlock = import("../hooks/chat-store").ContentBlock;
type SkillsLoadedContext = import("../hooks/chat-store").SkillsLoadedContext;
type Plugin = import("../_generated/platform-schemas/plugins").Plugin;

function plugin(kind: "workspace" | "person", serverName: string, displayName: string): Plugin {
  return {
    id: `${kind}:${serverName}`,
    displayName,
    owner: { kind },
    granted: true,
    servers: [{ serverName, status: "ready", account: null }],
    skills: [],
    apps: [],
  };
}

const WORKSPACE_GMAIL: Plugin = {
  ...plugin("workspace", "gmail", "Team Gmail"),
  skills: [
    { name: "drafting", kind: "published", serverName: "gmail" },
    { name: "gmail", kind: "overlay", serverName: "gmail" },
  ],
};
const PERSONAL_GMAIL: Plugin = {
  ...plugin("person", "gmail", "My Gmail"),
  skills: [{ name: "gmail", kind: "overlay", serverName: "gmail" }],
};
/** A skill installed on its own: a plugin with no server, whose skill loads from its owner's pool. */
const NOTES: Plugin = {
  id: "workspace:plugin:notes@acme",
  displayName: "Notes",
  address: "notes@acme",
  owner: { kind: "workspace" },
  granted: true,
  servers: [],
  skills: [
    {
      name: "notes",
      kind: "unbound",
      loadsAs: "plugin:notes@acme:notes",
      id: "/work/plugin-skills/notes@acme/notes.md",
    },
  ],
  apps: [],
};
const PLUGINS: Plugin[] = [WORKSPACE_GMAIL, PERSONAL_GMAIL, NOTES];

function byClass(root: Element, cls: string): Element[] {
  return Array.from(root.getElementsByTagName("*")).filter((el) => el.classList.contains(cls));
}

function call(id: string, name: string, input: Record<string, unknown> = {}): ContentBlock {
  return {
    type: "tool",
    toolCalls: [
      {
        id,
        name,
        status: "done",
        input,
        result: { content: [{ type: "text", text: "ok" }], isError: false },
        ms: 5,
      },
    ],
  };
}

interface Label {
  name: string;
  owner: string | null;
  yoursTitle: string | null;
}

/**
 * Render `node` under the listing and read every plugin label it shows, after
 * opening its disclosure when `open` is set.
 */
async function labelsIn(
  node: React.ReactElement,
  open = false,
  plugins: Plugin[] = PLUGINS,
): Promise<Label[]> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = ReactDOMClient.createRoot(container);
  await act(async () => {
    root.render(
      React.createElement(
        ChatPluginsContext.Provider,
        { value: plugins },
        React.createElement(MemoryRouter, null, node),
      ),
    );
  });
  if (open) {
    const head = byClass(container, "disclosure__head")[0] as HTMLElement;
    await act(async () => {
      head.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  }
  const labels = byClass(container, "plugin-label").map((el) => ({
    name: byClass(el, "plugin-label__name")[0]?.textContent ?? "",
    owner: el.getAttribute("data-owner"),
    yoursTitle: byClass(el, "plugin-label__yours")[0]?.getAttribute("title") ?? null,
  }));
  await act(async () => {
    root.unmount();
  });
  container.remove();
  return labels;
}

function timeline(blocks: ContentBlock[]) {
  return React.createElement(BlockTimeline, {
    blocks,
    isCurrentMessage: false,
    streamingState: null,
    displayDetail: "balanced",
  });
}

describe("plugin labels on tool calls", () => {
  test("a workspace connector's call names its workspace plugin", async () => {
    expect(await labelsIn(timeline([call("t1", "gmail__send")]))).toEqual([
      { name: "Team Gmail", owner: "workspace", yoursTitle: null },
    ]);
  });

  test("a personal connector's call names the caller's own plugin, badged Yours", async () => {
    expect(await labelsIn(timeline([call("t1", "my_gmail__send")]))).toEqual([
      { name: "My Gmail", owner: "person", yoursTitle: "Yours" },
    ]);
  });

  test("a kernel tool has no plugin label", async () => {
    expect(await labelsIn(timeline([call("t1", "nb__search", { query: "acme" })]))).toEqual([]);
  });

  test("a server the listing does not have has no plugin label", async () => {
    expect(await labelsIn(timeline([call("t1", "slack__post")]))).toEqual([]);
  });

  test("a phase mixing plugins labels each row, not the chip", async () => {
    const blocks = [call("t1", "gmail__send"), call("t2", "my_gmail__send")];
    // Closed: no one plugin is true of the whole phase, so the chip names none.
    expect(await labelsIn(timeline(blocks))).toEqual([]);
    // Open: each row names its own.
    expect(await labelsIn(timeline(blocks), true)).toEqual([
      { name: "Team Gmail", owner: "workspace", yoursTitle: null },
      { name: "My Gmail", owner: "person", yoursTitle: "Yours" },
    ]);
  });

  test("one group of mixed calls labels each call that has a plugin", async () => {
    const search = call("t1", "nb__search", { scope: "tools", query: "gmail" });
    const send = call("t2", "gmail__send");
    if (search.type !== "tool" || send.type !== "tool") throw new Error("unreachable");
    const group: ContentBlock = {
      type: "tool",
      toolCalls: [...search.toolCalls, ...send.toolCalls],
    };
    expect(await labelsIn(timeline([group]))).toEqual([]);
    expect(await labelsIn(timeline([group]), true)).toEqual([
      { name: "Team Gmail", owner: "workspace", yoursTitle: null },
    ]);
  });

  test("a plugin request reads as asking to use the plugin, labeled with it, never by server name", async () => {
    const blocks = [call("t1", "nb__request_plugin", { plugin: "gmail" })];
    expect(await labelsIn(timeline(blocks))).toEqual([
      { name: "My Gmail", owner: "person", yoursTitle: "Yours" },
    ]);
    // A request an older conversation recorded on nb__manage_tools reads the same.
    const recorded = [call("t1", "nb__manage_tools", { request_plugin: "gmail" })];
    expect(await labelsIn(timeline(recorded))).toEqual([
      { name: "My Gmail", owner: "person", yoursTitle: "Yours" },
    ]);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = ReactDOMClient.createRoot(container);
    await act(async () => {
      root.render(
        React.createElement(
          ChatPluginsContext.Provider,
          { value: PLUGINS },
          React.createElement(MemoryRouter, null, timeline(blocks)),
        ),
      );
    });
    const head = byClass(container, "disclosure__head")[0]?.textContent ?? "";
    await act(async () => {
      root.unmount();
    });
    container.remove();
    expect(head).toContain("Asked to use");
    expect(head).not.toContain("request plugin");
    expect(head).not.toContain("· gmail");
  });

  test("a call that loads a plugin's skill is labeled with that plugin", async () => {
    expect(
      await labelsIn(timeline([call("t1", "nb__use_skill", { name: "connector:gmail:drafting" })])),
    ).toEqual([{ name: "Team Gmail", owner: "workspace", yoursTitle: null }]);
  });

  test("a call that loads a skill bound to no server is labeled by the name its listing says it loads under", async () => {
    expect(
      await labelsIn(timeline([call("t1", "nb__use_skill", { name: "plugin:notes@acme:notes" })])),
    ).toEqual([{ name: "Notes", owner: "workspace", yoursTitle: null }]);
    // The skill's own short name is an authored skill's to use.
    expect(await labelsIn(timeline([call("t1", "nb__use_skill", { name: "notes" })]))).toEqual([]);
  });

  test("a bound skill is the workspace plugin's by its plain name and the caller's own by its my_ source", async () => {
    const [shared] = await labelsIn(timeline([call("t1", "nb__use_skill", { name: "gmail" })]));
    expect(shared).toMatchObject({ name: "Team Gmail", owner: "workspace" });
    const [own] = await labelsIn(
      timeline([call("t1", "nb__use_skill", { name: "my_gmail:gmail" })]),
    );
    expect(own).toMatchObject({ name: "My Gmail", owner: "person" });
    // A published skill is a workspace connection's, never the caller's own
    // connection of the same server, which is listed under `my_` only.
    expect(
      await labelsIn(timeline([call("t1", "nb__use_skill", { name: "connector:gmail:gmail" })])),
    ).toEqual([{ name: "Team Gmail", owner: "workspace", yoursTitle: null }]);
    // A name that names no connection of the caller's is no plugin's.
    expect(
      await labelsIn(timeline([call("t1", "nb__use_skill", { name: "my_notes:gmail" })])),
    ).toEqual([]);
  });

  test("with only the caller's own plugin listed, a workspace skill's name is no plugin's", async () => {
    // The workspace's Gmail is not in the listing, so nothing may fall to the
    // caller's own Gmail, whose overlay shares the server and the skill name.
    const own = [PERSONAL_GMAIL];
    for (const name of ["gmail", "connector:gmail:gmail"]) {
      expect(await labelsIn(timeline([call("t1", "nb__use_skill", { name })]), false, own)).toEqual(
        [],
      );
    }
    const skills: SkillsLoadedContext = {
      skills: [
        {
          id: "skill://gmail/gmail/SKILL.md",
          name: "gmail",
          connector: "gmail",
          scope: "provided",
          tokens: 300,
          loadedBy: "tool_affinity",
          reason: "tool-affinity matched gmail__*",
        },
      ],
      totalTokens: 300,
    };
    expect(await labelsIn(React.createElement(LedgerLine, { skills }), false, own)).toEqual([]);
    // Its own name still finds it.
    expect(
      await labelsIn(
        timeline([call("t1", "nb__use_skill", { name: "my_gmail:gmail" })]),
        false,
        own,
      ),
    ).toMatchObject([{ name: "My Gmail", owner: "person" }]);
  });
});

describe("plugin labels on loaded skills", () => {
  test("un-muting a plugin's skill is labeled with that plugin", async () => {
    expect(
      await labelsIn(
        timeline([call("t1", "skills__activate", { id: "connector:gmail:drafting" })]),
      ),
    ).toEqual([{ name: "Team Gmail", owner: "workspace", yoursTitle: null }]);
  });

  test("a skill that comes with a plugin is labeled with it", async () => {
    const skills: SkillsLoadedContext = {
      skills: [
        {
          id: "skill://gmail/drafting/SKILL.md",
          name: "drafting",
          connector: "gmail",
          scope: "provided",
          tokens: 300,
          loadedBy: "tool_affinity",
          reason: "tool-affinity matched gmail__*",
        },
      ],
      totalTokens: 300,
    };
    expect(await labelsIn(React.createElement(LedgerLine, { skills }))).toEqual([
      { name: "Team Gmail", owner: "workspace", yoursTitle: null },
    ]);
  });

  test("a skill bound to no server is labeled with its plugin, in the line and in its row", async () => {
    type Loaded = SkillsLoadedContext["skills"][number];
    const loaded = (name: string, id: string, scope: Loaded["scope"]): Loaded => ({
      id,
      name,
      scope,
      tokens: 120,
      loadedBy: "trigger",
      reason: 'trigger matched "take notes"',
    });
    const notes = loaded(
      "plugin:notes@acme:notes",
      "/work/plugin-skills/notes@acme/notes.md",
      "provided",
    );
    const label = { name: "Notes", owner: "workspace", yoursTitle: null };
    // One skill: the line itself names its plugin.
    expect(
      await labelsIn(
        React.createElement(LedgerLine, { skills: { skills: [notes], totalTokens: 120 } }),
      ),
    ).toEqual([label]);
    // Several: each row does, and an authored skill named like the plugin's
    // skill is not taken for it.
    const authored = loaded("notes", "skills/notes.md", "workspace");
    expect(
      await labelsIn(
        React.createElement(LedgerLine, {
          skills: { skills: [notes, authored], totalTokens: 240 },
        }),
        true,
      ),
    ).toEqual([label]);
  });

  test("a plugin both the workspace and the viewer installed is labeled by the copy that loaded", async () => {
    const copy = (id: string, owner: Plugin["owner"], file: string): Plugin => ({
      ...NOTES,
      id,
      owner,
      skills: [{ name: "notes", kind: "unbound", loadsAs: "plugin:notes@acme:notes", id: file }],
    });
    const theirs = copy(
      NOTES.id,
      { kind: "workspace" },
      "/work/workspaces/ws/plugin-skills/notes@acme/notes.md",
    );
    const mine = copy(
      "person:plugin:notes@acme",
      { kind: "person" },
      "/work/users/pat/plugin-skills/notes@acme/notes.md",
    );
    const both = [theirs, mine];
    const row = (id: string): SkillsLoadedContext["skills"][number] => ({
      id,
      name: "plugin:notes@acme:notes",
      scope: "provided",
      tokens: 120,
      loadedBy: "always",
      reason: "always-on",
    });
    const owners = async (node: React.ReactElement) =>
      (await labelsIn(node, false, both)).map((l) => l.owner);
    // The skills line records the file that loaded, which says whose copy it is.
    for (const [plugin, owner] of [
      [mine, "person"],
      [theirs, "workspace"],
    ] as const) {
      const skills = { skills: [row(plugin.skills[0]?.id ?? "")], totalTokens: 120 };
      expect(await owners(React.createElement(LedgerLine, { skills }))).toEqual([owner]);
    }
    // A call names only the skill, and the viewer's own loads in place of the workspace's.
    expect(
      await owners(timeline([call("t1", "nb__use_skill", { name: "plugin:notes@acme:notes" })])),
    ).toEqual(["person"]);

    // The viewer has since removed their copy: a row that recorded its file is
    // not handed to the workspace's plugin, which brought another file.
    const removed = { skills: [row(mine.skills[0]?.id ?? "")], totalTokens: 120 };
    expect(
      await labelsIn(React.createElement(LedgerLine, { skills: removed }), false, [theirs]),
    ).toEqual([]);
  });

  test("a row whose plugin is not listed reads as a plugin's skill, not a connector's", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = ReactDOMClient.createRoot(container);
    const skills: SkillsLoadedContext = {
      skills: [
        {
          id: "/work/users/pat/plugin-skills/gone@acme/notes.md",
          name: "plugin:gone@acme:notes",
          scope: "provided",
          tokens: 120,
          loadedBy: "always",
          reason: "always-on",
        },
      ],
      totalTokens: 120,
    };
    await act(async () => {
      root.render(
        React.createElement(
          ChatPluginsContext.Provider,
          { value: PLUGINS },
          React.createElement(MemoryRouter, null, React.createElement(LedgerLine, { skills })),
        ),
      );
    });
    await act(async () => {
      (byClass(container, "disclosure__head")[0] as HTMLElement).dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
    });
    expect(byClass(container, "plugin-label")).toEqual([]);
    expect(byClass(container, "ledger-line__scope").map((el) => el.textContent)).toEqual([
      "plugin",
    ]);
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  test("an authored skill has no plugin label", async () => {
    const skills: SkillsLoadedContext = {
      skills: [
        {
          id: "skills/drafting.md",
          name: "drafting",
          scope: "workspace",
          tokens: 300,
          loadedBy: "always",
          reason: "always-on",
        },
      ],
      totalTokens: 300,
    };
    expect(await labelsIn(React.createElement(LedgerLine, { skills }))).toEqual([]);
  });
});
