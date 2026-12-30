/**
 * BlockTimeline — render an assistant turn's blocks inline, in stream order.
 *
 * First principles:
 *
 *   1. **Faithful timeline.** Each phase the LLM emits renders at the spot
 *      it streamed. No per-turn aggregation, no hoisting.
 *
 *   2. **One chip per phase of work.** A "phase" is a contiguous run of
 *      reasoning + tool blocks with no prose between. Reasoning followed by
 *      tools (the natural think→act pattern) reads as one collapsible
 *      activity, not two stacked chips. Visible prose breaks the phase —
 *      "preamble text → tools → final text" stays three distinct elements.
 *      A text block carrying no visible prose breaks nothing: the reader
 *      sees no separation, so neither does the timeline.
 *
 *   3. **Blocks are self-stating.** A chip is muted when its work is
 *      settled and active when something inside it is in flight. There is
 *      no separate turn-level status surface.
 *
 *   4. **One live row per work phase (`web/DESIGN.md`).** Pre-first-block
 *      warm-up (or a gap after prose) renders a quiet `<LiveCursor>` with the
 *      same pulsing brand dot and foreground shimmer as an active chip. Once
 *      an activity phase exists at the tail of the timeline, post-tool
 *      `analyzing` stays inside that same chip row (updating its label in
 *      place) rather than settling the chip and spawning a second row below —
 *      eliminating dual indicators and `1 → 2 → 1` vertical jitter.
 *
 * Within a phase: consecutive tool blocks whose calls share a single tool
 * name fold into one tool row with `×N`. Reasoning rows each keep their
 * own row. The chip's body lists the rows in stream order.
 */

import { AlertCircle, Check, Copy } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { Streamdown } from "streamdown";
import type { Plugin } from "../_generated/platform-schemas/plugins";
import { useChatPlugins } from "../context/ChatPluginsContext";
import type { ContentBlock, StreamingState, ToolCallDisplay } from "../hooks/chat-store";
import { useMinDisplayTime, type VisualStatus } from "../hooks/useMinDisplayTime";
import { isDocumentArtifact } from "../lib/artifact-kind";
import { formatDuration } from "../lib/format";
import { isLayoutUri } from "../lib/layout-view";
import { pluginForCall, sharedPlugin } from "../lib/plugin-attribution";
import { requestedPluginName } from "../lib/plugin-request";
import { linkSafety, rehypePlugins } from "../lib/streamdown-config";
import {
  aggregateGroup,
  type DisplayDetail,
  describeCall,
  type GroupDescription,
  type Tone,
  type ToolDescription,
} from "../lib/tool-display";
import { ArtifactChip } from "./ArtifactChip";
import { ArtifactView } from "./ArtifactView";
import { Disclosure, DisclosureChevron } from "./Disclosure";
import { InlineAppView } from "./InlineAppView";
import { InlineLayoutView } from "./InlineLayoutView";
import { PluginLabel } from "./PluginLabel";
import { PluginRequestCard } from "./PluginRequestCard";
import { ResourceLinkView } from "./ResourceLinkView";

/** True for the host-resolved `artifact://` scheme (capability output read from
 *  the data plane), distinct from `ui://` (app surfaces) and `files://`
 *  (uploads). Routed through the sanitizing ArtifactRenderer registry. */
function isArtifactUri(uri: string): boolean {
  return uri.startsWith("artifact://");
}

// ─────────────────────────────────────────────────────────────────────────────
// Data model
// ─────────────────────────────────────────────────────────────────────────────

/** One row inside an `activity` segment's chip body. */
type ActivityRow =
  | { kind: "reasoning"; text: string }
  | { kind: "tool"; name: string; calls: ToolCallDisplay[] };

/**
 * One renderable item after segmentation + within-segment tool folding.
 *
 * - `text` — single text block (whole-paragraph prose).
 * - `activity` — a contiguous run of reasoning + tool blocks with no text
 *   between, presented as ONE chip whose body lists each `rows[]` entry.
 */
type TimelineItem = { kind: "text"; text: string } | { kind: "activity"; rows: ActivityRow[] };

/**
 * Walk `blocks[]`, partition at prose boundaries, and within each activity
 * segment fold consecutive same-name tool blocks into one tool row.
 *
 * Blank text blocks, empty reasoning blocks, and empty tool blocks are all
 * dropped so the timeline doesn't render placeholders for nothing.
 */
