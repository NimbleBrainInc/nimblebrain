// ---------------------------------------------------------------------------
// ChatChrome — the chat panel chrome: sliding sidebar/fullscreen panel,
// resize handle, keyboard shortcuts, unread tracking, and deep-link open.
// The control that opens it is the top bar's Chat button (`ChatToggle`);
// this publishes the unread count it shows and returns focus to it.
//
// INVARIANT: mounted exactly once, globally, by ShellLayout. A second
// mount renders a second panel. Nothing else may render it — every route
// gets chat through this single instance via ChatPanelContext, which is
// why the panel is identical on home, workspace overview, and app views.
//
// A global mount can't know the focused app on its own, so the active
// app view publishes itself to FocusedAppContext (AppWithChat) and this
// panel reads it to stamp `AppContext` on messages typed into the main
// composer. Without it, the backend resolves no focused app and the
// agent can't see the app's visible state (e.g. the open document).
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useEffectEvent, useMemo, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { PluginRequestAnswer } from "../_generated/platform-schemas/plugins";
import { useChatContext } from "../context/ChatContext";
import { useChatPanelContext } from "../context/ChatPanelContext";
import { useFocusedApp } from "../context/FocusedAppContext";
import { useSidebar } from "../context/SidebarContext";
import { useWorkspaceContext } from "../context/WorkspaceContext";
import { setSavedConversation } from "../lib/active-conversation-storage";
import { useIsMobile } from "../lib/hooks/use-is-mobile";
import { matchesShortcut, NEW_CHAT_PWA_SHORTCUT, SHORTCUTS } from "../lib/shortcuts";
import { isWorkspaceOverviewPath, toWsId } from "../lib/workspace-slug";
import type { ChatPanelRef } from "./ChatPanel";
import { ChatPanel } from "./ChatPanel";
import { ResizeHandle } from "./ResizeHandle";

const DEFAULT_WIDTH = 380;
const TRANSITION_STANDARD = "300ms cubic-bezier(0.33, 1, 0.68, 1)";
const TRANSITION_FULLSCREEN = "350ms cubic-bezier(0.4, 0, 0.2, 1)";

/** Fullscreen panel width: it fills the viewport minus the room the sidebar currently occupies. */
function fullscreenPanelWidth(sidebarState: "expanded" | "collapsed" | "hidden"): string {
  if (sidebarState === "hidden") return "100%";
  if (sidebarState === "collapsed") return "calc(100% - var(--sidebar-width-collapsed))";
  return "calc(100% - var(--sidebar-width))";
}

/** Resolve the chat panel's rendered width from device, panel, and sidebar state. */
function resolvePanelWidth({
  isMobile,
  isFullscreen,
  sidebarState,
  panelWidth,
}: {
  isMobile: boolean;
  isFullscreen: boolean;
  sidebarState: "expanded" | "collapsed" | "hidden";
  panelWidth: number;
}): string | number {
  if (isMobile) return "100%";
  if (isFullscreen) return fullscreenPanelWidth(sidebarState);
  return panelWidth;
}

/**
 * Characters that draw nothing in the composer: Unicode tags, direction controls,
 * zero-width and other default-ignorable code points, and control characters but
 * tab and newlines. The joiners (ZWNJ, ZWJ) and variation selectors 1-16 stay,
 * because emoji and some scripts are spelled with them.
 */
const UNSEEN_CHARACTERS =
  /(?!\u200C|\u200D|[\uFE00-\uFE0F])\p{Default_Ignorable_Code_Point}|(?![\t\n\r])\p{Cc}/gu;

