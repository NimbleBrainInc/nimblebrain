import { AlertCircle, CalendarClock, Check, ChevronDown, Copy, RotateCcw, Zap } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Streamdown } from "streamdown";
import { useChatAnswer } from "../context/ChatAnswerContext";
import type { ChatMessage, SkillsLoadedContext, StreamingState } from "../hooks/chat-store";
import { ledgerChanges } from "../lib/ledger-changes";
import { scheduleThisMessage } from "../lib/schedule-this";
import { linkSafety, rehypePlugins } from "../lib/streamdown-config";
import type { DisplayDetail } from "../lib/tool-display";
import { BlockTimeline } from "./BlockTimeline";
import { FileAttachment } from "./FileAttachment";
import { LedgerLine } from "./LedgerLine";
import { PluginRequestAnswerLine } from "./PluginRequestCard";
import { Tooltip } from "./ui/tooltip";

function formatTokens(count: number): string {
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`;
  return count.toString();
}

/**
 * Per-turn usage chip. Shows the *new* work inline — fresh (non-cached) input
 * as "N new", plus the cached re-reads as "Nk cached" when present. The raw
 * input total sums every agentic-loop iteration AND counts cache reads at face
 * value, so a cache-heavy turn reads as a scary number (e.g. "401k") that's
 * almost all re-reads. Output, cache *writes*, model, and latency are
 * deliberately omitted to keep the bar ambient ("new" is noCache only). Inline
 * (not a hover title) so the breakdown is actually visible.
 */
function UsageChip({ usage }: { usage: NonNullable<ChatMessage["usage"]> }) {
  const cacheRead = usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  const freshIn = Math.max(usage.inputTokens - cacheRead - cacheWrite, 0);

  const parts = [`${formatTokens(freshIn)} new`];
  if (cacheRead > 0) parts.push(`${formatTokens(cacheRead)} cached`);

  return (
    <span className="inline-flex items-center gap-1 text-3xs text-muted-foreground tabular-nums">
      <Zap style={{ width: 10, height: 10 }} className="opacity-70" />
      <span>{parts.join(" · ")}</span>
    </span>
  );
}

// Stored user messages from older hosts start with an `[App Context: …]` line;
// it renders collapsed rather than as message text.
const APP_CONTEXT_RE = /^\[App Context:[^\]]*\]\n/;

function formatRelativeTime(iso: string): string {
  const now = Date.now();
  const then = new Date(iso).getTime();
  const diffMs = now - then;
  if (diffMs < 60_000) return "just now";
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

/**
 * User-facing copy for run-level stop reasons. Only fires when stopReason
 * is not "complete" (the happy path is filtered upstream in useChat).
 * Unknown values fall through to the generic fallback so a future engine
 * change can't break the UI silently.
 */
function stopReasonMessage(stopReason: string): string {
  switch (stopReason) {
    case "max_iterations":
      return "I reached my step limit for this turn. Send another message and I'll pick up where I left off.";
    case "length":
      // The two common causes of `length` are (a) writing a long response
      // and running out of room and (b) extended thinking burning the
      // output budget before any visible content lands. The engine caps
      // thinking to leave headroom (see clampThinkingBudget), but breaking
      // the task up still helps when the response itself is large.
      return "I ran out of room mid-response (hit the output-token limit). Send another message to continue, or try splitting the task into smaller pieces.";
    case "interrupted":
      // A turn whose run ended without a terminal event — the process stopped
      // mid-run (a deploy, a restart). The work is gone; the partial output
      // above is all there is. Without this case it falls to the generic
      // branch and reads "Run ended: interrupted", which tells the user
      // neither what happened nor what to do next.
      return "This response was interrupted before it finished. Send another message to continue.";
    case "cancelled":
      // The run's abort signal fired: the Stop button, a timeout, the per-run
      // event cap, or shutdown. Whatever the turn produced before the stop is
      // shown above; the wording holds for every one of those causes.
      return "This response was stopped before it finished.";
    case "spend_limit":
      // A spend account (a task's or batch's budget) or the model gateway's
      // per-run budget refused the next model call.
      return "This response stopped because its model budget is spent. Send another message to continue with a fresh budget.";
    case "content_filter":
      return "The response was blocked by content filtering. Try rephrasing your request.";
    case "error":
      return "The model returned an error. Try again, or rephrase if it keeps happening.";
    default:
      return `Run ended: ${stopReason}`;
  }
}

type CopyState = "idle" | "copied" | "failed";

function CopyButton({ content }: { content: string }) {
  const [state, setState] = useState<CopyState>("idle");

  const handleCopy = useCallback(async () => {
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("Clipboard API not available");
      }
      await navigator.clipboard.writeText(content);
      setState("copied");
    } catch {
      setState("failed");
    }
    setTimeout(() => setState("idle"), 1500);
  }, [content]);

  return (
    <Tooltip
      label={state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : "Copy message"}
    >
      <button
        type="button"
        onClick={handleCopy}
        className="p-1 text-muted-foreground hover:text-foreground rounded transition-all"
        aria-label={state === "failed" ? "Copy failed" : "Copy message"}
      >
        {state === "copied" ? (
          <Check className="w-3.5 h-3.5 text-success" />
        ) : state === "failed" ? (
          <AlertCircle className="w-3.5 h-3.5 text-destructive" />
        ) : (
          <Copy className="w-3.5 h-3.5" />
        )}
      </button>
    </Tooltip>
  );
}

/**
 * Turn the person's own request into a scheduled task: sends it back to the
 * agent as the next message, quoted. Hidden where nothing can send, and off
 * while a turn runs.
 */
function ScheduleThisButton({ request }: { request: string }) {
  const answer = useChatAnswer();
  if (!answer || !request.trim()) return null;
  return (
    <Tooltip label="Schedule this">
      <button
        type="button"
        onClick={() => void answer.send(scheduleThisMessage(request))}
        disabled={!answer.canAnswer}
        className="p-1 text-muted-foreground hover:text-foreground rounded transition-all disabled:opacity-40"
        aria-label="Schedule this"
      >
        <CalendarClock className="w-3.5 h-3.5" />
      </button>
    </Tooltip>
  );
}

interface MessageListProps {
  messages: ChatMessage[];
  isStreaming: boolean;
  streamingState: StreamingState;
  displayDetail: DisplayDetail;
  compact?: boolean;
  /** Called when the user clicks "Try again" on an errored message. */
  onRetry?: () => void;
  /** Called when the user clicks "New chat" on a turn the conversation's own model failed. */
  onNewChat?: () => void;
}

const BOTTOM_THRESHOLD = 50;

/**
 * Scroll behavior:
 * - New message sent: scroll the user message to the top of the viewport, then
 *   let the response flow below naturally. No auto-scroll during streaming.
 * - Conversation loaded: start at the top. Show jump-to-bottom chevron.
 * - Never chase streaming content — the user scrolls when ready.
 */
function useSmartScroll(messages: ChatMessage[]) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [isAtBottom, setIsAtBottom] = useState(true);
  // Track the conversation identity to detect loads vs sends.
  // We use the first message's timestamp as a fingerprint — it changes when
  // a different conversation is loaded, but stays stable during streaming.
  const prevConversationKeyRef = useRef<string | null>(null);
  const prevMessageCountRef = useRef(0);

  // "Bottom" is the newest message resting at the viewport bottom — NOT the raw
  // scroll end. The list keeps a 60vh trailing spacer (headroom so a fresh
  // question can scroll to the top), and resting in that spacer would show blank
  // space below the content. So both the flag and the scroll key off the last
  // message element, never `scrollHeight`. DOM order is [...messages, spacer], so
  // the last message is at index messages.length - 1.
  const lastMessageEl = useCallback(
    () => scrollRef.current?.firstElementChild?.children[messages.length - 1] as HTMLElement | null,
    [messages.length],
  );

  const checkIsAtBottom = useCallback(() => {
    const el = scrollRef.current;
    const last = lastMessageEl();
    if (!el || !last) return true;
    // At bottom ⇔ none of the newest message sits below the fold.
    return (
      last.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom <= BOTTOM_THRESHOLD
    );
  }, [lastMessageEl]);

  const scrollToBottom = useCallback(
    (behavior: ScrollBehavior = "smooth") => {
      lastMessageEl()?.scrollIntoView({ behavior, block: "end" });
    },
    [lastMessageEl],
  );

  // Keep isAtBottom accurate so the jump-to-bottom chevron reflects reality.
  // The scroll container renders only once there are messages, so attach when it
  // mounts. A 'scroll' listener catches the user scrolling; a ResizeObserver on
  // the content catches streaming growth, which appends below the fold WITHOUT
  // firing a scroll event. Both only set the flag — neither scrolls, honoring the
  // "don't chase streaming content" rule below.
  const hasMessages = messages.length > 0;
  useEffect(() => {
    const el = scrollRef.current;
    if (!hasMessages || !el) return;
    const update = () => setIsAtBottom(checkIsAtBottom());
    update();
    el.addEventListener("scroll", update, { passive: true });
    const ro = new ResizeObserver(update);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => {
      el.removeEventListener("scroll", update);
      ro.disconnect();
    };
  }, [hasMessages, checkIsAtBottom]);

  // React to message changes
  useEffect(() => {
    if (messages.length === 0) {
      prevConversationKeyRef.current = null;
      prevMessageCountRef.current = 0;
      return;
    }

    const conversationKey = messages[0]?.timestamp ?? "none";
    const prevKey = prevConversationKeyRef.current;
    const prevCount = prevMessageCountRef.current;
    prevConversationKeyRef.current = conversationKey;
    prevMessageCountRef.current = messages.length;

    // Conversation loaded (different conversation or first load with history):
    // land at the bottom (most recent turn), like ChatGPT/Claude.
    if (conversationKey !== prevKey && messages.length > 1) {
      // Use double-rAF to ensure the DOM has rendered the messages. Scroll the
      // last real message to the viewport bottom (not the trailing 60vh
      // spacer, which would leave the last turn off-screen).
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const container = scrollRef.current;
          const inner = container?.firstElementChild;
          const lastMsg = inner?.children[messages.length - 1] as HTMLElement | undefined;
          if (lastMsg) lastMsg.scrollIntoView({ behavior: "instant", block: "end" });
          else container?.scrollTo({ top: container.scrollHeight, behavior: "instant" });
        });
      });
      setIsAtBottom(true);
      return;
    }

    // New user message sent: useChat adds user msg + assistant placeholder (count +2)
    if (
      conversationKey === prevKey &&
      messages.length >= 2 &&
      messages.length - prevCount >= 2 &&
      messages[messages.length - 2]?.role === "user"
    ) {
      const userMsgIndex = messages.length - 2;
      requestAnimationFrame(() => {
        const container = scrollRef.current;
        if (!container) return;
        // Messages are inside the inner padding div (first child of scroll container)
        const inner = container.firstElementChild;
        if (!inner) return;
        const el = inner.children[userMsgIndex] as HTMLElement | undefined;
        el?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    }
  }, [messages]);

  return { scrollRef, isAtBottom, scrollToBottom };
}

/** One user message body: optional app-context disclosure, file chips, and the message bubble. */
function UserMessage({
  contextPrefix,
  files,
  displayContent,
}: {
  contextPrefix: string | null;
  files: ChatMessage["files"];
  displayContent: string;
}) {
  return (
    <div className="break-words whitespace-pre-wrap">
      {contextPrefix && (
        <details className="mb-1">
          <summary className="text-3xs opacity-60 cursor-pointer select-none">App Context</summary>
          <span className="block text-3xs opacity-60 mt-0.5">{contextPrefix}</span>
        </details>
      )}
      {files && files.length > 0 && (
        <div className="flex flex-wrap gap-2 mb-2">
          {files.map((file) => (
            <FileAttachment key={file.id} file={file} />
          ))}
        </div>
      )}
      <span className="presence-user-message">{displayContent}</span>
    </div>
  );
}

/** Run-level stop-reason notice shown under an assistant turn. */
function StopReasonNotice({ stopReason }: { stopReason: string }) {
  return (
    <div className="flex items-start gap-2 px-3 py-2 rounded-sm bg-muted/50 border border-border text-sm text-muted-foreground">
      <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
      <span>{stopReasonMessage(stopReason)}</span>
    </div>
  );
}

/**
 * Whether the conversation's own model is what failed. A conversation keeps its
 * model for life, so the way on is a new one.
 */
function newChatHelps(msg: ChatMessage): boolean {
  return msg.errorCode === "model_unavailable" || msg.errorCode === "agent_model_unavailable";
}

/**
 * Whether resending the turn could succeed. A missing or rejected model key, a
 * coding agent's CLI signed out of its subscription, or a budget the
 * installation cannot hold, fails the same way until someone fixes
 * it, so it offers no retry and its message, which says what to fix, becomes
 * the headline.
 */
function retryCanSucceed(msg: ChatMessage): boolean {
  return (
    !newChatHelps(msg) &&
    msg.errorCode !== "model_auth_failed" &&
    msg.errorCode !== "model_request_too_large" &&
    msg.errorCode !== "agent_signed_out" &&
    msg.errorCode !== "budget_needs_gateway" &&
    msg.errorCode !== "budget_needs_grants"
  );
}

/**
 * Inline error notice with an optional action and a collapsible detail.
 *
 * With no retry to offer, a written explanation IS the headline: the generic
 * one would tell the reader to try again next to no button to do it with. A
 * captured error (`isCaptured`, the code `engine_error`) is a string nobody
 * wrote for a reader, so it stays in `Details` either way.
 */
function ErrorNotice({
  error,
  isCaptured,
  onRetry,
  onNewChat,
}: {
  error: string;
  isCaptured: boolean;
  onRetry?: () => void;
  onNewChat?: () => void;
}) {
  const headline = isCaptured ? "Something went wrong with this response." : error;
  return (
    <div className="px-3 py-2.5 rounded-sm bg-destructive/10 border border-destructive/20 text-sm">
      <div className="flex items-center gap-2">
        <AlertCircle className="w-4 h-4 shrink-0 text-destructive" />
        <span className="flex-1 text-foreground">
          {onRetry
            ? "Something went wrong. You can try again or continue the conversation."
            : headline}
        </span>
        {onNewChat && (
          <button
            type="button"
            onClick={onNewChat}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-sm border border-border bg-card hover:bg-muted text-foreground transition-colors shrink-0"
          >
            New chat
          </button>
        )}
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-sm border border-border bg-card hover:bg-muted text-foreground transition-colors shrink-0"
          >
            <RotateCcw className="w-3 h-3" />
            Try again
          </button>
        )}
      </div>
      {(onRetry || isCaptured) && (
        <details className="mt-1.5 ml-6">
          <summary className="text-xs text-muted-foreground cursor-pointer select-none hover:text-foreground transition-colors">
            Details
          </summary>
          <p className="text-xs text-muted-foreground mt-1 font-mono break-all">{error}</p>
        </details>
      )}
    </div>
  );
}

/** One assistant message body: block timeline (or legacy Streamdown), file chips, and stop/error notices. */
function AssistantMessage({
  msg,
  ledgerSkills,
  displayContent,
  isLast,
  isStreaming,
  streamingState,
  displayDetail,
  onRetry,
  onNewChat,
}: {
  msg: ChatMessage;
  /** Equipment to announce, which is NOT simply `msg.skillsLoaded` — a turn
   *  whose skills match the turn before it stays quiet. See `ledgerChanges`. */
  ledgerSkills: SkillsLoadedContext | undefined;
  displayContent: string;
  isLast: boolean;
  isStreaming: boolean;
  streamingState: StreamingState;
  displayDetail: DisplayDetail;
  onRetry?: () => void;
  onNewChat?: () => void;
}) {
  // The newest message is the live one while streaming — it animates and drives
  // the current-message affordances in BlockTimeline.
  const isCurrent = isStreaming && isLast;
  return (
    <div className="w-full break-words min-w-0 overflow-hidden flex flex-col gap-3">
      {/* Context Ledger: the turn where this equipment came in. Rendered first —
          above the first activity chip — because selection happens at
          compose time, before any block streams. */}
      <LedgerLine skills={ledgerSkills} />
      {msg.blocks ? (
        <BlockTimeline
          blocks={msg.blocks}
          isCurrentMessage={isCurrent}
          streamingState={streamingState}
          displayDetail={displayDetail}
          isLatestMessage={isLast}
        />
      ) : (
        // Legacy / pre-block-model conversations: render the serialized message
        // content as one Streamdown block. The block model has been the engine's
        // emission shape for some time, so this branch is essentially
        // history-only; kept for archived JSONLs that don't have `blocks` populated.
        <div className="min-h-[1em]">
          <Streamdown
            className="streamdown-container presence-assistant-message"
            isAnimating={isCurrent}
            linkSafety={linkSafety}
            rehypePlugins={rehypePlugins}
          >
            {displayContent}
          </Streamdown>
        </div>
      )}
      {/* File attachments */}
      {msg.files && msg.files.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {msg.files.map((file) => (
            <FileAttachment key={file.id} file={file} />
          ))}
        </div>
      )}
      {/* Stop reason notice */}
      {msg.stopReason && <StopReasonNotice stopReason={msg.stopReason} />}
      {/* Inline error notice */}
      {msg.error && (
        <ErrorNotice
          error={msg.error}
          isCaptured={msg.errorCode === "engine_error"}
          onRetry={retryCanSucceed(msg) ? onRetry : undefined}
          onNewChat={newChatHelps(msg) ? onNewChat : undefined}
        />
      )}
      {/* Inline app views are rendered within their tool block above */}
    </div>
  );
}

/**
 * Hover chrome — copy button + timestamp + token count. Absolutely positioned so
 * it overlays into the existing gap between messages instead of reserving dead
 * vertical space. Aligned to the same edge as the message bubble.
 * `whitespace-nowrap` keeps the row single-line regardless of how narrow the
 * parent bubble gets (short messages otherwise force text to wrap since the
 * absolute child inherits the parent's shrink-to-fit width).
 */
function MessageFooter({
  msg,
  displayContent,
  showTimestamp,
}: {
  msg: ChatMessage;
  displayContent: string;
  showTimestamp: boolean;
}) {
  return (
    <div
      className={`absolute top-full ${msg.role === "user" ? "right-0" : "left-0"} mt-1 flex items-center gap-2 whitespace-nowrap opacity-0 group-hover:opacity-100 metadata-hover transition-opacity duration-200`}
    >
      <CopyButton content={displayContent} />
      {msg.role === "user" && <ScheduleThisButton request={displayContent} />}
      {showTimestamp && msg.timestamp && (
        <span className="text-3xs text-muted-foreground">{formatRelativeTime(msg.timestamp)}</span>
      )}
      {msg.usage && <UsageChip usage={msg.usage} />}
    </div>
  );
}

/** One chat row: derives the app-context slice, then renders the role body and hover footer. */
function MessageItem({
  msg,
  ledgerSkills,
  isNew,
  isLast,
  isStreaming,
  streamingState,
  displayDetail,
  onRetry,
  onNewChat,
}: {
  msg: ChatMessage;
  /** Equipment to announce on this row, or absent — see `ledgerChanges`. */
  ledgerSkills: SkillsLoadedContext | undefined;
  isNew: boolean;
  isLast: boolean;
  isStreaming: boolean;
  streamingState: StreamingState;
  displayDetail: DisplayDetail;
  onRetry?: () => void;
  onNewChat?: () => void;
}) {
  const contextMatch = msg.role === "user" ? msg.content.match(APP_CONTEXT_RE) : null;
  const contextPrefix = contextMatch ? contextMatch[0].trim() : null;
  const displayContent = contextMatch ? msg.content.slice(contextMatch[0].length) : msg.content;
  const showTimestamp =
    displayDetail === "verbose" || (displayDetail === "balanced" && !!msg.timestamp);

  // The answer to a plugin request card reads as that answer, under the card.
  if (msg.role === "user" && msg.pluginRequestAnswer) {
    return (
      <div className="flex w-full self-start">
        <PluginRequestAnswerLine answer={msg.pluginRequestAnswer} />
      </div>
    );
  }

  return (
    <div
      // scroll-mt-6 leaves room above when a message scrolls to the top
      // (block:start); scroll-mb-10 leaves room below when it scrolls to
      // the bottom (block:end) so the hover footer — timestamp · copy ·
      // tokens, which hangs below the box at `top-full` — stays in view.
      className={`group relative flex flex-col scroll-mt-6 scroll-mb-10 ${isNew ? "presence-message-enter" : ""} ${
        msg.role === "user" ? "max-w-[80%] self-end items-end" : "w-full self-start items-start"
      }`}
    >
      {msg.role === "user" ? (
        <UserMessage
          contextPrefix={contextPrefix}
          files={msg.files}
          displayContent={displayContent}
        />
      ) : (
        <AssistantMessage
          msg={msg}
          ledgerSkills={ledgerSkills}
          displayContent={displayContent}
          isLast={isLast}
          isStreaming={isStreaming}
          streamingState={streamingState}
          displayDetail={displayDetail}
          onRetry={onRetry}
          onNewChat={onNewChat}
        />
      )}
      <MessageFooter msg={msg} displayContent={displayContent} showTimestamp={showTimestamp} />
    </div>
  );
}

export function MessageList({
  messages,
  isStreaming,
  streamingState,
  displayDetail,
  compact = false,
  onRetry,
  onNewChat,
}: MessageListProps) {
  const { scrollRef, isAtBottom, scrollToBottom } = useSmartScroll(messages);

  // Scroll to bottom when streaming ends with a stop reason notice.
  // The `done` event updates the last message in place (no length change),
  // so useSmartScroll's length-based trigger doesn't fire.
  const prevStreamingRef = useRef(isStreaming);
  useEffect(() => {
    const wasStreaming = prevStreamingRef.current;
    prevStreamingRef.current = isStreaming;
    if (wasStreaming && !isStreaming && messages.length > 0) {
      const lastMsg = messages[messages.length - 1];
      if (lastMsg?.stopReason) {
        requestAnimationFrame(() => scrollToBottom("smooth"));
      }
    }
  }, [isStreaming, messages, scrollToBottom]);

  // Track which messages existed on mount/load so we don't animate them.
  // Only messages added after the initial render get the entrance animation.
  const initialCountRef = useRef(messages.length);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the first message's timestamp changes only when another conversation replaces the list; appending (a new turn, streaming) leaves it, and must keep the baseline
  useEffect(() => {
    // When conversation changes (messages replaced wholesale), update the baseline
    initialCountRef.current = messages.length;
  }, [messages[0]?.timestamp]);

  if (messages.length === 0) {
    return (
      <div className="flex-1 overflow-y-auto px-8 py-6 flex items-center justify-center">
        <p className="font-heading text-lg text-muted-foreground">Ask anything...</p>
      </div>
    );
  }

  // Messages carry no id, so a message is keyed by its position within its
  // conversation, named by its first message's timestamp: opening another
  // conversation remounts every message rather than handing the new one the
  // old one's view state (an expanded chip) at the same index.
  const conversationMark = messages[0]?.timestamp ?? "";

  // Which turns announce their equipment. A sequence-level decision, so it is
  // made here where the sequence lives — `LedgerLine` renders what it is given.
  const ledgerRows = ledgerChanges(messages);

  return (
    <div className="relative flex-1 min-h-0" data-compact={compact ? "true" : undefined}>
      <div ref={scrollRef} className="h-full overflow-y-auto">
        <div className={`py-6 flex flex-col gap-10 ${compact ? "px-4" : "px-8 max-w-4xl mx-auto"}`}>
          {messages.map((msg, idx) => (
            <MessageItem
              // biome-ignore lint/suspicious/noArrayIndexKey: a conversation's messages change only at the end (appended, or truncated on retry), never reordered, and the prefix changes with the conversation
              key={`${conversationMark}:${idx}`}
              msg={msg}
              ledgerSkills={ledgerRows[idx]}
              isNew={idx >= initialCountRef.current}
              isLast={idx === messages.length - 1}
              isStreaming={isStreaming}
              streamingState={streamingState}
              displayDetail={displayDetail}
              onRetry={onRetry}
              onNewChat={onNewChat}
            />
          ))}
          {/* Spacer: ensures any message can scroll to the top of the viewport */}
          <div className="min-h-[60vh] shrink-0" />
        </div>
      </div>

      {/* Jump to bottom */}
      {!isAtBottom && (
        <Tooltip label="Jump to bottom" side="top">
          <button
            type="button"
            onClick={() => scrollToBottom("smooth")}
            aria-label="Jump to bottom"
            className="absolute bottom-3 left-1/2 -translate-x-1/2 flex size-8 items-center justify-center rounded-full border border-border bg-popover text-muted-foreground shadow-md hover:bg-muted hover:text-foreground hover:border-foreground/20 transition-colors cursor-pointer z-10"
          >
            <ChevronDown className="w-4 h-4" />
          </button>
        </Tooltip>
      )}
    </div>
  );
}