function foldBlocks(blocks: ReadonlyArray<ContentBlock>): TimelineItem[] {
  const items: TimelineItem[] = [];
  let rows: ActivityRow[] = [];

  const flush = () => {
    if (rows.length === 0) return;
    items.push({ kind: "activity", rows });
    rows = [];
  };

  for (const block of blocks) {
    if (block.type === "text") {
      if (isBlankText(block.text)) continue;
      flush();
      items.push({ kind: "text", text: block.text });
      continue;
    }
    if (block.type === "reasoning") {
      pushReasoning(rows, block.text);
      continue;
    }
    // tool block
    if (block.toolCalls.length > 0) appendToolCalls(rows, block.toolCalls);
  }
  flush();
  return items;
}

/**
 * True when a text block carries no visible prose. Providers emit these around
 * tool calls — a bare newline between two thinking→act rounds is the common
 * shape. Such a block is invisible once rendered, so treating it as content
 * would reserve an empty line (`min-h-[1em]`) and split one phase of work into
 * two chips, both of which read as unexplained gaps in the transcript.
 *
 * Whole-block, not per-delta: a real paragraph's first delta can be whitespace,
 * so only the completed block can be judged blank.
 */
function isBlankText(text: string): boolean {
  return text.trim().length === 0;
}

/**
 * Append a reasoning row for non-empty thought; an empty block renders nothing.
 *
 * Trimmed, because the row draws the text `pre-wrap` and providers bracket a
 * thought with newlines — so an untrimmed block renders its trailing blank
 * line as real height inside the box, which reads as broken padding rather
 * than as the invisible characters it is. Trimming also settles emptiness: a
 * whitespace-only thought is nothing to show, not a blank row.
 */
function pushReasoning(rows: ActivityRow[], text: string): void {
  const thought = text.trim();
  if (thought.length > 0) rows.push({ kind: "reasoning", text: thought });
}

/** Fold a tool block into the trailing tool row when they share a non-empty
 *  tool name, otherwise start a new tool row. */
function appendToolCalls(rows: ActivityRow[], toolCalls: ReadonlyArray<ToolCallDisplay>): void {
  const sharedName = sameNameAcross(toolCalls);
  const prev = rows[rows.length - 1];
  if (
    sharedName !== null &&
    prev?.kind === "tool" &&
    prev.name === sharedName &&
    prev.name !== ""
  ) {
    prev.calls.push(...toolCalls);
    return;
  }
  rows.push({ kind: "tool", name: sharedName ?? "", calls: [...toolCalls] });
}

function sameNameAcross(calls: ReadonlyArray<ToolCallDisplay>): string | null {
  if (calls.length === 0) return null;
  const first = calls[0].name;
  for (const c of calls) if (c.name !== first) return null;
  return first;
}

// ─────────────────────────────────────────────────────────────────────────────
// BlockTimeline — top-level iterator
// ─────────────────────────────────────────────────────────────────────────────

interface BlockTimelineProps {
  blocks: ReadonlyArray<ContentBlock>;
  /** True for the currently-streaming assistant message. */
  isCurrentMessage: boolean;
  streamingState: StreamingState;
  displayDetail: DisplayDetail;
  /** True for the newest message in the conversation: only its cards take an answer. */
  isLatestMessage?: boolean;
}

export function BlockTimeline({
  blocks,
  isCurrentMessage,
  streamingState,
  displayDetail,
  isLatestMessage = false,
}: BlockTimelineProps) {
  const items = useMemo(() => foldBlocks(blocks), [blocks]);
  const linksByCall = useMemo(
    () =>
      firstLinksByCall(
        items.flatMap((item) => (item.kind === "activity" ? collectToolCalls(item.rows) : [])),
      ),
    [items],
  );

  const tailLiveState =
    isCurrentMessage && (streamingState === "analyzing" || streamingState === "thinking")
      ? streamingState
      : null;
  const trailingActivityAbsorbsCursor =
    tailLiveState !== null &&
    displayDetail !== "quiet" &&
    items.length > 0 &&
    items[items.length - 1]?.kind === "activity";

  return (
    <>
      {items.map((item, idx) => {
        const isLast = idx === items.length - 1;
        const isTailDelta = isCurrentMessage && isLast && streamingState === "streaming";
        if (item.kind === "text") {
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: items fold append-only blocks, so a streamed block grows the last item or adds one and never moves an earlier one
            <div key={`text:${idx}`} className="min-h-[1em]">
              <Streamdown
                className="streamdown-container presence-assistant-message"
                isAnimating={isTailDelta}
                linkSafety={linkSafety}
                rehypePlugins={rehypePlugins}
              >
                {item.text}
              </Streamdown>
            </div>
          );
        }
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: items fold append-only blocks, so a streamed block grows the last item or adds one and never moves an earlier one
          <div key={`activity:${idx}`} className="flex flex-col gap-3">
            <ActivityChip
              rows={item.rows}
              isReasoningTailStreaming={isTailDelta && lastRow(item.rows)?.kind === "reasoning"}
              tailLiveState={isLast ? tailLiveState : null}
              displayDetail={displayDetail}
            />
            <ToolWidgets
              calls={collectToolCalls(item.rows)}
              linksByCall={linksByCall}
              isLatestMessage={isLatestMessage}
            />
          </div>
        );
      })}
      {isCurrentMessage && !trailingActivityAbsorbsCursor && (
        <LiveCursor streamingState={streamingState} />
      )}
    </>
  );
}

