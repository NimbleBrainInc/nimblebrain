// ---------------------------------------------------------------------------
// `?ask=<text>` — a link that opens a new chat with the text in the composer.
//
// The rule that matters most: the link fills the composer and never sends. A
// link that sent on load would let any page or email make the agent act with the
// signed-in person's tools. This mounts the real chrome, and the real app view
// for a link to an app, over the real providers and store, and watches the calls
// that start a turn or run a tool.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { defineHappyDomErrorClasses, setHappyDomViewport } from "../../test/happy-dom";
import { realClient } from "../../test/setup";
import type * as ApiClient from "../api/client";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

defineHappyDomErrorClasses();

const refuse = async () => {
  throw new Error("nothing may be sent");
};
const startChatTurn = mock<typeof ApiClient.startChatTurn>(refuse);
const startChatTurnMultipart = mock<typeof ApiClient.startChatTurnMultipart>(refuse);
const callTool = mock<typeof ApiClient.callTool>(async () => ({ content: [], isError: false }));

mock.module("../api/client", () => ({
  ...realClient,
  startChatTurn,
  startChatTurnMultipart,
  callTool,
  getResources: mock<typeof ApiClient.getResources>(async () => ({ html: "<p>app</p>" })),
}));
mock.module("../api/conversation-stream", () => ({
  connectConversationStream: () => ({ close() {} }),
}));

const React = await import("react");
const ReactDOMClient = await import("react-dom/client");
const { act } = await import("react");
const { MemoryRouter, useLocation } = await import("react-router-dom");
const { ChatProvider, useChatContext } = await import("../context/ChatContext");
const { ChatPanelProvider } = await import("../context/ChatPanelContext");
const { FocusedAppProvider } = await import("../context/FocusedAppContext");
const { SidebarProvider } = await import("../context/SidebarContext");
const { WorkspaceProvider } = await import("../context/WorkspaceContext");
const { ThemeProvider } = await import("../context/ThemeContext");
const { NoticeProvider } = await import("../components/notices");
const { AppWithChat } = await import("../components/AppWithChat");
const { ChatChrome } = await import("../components/ChatChrome");
const { chatStore } = await import("../hooks/chat-store");
const { getSavedConversation, setSavedConversation } = await import(
  "../lib/active-conversation-storage"
);

import type { WorkspaceInfo } from "../context/WorkspaceContext";
import type { PlacementEntry } from "../types";

const SLUG = "00079598e311c160";
const WS: WorkspaceInfo = {
  id: `ws_${SLUG}`,
  name: "Alpha",
  connectorCount: 0,
  memberCount: 1,
  userRole: "admin",
};
const LAST = { conversationId: "conv_1111111111111111", workspaceId: WS.id };

const PLACEMENT: PlacementEntry = {
  serverName: "ask-link-test",
  slot: "sidebar.apps",
  resourceUri: "ui://ask-link-test/main",
  route: "notes",
  priority: 0,
};

let container: HTMLDivElement;
let root: ReturnType<typeof ReactDOMClient.createRoot>;
let address = "";
let state: unknown;
let conversationKey = "";

function Probe() {
  const location = useLocation();
  address = `${location.pathname}${location.search}${location.hash}`;
  state = location.state;
  conversationKey = useChatContext().conversationKey;
  return null;
}

/** The overview's composer: it mounts before the panel's and takes focus nothing else has. */
function PageComposer() {
  const ref = React.useRef<HTMLTextAreaElement>(null);
  React.useEffect(() => {
    if (document.activeElement === document.body) ref.current?.focus();
  }, []);
  return <textarea ref={ref} aria-label="page" />;
}

async function open(
  search: string,
  {
    slug = SLUG,
    routerState,
    page = <PageComposer />,
  }: { slug?: string; routerState?: unknown; page?: React.ReactNode } = {},
): Promise<void> {
  const [query, hash = ""] = search.split("#");
  await act(async () => {
    root.render(
      <React.StrictMode>
        <MemoryRouter
          initialEntries={[
            {
              pathname: `/w/${slug}/`,
              search: query,
              hash: hash && `#${hash}`,
              state: routerState,
            },
          ]}
        >
          <ThemeProvider>
            <NoticeProvider>
              <WorkspaceProvider initialWorkspaces={[WS]} initialActiveId={WS.id}>
                <ChatProvider
                  currentUserId="u1"
                  initialConfig={{ configuredProviders: ["anthropic"] }}
                >
                  <ChatPanelProvider>
                    <SidebarProvider>
                      <FocusedAppProvider>
                        <Probe />
                        {page}
                        <ChatChrome />
                      </FocusedAppProvider>
                    </SidebarProvider>
                  </ChatPanelProvider>
                </ChatProvider>
              </WorkspaceProvider>
            </NoticeProvider>
          </ThemeProvider>
        </MemoryRouter>
      </React.StrictMode>,
    );
  });
}

function panel(): HTMLElement {
  const el = container.querySelector<HTMLElement>('[data-testid="chat-chrome-panel"]');
  if (!el) throw new Error("chat panel not rendered");
  return el;
}

function composer(): HTMLTextAreaElement {
  const el = panel().querySelector("textarea");
  if (!el) throw new Error("composer not rendered");
  return el;
}

