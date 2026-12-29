import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { act, fireEvent, render } from "@testing-library/react";
import { BlockTimeline } from "../src/components/BlockTimeline.tsx";
import type { ContentBlock, StreamingState, ToolCallDisplay } from "../src/hooks/chat-store.ts";

/**
 * Locks in the first-principles UX:
 *
 *   - Every block renders inline at the spot it streamed.
 *   - Per-block chips (no per-turn aggregation).
 *   - Consecutive same-name tool blocks fold into one chip with ×N.
 *   - LiveCursor covers thinking / analyzing gaps; hides
 *     when a block is actively absorbing the state.
 *   - Tool chips spin while any call is running; mute when all done.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Fixtures
// ─────────────────────────────────────────────────────────────────────────────

function done(id: string, name = "search"): ToolCallDisplay {
  return { id, name, status: "done", ok: true, ms: 25 };
}
function running(id: string, name = "search"): ToolCallDisplay {
  return { id, name, status: "running" };
}
const text = (t: string): ContentBlock => ({ type: "text", text: t });
const reasoning = (t: string): ContentBlock => ({ type: "reasoning", text: t });
const tool = (...calls: ToolCallDisplay[]): ContentBlock => ({ type: "tool", toolCalls: calls });

function renderTimeline(opts: {
  blocks: ContentBlock[];
  isCurrentMessage?: boolean;
  streamingState?: StreamingState;
}) {
  const { blocks, isCurrentMessage = false, streamingState = null } = opts;
  return render(
    <BlockTimeline
      blocks={blocks}
      isCurrentMessage={isCurrentMessage}
      streamingState={streamingState}
      displayDetail="balanced"
    />,
  );
}

/** Find all pill heads in DOM order — avoids `.disclosure__head` selector
 *  because happy-dom rejects BEM `__` in querySelectorAll. */
function pillHeads(container: HTMLElement): HTMLButtonElement[] {
  const out: HTMLButtonElement[] = [];
  for (const b of Array.from(container.getElementsByTagName("button"))) {
    if ((b.getAttribute("class") ?? "").split(/\s+/).includes("disclosure__head")) {
      out.push(b as HTMLButtonElement);
    }
  }
  return out;
}

function liveCursorLabel(container: HTMLElement): string | null {
  for (const el of Array.from(container.getElementsByTagName("span"))) {
    if ((el.getAttribute("class") ?? "").split(/\s+/).includes("live-cursor__label")) {
      return (el.textContent ?? "").trim();
    }
  }
  return null;
}

/** The cursor's elapsed counter, or null when it isn't drawn yet. */
function liveCursorElapsed(container: HTMLElement): string | null {
  for (const el of Array.from(container.getElementsByTagName("span"))) {
    if ((el.getAttribute("class") ?? "").split(/\s+/).includes("live-cursor__elapsed")) {
      return (el.textContent ?? "").trim();
    }
  }
  return null;
}

/** The text of the first reasoning row's body, exactly as rendered. */
function reasoningText(container: HTMLElement): string | null {
  for (const el of Array.from(container.getElementsByTagName("div"))) {
    if ((el.getAttribute("class") ?? "").split(/\s+/).includes("turn-pill__reasoning")) {
      return el.textContent;
    }
  }
  return null;
}