function lastRow(rows: ReadonlyArray<ActivityRow>): ActivityRow | undefined {
  return rows[rows.length - 1];
}

function collectToolCalls(rows: ReadonlyArray<ActivityRow>): ToolCallDisplay[] {
  const out: ToolCallDisplay[] = [];
  for (const r of rows) if (r.kind === "tool") out.push(...r.calls);
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// Live cursor — covers the gaps between blocks
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Render only when the engine is mid-flight but no block is absorbing the
 * state. `streamingState` tells us which case we're in:
 *
 *   - `streaming` → text/reasoning block receiving deltas; that block's own
 *     active state covers it → cursor hides.
 *   - `working`   → a tool call has status="running"; the chip spins →
 *     cursor hides.
 *   - `thinking`  → pre-first-block warm-up; cursor shows "Thinking…".
 *   - `analyzing` → post-tool-result digest before next reasoning/text;
 *     cursor shows "Analyzing…".
 *   - `null`      → turn done; cursor hides.
 */
function LiveCursor({ streamingState }: { streamingState: StreamingState }) {
  const label = liveCursorLabel(streamingState);
  const elapsed = useElapsedSeconds(label);
  if (label === null) return null;
  return (
    <div className="live-cursor">
      <span className="live-dot" aria-hidden />
      <span className="live-cursor__label" role="status" aria-live="polite">
        {label}
      </span>
      {elapsed >= ELAPSED_VISIBLE_AFTER_S && (
        <span className="live-cursor__elapsed">{elapsed}s</span>
      )}
    </div>
  );
}

/** Seconds a state must hold before the cursor starts counting out loud. */
const ELAPSED_VISIBLE_AFTER_S = 3;

/**
 * Seconds the current cursor state has held, restarting whenever the label
 * changes and stopping at `null` (turn over).
 *
 * The wait itself is the thing a reader can't see: a model that thinks for two
 * minutes and a model that has hung both render as one still spinner. A number
 * that keeps moving separates them without the client learning anything about
 * what the model is doing.
 */
function useElapsedSeconds(label: string | null): number {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (label === null) {
      setElapsed(0);
      return;
    }
    const startedAt = Date.now();
    setElapsed(0);
    const id = setInterval(() => setElapsed(Math.floor((Date.now() - startedAt) / 1000)), 1000);
    return () => clearInterval(id);
  }, [label]);
  return elapsed;
}

