import type { ReactNode, RefObject } from "react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocation } from "react-router-dom";
import { isWorkspaceOverviewPath } from "../lib/workspace-slug";
import { useChatContext } from "./ChatContext";

type PanelState = "closed" | "sidebar" | "fullscreen";

export interface ChatPanelContextValue {
  panelState: PanelState;
  panelWidth: number;
  /** Open the panel. If conversationId provided, open that conversation in the focused workspace (see `loadConversation`). */
  openPanel: (conversationId?: string) => void;
  /**
   * Open the panel over the whole main area, as a conversation started from
   * the overview does. If conversationId provided, open that conversation.
   */
  openFullscreen: (conversationId?: string) => void;
  /** Close the panel. */
  closePanel: () => void;
  /** Toggle between closed and open (fullscreen on workspace overview, sidebar elsewhere). */
  togglePanel: () => void;
  /** Toggle fullscreen (sidebar ↔ fullscreen elsewhere; closed ↔ fullscreen on workspace overview). */
  toggleFullscreen: () => void;
  /** Set panel width (for resize handle). */
  setPanelWidth: (width: number) => void;
  /** Assistant replies that arrived while the panel was closed. Kept by `ChatChrome`. */
  unreadCount: number;
  setUnreadCount: (count: number) => void;
  /**
   * The control that opens the panel (the top bar's Chat button). Focus left
   * inside the panel when it closes returns here.
   */
  toggleButtonRef: RefObject<HTMLButtonElement | null>;
}

const LS_STATE_KEY = "nb:chatPanelState";
const LS_WIDTH_KEY = "nb:chatPanelWidth";
const DEFAULT_WIDTH = 380;

function readState(): PanelState {
  const stored = localStorage.getItem(LS_STATE_KEY);
  if (stored === "closed" || stored === "sidebar" || stored === "fullscreen") {
    return stored;
  }
  return "closed";
}

function readWidth(): number {
  const stored = localStorage.getItem(LS_WIDTH_KEY);
  if (stored) {
    const n = Number(stored);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return DEFAULT_WIDTH;
}

const ChatPanelContext = createContext<ChatPanelContextValue | null>(null);

export interface ChatPanelProviderProps {
  children: ReactNode;
}

/** Provider that owns chat panel state (open/closed/fullscreen, width). Must be nested inside ChatProvider. */
export function ChatPanelProvider({ children }: ChatPanelProviderProps) {
  const chat = useChatContext();
  const { pathname } = useLocation();
  const isOverview = isWorkspaceOverviewPath(pathname);
  const isOverviewRef = useRef(isOverview);
  isOverviewRef.current = isOverview;

  const [panelState, setPanelStateRaw] = useState<PanelState>(() => {
    const stored = readState();
    return isOverview && stored === "sidebar" ? "closed" : stored;
  });
  const [panelWidth, setPanelWidthRaw] = useState<number>(readWidth);
  const [unreadCount, setUnreadCount] = useState(0);
  const toggleButtonRef = useRef<HTMLButtonElement | null>(null);

  // Use a ref for loadConversation so openPanel's identity doesn't change
  // when the chat context value changes during streaming.
  const loadConversationRef = useRef(chat.loadConversation);
  loadConversationRef.current = chat.loadConversation;

  const setPanelState = useCallback((next: PanelState | ((prev: PanelState) => PanelState)) => {
    setPanelStateRaw((prev) => {
      const resolved = typeof next === "function" ? next(prev) : next;
      localStorage.setItem(LS_STATE_KEY, resolved);
      return resolved;
    });
  }, []);

  // One-Composer Law (`web/DESIGN.md`): workspace overview renders its own
  // launcher composer, so the docked side drawer is never shown beside it.
  // Arriving on overview with the drawer docked collapses it cleanly, and a
  // persisted sidebar state is synced to closed on mount.
  useEffect(() => {
    if (!isOverview) return;
    if (panelState === "sidebar") {
      setPanelState("closed");
    } else if (panelState === "closed" && readState() === "sidebar") {
      localStorage.setItem(LS_STATE_KEY, "closed");
    }
  }, [isOverview, panelState, setPanelState]);

  const setPanelWidth = useCallback((width: number) => {
    setPanelWidthRaw(width);
    localStorage.setItem(LS_WIDTH_KEY, String(width));
  }, []);

  const openPanel = useCallback(
    (conversationId?: string) => {
      setPanelState(isOverviewRef.current ? "fullscreen" : "sidebar");
      if (conversationId) {
        void loadConversationRef.current(conversationId);
      }
    },
    [setPanelState],
  );

  const openFullscreen = useCallback(
    (conversationId?: string) => {
      setPanelState("fullscreen");
      if (conversationId) {
        void loadConversationRef.current(conversationId);
      }
    },
    [setPanelState],
  );

  const closePanel = useCallback(() => {
    setPanelState("closed");
  }, [setPanelState]);

  const togglePanel = useCallback(() => {
    setPanelState((prev) =>
      prev === "closed" ? (isOverviewRef.current ? "fullscreen" : "sidebar") : "closed",
    );
  }, [setPanelState]);

  const toggleFullscreen = useCallback(() => {
    setPanelState((prev) =>
      prev === "fullscreen" ? (isOverviewRef.current ? "closed" : "sidebar") : "fullscreen",
    );
  }, [setPanelState]);

  const value = useMemo<ChatPanelContextValue>(
    () => ({
      panelState,
      panelWidth,
      openPanel,
      openFullscreen,
      closePanel,
      togglePanel,
      toggleFullscreen,
      setPanelWidth,
      unreadCount,
      setUnreadCount,
      toggleButtonRef,
    }),
    [
      panelState,
      panelWidth,
      openPanel,
      openFullscreen,
      closePanel,
      togglePanel,
      toggleFullscreen,
      setPanelWidth,
      unreadCount,
    ],
  );

  return <ChatPanelContext value={value}>{children}</ChatPanelContext>;
}

/** Consume the ChatPanelContext. Throws if used outside a ChatPanelProvider. */
export function useChatPanelContext(): ChatPanelContextValue {
  const ctx = useContext(ChatPanelContext);
  if (!ctx) {
    throw new Error("useChatPanelContext must be used within a ChatPanelProvider");
  }
  return ctx;
}
