import { ArrowUp, Paperclip, Square } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useComposerDraft } from "../hooks/useChat";
import { attachmentLimitHint, attachmentLimitProblem } from "../lib/attachment-limits";
import { SHORTCUTS, shortcutLabel } from "../lib/shortcuts";
import type { FileLimits, RunsOnInfo } from "../types";
import { FileAttachmentChips } from "./FileAttachmentChips";
import { ModelPicker, type PickerModel } from "./ModelPicker";

const MAX_TEXTAREA_HEIGHT = 200;

/**
 * Where every turn runs when the runtime brings its own model, in place of the
 * model control: its name and plan, or, when its agent did not answer, that it
 * is not running and what to do.
 */
function RunsOnLabel({ runsOn, picking }: { runsOn: RunsOnInfo; picking: boolean }) {
  if (!runsOn.reachable) {
    return (
      <span className="px-2 text-xs text-destructive" title={runsOn.problem} role="status">
        {runsOn.title} isn't running
      </span>
    );
  }
  // Beside a model control, the control states the model; the label naming
  // the runtime's own as well would contradict a different pick.
  const own = picking ? undefined : runsOn.model;
  const model = own ? ` (${own})` : "";
  const plan = runsOn.plan ? ` · ${runsOn.plan}` : "";
  return (
    <span
      className="px-2 text-xs text-muted-foreground"
      title={`Every turn runs on ${runsOn.title}${own ? ` with ${own}` : ""}${runsOn.plan ? `, billed to your ${runsOn.plan} plan` : ""}. Change it with npx nimblebrain use.`}
    >
      {runsOn.title}
      {model}
      {plan}
    </span>
  );
}

/**
 * The right-hand cluster of the composer's action row: which model, and go.
 * They sit together because they answer one question between them — what is
 * about to happen when you press send.
 */
function ComposerActions({
  models,
  runsOn,
  boundModel,
  defaultModel,
  pendingModel,
  onPendingModelChange,
  onNewConversationWithModel,
  busy,
  canSend,
  onSend,
  onStop,
}: {
  models?: PickerModel[];
  runsOn?: RunsOnInfo;
  boundModel?: string;
  defaultModel?: string;
  pendingModel?: string;
  onPendingModelChange?: (model: string) => void;
  onNewConversationWithModel?: (model: string) => void;
  busy: boolean;
  canSend: boolean;
  onSend: () => void;
  onStop?: () => void;
}) {
  return (
    <div className="flex items-center gap-1">
      {runsOn && (
        <RunsOnLabel
          runsOn={runsOn}
          picking={Boolean(models?.length && (pendingModel ?? defaultModel ?? boundModel))}
        />
      )}
      {models && models.length > 0 && (
        <ModelPicker
          models={models}
          selected={pendingModel ?? defaultModel}
          bound={boundModel}
          onSelect={(id) => onPendingModelChange?.(id)}
          onNewConversation={onNewConversationWithModel}
          disabled={busy}
        />
      )}
      {busy && onStop ? (
        <button
          onClick={onStop}
          type="button"
          aria-label="Stop generating"
          className="shrink-0 flex items-center justify-center w-8 h-8 rounded-sm transition-all duration-200 cursor-pointer bg-primary hover:bg-primary/90 text-primary-foreground"
        >
          <Square style={{ width: 14, height: 14 }} fill="currentColor" />
        </button>
      ) : (
        <button
          onClick={onSend}
          disabled={!canSend}
          type="button"
          aria-label="Send message"
          className={`shrink-0 flex items-center justify-center w-8 h-8 rounded-sm transition-all duration-200 ${
            canSend
              ? "cursor-pointer bg-primary hover:bg-primary/90 text-primary-foreground"
              : "bg-muted text-muted-foreground cursor-not-allowed"
          }`}
        >
          <ArrowUp style={{ width: 18, height: 18 }} />
        </button>
      )}
    </div>
  );
}