function liveCursorLabel(streamingState: StreamingState): string | null {
  switch (streamingState) {
    case "thinking":
      return "Thinking…";
    case "analyzing":
      return "Analyzing…";
    default:
      return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Activity chip — one collapsible widget per phase of work
// ─────────────────────────────────────────────────────────────────────────────

interface ActivityChipProps {
  rows: ReadonlyArray<ActivityRow>;
  /** True when the trailing row is reasoning still receiving deltas. */
  isReasoningTailStreaming: boolean;
  /** Non-null on the trailing chip when the turn is in a gap (`thinking` / `analyzing`)
   *  so the single phase row absorbs the state in place instead of spawning a second line. */
  tailLiveState: "thinking" | "analyzing" | null;
  displayDetail: DisplayDetail;
}

function ActivityChip({
  rows,
  isReasoningTailStreaming,
  tailLiveState,
  displayDetail,
}: ActivityChipProps) {
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen((v) => !v), []);

  // Flatten every tool call across the segment so useMinDisplayTime gets a
  // stable list, then weave smoothed statuses back into descriptions for
  // tone / label derivation. Without smoothing, a 2ms tool flashes
  // running→done too briefly to register.
  const allCalls = useMemo(() => collectToolCalls(rows), [rows]);
  const visualStatuses = useMinDisplayTime(allCalls);
  const smoothedCalls = useMemo(
    () => applyVisualStatuses(allCalls, visualStatuses),
    [allCalls, visualStatuses],
  );
  const smoothedRows = useMemo(
    () => weaveSmoothed(rows, allCalls, smoothedCalls),
    [rows, allCalls, smoothedCalls],
  );
  const descriptions = useMemo(() => smoothedCalls.map(describeCall), [smoothedCalls]);
  const group = useMemo(() => aggregateGroup(descriptions), [descriptions]);
  const plugins = useChatPlugins();
  const plugin = useMemo(
    () => (allCalls.length > 0 ? sharedPlugin(allCalls, plugins) : undefined),
    [allCalls, plugins],
  );

  // When all smoothed tools are settled and no reasoning delta is streaming,
  // a trailing `analyzing` or `thinking` state stays on this same row rather
  // than jumping to a second line underneath.
  const absorbedGap = group.tone !== "running" && !isReasoningTailStreaming ? tailLiveState : null;
  const elapsed = useElapsedSeconds(absorbedGap);

  if (displayDetail === "quiet") return null;

  // Reasoning-tail streaming or absorbed post-tool analysis keeps the phase
  // row live so there is always exactly one active indicator per phase.
  const tone: Tone =
    group.tone === "running" || isReasoningTailStreaming || absorbedGap !== null
      ? "running"
      : group.tone;
  const head = chipHead(rows, group, isReasoningTailStreaming, absorbedGap);
  const isSingleRow = rows.length === 1;

  return (
    <>
      <Disclosure
        variant="turn-pill"
        tone={tone}
        expanded={open}
        onToggle={toggle}
        glyph={<HeadIcon tone={tone} />}
        body={
          isSingleRow ? (
            <SingleRowBody row={smoothedRows[0]} shownPluginId={plugin?.id} />
          ) : (
            smoothedRows.map((row, idx) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a segment's rows come from append-only blocks, so rows are only added at the end
              <ActivityRowView key={`row:${idx}`} row={row} chipPluginId={plugin?.id} />
            ))
          )
        }
      >
        <span className="turn-pill__label">{head.label}</span>
        {head.subject && <span className="turn-pill__row-subject">· {head.subject}</span>}
        {plugin && <PluginLabel plugin={plugin} />}
        {head.countSuffix > 1 && <span className="turn-pill__row-count">×{head.countSuffix}</span>}
        {tone !== "running" && head.totalMs != null && (
          <span className="turn-pill__ms">· {formatDuration(head.totalMs)}</span>
        )}
        {head.tokenLabel && <span className="turn-pill__ms">· {head.tokenLabel}</span>}
        {absorbedGap !== null && elapsed >= ELAPSED_VISIBLE_AFTER_S && (
          <span className="live-cursor__elapsed">{elapsed}s</span>
        )}
      </Disclosure>
      {/* Keep one polite live region for the absorbed phase label so screen
          readers still hear Thinking… / Analyzing… without announcing elapsed
          seconds every tick. */}
      {absorbedGap !== null && (
        <span className="sr-only" role="status" aria-live="polite">
          {head.label}
        </span>
      )}
    </>
  );
}

interface ChipHead {
  label: string;
  subject: string | null;
  /** Count to render as a `×N` suffix. 0 means "don't render the suffix". */
  countSuffix: number;
  totalMs: number | null;
  tokenLabel: string | null;
}

/**
 * Compose the chip's collapsed-state label from a `GroupDescription` plus
 * the reasoning context the aggregator doesn't see (token count, the
 * streaming-tail flag). This function does no aggregation of its own —
 * it picks tense and assembles strings.
 *
 * Fallback verb → count-led label ("3 actions"). The verb word would be
 * verb-shaped scaffolding with no real signal; the count is the strongest
 * truth we have when actions can't be characterized as one thing. The
 * `×N` suffix is suppressed in that case — the count is already in the
 * label.
 */
