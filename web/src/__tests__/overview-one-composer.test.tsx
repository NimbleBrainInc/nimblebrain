// ---------------------------------------------------------------------------
// Overview One-Composer Law & launcher draft isolation.
//
// Mounts the real `WorkspaceOverviewPage`, `ChatToggle`, and `ChatChrome` over
// the real `ChatProvider` + `ChatPanelProvider` + `chatStore` on `/w/:slug` to
// verify:
//   1. `isWorkspaceOverviewPath` matches only workspace overview routes.
//   2. Every open/collapse path on Overview transitions cleanly between closed
//      and fullscreen (palette toggle, OpenBridge `openPanel(id)`, `?chat=`
//      exit fullscreen, Chat button, `⌘J`, `⇧⌘O`, and arriving from an app with
//      the sidebar docked).
//   3. Restoring fullscreen persisted on Overview makes the covered launcher
//      `inert` and transfers focus to the visible fullscreen composer.
//   4. Sending from Overview preserves the panel's own unsent draft (text and
//      attachments), and navigating away from and back to Overview preserves
//      Overview's own unfinished draft (text and attachments), per workspace.
//   5. Out-of-order conversation starts never let an older request steal focus
//      from a newer conversation.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { defineHappyDomErrorClasses, setHappyDomViewport } from "../../test/happy-dom";
import { realClient } from "../../test/setup";
import type * as ApiClient from "../api/client";
import type * as ConversationStream from "../api/conversation-stream";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

defineHappyDomErrorClasses();

type StartResolver = {
  text: string;
  resolve: (value: { conversationId: string }) => void;
};
let pendingStarts: StartResolver[] = [];
let autoResolveStarts = true;
let startSeq = 0;

const startChatTurn = mock<typeof ApiClient.startChatTurn>(async (req) => {
  if (autoResolveStarts) {
    startSeq += 1;
    return { conversationId: req.conversationId ?? `conv_${startSeq}` };
  }
  return new Promise<{ conversationId: string }>((resolve) => {
    pendingStarts.push({ text: req.message, resolve });
  });
});

const startChatTurnMultipart = mock<typeof ApiClient.startChatTurnMultipart>(async (req) => {
  if (autoResolveStarts) {
    startSeq += 1;
    return { conversationId: req.conversationId ?? `conv_${startSeq}` };
  }
  return new Promise<{ conversationId: string }>((resolve) => {
    pendingStarts.push({ text: req.message, resolve });
  });
});

const callTool = mock<typeof ApiClient.callTool>(async (server, tool, args) => {
  if (server === "conversations" && tool === "get") {
    const id = (args as { id?: string } | undefined)?.id ?? "conv_loaded";
    const conv = {
      metadata: { id, title: `Title ${id}` },
      totalMessages: 1,
      messages: [{ role: "user", content: `History for ${id}`, timestamp: "2026-01-05T09:00:00Z" }],
    };
    return {
      content: [{ type: "text", text: JSON.stringify(conv) }],
      structuredContent: conv,
      isError: false,
    };
  }
  return { content: [], isError: false };
});

const connectConversationStream = mock<typeof ConversationStream.connectConversationStream>(() => ({
  close() {},
}));

mock.module("../api/client", () => ({
  ...realClient,
  startChatTurn,
  startChatTurnMultipart,
  callTool,
  getWorkspaceBriefing: mock(async () => null),
  getConversationStarters: mock(async () => []),
  listRecentConversations: mock(async () => []),
  listPendingRuns: mock(async () => []),
}));
mock.module("../api/conversation-stream", () => ({ connectConversationStream }));

const ReactDOMClient = await import("react-dom/client");
const { act } = await import("react");
const { MemoryRouter, Route, Routes, useNavigate } = await import("react-router-dom");
const { ChatProvider, useChatContext } = await import("../context/ChatContext");
const { ChatPanelProvider, useChatPanelContext } = await import("../context/ChatPanelContext");
const { FocusedAppProvider } = await import("../context/FocusedAppContext");
const { SidebarProvider } = await import("../context/SidebarContext");
const { WorkspaceProvider } = await import("../context/WorkspaceContext");
const { ChatChrome } = await import("../components/ChatChrome");
const { ChatToggle } = await import("../components/shell/ChatToggle");
const { WorkspaceOverviewPage } = await import("../pages/WorkspaceOverviewPage");
const { chatStore } = await import("../hooks/chat-store");
const { isWorkspaceOverviewPath } = await import("../lib/workspace-slug");