export function ChatChrome() {
  const {
    panelState,
    panelWidth,
    setPanelWidth,
    openPanel,
    openFullscreen,
    closePanel,
    toggleFullscreen,
    setUnreadCount,
    toggleButtonRef,
  } = useChatPanelContext();
  const panelRef = useRef<ChatPanelRef>(null);
  const panelElRef = useRef<HTMLDivElement>(null);
  const chat = useChatContext();
  const sidebar = useSidebar();
  const isMobile = useIsMobile();
  const location = useLocation();
  const navigate = useNavigate();
  const { workspaces } = useWorkspaceContext();
  const { focusedApp } = useFocusedApp();

  const isOverview = isWorkspaceOverviewPath(location.pathname);

  // Collapse fullscreen when the route changes — same logic AppWithChat
  // had; lifting it here makes it work globally.
  const prevPathnameRef = useRef(location.pathname);
  const collapseFullscreen = useEffectEvent(() => {
    if (panelState === "fullscreen") toggleFullscreen();
  });
  useEffect(() => {
    if (location.pathname !== prevPathnameRef.current) {
      prevPathnameRef.current = location.pathname;
      collapseFullscreen();
    }
  }, [location.pathname]);

  // The effect above only fires on a route *change*. A full-page main-content
  // view like the context inspector, entered by a direct load / refresh /
  // shared link while the chat was left fullscreen, would be covered — so
  // collapse fullscreen once on mount when we land directly on such a route.
  const mountCollapseHandled = useRef(false);
  const collapseOnLanding = useEffectEvent(() => {
    if (mountCollapseHandled.current) return;
    mountCollapseHandled.current = true;
    if (panelState === "fullscreen" && /^\/w\/[^/]+\/context\//.test(location.pathname)) {
      toggleFullscreen();
    }
  });
  useEffect(() => {
    collapseOnLanding();
  }, []);

  // Set by an `?ask=` link, so the focus effect below focuses the composer on a phone too.
  const askWantsFocus = useRef(false);

  // `?ask=<text>`: a new chat with the text in the composer. It never sends: a
  // link that did would let any page or email make the agent act with this
  // person's tools.
  const openAsk = (params: URLSearchParams, text: string) => {
    // A workspace the person is not in: the route guard takes them to one of
    // theirs, and the text was not written for that one.
    const routeWorkspaceId = toWsId(location.pathname.split("/")[2] ?? "");
    if (!workspaces.some((w) => w.id === routeWorkspaceId)) return;
    chat.newConversation(text);
    // Else the first app opened reopens the last-viewed conversation over this one.
    setSavedConversation(null);
    // Over the main area, as a question asked on the overview opens: that page has
    // its own composer, which holds the same unsent text.
    openFullscreen();
    // For a panel already open, where the page's composer took focus first. A
    // closed one is inert until it opens, and the focus effect below handles it.
    // On a phone too: the page's composer, now covered, would keep the keyboard.
    panelRef.current?.requestInputFocus();
    askWantsFocus.current = true;
    // Read once: a reload or Back must not fill the composer again.
    params.delete("ask");
    navigate(
      { pathname: location.pathname, search: params.toString(), hash: location.hash },
      { replace: true, state: location.state },
    );
  };

  // Deep-link on mount: ?chat=<conversationId> opens that conversation, and wins
  // over ?ask=<text>.
  const deepLinkHandled = useRef(false);
  const openFromUrl = useEffectEvent(() => {
    if (deepLinkHandled.current) return;
    deepLinkHandled.current = true;
    const params = new URLSearchParams(location.search);
    const chatId = params.get("chat");
    // The person approves what they can read, so hidden text must not ride along.
    const text = params.get("ask")?.replace(UNSEEN_CHARACTERS, "");
    if (chatId) {
      if (isOverview) openFullscreen(chatId);
      else openPanel(chatId);
    } else if (text?.trim()) {
      openAsk(params, text);
    }
  });
  useEffect(() => {
    openFromUrl();
  }, []);

  // One-Composer Law (`web/DESIGN.md`): workspace overview renders its own
  // launcher composer, so the docked side drawer is never shown beside it.
  // Landing on overview with the drawer docked collapses it cleanly unless a
  // deep link (`?chat=` / `?ask=`) is transitioning it to fullscreen.
  useEffect(() => {
    if (!isOverview || panelState !== "sidebar") return;
    const params = new URLSearchParams(location.search);
    if (params.has("chat") || params.has("ask")) return;
    closePanel();
  }, [isOverview, panelState, location.search, closePanel]);

  // Unread tracking: count assistant messages added while panel is closed.
  const lastSeenAssistantCount = useRef(0);

  const assistantMessageCount = useMemo(
    () => chat.messages.filter((m) => m.role === "assistant").length,
    [chat.messages],
  );

  useEffect(() => {
    if (panelState !== "closed") {
      lastSeenAssistantCount.current = assistantMessageCount;
    }
  }, [panelState, assistantMessageCount]);

  const unreadCount =
    panelState === "closed"
      ? Math.max(0, assistantMessageCount - lastSeenAssistantCount.current)
      : 0;

  // Published for the top bar's Chat button, which must not read ChatContext
  // itself (it re-renders on every streamed token); this changes only when the
  // count does.
  useEffect(() => {
    setUnreadCount(unreadCount);
  }, [unreadCount, setUnreadCount]);

  // Focus follows the panel. The closed panel is inert, so nothing in it can
  // take focus; this runs after the commit that clears `inert`, which is the
  // earliest the composer can accept it. Every open path lands here — the
  // toggle, ⌘J, ⌘⇧J, `?chat=` and `?ask=` links, and `openPanel` from an app or the
  // command palette. Opening is an explicit move to the chat, so it takes focus
  // even from an app iframe, which MessageInput's turn-ended refocus leaves
  // alone. On the phone layout only an `?ask=` link focuses the composer, since
  // that raises the on-screen keyboard over the conversation, and a new chat has
  // none to cover. On close, focus left inside the now-inert panel (Esc, Close,
  // Back, ⌘J) moves to the top bar's Chat button, the control that reopens it.
  const isOpen = panelState !== "closed";
  const wasOpenRef = useRef(isOpen);
  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = isOpen;
    if (isOpen) {
      if (!wasOpen && (!isMobile || askWantsFocus.current)) panelRef.current?.requestInputFocus();
      askWantsFocus.current = false;
      return;
    }
    if (!wasOpen) return;
    const active = document.activeElement;
    const stranded =
      active === null || active === document.body || panelElRef.current?.contains(active);
    if (stranded) toggleButtonRef.current?.focus({ preventScroll: true });
  }, [isOpen, isMobile, toggleButtonRef]);

  // Keyboard shortcuts — Esc closes, ⌘J toggles, ⌘⇧J toggles fullscreen.
  useEffect(() => {
    // Esc — close the panel when it's open; left to the browser when already closed.
    function handleEscape(e: KeyboardEvent) {
      if (panelState === "closed") return;
      e.preventDefault();
      closePanel();
    }

    // ⌘⇧J — toggle fullscreen, opening the panel first when it's closed, then
    // focus the composer (the focus effect above does it on open).
    function toggleFullscreenShortcut() {
      if (panelState === "closed") {
        openPanel();
        toggleFullscreen();
      } else {
        toggleFullscreen();
        setTimeout(() => panelRef.current?.requestInputFocus(), 100);
      }
    }

    // ⌘J — open the panel (fullscreen on overview so two composers never coexist)
    // or close it.
    function togglePanelShortcut() {
      if (panelState === "closed") {
        if (isOverview) openFullscreen();
        else openPanel();
      } else {
        closePanel();
      }
    }

    // ⇧⌘O (and ⌘N in installed PWAs) — start a new chat and focus its composer.
    // Works from both the shell and embedded app iframes (`ai.nimblebrain/keydown`).
    function newChatShortcut() {
      if (chat.isStreaming) return;
      if (isOverview && panelState === "closed") {
        const overviewBox = document.querySelector<HTMLTextAreaElement>(
          '[data-testid="workspace-overview-ask"] textarea',
        );
        overviewBox?.focus();
        return;
      }
      chat.newConversation();
      if (panelState === "closed") {
        openPanel();
      } else {
        setTimeout(() => panelRef.current?.requestInputFocus(), 50);
      }
    }

    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        handleEscape(e);
        return;
      }

      if (matchesShortcut(e, SHORTCUTS.newChat) || matchesShortcut(e, NEW_CHAT_PWA_SHORTCUT)) {
        e.preventDefault();
        newChatShortcut();
        return;
      }

      if (matchesShortcut(e, SHORTCUTS.chatFullscreen)) {
        e.preventDefault();
        toggleFullscreenShortcut();
        return;
      }

      if (matchesShortcut(e, SHORTCUTS.chat)) {
        e.preventDefault();
        togglePanelShortcut();
        return;
      }
    }

    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [panelState, isOverview, chat, openPanel, openFullscreen, closePanel, toggleFullscreen]);

  const handleClose = useCallback(() => closePanel(), [closePanel]);
  const handleBack = useCallback(() => closePanel(), [closePanel]);
  const handleFullscreen = useCallback(() => toggleFullscreen(), [toggleFullscreen]);

  const handleSendMessage = useCallback(
    // Stamp the focused app (published by the active AppWithChat) so the
    // backend resolves it and injects its visible state. `null` on
    // non-app routes → no appContext, same as before. useChat enriches
    // appContext with the app's latest visible state from the bridge.
    (text: string, files?: File[], model?: string, pluginRequestAnswer?: PluginRequestAnswer) =>
      chat.sendMessage(text, focusedApp ?? undefined, files, model, pluginRequestAnswer),
    [chat, focusedApp],
  );

  const isSidebar = panelState === "sidebar";
  const isFullscreen = panelState === "fullscreen";
  const transitionTiming = isFullscreen ? TRANSITION_FULLSCREEN : TRANSITION_STANDARD;
  const panelWidthValue = resolvePanelWidth({
    isMobile,
    isFullscreen,
    sidebarState: sidebar.state,
    panelWidth,
  });

  return (
    <>
      {/* Chat panel — full-width on mobile, fixed sidebar on desktop. It stays
          mounted when closed so the slide plays and the chat keeps its state,
          and is inert + aria-hidden then: no focusable controls, not announced. */}
      <div
        ref={panelElRef}
        inert={!isOpen}
        aria-hidden={!isOpen}
        className="fixed top-0 right-0 h-full z-10 bg-background"
        data-testid="chat-chrome-panel"
        style={{
          width: panelWidthValue,
          transform: isOpen ? "translateX(0)" : "translateX(100%)",
          transition: `transform ${transitionTiming}, width ${transitionTiming}`,
        }}
      >
        <ChatPanel
          ref={panelRef}
          messages={chat.messages}
          isStreaming={chat.isStreaming}
          error={chat.error}
          sendMessage={handleSendMessage}
          newConversation={chat.newConversation}
          compact={isSidebar}
          onClose={handleClose}
          onFullscreen={handleFullscreen}
          onBack={isMobile ? handleBack : undefined}
          isFullscreen={isFullscreen}
          onRetry={chat.canRetry ? chat.retryLastMessage : undefined}
        />
      </div>

      {/* Resize handle — anchored to the panel's left edge. Rendered here at
          the single panel mount point so EVERY route gets a resizable
          sidebar, not just app views. ResizeHandle is self-contained: while
          dragging it renders a full-viewport overlay that captures the mouse
          over app iframes, so no shared drag flag crosses components.

          z-[9] keeps the handle BELOW the chat panel (z-10). The handle sits
          just outside the panel's left edge (right: panelWidth), so the panel
          never covers it — but in-panel overlays that overflow leftward (e.g.
          the InContextPopover, z-50 trapped inside the panel's z-10 stacking
          context) now render ABOVE the handle instead of having the handle's
          hover/active bar (bg-ring / bg-primary) paint a blue stripe over them.
          The drag overlay (ResizeHandle, z-[60]) is unaffected. */}
      {isSidebar && !isMobile && (
        <div className="fixed top-0 h-full z-[9] hidden sm:block" style={{ right: panelWidth }}>
          <ResizeHandle
            initialWidth={panelWidth}
            onWidthChange={setPanelWidth}
            onDoubleClick={() => setPanelWidth(DEFAULT_WIDTH)}
            className="h-full"
          />
        </div>
      )}
    </>
  );
}

export { DEFAULT_WIDTH as CHAT_CHROME_DEFAULT_WIDTH };