function chipHead(
  rows: ReadonlyArray<ActivityRow>,
  group: GroupDescription,
  isReasoningTailStreaming: boolean,
  absorbedGap: "thinking" | "analyzing" | null,
): ChipHead {
  const totalReasoningChars = rows.reduce(
    (acc, r) => (r.kind === "reasoning" ? acc + r.text.length : acc),
    0,
  );

  // Absorbed post-tool gap: update the single live row in place so the user
  // sees Analyzing… (or Thinking…) without spawning a second row underneath.
  if (absorbedGap !== null) {
    const label =
      absorbedGap === "thinking"
        ? "Thinking…"
        : group.object
          ? `Analyzing ${group.object}…`
          : "Analyzing…";
    return {
      label,
      subject: null,
      countSuffix: 0,
      totalMs: null,
      tokenLabel: null,
    };
  }

  // Pure reasoning — no tool calls in this segment.
  if (group.count === 0) {
    return {
      label: isReasoningTailStreaming ? "Thinking…" : "Thought",
      subject: null,
      countSuffix: 0,
      totalMs: null,
      tokenLabel: isReasoningTailStreaming ? null : approximateTokenLabel(totalReasoningChars),
    };
  }

  const running = group.tone === "running" || isReasoningTailStreaming;
  const { label, showCountSuffix } = formatGroupLabel(group, { running });
  return {
    label,
    subject: group.subject,
    countSuffix: showCountSuffix ? group.count : 0,
    totalMs: group.totalMs,
    tokenLabel: approximateTokenLabel(totalReasoningChars),
  };
}

/**
 * Single source of truth for "what does a group of tool calls look like?".
 * Both the phase-chip head (ActivityChip) and the per-row head (ToolRow)
 * consume this — the rule must match in both places or recovered errors,
 * fallback verbs, and count suffixes will diverge silently between
 * surfaces. Keep all label / count-suffix decisions in this one function.
 *
 *   - Fallback verb → count-led label ("3 actions"), no `×N` suffix
 *     (the count is in the label itself).
 *   - Real verb → "Verb object" (or just "Verb" when object is absent),
 *     with `×N` suffix when count > 1.
 *
 * `running` picks past- vs. present-progressive tense. Callers compute it
 * themselves — the phase chip combines `group.tone === "running"` with the
 * reasoning-tail-streaming flag (a piece of state the aggregator can't
 * see); rows just pass `group.tone === "running"`.
 */
function formatGroupLabel(
  group: GroupDescription,
  opts: { running: boolean },
): { label: string; showCountSuffix: boolean } {
  if (group.verbIsFallback) {
    return { label: `${group.count} actions`, showCountSuffix: false };
  }
  const verb = opts.running ? group.verbPresent : group.verb;
  return {
    label: group.object ? `${verb} ${group.object}` : verb,
    showCountSuffix: group.count > 1,
  };
}

/** Render one segment-body row when there's only ONE row — skip the
 *  nested row chrome and render the content directly. Click-to-expand is
 *  already provided by the chip head. */
function SingleRowBody({ row, shownPluginId }: { row: ActivityRow; shownPluginId?: string }) {
  const plugins = useChatPlugins();
  if (row.kind === "reasoning") {
    return (
      <div className="turn-pill__reasoning-wrap">
        <div className="turn-pill__reasoning">{row.text}</div>
      </div>
    );
  }
  // tool
  return (
    <div className="turn-pill__tool-wrap">
      {row.calls.length === 1 ? (
        <ToolCallDetail item={describeCall(row.calls[0])} />
      ) : (
        row.calls.map((c) => (
          <ToolCallRow
            key={c.id}
            item={describeCall(c)}
            plugin={callPluginLabel(c, plugins, shownPluginId)}
          />
        ))
      )}
    </div>
  );
}

/** Render one row in a multi-row segment body — each row is its own
 *  expandable mini-section so the user can drill into reasoning text or
 *  per-call detail without losing the surrounding context. */
function ActivityRowView({ row, chipPluginId }: { row: ActivityRow; chipPluginId?: string }) {
  if (row.kind === "reasoning") return <ReasoningRow text={row.text} />;
  return <ToolRow calls={row.calls} chipPluginId={chipPluginId} />;
}

function ReasoningRow({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen((v) => !v), []);
  const tokenLabel = approximateTokenLabel(text.length);
  return (
    <div className="turn-pill__row" data-tone="ok" data-open={open}>
      <button type="button" onClick={toggle} className="turn-pill__row-head" aria-expanded={open}>
        <RowIcon tone="ok" />
        <span className="turn-pill__row-name">Thought</span>
        {tokenLabel && <span className="turn-pill__row-subject">· {tokenLabel}</span>}
        <DisclosureChevron size={12} />
      </button>
      {open && (
        <div className="turn-pill__row-body">
          <div className="turn-pill__reasoning">{text}</div>
        </div>
      )}
    </div>
  );
}