interface MessageInputProps {
  onSend: (text: string, files?: File[], model?: string) => void;
  /** The conversation key the draft belongs to. The chat store holds the draft
   *  and clears it when it accepts a send, so a send it refuses loses nothing. */
  conversationKey: string;
  /** Models this deployment offers. Empty hides the control entirely. */
  models?: PickerModel[];
  /** The runtime every turn runs on when it brings its own model; named in place of the model control. */
  runsOn?: RunsOnInfo;
  /** The binding, once the conversation exists. Absent before the first send. */
  boundModel?: string;
  /** What a message sent now would use, when nothing is bound yet. */
  defaultModel?: string;
  /** The pre-send choice. Owned above, so it can be reset per conversation. */
  pendingModel?: string;
  onPendingModelChange?: (model: string) => void;
  /** Start a fresh conversation on a chosen model, from the bound-state menu. */
  onNewConversationWithModel?: (model: string) => void;
  /** A turn is running. It gates sending, never composing: the draft stays
   *  editable so the next message can be written while the agent works. */
  busy: boolean;
  onNewConversation?: () => void;
  /** Open the keyboard-shortcuts dialog — the footer "?" affordance. */
  onShowShortcuts?: () => void;
  /** Stop the in-flight turn. When provided, the send button becomes a Stop
   *  button while a turn is streaming. */
  onStop?: () => void;
  /** Attachment limits. The composer states them and refuses a set past them. */
  fileLimits?: FileLimits;
  /** What the empty box says. Defaults to "Ask anything...". */
  placeholder?: string;
  /** Show the shortcut hints under the box. Off where the panel's shortcuts do not apply. */
  hints?: boolean;
  /** The box's accessible name. */
  label?: string;
}

