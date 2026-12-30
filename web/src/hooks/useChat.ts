import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { PluginRequestAnswer } from "../_generated/platform-schemas/plugins";
import { captureEvent } from "../telemetry";
import type { AppContext } from "../types";
import type {
  ChatMessage,
  ComposerDraft,
  LoadedConversationMeta,
  StreamingState,
} from "./chat-store";
import { chatStore, freshDraftKey, isDraftKey } from "./chat-store";

export interface UseChatReturn {
  messages: ChatMessage[];
  isStreaming: boolean;
  streamingState: StreamingState;
  conversationId: string | null;
  /** The store key of the conversation on screen, which the composer files its
   *  draft under. An unsent chat's key until the first send, then the same slice
   *  under its real id, so text typed during the first turn survives it. */
  conversationKey: string;
  /** Server-generated title; null until generated/loaded. */
  title: string | null;
  conversationMeta: LoadedConversationMeta | null;
  error: string | null;
  /** Whether `retryLastMessage` can replay a turn — false for a conversation
   *  loaded from disk, whose original send params this session never saw. */
  canRetry: boolean;
  sendMessage: (
    text: string,
    appContext?: AppContext,
    model?: string,
    files?: File[],
    pluginRequestAnswer?: PluginRequestAnswer,
  ) => Promise<void>;
  /**
   * Atomically create and send into a brand-new conversation (never appending
   * to the currently open thread). Used by the workspace overview composer and
   * quick actions so a launcher send always begins a fresh chat.
   */
  startNewConversation: (
    text: string,
    appContext?: AppContext,
    model?: string,
    files?: File[],
    draftKey?: string,
  ) => Promise<void>;
  /** Show the unsent chat. `text` replaces what its composer holds; nothing is sent. */
  newConversation: (text?: string) => void;
  loadConversation: (id: string) => Promise<void>;
  /** Stop the in-flight turn (the only thing that aborts generation). */
  stop: () => void;
  /** Retry the last failed message (removes errored pair and re-sends). */
  retryLastMessage: () => void;
  /** Inject a synthetic error for demoing the error UX (dev only). */
  simulateError: (message: string) => void;
}

/**
 * Per-conversation chat state, backed by the module-singleton {@link chatStore}.
 *
 * `activeKey` selects which conversation's slice this hook renders. A stream
 * started for one conversation writes only into that conversation's slice
 * (captured at send time), so switching conversations mid-turn never bleeds
 * the in-flight response into the destination chat (issue #254). Switching
 * back shows the still-arriving response because the background stream kept
 * filling its origin slice.
 *
 * This hook knows nothing about workspaces: the cross-workspace re-scope lives
 * entirely in `ChatProvider` (`ChatContext.tsx`), which compares the focused
 * workspace to the open conversation's own and clears the panel when they
 * differ.
 */