/** `chipPluginId`: the plugin the chip head already names, which a row does not repeat. */
function ToolRow({
  calls,
  chipPluginId,
}: {
  calls: ReadonlyArray<ToolCallDisplay>;
  chipPluginId?: string;
}) {
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen((v) => !v), []);
  const descriptions = useMemo(() => calls.map(describeCall), [calls]);
  const group = useMemo(() => aggregateGroup(descriptions), [descriptions]);
  const { label, showCountSuffix } = formatGroupLabel(group, {
    running: group.tone === "running",
  });
  const plugins = useChatPlugins();
  const plugin = useMemo(() => sharedPlugin(calls, plugins), [calls, plugins]);
  return (
    <div className="turn-pill__row" data-tone={group.tone} data-open={open}>
      <button type="button" onClick={toggle} className="turn-pill__row-head" aria-expanded={open}>
        <RowIcon tone={group.tone} />
        <span className="turn-pill__row-name">{label}</span>
        {group.subject && <span className="turn-pill__row-subject">· {group.subject}</span>}
        {plugin && plugin.id !== chipPluginId && <PluginLabel plugin={plugin} />}
        {showCountSuffix && <span className="turn-pill__row-count">×{group.count}</span>}
        {group.tone !== "running" && group.totalMs != null && (
          <span className="turn-pill__row-ms">· {formatDuration(group.totalMs)}</span>
        )}
        <DisclosureChevron size={12} />
      </button>
      {open && (
        <div className="turn-pill__row-body">
          {descriptions.length === 1 ? (
            <ToolCallDetail item={descriptions[0]} />
          ) : (
            descriptions.map((d, i) => (
              <ToolCallRow
                key={d.id}
                item={d}
                plugin={callPluginLabel(calls[i], plugins, plugin?.id ?? chipPluginId)}
              />
            ))
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The plugin to label one call with inside a group of mixed calls: its own,
 * unless a head above it already names that plugin.
 */
function callPluginLabel(
  call: ToolCallDisplay | undefined,
  plugins: readonly Plugin[],
  shownPluginId: string | undefined,
): Plugin | undefined {
  const plugin = call ? pluginForCall(call, plugins) : undefined;
  return plugin && plugin.id !== shownPluginId ? plugin : undefined;
}

function ToolCallRow({ item, plugin }: { item: ToolDescription; plugin?: Plugin }) {
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen((v) => !v), []);
  const hasDetail = item.input.length > 0 || item.resultText != null || item.errorText != null;
  return (
    <div className="turn-pill__call" data-tone={item.tone} data-open={open}>
      <button
        type="button"
        onClick={toggle}
        className="turn-pill__call-head"
        aria-expanded={open}
        disabled={!hasDetail}
      >
        <RowIcon tone={item.tone} />
        {/* Always show *something* — input summary when there is one,
            otherwise the tool name. A no-input call (e.g. `current_user()`)
            still needs to identify itself; just a dot + duration tells the
            reader nothing about what ran. */}
        <span className="turn-pill__call-summary">{item.summary ?? item.name}</span>
        {plugin && <PluginLabel plugin={plugin} />}
        {item.tone !== "running" && item.durationMs != null && (
          <span className="turn-pill__call-ms">{formatDuration(item.durationMs)}</span>
        )}
        {hasDetail && <DisclosureChevron size={11} />}
      </button>
      {open && hasDetail && (
        <div className="turn-pill__call-body">
          <ToolCallDetail item={item} />
        </div>
      )}
    </div>
  );
}

function ToolCallDetail({ item }: { item: ToolDescription }) {
  return (
    <>
      {item.input.length > 0 && (
        <Section label="Input">
          <dl className="turn-pill__kv">
            {item.input.map((field) => (
              <div key={field.key} className="turn-pill__kv-row" data-kind={field.kind}>
                <dt className="turn-pill__kv-k">{field.key}</dt>
                <dd className="turn-pill__kv-v">
                  {field.kind === "long" ? (
                    <pre className="turn-pill__pre">{field.display}</pre>
                  ) : (
                    field.display
                  )}
                </dd>
              </div>
            ))}
          </dl>
        </Section>
      )}

      {item.errorText && (
        <Section label="Error" copyable={item.errorText}>
          <pre className="turn-pill__pre turn-pill__pre--error">{item.errorText}</pre>
        </Section>
      )}

      {item.resultText && !item.errorText && (
        <Section label="Result" copyable={item.resultText}>
          <pre className="turn-pill__pre">{item.resultText}</pre>
        </Section>
      )}
    </>
  );
}

function Section({
  label,
  copyable,
  children,
}: {
  label: string;
  copyable?: string;
  children: ReactNode;
}) {
  return (
    <section className="turn-pill__section">
      <header className="turn-pill__section-head">
        <span className="turn-pill__section-label">{label}</span>
        {copyable != null && <CopyButton content={copyable} />}
      </header>
      {children}
    </section>
  );
}

type CopyState = "idle" | "copied" | "failed";

function CopyButton({ content }: { content: string }) {
  const [state, setState] = useState<CopyState>("idle");
  const onClick = useCallback(
    async (e: React.MouseEvent) => {
      e.stopPropagation();
      try {
        if (!navigator.clipboard?.writeText) throw new Error("Clipboard API not available");
        await navigator.clipboard.writeText(content);
        setState("copied");
      } catch {
        setState("failed");
      }
      window.setTimeout(() => setState("idle"), 1500);
    },
    [content],
  );
  return (
    <button
      type="button"
      onClick={onClick}
      className="turn-pill__copy"
      aria-label={state === "failed" ? "Copy failed" : "Copy to clipboard"}
    >
      {state === "copied" ? (
        <>
          <Check style={{ width: 11, height: 11 }} /> copied
        </>
      ) : state === "failed" ? (
        <>
          <AlertCircle style={{ width: 11, height: 11 }} /> failed
        </>
      ) : (
        <>
          <Copy style={{ width: 11, height: 11 }} /> copy
        </>
      )}
    </button>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Tool widgets (inline app views + resource-link cards)
// ─────────────────────────────────────────────────────────────────────────────

type ResourceLinks = NonNullable<ToolCallDisplay["resourceLinks"]>;

/**
 * The resource links each call in a turn shows: a link whose source and URI an
 * earlier call in the turn already showed is left out, so one file named by
 * several calls (`files__create`, then `files__info`) shows once. A URI is only
 * an identity within its source, so the same URI from two sources shows twice.
 */
function firstLinksByCall(calls: ReadonlyArray<ToolCallDisplay>): Map<string, ResourceLinks> {
  const shown = new Set<string>();
  const out = new Map<string, ResourceLinks>();
  for (const tc of calls) {
    if (tc.status !== "done" || !tc.appName || !tc.resourceLinks) continue;
    const source = tc.appName;
    out.set(
      tc.id,
      tc.resourceLinks.filter((link) => {
        const key = JSON.stringify([source, link.uri]);
        if (shown.has(key)) return false;
        shown.add(key);
        return true;
      }),
    );
  }
  return out;
}

function ToolWidgets({
  calls,
  linksByCall,
  isLatestMessage,
}: {
  calls: ReadonlyArray<ToolCallDisplay>;
  /** The links each call shows, decided across the whole turn. */
  linksByCall: ReadonlyMap<string, ResourceLinks>;
  isLatestMessage: boolean;
}) {
  // A request for one of the person's own plugins, answered in a card.
  const pluginRequests = calls.flatMap((tc) => {
    const serverName = requestedPluginName(tc);
    return serverName ? [{ id: tc.id, serverName }] : [];
  });
  // A personal connector's view mounts under its marked name (`my_<server>`):
  // the resource routes and the bridge's `/mcp` calls resolve that name to the
  // caller's own granted connection, never the workspace's server of the same
  // name, so it renders like any other app.
  const widgets = calls.filter((tc) => tc.resourceUri && tc.status === "done" && tc.appName);
  const resourceLinkCalls = calls.filter(
    (tc) => tc.status === "done" && tc.appName && tc.resourceLinks && tc.resourceLinks.length > 0,
  );
  if (widgets.length === 0 && resourceLinkCalls.length === 0 && pluginRequests.length === 0)
    return null;
  return (
    <>
      {pluginRequests.map((r) => (
        <PluginRequestCard key={r.id} serverName={r.serverName} isLatestMessage={isLatestMessage} />
      ))}
      {widgets.map((tc) =>
        isLayoutUri(tc.resourceUri) ? (
          // A layout (`a2ui://`) is drawn by the host's renderer, from the
          // layouts read off the tool's own server.
          <InlineLayoutView
            key={tc.id}
            server={tc.appName!}
            resourceUri={tc.resourceUri}
            toolResult={{ tool: tc.name, result: tc.result }}
          />
        ) : (
          // Pass the full ui:// URI through — InlineAppView strips the scheme
          // and forwards everything after as the resource path. Never drop the
          // first segment as a namespace prefix: in two-segment URIs like
          // `ui://<state>/<method>` it is load-bearing (Reboot's convention
          // for state-scoped UI methods).
          <InlineAppView
            key={tc.id}
            appName={tc.appName!}
            resourceUri={tc.resourceUri!}
            toolResult={{ tool: tc.name, result: tc.result }}
          />
        ),
      )}
      {resourceLinkCalls.flatMap((tc) =>
        (linksByCall.get(tc.id) ?? []).map((link) =>
          // `artifact://` is the host-resolved capability-output scheme: the
          // host reads it from the data plane as the viewing user (RLS) and the
          // bytes are UNTRUSTED. Route it through ArtifactView → the sanitizing
          // ArtifactRenderer registry. This is the generic artifact read path;
          // it precedes the document/binary heuristics below, which are for the
          // connector-owned (files://, collateral://, …) resource_links.
          isArtifactUri(link.uri) ? (
            <ArtifactView
              key={`${tc.id}:${link.uri}`}
              appName={tc.appName!}
              uri={link.uri}
              name={link.name}
              mimeType={link.mimeType}
              description={link.description}
            />
          ) : // Document artifacts (markdown reports, long text) get a compact
          // chip that opens the full document in the global ArtifactPanel —
          // a 24KB research report is a document, not a chat message. Binary
          // resources (PDF, images) keep their inline preview, where
          // ResourceLinkView already picks the right HTML primitive per MIME.
          isDocumentArtifact(link.mimeType) ? (
            <ArtifactChip
              key={`${tc.id}:${link.uri}`}
              appName={tc.appName!}
              uri={link.uri}
              name={link.name}
              mimeType={link.mimeType}
              description={link.description}
            />
          ) : (
            <ResourceLinkView
              key={`${tc.id}:${link.uri}`}
              appName={tc.appName!}
              uri={link.uri}
              name={link.name}
              mimeType={link.mimeType}
              description={link.description}
            />
          ),
        ),
      )}
    </>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared chrome icons
// ─────────────────────────────────────────────────────────────────────────────

function HeadIcon({ tone }: { tone: Tone }) {
  if (tone === "running") {
    return <span className="live-dot" aria-hidden />;
  }
  if (tone === "error") {
    return (
      <AlertCircle
        className="turn-pill__icon turn-pill__icon--error"
        style={{ width: 12, height: 12 }}
      />
    );
  }
  return <span className="disclosure__dot" aria-hidden />;
}

function RowIcon({ tone }: { tone: Tone }) {
  return <HeadIcon tone={tone} />;
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function applyVisualStatuses(
  calls: ReadonlyArray<ToolCallDisplay>,
  visualStatuses: ReadonlyArray<VisualStatus>,
): ToolCallDisplay[] {
  if (visualStatuses.length !== calls.length) return [...calls];
  return calls.map((c, i) => {
    const vs = visualStatuses[i];
    if (!vs || vs.status === c.status) return c;
    return { ...c, status: vs.status };
  });
}

/**
 * Rebuild the rows array using smoothed call objects, preserving structure
 * (reasoning rows pass through; tool rows get smoothed calls in the same
 * order they appeared in the flattened list).
 */
function weaveSmoothed(
  rows: ReadonlyArray<ActivityRow>,
  origCalls: ReadonlyArray<ToolCallDisplay>,
  smoothed: ReadonlyArray<ToolCallDisplay>,
): ActivityRow[] {
  if (smoothed.length !== origCalls.length) return [...rows];
  const byId = new Map<string, ToolCallDisplay>();
  for (let i = 0; i < origCalls.length; i++) byId.set(origCalls[i].id, smoothed[i]);
  return rows.map((r) =>
    r.kind === "tool"
      ? { kind: "tool", name: r.name, calls: r.calls.map((c) => byId.get(c.id) ?? c) }
      : r,
  );
}

/** Approximate token count: 4 chars/token, k-form at ≥2500. */
function approximateTokenLabel(charCount: number): string {
  if (charCount === 0) return "";
  const tokens = Math.round(charCount / 4);
  if (tokens >= 2500) return `${(tokens / 1000).toFixed(1)}k tokens`;
  return `${tokens} tokens`;
}