export function MessageInput({
  onSend,
  conversationKey,
  models,
  runsOn,
  boundModel,
  defaultModel,
  pendingModel,
  onPendingModelChange,
  onNewConversationWithModel,
  busy,
  onNewConversation,
  onShowShortcuts,
  onStop,
  fileLimits,
  placeholder = "Ask anything...",
  hints = true,
  label,
}: MessageInputProps) {
  const [draft, setDraft] = useComposerDraft(conversationKey);
  const { text, files: attachedFiles } = draft;
  const [isFocused, setIsFocused] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  // Set when Enter is pressed while a turn runs, so the refusal is visible
  // rather than a keypress that silently does nothing. Clears with the turn.
  const [sendWaiting, setSendWaiting] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the textarea's `scrollHeight` follows `text` once it renders, so `text` is when to re-measure the DOM
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, MAX_TEXTAREA_HEIGHT)}px`;
  }, [text]);

  // Put the cursor back in the textarea when a turn ends, if focus is nowhere or
  // still on the composer (a click on Send or Stop leaves it on that button).
  // Focus the user moved elsewhere while waiting, such as an app iframe or
  // another field, stays where they put it.
  useEffect(() => {
    if (busy) return;
    setSendWaiting(false);
    const active = document.activeElement;
    const elsewhere =
      active !== null && active !== document.body && !composerRef.current?.contains(active);
    if (!elsewhere) textareaRef.current?.focus();
  }, [busy]);

  const addFiles = useCallback(
    (newFiles: FileList | File[]) => {
      const arr = Array.from(newFiles);
      if (arr.length === 0) return;
      setDraft({ files: [...attachedFiles, ...arr] });
    },
    [attachedFiles, setDraft],
  );

  const removeFile = useCallback(
    (index: number) => {
      setDraft({ files: attachedFiles.filter((_, i) => i !== index) });
    },
    [attachedFiles, setDraft],
  );

  const limitProblem = attachmentLimitProblem(attachedFiles, fileLimits);

  const handleSend = useCallback(() => {
    const trimmed = text.trim();
    if (!trimmed && attachedFiles.length === 0) return;
    if (limitProblem) return;
    if (busy) {
      setSendWaiting(true);
      return;
    }

    // Handle /clear command
    if (trimmed === "/clear" && onNewConversation) {
      setDraft({ text: "", files: [] });
      onNewConversation();
      return;
    }

    onSend(
      trimmed,
      attachedFiles.length > 0 ? attachedFiles : undefined,
      pendingModel ?? (runsOn ? defaultModel : undefined),
    );
  }, [
    text,
    attachedFiles,
    limitProblem,
    pendingModel,
    runsOn,
    defaultModel,
    busy,
    onSend,
    onNewConversation,
    setDraft,
  ]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        handleSend();
      }
    },
    [handleSend],
  );

  // Clipboard paste handler for files
  const handlePaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const files: File[] = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.kind === "file") {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
      if (files.length > 0) {
        addFiles(files);
      }
    },
    [addFiles],
  );

  // Drag-and-drop handlers
  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setIsDragOver(false);
      if (e.dataTransfer?.files) {
        addFiles(e.dataTransfer.files);
      }
    },
    [addFiles],
  );

  const handleFileInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      if (e.target.files) {
        addFiles(e.target.files);
      }
      // Reset input so the same file can be re-selected
      e.target.value = "";
    },
    [addFiles],
  );

  const canSend =
    (text.trim().length > 0 || attachedFiles.length > 0) && !busy && limitProblem === null;

  return (
    <div ref={composerRef} className="py-3 shrink-0">
      {/* biome-ignore lint/a11y/noStaticElementInteractions: a drop target, not a control: the attach button is the keyboard way to add the same files */}
      <div
        // The raised card + blue ring follows focus alone. A running turn does
        // not dim the composer: writing the next message while the agent works
        // is expected. The "working" cue lives in the conversation ("Thinking…"
        // + the streaming reply) and the Stop button, not the input box.
        className={`rounded-lg border transition-all duration-200 ${
          isDragOver
            ? "bg-card border-primary shadow-lg shadow-primary/20"
            : isFocused
              ? "bg-card border-ring shadow-lg shadow-ring/10"
              : "bg-muted border-transparent"
        }`}
        role="presentation"
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {/* Textarea */}
        <div className="px-4 pt-3">
          <textarea
            ref={textareaRef}
            className="w-full bg-transparent border-none outline-none resize-none text-sm font-sans leading-relaxed text-foreground placeholder:text-muted-foreground"
            value={text}
            onChange={(e) => setDraft({ text: e.target.value })}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            onFocus={() => setIsFocused(true)}
            onBlur={() => setIsFocused(false)}
            placeholder={
              isDragOver ? "Drop files here..." : busy ? "Write your next message..." : placeholder
            }
            aria-label={label}
            rows={1}
            style={{ minHeight: "28px", maxHeight: "200px" }}
          />
        </div>
        {/* File chips */}
        <FileAttachmentChips files={attachedFiles} onRemove={removeFile} />
        {limitProblem && (
          <p role="alert" className="px-3 pb-1 text-xs text-destructive">
            {limitProblem}
          </p>
        )}
        {/* Action buttons — attach left, send right */}
        <div className="flex items-center justify-between px-3 pb-3 pt-1">
          <div>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={handleFileInputChange}
            />
            <button
              onClick={() => fileInputRef.current?.click()}
              type="button"
              aria-label={attachmentLimitHint(fileLimits)}
              title={attachmentLimitHint(fileLimits)}
              className="shrink-0 flex items-center justify-center w-8 h-8 rounded-sm transition-all duration-200 text-muted-foreground cursor-pointer hover:text-foreground hover:bg-muted"
            >
              <Paperclip style={{ width: 16, height: 16 }} />
            </button>
          </div>
          <ComposerActions
            models={models}
            runsOn={runsOn}
            boundModel={boundModel}
            defaultModel={defaultModel}
            pendingModel={pendingModel}
            onPendingModelChange={onPendingModelChange}
            onNewConversationWithModel={onNewConversationWithModel}
            busy={busy}
            canSend={canSend}
            onSend={handleSend}
            onStop={onStop}
          />
        </div>
      </div>

      {/* Shortcut hints — status copy lives on the BlockTimeline / LiveCursor, not here. */}
      <div
        className="flex items-center justify-center gap-3 mt-2 text-3xs text-muted-foreground"
        hidden={!hints && !sendWaiting}
      >
        {sendWaiting ? (
          <span role="status">Still replying — send when it finishes, or press Stop.</span>
        ) : (
          <>
            {onNewConversation && (
              <button
                type="button"
                onClick={onNewConversation}
                className="cursor-pointer hover:text-foreground transition-colors"
              >
                <kbd className="px-1 py-0.5 font-mono bg-muted rounded border border-border text-3xs">
                  /clear
                </kbd>{" "}
                reset
              </button>
            )}
            <span>
              <kbd className="px-1 py-0.5 font-mono bg-muted rounded border border-border text-3xs">
                {shortcutLabel(SHORTCUTS.chat)}
              </kbd>{" "}
              close
            </span>
            {onShowShortcuts && (
              <button
                type="button"
                onClick={onShowShortcuts}
                className="cursor-pointer hover:text-foreground transition-colors"
              >
                <kbd className="px-1 py-0.5 font-mono bg-muted rounded border border-border text-3xs">
                  ?
                </kbd>{" "}
                shortcuts
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