function timeline(container: HTMLElement): string[] {
  const out: string[] = [];
  const walker = container.ownerDocument!.createTreeWalker(container, 1 /* SHOW_ELEMENT */, null);
  let node = walker.currentNode as HTMLElement | null;
  while (node) {
    const cls = node.getAttribute?.("class") ?? "";
    const classes = cls.split(/\s+/);
    if (classes.includes("streamdown-container")) {
      const t = (node.textContent ?? "").trim();
      if (t) out.push(`text:${t}`);
    } else if (classes.includes("disclosure__head")) {
      const t = (node.textContent ?? "").trim();
      if (t) out.push(`chip:${t}`);
    } else if (classes.includes("live-cursor")) {
      const t = (node.textContent ?? "").trim();
      if (t) out.push(`cursor:${t}`);
    }
    node = walker.nextNode() as HTMLElement | null;
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// Chronological rendering
// ─────────────────────────────────────────────────────────────────────────────

describe("BlockTimeline order", () => {
  it("renders blocks in stream order — text, tool, text", () => {
    // The user's reported bug: tool calls between two text spans were
    // hoisted above both. Must render inline at the spot they streamed.
    const { container } = renderTimeline({
      blocks: [text("Let me find the file."), tool(done("a", "list")), text("Got both.")],
    });
    const order = timeline(container);
    const firstText = order.findIndex((s) => s.startsWith("text:Let me find"));
    const chip = order.findIndex((s) => s.startsWith("chip:"));
    const secondText = order.findIndex((s) => s.startsWith("text:Got both"));
    expect(firstText).toBeGreaterThanOrEqual(0);
    expect(chip).toBeGreaterThan(firstText);
    expect(secondText).toBeGreaterThan(chip);
  });

  it("emits one chip per reasoning block", () => {
    // Two reasoning blocks with a text between them must surface as two
    // separate Thought chips, not collapse into one.
    const { container } = renderTimeline({
      blocks: [reasoning("first"), text("midway"), reasoning("second")],
    });
    expect(pillHeads(container).length).toBe(2);
  });

  it("skips empty (zero-token) reasoning blocks", () => {
    const { container } = renderTimeline({
      blocks: [reasoning(""), text("hi")],
    });
    expect(pillHeads(container).length).toBe(0);
  });

  it("skips a thought that is only the newlines a provider bracketed it with", () => {
    const { container } = renderTimeline({
      blocks: [reasoning("\n\n"), text("hi")],
    });
    expect(pillHeads(container).length).toBe(0);
  });

  it("drops the blank line a provider leaves on the end of a thought", () => {
    // `pre-wrap` draws that newline as real height inside the box, which
    // reads as a spacing bug rather than as the character it is.
    const { container } = renderTimeline({
      blocks: [reasoning("weighing the options\n\n")],
    });
    // The body only renders once the chip is open.
    act(() => {
      fireEvent.click(pillHeads(container)[0]);
    });
    expect(reasoningText(container)).toBe("weighing the options");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Tool-chip folding
// ─────────────────────────────────────────────────────────────────────────────

describe("BlockTimeline phase folding", () => {
  it("folds contiguous reasoning + tool blocks into ONE chip per phase", () => {
    // The user's reported pain: [Thought · 25 tokens] and [Used tools ×4]
    // as two separate chips. They are the same phase of work — one chip
    // with the reasoning + tool rows inside.
    const { container } = renderTimeline({
      blocks: [reasoning("plan"), tool(done("a", "search"), done("b", "search"))],
    });
    expect(pillHeads(container).length).toBe(1);
  });

  it("breaks the phase at a text boundary", () => {
    // Text between the two tool calls makes them distinct phases.
    const { container } = renderTimeline({
      blocks: [tool(done("a", "search")), text("midway"), tool(done("b", "search"))],
    });
    expect(pillHeads(container).length).toBe(2);
  });

  it("does NOT break the phase at a reasoning boundary", () => {
    // Reasoning is part of the phase, not a separator. [tool, reasoning,
    // tool] is ONE chip whose body lists the rows in order.
    const { container } = renderTimeline({
      blocks: [tool(done("a", "search")), reasoning("more"), tool(done("b", "search"))],
    });
    expect(pillHeads(container).length).toBe(1);
  });

  it("folds same-name consecutive tool blocks into one row with ×N", () => {
    // Within a phase, three consecutive same-name tool blocks collapse to
    // one row showing ×3. Visible in the chip's collapsed head label.
    const { container } = renderTimeline({
      blocks: [tool(done("a", "search")), tool(done("b", "search")), tool(done("c", "search"))],
    });
    const heads = pillHeads(container);
    expect(heads.length).toBe(1);
    expect(heads[0].textContent ?? "").toContain("×3");
  });

  it("keeps distinct tool names as separate rows within the same chip", () => {
    // Two consecutive tool blocks with different names share one phase
    // chip but render as two rows inside (revealed on expand).
    const { container } = renderTimeline({
      blocks: [tool(done("a", "search")), tool(done("b", "read"))],
    });
    expect(pillHeads(container).length).toBe(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Active vs settled tone
// ─────────────────────────────────────────────────────────────────────────────

describe("BlockTimeline tool tone", () => {
  function pillTones(container: HTMLElement): string[] {
    const out: string[] = [];
    for (const el of Array.from(container.getElementsByTagName("div"))) {
      if ((el.getAttribute("class") ?? "").split(/\s+/).includes("turn-pill")) {
        const tone = el.getAttribute("data-tone");
        if (tone) out.push(tone);
      }
    }
    return out;
  }

  it("spins (running tone) while any call is in flight", () => {
    const { container } = renderTimeline({
      blocks: [tool(running("a", "search"))],
      isCurrentMessage: true,
      streamingState: "working",
    });
    expect(pillTones(container)).toContain("running");
  });

  it("settles to muted (ok) tone when all calls complete", () => {
    const { container } = renderTimeline({
      blocks: [tool(done("a", "search"))],
      isCurrentMessage: false,
      streamingState: null,
    });
    const tones = pillTones(container);
    expect(tones).toContain("ok");
    expect(tones).not.toContain("running");
  });

  it("shows an error chip when a call failed", () => {
    const errorCall: ToolCallDisplay = {
      id: "err",
      name: "search",
      status: "error",
      ok: false,
      ms: 5,
    };
    const { container } = renderTimeline({
      blocks: [tool(errorCall)],
    });
    expect(pillTones(container)).toContain("error");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// LiveCursor — the gap indicator
// ─────────────────────────────────────────────────────────────────────────────

describe("LiveCursor", () => {
  it("shows 'Thinking…' for the pre-first-block warm-up", () => {
    const { container } = renderTimeline({
      blocks: [],
      isCurrentMessage: true,
      streamingState: "thinking",
    });
    expect(liveCursorLabel(container)).toBe("Thinking…");
  });

  it("shows 'Analyzing…' between a tool result and the next block", () => {
    const { container } = renderTimeline({
      blocks: [tool(done("a", "search"))],
      isCurrentMessage: true,
      streamingState: "analyzing",
    });
    expect(liveCursorLabel(container)).toBe("Analyzing…");
  });

  it("does not count out loud until a state has held for a few seconds", () => {
    // A number appearing the instant a state starts reads as noise on the
    // fast steps, which are most of them; it earns its place only once the
    // wait is long enough to be worth doubting.
    const { container } = renderTimeline({
      blocks: [tool(done("a", "search"))],
      isCurrentMessage: true,
      streamingState: "analyzing",
    });
    expect(liveCursorElapsed(container)).toBeNull();
  });

  it("counts once a state has held, and starts over when the state changes", () => {
    jest.useFakeTimers();
    try {
      const blocks = [tool(done("a", "search"))];
      const { container, rerender } = renderTimeline({
        blocks,
        isCurrentMessage: true,
        streamingState: "analyzing",
      });
      act(() => {
        jest.advanceTimersByTime(3000);
      });
      expect(liveCursorElapsed(container)).toBe("3s");

      rerender(
        <BlockTimeline
          blocks={blocks}
          isCurrentMessage
          streamingState="thinking"
          displayDetail="balanced"
        />,
      );
      act(() => {
        jest.advanceTimersByTime(1000);
      });
      expect(liveCursorLabel(container)).toBe("Thinking…");
      expect(liveCursorElapsed(container)).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it("hides during 'streaming' (text/reasoning block is absorbing the state)", () => {
    const { container } = renderTimeline({
      blocks: [text("hello")],
      isCurrentMessage: true,
      streamingState: "streaming",
    });
    expect(liveCursorLabel(container)).toBeNull();
  });

  describe("when text stops before the turn ends", () => {
    const tail = (value: string, streamingState: StreamingState = "streaming") => (
      <BlockTimeline
        blocks={[text(value)]}
        isCurrentMessage
        streamingState={streamingState}
        displayDetail="balanced"
      />
    );
    const wait = (ms: number) =>
      act(() => {
        jest.advanceTimersByTime(ms);
      });

    beforeEach(() => {
      jest.useFakeTimers();
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it("says the turn is still going once the text has been quiet", () => {
      const { container } = render(tail("All done."));
      wait(2000);
      expect(liveCursorLabel(container)).toBeNull();
      wait(500);
      expect(liveCursorLabel(container)).toBe("Still working…");
    });

    it("steps aside for more text, and counts the quiet afresh from it", () => {
      const { container, rerender } = render(tail("First"));
      wait(2500);
      expect(liveCursorLabel(container)).toBe("Still working…");
      rerender(tail("First, second"));
      expect(liveCursorLabel(container)).toBeNull();
      wait(2000);
      rerender(tail("First, second, third"));
      wait(2000);
      expect(liveCursorLabel(container)).toBeNull();
      wait(500);
      expect(liveCursorLabel(container)).toBe("Still working…");
    });

    const stream = (...blocks: ContentBlock[]) => (
      <BlockTimeline
        blocks={blocks}
        isCurrentMessage
        streamingState="streaming"
        displayDetail="balanced"
      />
    );

    it("counts afresh when later text reads the same as text that went quiet", () => {
      const { container, rerender } = render(stream(text("Let me check")));
      wait(2500);
      expect(liveCursorLabel(container)).toBe("Still working…");
      const between = [text("Let me check"), reasoning("hmm")];
      rerender(stream(...between));
      expect(liveCursorLabel(container)).toBeNull();
      rerender(stream(...between, text("Let me check")));
      expect(liveCursorLabel(container)).toBeNull();
      wait(2500);
      expect(liveCursorLabel(container)).toBe("Still working…");
    });

    it("speaks up after blank text, which shows nothing of its own", () => {
      const { container } = render(stream(tool(done("a", "search")), text("\n")));
      wait(2500);
      expect(liveCursorLabel(container)).toBe("Still working…");
    });

    it("leaves a tool that still runs to its chip, though a later one is done", () => {
      const { container } = render(
        stream(tool(running("a", "search")), tool(done("b", "fetch")), text("\n")),
      );
      wait(5000);
      expect(liveCursorLabel(container)).toBeNull();
    });

    it("goes when the turn ends", () => {
      const { container, rerender } = render(tail("All done."));
      wait(2500);
      rerender(tail("All done.", null));
      expect(liveCursorLabel(container)).toBeNull();
    });

    it("leaves quiet reasoning to its own chip, which is still running", () => {
      const { container } = renderTimeline({
        blocks: [text("Let me check"), reasoning("hmm")],
        isCurrentMessage: true,
        streamingState: "streaming",
      });
      wait(5000);
      expect(liveCursorLabel(container)).toBeNull();
    });
  });

  it("hides during 'working' (tool chip is spinning)", () => {
    const { container } = renderTimeline({
      blocks: [tool(running("r", "search"))],
      isCurrentMessage: true,
      streamingState: "working",
    });
    expect(liveCursorLabel(container)).toBeNull();
  });

  it("hides when the message is not the current streaming one", () => {
    // Historical message — no live cursor regardless of state.
    const { container } = renderTimeline({
      blocks: [reasoning("done thinking"), text("done")],
      isCurrentMessage: false,
      streamingState: null,
    });
    expect(liveCursorLabel(container)).toBeNull();
  });

  it("hides when the turn is fully done (null state)", () => {
    const { container } = renderTimeline({
      blocks: [text("complete")],
      isCurrentMessage: true,
      streamingState: null,
    });
    expect(liveCursorLabel(container)).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Reasoning chip — settled persistence
// ─────────────────────────────────────────────────────────────────────────────

describe("ToolCallRow fallback label", () => {
  it("shows the tool name when the call has no input summary", () => {
    // No-input tools (e.g. current_user()) produced rows that read as
    // just "● 7ms" — no label, no signal about what ran. Fall back to
    // the tool's stripped name so the reader can identify the call.
    const noInputCall: ToolCallDisplay = {
      id: "n1",
      name: "list_active_apps",
      status: "done",
      ok: true,
      ms: 7,
    };
    // Multi-call ToolRow renders a ToolCallRow per call. Pair the
    // no-input call with one that has input so the row enters its
    // per-call list mode.
    const withInputCall: ToolCallDisplay = {
      id: "w1",
      name: "list_active_apps",
      status: "done",
      ok: true,
      ms: 5,
      input: { query: "anything" },
    };
    const { container } = renderTimeline({
      blocks: [tool(withInputCall, noInputCall)],
    });
    // Per-call rows only render when the chip head is expanded.
    const heads = pillHeads(container);
    expect(heads.length).toBe(1);
    act(() => {
      fireEvent.click(heads[0]);
    });
    const summaries: string[] = [];
    for (const span of Array.from(container.getElementsByTagName("span"))) {
      if ((span.getAttribute("class") ?? "").split(/\s+/).includes("turn-pill__call-summary")) {
        summaries.push((span.textContent ?? "").trim());
      }
    }
    // One row is the input preview ("query: anything"); the other must
    // fall back to the tool name (the call had no input to preview).
    expect(summaries).toContain("list_active_apps");
  });
});

describe("ActivityChip fallback label", () => {
  it("leads with 'N actions' when tools mix verbs (no majority)", () => {
    // Three different verbs → no majority → fallback. Head should NOT
    // say "Worked ×3" (verb-shaped scaffolding plus a redundant count);
    // it should say "3 actions" (the count IS the truthful summary).
    const call1: ToolCallDisplay = {
      id: "a",
      name: "add_workspace_member",
      status: "done",
      ok: true,
      ms: 10,
    };
    const call2: ToolCallDisplay = {
      id: "b",
      name: "list_workspace_tools",
      status: "done",
      ok: true,
      ms: 10,
    };
    const call3: ToolCallDisplay = {
      id: "c",
      name: "remove_workspace_member",
      status: "done",
      ok: true,
      ms: 10,
    };
    const { container } = renderTimeline({
      blocks: [tool(call1, call2, call3)],
    });
    const heads = pillHeads(container);
    expect(heads.length).toBe(1);
    const headText = (heads[0].textContent ?? "").trim();
    expect(headText).toContain("3 actions");
    // The redundant `×3` suffix MUST be suppressed — the count is in
    // the label itself.
    expect(headText).not.toContain("×3");
  });
});

describe("ReasoningChip", () => {
  it("persists as a clickable 'Thought' chip on settled turns", () => {
    // Previously the only-reasoning case (no tools) hid entirely after
    // streaming. Now it stays as a clickable Thought chip so the user
    // can investigate.
    const { container } = renderTimeline({
      blocks: [reasoning("plan"), text("answer")],
      isCurrentMessage: false,
      streamingState: null,
    });
    const heads = pillHeads(container);
    expect(heads.length).toBe(1);
    expect(heads[0].textContent ?? "").toContain("Thought");
  });

  it("shows 'Thinking…' while still receiving deltas", () => {
    const { container } = renderTimeline({
      blocks: [reasoning("partial")],
      isCurrentMessage: true,
      streamingState: "streaming",
    });
    const heads = pillHeads(container);
    expect(heads.length).toBe(1);
    expect(heads[0].textContent ?? "").toContain("Thinking…");
  });
});