import type { WorkspaceInfo } from "../context/WorkspaceContext";

const SLUG_A = "00079598e311c160";
const SLUG_B = "001c32f121060ff3";
const WS_A: WorkspaceInfo = {
  id: `ws_${SLUG_A}`,
  name: "Alpha",
  connectorCount: 0,
  memberCount: 1,
  userRole: "admin",
};
const WS_B: WorkspaceInfo = {
  id: `ws_${SLUG_B}`,
  name: "Bravo",
  connectorCount: 0,
  memberCount: 1,
  userRole: "admin",
};

let container: HTMLDivElement | null = null;
let root: ReturnType<typeof ReactDOMClient.createRoot> | null = null;
let nav: ReturnType<typeof useNavigate>;
let panelCtx: ReturnType<typeof useChatPanelContext>;
let chatCtx: ReturnType<typeof useChatContext>;

function Probe() {
  nav = useNavigate();
  panelCtx = useChatPanelContext();
  chatCtx = useChatContext();
  return null;
}

async function mountApp(initialEntry = `/w/${SLUG_A}/`, currentUserId = "u1"): Promise<void> {
  const c = document.createElement("div");
  document.body.appendChild(c);
  const r = ReactDOMClient.createRoot(c);
  container = c;
  root = r;
  await act(async () => {
    r.render(
      <MemoryRouter initialEntries={[initialEntry]}>
        <WorkspaceProvider initialWorkspaces={[WS_A, WS_B]} initialActiveId={WS_A.id}>
          <ChatProvider
            currentUserId={currentUserId}
            initialConfig={{ configuredProviders: ["anthropic"] }}
          >
            <ChatPanelProvider>
              <SidebarProvider>
                <FocusedAppProvider>
                  <Probe />
                  <ChatToggle />
                  <Routes>
                    <Route path="/w/:slug" element={<WorkspaceOverviewPage />} />
                    <Route
                      path="/w/:slug/app/notes"
                      element={<div data-testid="notes">Notes</div>}
                    />
                  </Routes>
                  <ChatChrome />
                </FocusedAppProvider>
              </SidebarProvider>
            </ChatPanelProvider>
          </ChatProvider>
        </WorkspaceProvider>
      </MemoryRouter>,
    );
  });
}

function panelEl(): HTMLElement {
  const el = container?.querySelector<HTMLElement>('[data-testid="chat-chrome-panel"]');
  if (!el) throw new Error("chat panel not rendered");
  return el;
}

function panelTextarea(): HTMLTextAreaElement {
  const el = panelEl().querySelector("textarea");
  if (!el) throw new Error("panel textarea not rendered");
  return el;
}

function overviewEl(): HTMLElement {
  const el = container?.querySelector<HTMLElement>('[data-testid="workspace-overview-page"]');
  if (!el) throw new Error("overview page not rendered");
  return el;
}

function overviewTextarea(): HTMLTextAreaElement {
  const el = container?.querySelector<HTMLTextAreaElement>(
    '[data-testid="workspace-overview-ask"] textarea',
  );
  if (!el) throw new Error("overview textarea not rendered");
  return el;
}

function toggleButton(): HTMLButtonElement {
  const el = container?.querySelector<HTMLButtonElement>('[data-testid="chat-chrome-open-button"]');
  if (!el) throw new Error("toggle button not rendered");
  return el;
}

const win = window;

async function press(key: string, init: KeyboardEventInit = {}): Promise<void> {
  await act(async () => {
    document.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, ...init }));
  });
}

async function typeInto(textarea: HTMLTextAreaElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(textarea, value);
    textarea.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
}