export function useChat(initialConversationId?: string, currentUserId?: string): UseChatReturn {
  const [activeKey, setActiveKey] = useState(() => {
    const key = initialConversationId ?? freshDraftKey();
    chatStore.ensureSlice(
      key,
      initialConversationId ? { conversationId: initialConversationId } : undefined,
    );
    return key;
  });

  // The panel's unsent chat. New chat returns to it rather than minting another
  // key, because nothing else reopens a draft key: text typed into a chat that
  // was never sent would otherwise be stranded by New chat, by a workspace
  // switch, or by opening a conversation from Recent. Retained in the store so
  // LRU eviction cannot discard its unsent text or attachments while reachable.
  const [unsentChatKey, setUnsentChatKey] = useState<string | null>(() =>
    isDraftKey(activeKey) ? activeKey : null,
  );
  const unsentChatKeyRef = useRef<string | null>(unsentChatKey);
  unsentChatKeyRef.current = unsentChatKey;

  // biome-ignore lint/correctness/useExhaustiveDependencies: currentUserId re-retains after ChatProvider resets chatStore on in-place user switch
  useEffect(() => {
    if (!unsentChatKey) return;
    return chatStore.retainDraft(unsentChatKey);
  }, [unsentChatKey, currentUserId]);

  const subscribe = useCallback(
    (cb: () => void) => chatStore.subscribeSlice(activeKey, cb),
    [activeKey],
  );
  const getSnapshot = useCallback(() => chatStore.getSnapshot(activeKey), [activeKey]);
  const snap = useSyncExternalStore(subscribe, getSnapshot);

  // Mark the active slice so the LRU never evicts what the user is viewing.
  useEffect(() => {
    chatStore.markActive(activeKey);
    return () => chatStore.markInactive(activeKey);
  }, [activeKey]);

  const sendMessage = useCallback(
    async (
      text: string,
      appContext?: AppContext,
      model?: string,
      files?: File[],
      pluginRequestAnswer?: PluginRequestAnswer,
    ) => {
      // Enrich appContext with the latest app state from the bridge
      // (Synapse Feature 2). Kept here — the store stays bridge-agnostic.
      let enrichedContext = appContext;
      if (appContext) {
        const { getAppState } = await import("../bridge/bridge");
        const appStateEntry = getAppState(appContext.serverName);
        if (appStateEntry) enrichedContext = { ...appContext, appState: appStateEntry };
      }
      if (activeKey === unsentChatKeyRef.current) {
        unsentChatKeyRef.current = null;
        setUnsentChatKey(null);
      }
      const hadConversation = !!chatStore.getSnapshot(activeKey).conversationId;
      await chatStore.sendTurn(
        activeKey,
        { text, appContext: enrichedContext, model, files, currentUserId, pluginRequestAnswer },
        {
          onConversationId: (id) =>
            setActiveKey((current) => (current === activeKey ? id : current)),
        },
      );
      captureEvent("web.chat_sent", {
        is_resume: hadConversation,
        has_app_context: !!appContext,
      });
    },
    [activeKey, currentUserId],
  );

  const startNewConversation = useCallback(
    async (
      text: string,
      appContext?: AppContext,
      model?: string,
      files?: File[],
      draftKey?: string,
    ) => {
      const key = draftKey ?? freshDraftKey();
      chatStore.ensureSlice(key);
      setActiveKey(key);
      let enrichedContext = appContext;
      if (appContext) {
        const { getAppState } = await import("../bridge/bridge");
        const appStateEntry = getAppState(appContext.serverName);
        if (appStateEntry) enrichedContext = { ...appContext, appState: appStateEntry };
      }
      await chatStore.sendTurn(
        key,
        { text, appContext: enrichedContext, model, files, currentUserId },
        { onConversationId: (id) => setActiveKey((current) => (current === key ? id : current)) },
      );
      captureEvent("web.chat_sent", {
        is_resume: false,
        has_app_context: !!appContext,
      });
    },
    [currentUserId],
  );

  const newConversation = useCallback((text?: string) => {
    const unsent = unsentChatKeyRef.current;
    const snap = unsent ? chatStore.getSnapshot(unsent) : undefined;
    // Reusable until a send is attempted in it. A send assigns the conversation
    // id and puts the turn in the transcript; one that failed to start leaves
    // neither, but it is retryable, so it counts as sent.
    const key =
      unsent && snap && snap.conversationId === null && snap.messages.length === 0 && !snap.canRetry
        ? unsent
        : freshDraftKey();
    chatStore.ensureSlice(key);
    if (text !== undefined) chatStore.setDraft(key, { text });
    unsentChatKeyRef.current = key;
    setUnsentChatKey(key);
    setActiveKey(key);
  }, []);

  const loadConversation = useCallback(async (id: string) => {
    setActiveKey(id);
    await chatStore.loadConversation(id);
  }, []);

  const stop = useCallback(() => {
    chatStore.cancelTurn(activeKey);
  }, [activeKey]);

  const retryLastMessage = useCallback(() => {
    // The store replays the original send itself rather than re-routing
    // through sendMessage, which would rebuild the params from current state.
    chatStore.retryLastMessage(activeKey);
  }, [activeKey]);

  const simulateError = useCallback(
    (message: string) => {
      chatStore.simulateError(activeKey, message);
    },
    [activeKey],
  );

  return useMemo<UseChatReturn>(
    () => ({
      messages: snap.messages,
      isStreaming: snap.isStreaming,
      streamingState: snap.streamingState,
      // Drafts carry a null conversationId on the slice, so this is null until
      // the server assigns a real id on chat.start.
      conversationId: snap.conversationId,
      conversationKey: activeKey,
      title: snap.title,
      conversationMeta: snap.meta,
      error: snap.error,
      canRetry: snap.canRetry,
      sendMessage,
      startNewConversation,
      newConversation,
      loadConversation,
      stop,
      retryLastMessage,
      simulateError,
    }),
    [
      snap,
      activeKey,
      sendMessage,
      startNewConversation,
      newConversation,
      loadConversation,
      stop,
      retryLastMessage,
      simulateError,
    ],
  );
}

/**
 * One conversation's composer draft, on its own subscription. It is kept out of
 * {@link UseChatReturn} deliberately: that value re-renders the whole transcript,
 * and a keystroke should re-render only the composer.
 */
export function useComposerDraft(
  key: string,
): [ComposerDraft, (patch: Partial<ComposerDraft>) => void] {
  const subscribe = useCallback((cb: () => void) => chatStore.subscribeDraft(key, cb), [key]);
  const getSnapshot = useCallback(() => chatStore.getDraft(key), [key]);
  const draft = useSyncExternalStore(subscribe, getSnapshot);
  const setDraft = useCallback(
    (patch: Partial<ComposerDraft>) => chatStore.setDraft(key, patch),
    [key],
  );
  return [draft, setDraft];
}