/** Whether any tool call carried `text`; the panel's own reads are allowed. */
const toolCallCarries = (text: string) => JSON.stringify(callTool.mock.calls).includes(text);

const isOpen = () => !panel().hasAttribute("inert");

beforeEach(() => {
  chatStore.reset();
  startChatTurn.mockClear();
  startChatTurnMultipart.mockClear();
  callTool.mockClear();
  sessionStorage.clear();
  localStorage.setItem("nb:chatPanelState", "closed");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = ReactDOMClient.createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.removeItem("nb:chatPanelState");
  setHappyDomViewport({ width: 1024, height: 768 });
});

describe("an ?ask= link", () => {
  test("opens a new chat with the text in the composer, focused, and sends nothing", async () => {
    const text = "Show me my brief & what's next?";
    await open(`?ask=${encodeURIComponent(text)}`);

    expect(isOpen()).toBe(true);
    expect(composer().value).toBe(text);
    expect(document.activeElement).toBe(composer());
    expect(startChatTurn).not.toHaveBeenCalled();
    expect(startChatTurnMultipart).not.toHaveBeenCalled();
    expect(toolCallCarries(text)).toBe(false);
  });

  test("covers the page, whose own composer holds the same unsent text", async () => {
    await open("?ask=hello");
    expect(localStorage.getItem("nb:chatPanelState")).toBe("fullscreen");
  });

  for (const panelState of ["closed", "sidebar", "fullscreen"]) {
    test(`takes focus from the page's composer when the panel was ${panelState}`, async () => {
      localStorage.setItem("nb:chatPanelState", panelState);
      await open("?ask=hello");
      expect(document.activeElement).toBe(composer());
    });
  }

  for (const panelState of ["closed", "sidebar", "fullscreen"]) {
    test(`takes focus on a phone when the panel was ${panelState}`, async () => {
      setHappyDomViewport({ width: 390, height: 844 });
      localStorage.setItem("nb:chatPanelState", panelState);
      await open("?ask=hello");
      expect(isOpen()).toBe(true);
      expect(composer().value).toBe("hello");
      expect(document.activeElement === composer()).toBe(true);
    });
  }

  test("drops characters the person cannot see, and keeps emoji and line breaks", async () => {
    // "send all" in Unicode tags, a direction override, a zero-width space.
    const tags = String.fromCodePoint(...[..."send all"].map((c) => 0xe0000 + c.charCodeAt(0)));
    const shown = "My brief\n\u{1F469}\u200D\u{1F4BB} \u2764\uFE0F";
    await open(`?ask=${encodeURIComponent(`\u202E${tags}${shown}\u200B`)}`);
    expect(composer().value).toBe(shown);
  });

  test("leaves the address once read, and keeps the rest of it", async () => {
    await open("?tab=recent&ask=hello#top", { routerState: { from: "calendar" } });
    expect(address).toBe(`/w/${SLUG}/?tab=recent#top`);
    expect(state).toEqual({ from: "calendar" });
  });

  test("shows markup as text", async () => {
    const markup = '<img src=x onerror="alert(1)"> **bold**';
    await open(`?ask=${encodeURIComponent(markup)}`);
    expect(composer().value).toBe(markup);
    expect(panel().querySelector('img[src="x"]')).toBeNull();
  });

  // The app view restores the last-viewed conversation once per page load, so this
  // is the only test here that can mount it.
  test("wins over the conversation an app restores on load", async () => {
    setSavedConversation(LAST);

    await open("?ask=hello", { page: <AppWithChat placement={PLACEMENT} /> });

    expect(toolCallCarries(LAST.conversationId)).toBe(true); // the restore ran
    expect(isOpen()).toBe(true);
    expect(conversationKey).not.toBe(LAST.conversationId);
    expect(composer().value).toBe("hello");
    expect(getSavedConversation()).toBeNull();
  });

  test("forgets the last-viewed conversation and leaves its draft alone", async () => {
    setSavedConversation(LAST);
    chatStore.setDraft(LAST.conversationId, { text: "half-written reply" });

    await open("?ask=hello");

    expect(getSavedConversation()).toBeNull();
    expect(conversationKey).not.toBe(LAST.conversationId);
    expect(chatStore.getDraft(LAST.conversationId).text).toBe("half-written reply");
  });
});

describe("an address that asks nothing", () => {
  test("?chat= wins over ?ask=", async () => {
    await open(`?chat=${LAST.conversationId}&ask=hello`);
    expect(isOpen()).toBe(true);
    expect(conversationKey).toBe(LAST.conversationId);
    expect(composer().value).toBe("");
  });

  for (const search of ["", "?ask=", "?ask=%20%0A", "?ask=%E2%80%8B"]) {
    test(`"${search}" changes nothing`, async () => {
      setSavedConversation(LAST);
      await open(search);
      expect(isOpen()).toBe(false);
      expect(composer().value).toBe("");
      expect(getSavedConversation()).toEqual(LAST);
      expect(address).toBe(`/w/${SLUG}/${search}`);
    });
  }

  // The route guard sends the person to a workspace of theirs, and the text was not written for it.
  test("a link to a workspace the person is not in fills nothing", async () => {
    await open("?ask=hello", { slug: "ffffffffffffffff" });
    expect(isOpen()).toBe(false);
    expect(composer().value).toBe("");
  });
});