async function submitEnter(textarea: HTMLTextAreaElement): Promise<void> {
  await act(async () => {
    textarea.dispatchEvent(
      new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
  });
}

beforeEach(() => {
  chatStore.reset();
  pendingStarts = [];
  autoResolveStarts = true;
  startSeq = 0;
  startChatTurn.mockClear();
  startChatTurnMultipart.mockClear();
  callTool.mockClear();
  connectConversationStream.mockClear();
  localStorage.setItem("nb:chatPanelState", "closed");
  setHappyDomViewport({ width: 1280, height: 800 });
  (document.activeElement as HTMLElement | null)?.blur?.();
});

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  localStorage.removeItem("nb:chatPanelState");
});

describe("isWorkspaceOverviewPath", () => {
  test("matches /w/<slug> with or without trailing slash and rejects sub-routes", () => {
    expect(isWorkspaceOverviewPath(`/w/${SLUG_A}`)).toBe(true);
    expect(isWorkspaceOverviewPath(`/w/${SLUG_A}/`)).toBe(true);
    expect(isWorkspaceOverviewPath(`/w/${SLUG_A}/app/notes`)).toBe(false);
    expect(isWorkspaceOverviewPath(`/w/${SLUG_A}/overview`)).toBe(false);
    expect(isWorkspaceOverviewPath("/")).toBe(false);
    expect(isWorkspaceOverviewPath("/w/")).toBe(false);
  });
});

describe("Overview One-Composer Law — shell transitions", () => {
  test("arriving on Overview with sidebar docked collapses chat to closed", async () => {
    localStorage.setItem("nb:chatPanelState", "sidebar");
    await mountApp(`/w/${SLUG_A}/app/notes`);
    expect(panelCtx.panelState).toBe("sidebar");

    await act(async () => nav(`/w/${SLUG_A}/`));
    expect(panelCtx.panelState).toBe("closed");
    expect(panelEl().hasAttribute("inert")).toBe(true);
    expect(overviewEl().hasAttribute("inert")).toBe(false);
  });

  test("Chat button, ⌘J, and palette togglePanel all open fullscreen on Overview", async () => {
    await mountApp(`/w/${SLUG_A}/`);
    expect(panelCtx.panelState).toBe("closed");

    // Chat button
    await act(async () => toggleButton().click());
    expect(panelCtx.panelState).toBe("fullscreen");
    expect(overviewEl().hasAttribute("inert")).toBe(true);
    await act(async () => toggleButton().click());
    expect(panelCtx.panelState).toBe("closed");

    // ⌘J
    await press("j", { metaKey: true });
    expect(panelCtx.panelState).toBe("fullscreen");
    await press("j", { metaKey: true });
    expect(panelCtx.panelState).toBe("closed");

    // Command palette togglePanel()
    await act(async () => panelCtx.togglePanel());
    expect(panelCtx.panelState).toBe("fullscreen");
    await act(async () => panelCtx.togglePanel());
    expect(panelCtx.panelState).toBe("closed");
  });

  test("openPanel(conversationId) (OpenBridge path) opens fullscreen on Overview", async () => {
    await mountApp(`/w/${SLUG_A}/`);
    await act(async () => panelCtx.openPanel("conv_open_bridge"));
    expect(panelCtx.panelState).toBe("fullscreen");
    expect(chatCtx.conversationId).toBe("conv_open_bridge");
    expect(overviewEl().hasAttribute("inert")).toBe(true);
  });

  test("?chat= deep link opens fullscreen and exiting fullscreen collapses to closed (never sidebar)", async () => {
    await mountApp(`/w/${SLUG_A}/?chat=conv_deep`);
    expect(panelCtx.panelState).toBe("fullscreen");
    expect(chatCtx.conversationId).toBe("conv_deep");
    expect(overviewEl().hasAttribute("inert")).toBe(true);

    // Click Exit fullscreen button in ChatPanel header
    const exitBtn = panelEl().querySelector<HTMLButtonElement>(
      'button[aria-label="Exit fullscreen"]',
    );
    expect(exitBtn).not.toBeNull();
    await act(async () => exitBtn?.click());

    expect(panelCtx.panelState).toBe("closed");
    expect(panelEl().hasAttribute("inert")).toBe(true);
    expect(overviewEl().hasAttribute("inert")).toBe(false);
  });

  test("restored fullscreen on Overview keeps covered launcher inert and focuses fullscreen composer", async () => {
    localStorage.setItem("nb:chatPanelState", "fullscreen");
    await mountApp(`/w/${SLUG_A}/`);

    expect(panelCtx.panelState).toBe("fullscreen");
    expect(overviewEl().hasAttribute("inert")).toBe(true);
    expect(overviewEl().getAttribute("aria-hidden")).toBe("true");
    expect(document.activeElement).toBe(panelTextarea());

    // Attempting to focus the covered launcher must fail
    act(() => overviewTextarea().focus());
    expect(document.activeElement).not.toBe(overviewTextarea());
    expect(document.activeElement).toBe(panelTextarea());
  });

  test("⇧⌘O on Overview while closed focuses the Overview launcher instead of opening sidebar", async () => {
    await mountApp(`/w/${SLUG_A}/`);
    act(() => toggleButton().focus());
    expect(document.activeElement).toBe(toggleButton());

    await press("o", { metaKey: true, shiftKey: true });
    expect(panelCtx.panelState).toBe("closed");
    expect(document.activeElement).toBe(overviewTextarea());
  });
});

describe("Overview and panel draft preservation & send ordering", () => {
  test("sending from Overview keeps the panel's unsent draft text and attachments intact", async () => {
    await mountApp(`/w/${SLUG_A}/`);

    // Seed an unsent draft (text + attachment) in the panel's unsent chat
    const panelDraftKey = chatCtx.conversationKey;
    const panelFile = new File(["panel-bytes"], "panel.txt", { type: "text/plain" });
    await act(async () => {
      chatStore.setDraft(panelDraftKey, { text: "saved panel draft", files: [panelFile] });
    });

    // Send a new question from Overview
    await typeInto(overviewTextarea(), "overview question");
    await submitEnter(overviewTextarea());
    expect(panelCtx.panelState).toBe("fullscreen");
    expect(startChatTurn).toHaveBeenCalledTimes(1);

    // Choose New chat in the panel — returns to the panel's unsent draft intact
    await act(async () => chatCtx.newConversation());
    expect(chatCtx.conversationKey).toBe(panelDraftKey);
    expect(panelTextarea().value).toBe("saved panel draft");
    expect(chatStore.getDraft(panelDraftKey).files.map((f) => f.name)).toEqual(["panel.txt"]);
  });

  test("navigating away from Overview and returning preserves Overview's unfinished draft text and attachments", async () => {
    await mountApp(`/w/${SLUG_A}/`);

    await typeInto(overviewTextarea(), "unfinished overview draft");
    const fileInput = container?.querySelector<HTMLInputElement>(
      '[data-testid="workspace-overview-ask"] input[type="file"]',
    );
    const overviewFile = new win.File(["overview-bytes"], "notes.md", { type: "text/markdown" });
    await act(async () => {
      // Simulate attaching via the file input / drop
      const dt = new win.DataTransfer();
      dt.items.add(overviewFile);
      Object.defineProperty(fileInput, "files", { value: dt.files, configurable: true });
      fileInput?.dispatchEvent(new win.Event("change", { bubbles: true }));
    });
    expect(overviewTextarea().value).toBe("unfinished overview draft");
    expect(overviewEl().textContent).toContain("notes.md");

    // Navigate away (unmounts WorkspaceOverviewPage) and return to the same workspace Overview
    await act(async () => nav(`/w/${SLUG_A}/app/notes`));
    expect(container?.querySelector('[data-testid="workspace-overview-page"]')).toBeNull();

    await act(async () => nav(`/w/${SLUG_A}/`));
    expect(overviewTextarea().value).toBe("unfinished overview draft");
    expect(overviewEl().textContent).toContain("notes.md");

    // Switching to workspace B shows an isolated empty launcher, and returning to A keeps A's draft
    await act(async () => nav(`/w/${SLUG_B}/`));
    expect(overviewTextarea().value).toBe("");
    await act(async () => nav(`/w/${SLUG_A}/`));
    expect(overviewTextarea().value).toBe("unfinished overview draft");
  });

  test("late resolution of an earlier launcher send does not steal focus from a newer conversation", async () => {
    autoResolveStarts = false;
    await mountApp(`/w/${SLUG_A}/`);

    // Start A from Overview
    await typeInto(overviewTextarea(), "first prompt");
    await submitEnter(overviewTextarea());
    expect(pendingStarts).toHaveLength(1);
    expect(panelCtx.panelState).toBe("fullscreen");

    // Close panel while A is still pending, then start B from Overview
    await act(async () => panelCtx.closePanel());
    expect(overviewTextarea().value).toBe("");
    await typeInto(overviewTextarea(), "second prompt");
    await submitEnter(overviewTextarea());
    expect(pendingStarts).toHaveLength(2);

    // Resolve B first, then A late
    await act(async () => {
      pendingStarts[1].resolve({ conversationId: "conv_second" });
      await Promise.resolve();
    });
    expect(chatCtx.conversationId).toBe("conv_second");

    await act(async () => {
      pendingStarts[0].resolve({ conversationId: "conv_first" });
      await Promise.resolve();
    });
    // Active conversation must remain on the newer conversation B
    expect(chatCtx.conversationId).toBe("conv_second");
    expect(chatCtx.conversationKey).toBe("conv_second");
  });

  test("late resolution of an earlier panel sendMessage does not steal focus after switching conversations", async () => {
    autoResolveStarts = false;
    await mountApp(`/w/${SLUG_A}/app/notes`);

    await act(async () => panelCtx.openPanel());
    await act(async () => {
      void chatCtx.sendMessage("panel first");
      await Promise.resolve();
    });
    expect(pendingStarts).toHaveLength(1);

    // Switch to another conversation before the first send resolves
    await act(async () => {
      await chatCtx.loadConversation("conv_other");
    });
    expect(chatCtx.conversationId).toBe("conv_other");

    await act(async () => {
      pendingStarts[0].resolve({ conversationId: "conv_late_panel" });
      await Promise.resolve();
    });
    expect(chatCtx.conversationId).toBe("conv_other");
    expect(chatCtx.conversationKey).toBe("conv_other");
  });

  test("Overview launcher and panel unsent drafts survive loading more than MAX_SLICES conversations", async () => {
    await mountApp(`/w/${SLUG_A}/`);

    // Seed both an Overview draft (text + attachment) and a panel unsent draft (text + attachment)
    const panelDraftKey = chatCtx.conversationKey;
    const panelFile = new win.File(["panel-bytes"], "panel.txt", { type: "text/plain" });
    await act(async () => {
      chatStore.setDraft(panelDraftKey, { text: "saved panel draft", files: [panelFile] });
    });

    await typeInto(overviewTextarea(), "overview survives eviction");
    const fileInput = container?.querySelector<HTMLInputElement>(
      '[data-testid="workspace-overview-ask"] input[type="file"]',
    );
    const overviewFile = new win.File(["overview-bytes"], "notes.md", { type: "text/markdown" });
    await act(async () => {
      const dt = new win.DataTransfer();
      dt.items.add(overviewFile);
      Object.defineProperty(fileInput, "files", { value: dt.files, configurable: true });
      fileInput?.dispatchEvent(new win.Event("change", { bubbles: true }));
    });

    // Navigate away and load 35 distinct conversations (> MAX_SLICES = 30)
    await act(async () => nav(`/w/${SLUG_A}/app/notes`));
    for (let i = 1; i <= 35; i++) {
      await act(async () => {
        await chatCtx.loadConversation(`conv_lru_${i}`);
      });
    }
    expect(chatStore.sliceCount()).toBeLessThanOrEqual(30);

    // Return to Overview — launcher text and attachment both survive
    await act(async () => nav(`/w/${SLUG_A}/`));
    expect(overviewTextarea().value).toBe("overview survives eviction");
    expect(overviewEl().textContent).toContain("notes.md");

    // Choose New chat in the panel — panel unsent draft text and attachment both survive
    await act(async () => chatCtx.newConversation());
    expect(chatCtx.conversationKey).toBe(panelDraftKey);
    expect(panelTextarea().value).toBe("saved panel draft");
    expect(chatStore.getDraft(panelDraftKey).files.map((f) => f.name)).toEqual(["panel.txt"]);
  });

  test("unmounting providers and remounting as a different user does not leak Overview or panel drafts", async () => {
    await mountApp(`/w/${SLUG_A}/`, "u1");

    const u1PanelKey = chatCtx.conversationKey;
    await act(async () => {
      chatStore.setDraft(u1PanelKey, { text: "u1 private panel draft" });
    });
    await typeInto(overviewTextarea(), "u1 private overview draft");
    const fileInput = container?.querySelector<HTMLInputElement>(
      '[data-testid="workspace-overview-ask"] input[type="file"]',
    );
    const secretFile = new win.File(["secret"], "secret.md", { type: "text/markdown" });
    await act(async () => {
      const dt = new win.DataTransfer();
      dt.items.add(secretFile);
      Object.defineProperty(fileInput, "files", { value: dt.files, configurable: true });
      fileInput?.dispatchEvent(new win.Event("change", { bubbles: true }));
    });
    expect(overviewTextarea().value).toBe("u1 private overview draft");
    expect(overviewEl().textContent).toContain("secret.md");

    // Unmount u1's root and mount fresh providers for u2 in the same document & workspace
    await act(async () => root?.unmount());
    root = null;
    container?.remove();
    container = null;

    await mountApp(`/w/${SLUG_A}/`, "u2");
    expect(overviewTextarea().value).toBe("");
    expect(overviewEl().textContent).not.toContain("secret.md");
    expect(panelTextarea().value).toBe("");
    expect(chatStore.getDraft(u1PanelKey).text).toBe("");
  });

  test("Overview accepts input, attachments, and fresh sends even when 30+ conversations hold drafts", async () => {
    await mountApp(`/w/${SLUG_A}/`);

    // Seed an unsent panel draft + 30 distinct conversations each holding a draft
    const panelDraftKey = chatCtx.conversationKey;
    await act(async () => {
      chatStore.setDraft(panelDraftKey, { text: "panel draft" });
    });
    await act(async () => nav(`/w/${SLUG_A}/app/notes`));
    for (let i = 1; i <= 30; i++) {
      const id = `conv_draft_${i}`;
      await act(async () => {
        await chatCtx.loadConversation(id);
        chatStore.setDraft(id, { text: `draft ${i}` });
      });
    }
    expect(chatStore.sliceCount()).toBeLessThanOrEqual(30);

    // Return to Overview — typing, attaching, and starting a new chat all work
    await act(async () => nav(`/w/${SLUG_A}/`));
    await typeInto(overviewTextarea(), "overview prompt under full draft load");
    const fileInput = container?.querySelector<HTMLInputElement>(
      '[data-testid="workspace-overview-ask"] input[type="file"]',
    );
    const notesFile = new win.File(["notes"], "notes.md", { type: "text/markdown" });
    await act(async () => {
      const dt = new win.DataTransfer();
      dt.items.add(notesFile);
      Object.defineProperty(fileInput, "files", { value: dt.files, configurable: true });
      fileInput?.dispatchEvent(new win.Event("change", { bubbles: true }));
    });
    expect(overviewTextarea().value).toBe("overview prompt under full draft load");
    expect(overviewEl().textContent).toContain("notes.md");

    await submitEnter(overviewTextarea());
    expect(panelCtx.panelState).toBe("fullscreen");
    expect(startChatTurnMultipart).toHaveBeenCalledTimes(1);

    // All existing drafts survive intact
    expect(chatStore.getDraft(panelDraftKey).text).toBe("panel draft");
    expect(chatStore.getDraft("conv_draft_1").text).toBe("draft 1");
    expect(chatStore.getDraft("conv_draft_30").text).toBe("draft 30");
  });
});
