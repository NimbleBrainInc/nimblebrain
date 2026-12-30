import { beforeEach, describe, expect, it, mock } from "bun:test";
import type { ChatMessage } from "../src/hooks/chat-store.ts";

// ---------------------------------------------------------------------------
// Drive the chat store directly (no React). The store is now a *viewer* over
// the server turn stream: sendTurn → startChatTurn (POST) → subscribe via
// connectConversationStream. We mock both seams and drive the captured
// stream callback to simulate server events.
//
// Bun module mocks are process-global; we spread the real client and override
// only the turn transport so sibling suites keep the real exports.
// ---------------------------------------------------------------------------

interface CapturedStream {
  conversationId: string;
  workspaceId: string;
  onEvent: (type: string, data: unknown, seq: number) => void;
  onSubscribed?: (info: { isActive: boolean; activeSeq: number }) => void;
  onError?: (error: Error) => void;
  closed: boolean;
}
let streams: CapturedStream[] = [];
let convCounter = 0;
/** Per-conversation `conversations__get` call count, so a fixture can differ
 *  between the first read and a later one. */
let getCalls: Record<string, number> = {};

const LOADED: ChatMessage[] = [
  { role: "user", content: "loaded-q" },
  { role: "assistant", content: "loaded-a", blocks: [{ type: "text", text: "loaded-a" }] },
];

// A partial disk snapshot: the trailing assistant has no terminal event yet.
const PENDING_LOADED: ChatMessage[] = [
  { role: "user", content: "loaded-q" },
  { role: "assistant", content: "part", blocks: [{ type: "text", text: "part" }], pending: true },
];

// A turn that died before producing any assistant content: the trailing
// message is the user's own. `hasPendingTail` catches this via `role === "user"`.
const STRANDED_LOADED: ChatMessage[] = [{ role: "user", content: "loaded-q" }];

// A completed conversation whose assistant turn carries ledger metadata — the
// reopen path (server jsonl-reader attaches `skillsLoaded` to the turn).
const LOADED_WITH_SKILLS: ChatMessage[] = [
  { role: "user", content: "q" },
  {
    role: "assistant",
    content: "a",
    blocks: [{ type: "text", text: "a" }],
    skillsLoaded: {
      skills: [
        {
          id: "skills/docs-guide.md",
          name: "docs-guide",
          scope: "workspace",
          tokens: 1200,
          loadedBy: "tool_affinity",
          reason: "tool-affinity matched docs__*",
        },
      ],
      totalTokens: 1200,
    },
  },
];

mock.module("../src/api/conversation-stream", () => ({
  connectConversationStream: (opts: {
    conversationId: string;
    workspaceId: string;
    onEvent: (type: string, data: unknown, seq: number) => void;
    onSubscribed?: (info: { isActive: boolean; activeSeq: number }) => void;
    onError?: (error: Error) => void;
  }) => {
    const entry: CapturedStream = {
      conversationId: opts.conversationId,
      workspaceId: opts.workspaceId,
      onEvent: opts.onEvent,
      onSubscribed: opts.onSubscribed,
      onError: opts.onError,
      closed: false,
    };
    streams.push(entry);
    return {
      close() {
        entry.closed = true;
      },
    };
  },
}));

// Captured calls into the turn transport (asserted by the retry / cancel tests).
let startCalls: Array<{ conversationId?: string; model?: string }> = [];
let cancelCalls: string[] = [];
let cancelWorkspaces: string[] = [];
// When true, startChatTurn parks until `resolvePendingStart()` is called — lets
// a test open the "Stop before /v1/chat/start resolves" window deterministically.
let deferStart = false;
let pendingStartResolvers: Array<() => void> = [];
function resolvePendingStart(): void {
  for (const r of pendingStartResolvers) r();
  pendingStartResolvers = [];
}

const actualClient = await import("../src/api/client");
mock.module("../src/api/client", () => ({
  ...actualClient,
  startChatTurn: (req: { conversationId?: string; model?: string }) => {
    startCalls.push(req);
    convCounter += 1;
    const id = req.conversationId ?? `conv_${convCounter}`;
    if (deferStart) {
      return new Promise<{ conversationId: string }>((resolve) => {
        pendingStartResolvers.push(() => resolve({ conversationId: id }));
      });
    }
    return Promise.resolve({ conversationId: id });
  },
  startChatTurnMultipart: (req: { conversationId?: string }) => {
    convCounter += 1;
    return Promise.resolve({ conversationId: req.conversationId ?? `conv_${convCounter}` });
  },
  cancelChatTurn: (id: string, workspaceId: string) => {
    cancelCalls.push(id);
    cancelWorkspaces.push(workspaceId);
    return Promise.resolve();
  },
  callTool: (_server: string, _action: string, args?: Record<string, unknown>) => {
    const id = args?.id as string | undefined;
    let nth = 0;
    if (id) {
      nth = (getCalls[id] ?? 0) + 1;
      getCalls[id] = nth;
    }
    // `conv_settling` models a turn that terminated AFTER our transcript
    // snapshot was taken: the first read is partial, a later read is complete.
    const messages =
      id === "conv_pending"
        ? PENDING_LOADED
        : id === "conv_stranded"
          ? STRANDED_LOADED
          : id === "conv_settling"
            ? nth === 1
              ? PENDING_LOADED
              : LOADED
            : id === "conv_skills"
              ? LOADED_WITH_SKILLS
              : id === "conv_stops"
                ? [
                    { role: "user", content: "a", blocks: [], timestamp: "t1" },
                    {
                      role: "assistant",
                      content: "x",
                      blocks: [],
                      timestamp: "t2",
                      stopReason: "complete",
                    },
                    { role: "user", content: "b", blocks: [], timestamp: "t3" },
                    {
                      role: "assistant",
                      content: "y",
                      blocks: [],
                      timestamp: "t4",
                      stopReason: "max_iterations",
                    },
                  ]
                : LOADED;
    return Promise.resolve({
      isError: false,
      structuredContent: { metadata: { id }, messages },
    });
  },
}));

import { createChatStore, freshDraftKey } from "../src/hooks/chat-store.ts";

// The panel starts and opens conversations in the active (focused) workspace,
// and watches and stops each in the workspace it was started or read in.
const WS = "ws_00079598e311c160";
actualClient.setActiveWorkspaceId(WS);

function lastAssistant(messages: ChatMessage[]): ChatMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant") return messages[i];
  }
  return undefined;
}

/** The most-recently-opened stream (the one a just-sent turn subscribed to). */
function latestStream(): CapturedStream {
  return streams[streams.length - 1];
}

describe("chat-store viewer", () => {
  beforeEach(() => {
    streams = [];
    convCounter = 0;
    getCalls = {};
    startCalls = [];
    cancelCalls = [];
    cancelWorkspaces = [];
    deferStart = false;
    pendingStartResolvers = [];
  });

  it("renders a sent turn from the server stream (echo consumed, no dup)", async () => {
    const store = createChatStore();
    await store.sendTurn("draft-1", { text: "hello" });
    const s = latestStream();

    // Server echoes the user message (consumed by the optimistic placeholder),
    // then streams the assistant.
    s.onEvent("user.message", { content: "hello" }, 1);
    s.onEvent("text.delta", { text: "hi " }, 2);
    s.onEvent("text.delta", { text: "there" }, 3);

    const snap = store.getSnapshot("draft-1");
    const users = snap.messages.filter((m) => m.role === "user");
    expect(users).toHaveLength(1); // not duplicated
    expect(users[0].content).toBe("hello");
    expect(lastAssistant(snap.messages)?.content).toBe("hi there");
  });

  it("keeps the analyzing state through a textless reasoning delta", async () => {
    // Anthropic sends a reasoning block's signature as a delta with no text.
    // Taking it as "streaming" hides the live cursor behind a block that
    // renders nothing, so a long think shows no indicator at all.
    const store = createChatStore();
    await store.sendTurn("draft-sig", { text: "hello" });
    const s = latestStream();

    s.onEvent("user.message", { content: "hello" }, 1);
    s.onEvent("tool.start", { id: "t1", name: "web_search" }, 2);
    s.onEvent("tool.done", { id: "t1", name: "web_search", ok: true, ms: 5 }, 3);
    expect(store.getSnapshot("draft-sig").streamingState).toBe("analyzing");

    s.onEvent("reasoning.delta", { text: "" }, 4);
    expect(store.getSnapshot("draft-sig").streamingState).toBe("analyzing");
    expect(lastAssistant(store.getSnapshot("draft-sig").messages)?.blocks ?? []).not.toContainEqual(
      {
        type: "reasoning",
        text: "",
      },
    );

    s.onEvent("reasoning.delta", { text: "weighing the results" }, 5);
    expect(store.getSnapshot("draft-sig").streamingState).toBe("streaming");
  });

  it("isolates concurrent turns into their own slices", async () => {
    const store = createChatStore();
    await store.sendTurn("kA", { text: "a" });
    const aStream = latestStream();
    await store.sendTurn("kB", { text: "b" });
    const bStream = latestStream();

    aStream.onEvent("user.message", { content: "a" }, 1);
    aStream.onEvent("text.delta", { text: "a1" }, 2);
    bStream.onEvent("user.message", { content: "b" }, 1);
    bStream.onEvent("text.delta", { text: "b1" }, 2);
    aStream.onEvent("text.delta", { text: "a2" }, 3);

    expect(lastAssistant(store.getSnapshot("kA").messages)?.content).toBe("a1a2");
    expect(lastAssistant(store.getSnapshot("kB").messages)?.content).toBe("b1");
  });

  it("remaps a draft to the real conversation id", async () => {
    const store = createChatStore();
    const draft = freshDraftKey();
    const seen: string[] = [];
    await store.sendTurn(draft, { text: "hi" }, { onConversationId: (id) => seen.push(id) });
    expect(seen).toEqual(["conv_1"]);
    expect(store.getSnapshot(draft).conversationId).toBe("conv_1");
    // The real id resolves to the same live slice.
    latestStream().onEvent("user.message", { content: "hi" }, 1);
    latestStream().onEvent("text.delta", { text: "yo" }, 2);
    expect(lastAssistant(store.getSnapshot("conv_1").messages)?.content).toBe("yo");
  });

  it("enforces per-slice single-flight", async () => {
    const store = createChatStore();
    const p1 = store.sendTurn("kA", { text: "first" });
    const p2 = store.sendTurn("kA", { text: "second" }); // ignored — already streaming
    await Promise.all([p1, p2]);
    // Only one turn started → one stream opened.
    expect(streams).toHaveLength(1);
  });

  it("finalizes on the terminal done event and closes the stream", async () => {
    const store = createChatStore();
    await store.sendTurn("kA", { text: "go" });
    const s = latestStream();
    s.onEvent("user.message", { content: "go" }, 1);
    s.onEvent("text.delta", { text: "partial" }, 2);
    s.onEvent("done", { response: "final answer", conversationId: "conv_1" }, 3);

    const snap = store.getSnapshot("kA");
    expect(snap.isStreaming).toBe(false);
    expect(lastAssistant(snap.messages)?.content).toBe("final answer");
    expect(s.closed).toBe(true);
  });

  it("recovers from an unwatchable turn: stops the spinner, keeps the sent message, stamps a recoverable error", async () => {
    const store = createChatStore();
    await store.sendTurn("kA", { text: "go" });
    const s = latestStream();
    expect(store.getSnapshot("kA").isStreaming).toBe(true);

    // The turn started server-side (startChatTurn resolved), but the event
    // stream fails unrecoverably (events route 403/404/auth) before any frame.
    s.onError?.(new Error("Conversation stream access denied: 403"));

    const snap = store.getSnapshot("kA");
    // Spinner cleared — no infinite hang.
    expect(snap.isStreaming).toBe(false);
    expect(snap.streamingState).toBeNull();
    // The user's message is NOT dropped (the turn really ran + persisted).
    const users = snap.messages.filter((m) => m.role === "user");
    expect(users).toHaveLength(1);
    expect(users[0].content).toBe("go");
    // The empty assistant placeholder carries a recoverable error.
    const assistant = lastAssistant(snap.messages);
    expect(assistant?.error).toContain("Reload");
  });

  it("does not clobber a slice that is streaming on loadConversation", async () => {
    const store = createChatStore();
    await store.sendTurn("conv_1", { text: "go" });
    latestStream().onEvent("user.message", { content: "go" }, 1);
    latestStream().onEvent("text.delta", { text: "streaming-text" }, 2);

    await store.loadConversation("conv_1");
    expect(lastAssistant(store.getSnapshot("conv_1").messages)?.content).toBe("streaming-text");
  });

  it("resumes a live turn whose partial copy is on disk: trims the pending tail, replay rebuilds it", async () => {
    const store = createChatStore();
    // conv_pending's disk tail is an in-flight turn (assistant flagged pending).
    await store.loadConversation("conv_pending");
    const s = latestStream();
    // Server says the turn is live. The disk tail IS that turn's partial copy
    // (pending) → trim it so the replay rebuilds it without duplicating.
    s.onSubscribed?.({ isActive: true, activeSeq: 2 });
    expect(store.getSnapshot("conv_pending").messages).toHaveLength(0);
    // Streaming indicator shows immediately, before any replayed event arrives.
    expect(store.getSnapshot("conv_pending").isStreaming).toBe(true);

    s.onEvent("user.message", { content: "loaded-q" }, 1);
    s.onEvent("text.delta", { text: "fresh" }, 2);
    expect(lastAssistant(store.getSnapshot("conv_pending").messages)?.content).toBe("fresh");
    expect(
      store.getSnapshot("conv_pending").messages.filter((m) => m.role === "user"),
    ).toHaveLength(1);
  });

  it("refetches at most once when a pending tail outlives its run (no unbounded resume loop)", async () => {
    const store = createChatStore();
    // conv_pending's disk tail is permanently partial: its trailing assistant
    // never gets a terminal event, so every refetch returns the same pending
    // shape. This is the state a turn leaves when it dies without persisting
    // a terminal frame.
    await store.loadConversation("conv_pending");

    // The server reports no live turn AND nothing in the grace buffer — the
    // run is gone, so no replay can ever complete the tail. The server sends a
    // `subscribed` frame on every connect, so drive one per opened stream.
    // Bounded so a regression fails the assertion instead of hanging the suite.
    for (let i = 0; i < 10; i++) {
      const s = streams[streams.length - 1];
      if (!s || s.closed) break;
      s.onSubscribed?.({ isActive: false, activeSeq: 0 });
      await new Promise((r) => setTimeout(r, 0));
    }

    // One initial connection + at most one refetch attempt. More means the
    // refetch is re-entering itself with no termination condition.
    expect(streams.length).toBeLessThanOrEqual(2);
    // And the viewer must not be left spinning on a turn that will never land.
    expect(store.getSnapshot("conv_pending").isStreaming).toBe(false);
  });

  it("settles a turn stranded before any assistant content instead of refetching forever", async () => {
    const store = createChatStore();
    // The turn died before persisting any assistant message, so the trailing
    // message is the user's own — permanently "pending" by `hasPendingTail`.
    await store.loadConversation("conv_stranded");

    for (let i = 0; i < 10; i++) {
      const s = streams[streams.length - 1];
      if (!s || s.closed) break;
      s.onSubscribed?.({ isActive: false, activeSeq: 0 });
      await new Promise((r) => setTimeout(r, 0));
    }

    expect(streams.length).toBeLessThanOrEqual(2);
    const snap = store.getSnapshot("conv_stranded");
    expect(snap.isStreaming).toBe(false);
    // The user's message survives, and the notice rides an empty assistant
    // message at the tail — not `slice.error`, whose banner a follow-up clears.
    expect(snap.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(snap.messages[0].content).toBe("loaded-q");
    expect(lastAssistant(snap.messages)?.error).toBe(
      "This response was interrupted and never finished.",
    );
    expect(snap.error).toBeNull();
  });

  it("recovers a turn that terminated between the transcript snapshot and the subscribe", async () => {
    const store = createChatStore();
    // Snapshot taken while the turn was still in flight → partial tail.
    await store.loadConversation("conv_settling");

    // The turn then finished AND its RunBus log aged out of the 30s grace
    // window before this stream's first `subscribed` frame arrived — reachable
    // because the SSE connect retries with backoff up to 30s, so the gap
    // between the transcript read and the first subscribe is not bounded by a
    // single round-trip. The server therefore reports no run at all, while disk
    // now holds the completed turn. This is the refetch's winning position: it
    // is the difference between rendering the finished answer and telling the
    // user their completed turn was interrupted.
    latestStream().onSubscribed?.({ isActive: false, activeSeq: 0 });
    await new Promise((r) => setTimeout(r, 0));

    const snap = store.getSnapshot("conv_settling");
    expect(snap.messages).toEqual(LOADED);
    expect(snap.error).toBeNull();
    expect(lastAssistant(snap.messages)?.error).toBeUndefined();
  });

  it("notes a loaded run's stopReason only when it did not complete", async () => {
    const store = createChatStore();
    await store.loadConversation("conv_stops");
    const stops = store
      .getSnapshot("conv_stops")
      .messages.filter((m) => m.role === "assistant")
      .map((m) => ("stopReason" in m ? m.stopReason : "(none)"));
    expect(stops).toEqual(["(none)", "max_iterations"]);
  });

  it("reports canRetry false for a settled disk-loaded turn, true after a send", async () => {
    const store = createChatStore();
    // Loaded from disk: this session never saw the original send, so there are
    // no params to replay and the UI must not offer a retry that can't act.
    await store.loadConversation("conv_stranded");
    for (let i = 0; i < 10; i++) {
      const s = streams[streams.length - 1];
      if (!s || s.closed) break;
      s.onSubscribed?.({ isActive: false, activeSeq: 0 });
      await new Promise((r) => setTimeout(r, 0));
    }
    const settled = store.getSnapshot("conv_stranded");
    expect(lastAssistant(settled.messages)?.error).toBeTruthy();
    expect(settled.canRetry).toBe(false);

    // A turn sent in this session captures its params, so retry is replayable.
    await store.sendTurn("draft-retry", { text: "hello" });
    expect(store.getSnapshot("draft-retry").canRetry).toBe(true);
  });

  it("preserves a completed prior turn when a new turn goes active mid-resume (no transcript loss)", async () => {
    const store = createChatStore();
    // conv_X's disk tail is a COMPLETE prior turn (assistant, not pending).
    await store.loadConversation("conv_X");
    const s = latestStream();
    // The resume race: a NEW turn began on the server but hasn't persisted yet,
    // so the disk still shows only the finished prior turn. `isActive` is true,
    // but the trailing turn is NOT this active turn — it's a completed one and
    // must survive. The replay (per-run) carries only the new turn and appends
    // it after the preserved history. Trimming here was the transcript-loss bug.
    s.onSubscribed?.({ isActive: true, activeSeq: 1 });
    expect(store.getSnapshot("conv_X").messages).toEqual(LOADED);
    expect(store.getSnapshot("conv_X").isStreaming).toBe(true);

    s.onEvent("user.message", { content: "new-q" }, 1);
    s.onEvent("text.delta", { text: "new-a" }, 2);
    const msgs = store.getSnapshot("conv_X").messages;
    expect(msgs.map((m) => m.content)).toEqual(["loaded-q", "loaded-a", "new-q", "new-a"]);
    expect(msgs.filter((m) => m.role === "user")).toHaveLength(2);
  });

  it("closes an idle resume connection when nothing is in flight", async () => {
    const store = createChatStore();
    await store.loadConversation("conv_Y");
    const s = latestStream();
    s.onSubscribed?.({ isActive: false, activeSeq: 0 });
    expect(s.closed).toBe(true);
    // History still present.
    expect(store.getSnapshot("conv_Y").messages).toHaveLength(LOADED.length);
  });

  it("caps idle slices via LRU but keeps streaming ones", async () => {
    const store = createChatStore();
    await store.sendTurn(freshDraftKey(), { text: "go" });
    latestStream().onEvent("user.message", { content: "go" }, 1);
    for (let i = 0; i < 60; i++) store.ensureSlice(`idle-${i}`);
    expect(store.sliceCount()).toBeLessThanOrEqual(30);
    expect(store.getSnapshot("conv_1").isStreaming).toBe(true);
  });

  it("reset drops every slice and closes streams", async () => {
    const store = createChatStore();
    await store.sendTurn("kA", { text: "a" });
    const s = latestStream();
    expect(store.sliceCount()).toBeGreaterThan(0);
    store.reset();
    expect(store.sliceCount()).toBe(0);
    expect(s.closed).toBe(true);
    expect(store.getSnapshot("conv_1").messages).toEqual([]);
  });

  it("setTitle updates a conversation's slice title (live conversation.title SSE)", async () => {
    const store = createChatStore();
    await store.sendTurn("kA", { text: "a" });
    latestStream().onEvent("chat.start", { conversationId: "A" }, 1);
    expect(store.getSnapshot("A").title).toBeNull();

    store.setTitle("A", "Library Paranoia Joke");
    expect(store.getSnapshot("A").title).toBe("Library Paranoia Joke");
  });

  it("learns the conversation's model from chat.start", async () => {
    // A conversation created in this tab is never re-read through
    // `loadConversation`, so this event is the only place its binding arrives.
    // Without it the composer states the configured default over a
    // conversation running something else.
    const store = createChatStore();
    await store.sendTurn("kA", { text: "a", model: "openai:gpt-5" });
    latestStream().onEvent("chat.start", { conversationId: "A", model: "openai:gpt-5" }, 1);
    expect(store.getSnapshot("A").meta?.model).toBe("openai:gpt-5");
  });

  it("takes the model the server pinned, not the one that was asked for", async () => {
    // The pin outranks a request override on an existing conversation, so the
    // event is authoritative and the client's own ask is not.
    const store = createChatStore();
    await store.sendTurn("kA", { text: "a", model: "openai:gpt-5" });
    latestStream().onEvent(
      "chat.start",
      { conversationId: "A", model: "anthropic:claude-haiku-4-5" },
      1,
    );
    expect(store.getSnapshot("A").meta?.model).toBe("anthropic:claude-haiku-4-5");
  });

  it("setTitle is a no-op for a conversation with no slice in this tab", () => {
    const store = createChatStore();
    store.setTitle("conv_absent", "Whatever");
    expect(store.getSnapshot("conv_absent").title).toBeNull();
  });

  it("clears a stuck stream when a reconnect reports the turn already ended", async () => {
    const store = createChatStore();
    await store.sendTurn("kA", { text: "a" });
    const s = latestStream();
    s.onEvent("chat.start", { conversationId: "A" }, 1);
    s.onEvent("text.delta", { text: "partial" }, 2);
    expect(store.getSnapshot("A").isStreaming).toBe(true);

    // Reconnect after the turn ended while disconnected past the grace window:
    // server says not active and the terminal frame was GC'd (no replay).
    s.onSubscribed?.({ isActive: false, activeSeq: 0 });

    expect(store.getSnapshot("A").isStreaming).toBe(false);
    expect(store.getSnapshot("A").streamingState).toBeNull();
    // Last-seen partial is retained (a reload would fetch the final transcript).
    expect(lastAssistant(store.getSnapshot("A").messages)?.content).toBe("partial");
  });

  it("completes a partial disk tail from the grace replay on resume (no dup)", async () => {
    const store = createChatStore();
    await store.loadConversation("conv_pending");
    expect(lastAssistant(store.getSnapshot("conv_pending").messages)?.content).toBe("part");

    // Turn finished in the load→subscribe window but is still graced: not
    // active, retained run (activeSeq>0). The replay carries the full turn.
    const s = latestStream();
    s.onSubscribed?.({ isActive: false, activeSeq: 5 });
    s.onEvent("user.message", { content: "loaded-q" }, 1);
    s.onEvent("text.delta", { text: "full answer" }, 2);
    s.onEvent("done", { conversationId: "conv_pending", response: "full answer" }, 3);

    const msgs = store.getSnapshot("conv_pending").messages;
    expect(lastAssistant(msgs)?.content).toBe("full answer");
    expect(msgs.filter((m) => m.role === "user").length).toBe(1); // no duplicate turn
  });

  it("keeps a complete disk tail intact when a graced replay is available (no flicker)", async () => {
    const store = createChatStore();
    await store.loadConversation("conv_done2");
    const s = latestStream();
    // Complete tail + retained run: the grace replay must be ignored (not
    // trimmed+rebuilt) so the just-opened turn doesn't blink out and back.
    s.onSubscribed?.({ isActive: false, activeSeq: 9 });
    s.onEvent("user.message", { content: "loaded-q" }, 1);
    s.onEvent("done", { conversationId: "conv_done2", response: "loaded-a" }, 2);
    expect(store.getSnapshot("conv_done2").messages).toEqual(LOADED);
  });

  it("does not duplicate a finished turn whose grace-buffer replay still arrives", async () => {
    const store = createChatStore();
    // Disk already has the completed turn.
    await store.loadConversation("conv_done");
    expect(store.getSnapshot("conv_done").messages).toEqual(LOADED);

    // Resume finds no active turn, but the server still replays the recently
    // finished turn from its grace buffer. Those events must be dropped, not
    // re-appended on top of the disk history.
    const s = latestStream();
    s.onSubscribed?.({ isActive: false, activeSeq: 0 });
    s.onEvent("user.message", { content: "loaded-q" }, 1);
    s.onEvent("text.delta", { text: "loaded-a" }, 2);
    s.onEvent("done", { conversationId: "conv_done", response: "loaded-a" }, 3);

    expect(store.getSnapshot("conv_done").messages).toEqual(LOADED);
  });

  it("retry replays the original send params verbatim, not rebuilt ones", async () => {
    const store = createChatStore();
    await store.sendTurn("kA", { text: "explain", model: "anthropic:claude-opus-4-6" });
    latestStream().onEvent("error", { error: "crash", message: "Engine crashed" }, 1);

    store.retryLastMessage("kA");
    await Promise.resolve(); // let the retry's sendTurn run

    // Two starts: the original + the retry, both carrying the same params.
    expect(startCalls).toHaveLength(2);
    expect(startCalls[1].model).toBe("anthropic:claude-opus-4-6");
    expect(startCalls[1]).toEqual(startCalls[0]);
    // The failed pair was dropped and re-added — exactly one user message.
    expect(store.getSnapshot("kA").messages.filter((m) => m.role === "user")).toHaveLength(1);
  });

  it("keeps the stream's error code on the errored assistant message", async () => {
    const store = createChatStore();
    await store.sendTurn("kAuth", { text: "hi" });
    latestStream().onEvent(
      "error",
      { error: "model_auth_failed", message: "The model provider has no valid API key." },
      1,
    );
    const last = store.getSnapshot("kAuth").messages.at(-1);
    expect(last?.error).toBe("The model provider has no valid API key.");
    expect(last?.errorCode).toBe("model_auth_failed");
  });

  it("retry is a no-op when nothing was sent on the slice", async () => {
    const store = createChatStore();
    await store.loadConversation("conv_X"); // loaded from disk, never sent in this tab
    store.retryLastMessage("conv_X");
    await Promise.resolve();
    expect(startCalls).toHaveLength(0);
    expect(store.getSnapshot("conv_X").messages).toEqual(LOADED);
  });

  it("Stop pressed before /v1/chat/start resolves cancels once the id arrives", async () => {
    const store = createChatStore();
    deferStart = true;
    // A fresh draft has no conversationId until the POST resolves — exactly the
    // window where Stop used to be a silent no-op.
    const key = freshDraftKey();
    const sent = store.sendTurn(key, { text: "go" });
    // The POST is parked — no conversationId yet. Press Stop.
    store.cancelTurn(key);
    expect(cancelCalls).toHaveLength(0); // nothing to cancel yet — latched

    resolvePendingStart();
    await sent;

    // The deferred cancel fired with the now-known conversationId.
    expect(cancelCalls).toHaveLength(1);
    expect(cancelCalls[0]).toBe("conv_1");
    expect(cancelWorkspaces).toEqual([WS]);
  });

  it("watches and stops a conversation in the workspace its turn started in", async () => {
    const store = createChatStore();
    await store.sendTurn("kA", { text: "go" });
    expect(latestStream().workspaceId).toBe(WS);
    expect(store.getSnapshot("kA").meta?.workspaceId).toBe(WS);

    // A later focus change does not move where this conversation is addressed.
    actualClient.setActiveWorkspaceId("ws_0076759dbbe19fcc");
    try {
      store.cancelTurn("kA");
      expect(cancelWorkspaces).toEqual([WS]);
    } finally {
      actualClient.setActiveWorkspaceId(WS);
    }
  });

  it("refuses to start a turn with no active workspace", async () => {
    const store = createChatStore();
    actualClient.setActiveWorkspaceId(null);
    try {
      await store.sendTurn("kA", { text: "go" });
    } finally {
      actualClient.setActiveWorkspaceId(WS);
    }
    expect(startCalls).toHaveLength(0);
    expect(streams).toHaveLength(0);
    expect(store.getSnapshot("kA").error).not.toBeNull();
  });

  it("onError closes the stream so reopening refetches the persisted result", async () => {
    const store = createChatStore();
    await store.sendTurn("kA", { text: "watch me" });
    const s = latestStream();
    s.onEvent("text.delta", { text: "partial" }, 1);
    expect(store.getSnapshot("kA").isStreaming).toBe(true);

    // The viewer stream dies (e.g. 403/404 on the events route). The turn ran
    // server-side; this is a watch failure. The connection must be closed so a
    // later open isn't blocked from refetching.
    s.onError?.(new Error("Conversation stream access denied: 404"));
    expect(s.closed).toBe(true);
    expect(store.getSnapshot("kA").isStreaming).toBe(false);
  });

  it("reattachStreaming re-opens a resume stream after a bfcache restore", async () => {
    const store = createChatStore();
    await store.sendTurn("kA", { text: "go" });
    const before = latestStream();
    expect(store.getSnapshot("kA").isStreaming).toBe(true);

    // pagehide: sockets closed, slice state (isStreaming) deliberately kept.
    store.closeAllConnections();
    expect(before.closed).toBe(true);
    expect(store.getSnapshot("kA").isStreaming).toBe(true);

    // bfcache restore: re-attach opens a fresh resume stream (not the dead one).
    store.reattachStreaming();
    const after = latestStream();
    expect(after).not.toBe(before);

    // The resume reconciles: the server says the turn already ended → the
    // otherwise-wedged spinner clears.
    after.onSubscribed?.({ isActive: false, activeSeq: 0 });
    expect(store.getSnapshot("kA").isStreaming).toBe(false);
  });

  it("attaches skills.loaded to the assistant turn as ledger metadata (live + survives done)", async () => {
    const store = createChatStore();
    await store.sendTurn("kA", { text: "go" });
    const s = latestStream();
    s.onEvent("user.message", { content: "go" }, 1);
    // Emitted at compose time, before any block streams.
    s.onEvent(
      "skills.loaded",
      {
        runId: "r1",
        skills: [
          {
            id: "skills/docs-guide.md",
            scope: "workspace",
            tokens: 1200,
            loadedBy: "tool_affinity",
            reason: "tool-affinity matched docs__*",
          },
        ],
        totalTokens: 1200,
      },
      2,
    );
    // Surfaces immediately, before any text arrives.
    expect(lastAssistant(store.getSnapshot("kA").messages)?.skillsLoaded?.skills).toHaveLength(1);

    s.onEvent("text.delta", { text: "answer" }, 3);
    s.onEvent("done", { conversationId: "conv_1", response: "answer" }, 4);

    const finished = lastAssistant(store.getSnapshot("kA").messages);
    expect(finished?.content).toBe("answer");
    // The terminal `done` rebuild preserves the ledger metadata.
    expect(finished?.skillsLoaded?.skills[0].id).toBe("skills/docs-guide.md");
    expect(finished?.skillsLoaded?.totalTokens).toBe(1200);
  });

  it("attaches no ledger metadata for a zero-skill turn (absence is the signal)", async () => {
    const store = createChatStore();
    await store.sendTurn("kA", { text: "go" });
    const s = latestStream();
    s.onEvent("user.message", { content: "go" }, 1);
    s.onEvent("skills.loaded", { runId: "r1", skills: [], totalTokens: 0 }, 2);
    s.onEvent("done", { conversationId: "conv_1", response: "answer" }, 3);
    expect(lastAssistant(store.getSnapshot("kA").messages)?.skillsLoaded).toBeUndefined();
  });

  it("replays skills.loaded on resume — parity with the live path", async () => {
    const store = createChatStore();
    await store.loadConversation("conv_pending");
    const s = latestStream();
    s.onSubscribed?.({ isActive: true, activeSeq: 2 });
    s.onEvent("user.message", { content: "loaded-q" }, 1);
    s.onEvent(
      "skills.loaded",
      {
        runId: "r1",
        skills: [
          {
            id: "skills/a.md",
            scope: "org",
            tokens: 300,
            loadedBy: "tool_affinity",
            reason: "tool-affinity matched a__*",
          },
        ],
        totalTokens: 300,
      },
      2,
    );
    s.onEvent("text.delta", { text: "fresh" }, 3);
    const a = lastAssistant(store.getSnapshot("conv_pending").messages);
    expect(a?.content).toBe("fresh");
    expect(a?.skillsLoaded?.skills[0].id).toBe("skills/a.md");
  });

  it("reopen parity: a completed conversation carries its skills ledger metadata", async () => {
    const store = createChatStore();
    await store.loadConversation("conv_skills");
    const a = lastAssistant(store.getSnapshot("conv_skills").messages);
    expect(a?.skillsLoaded?.skills[0].id).toBe("skills/docs-guide.md");
    expect(a?.skillsLoaded?.totalTokens).toBe(1200);
  });

  it("reattachStreaming re-tails a STILL-ACTIVE turn without duplicating the user message", async () => {
    const store = createChatStore();
    await store.sendTurn("kA", { text: "go" });
    const before = latestStream();
    // Live stream got far enough to consume the optimistic echo + render partial.
    before.onEvent("user.message", { content: "go" }, 1);
    before.onEvent("text.delta", { text: "partial" }, 2);
    expect(store.getSnapshot("kA").messages.map((m) => m.content)).toEqual(["go", "partial"]);

    // bfcache: sockets closed, isStreaming kept; the in-memory tail is the
    // in-flight turn, built live so it carries NO disk `pending` flag.
    store.closeAllConnections();
    store.reattachStreaming();
    const after = latestStream();
    expect(after).not.toBe(before);

    // Turn is still running. The resume replays from seq 1 (afterSeq:0),
    // including the user.message echo — it must NOT append a second turn.
    after.onSubscribed?.({ isActive: true, activeSeq: 2 });
    after.onEvent("user.message", { content: "go" }, 1);
    after.onEvent("text.delta", { text: "partial" }, 2);
    after.onEvent("text.delta", { text: " done" }, 3);

    const msgs = store.getSnapshot("kA").messages;
    expect(msgs.map((m) => m.content)).toEqual(["go", "partial done"]);
    expect(msgs.filter((m) => m.role === "user")).toHaveLength(1);
  });
});

describe("composer drafts", () => {
  beforeEach(() => {
    streams = [];
    convCounter = 0;
    getCalls = {};
    startCalls = [];
    cancelCalls = [];
    cancelWorkspaces = [];
    deferStart = false;
    pendingStartResolvers = [];
  });

  it("keeps a draft with the conversation it was written in", () => {
    const store = createChatStore();
    store.setDraft("kA", { text: "for A" });
    store.ensureSlice("kB");
    expect(store.getDraft("kB").text).toBe("");
    expect(store.getDraft("kA").text).toBe("for A");
  });

  it("clears the draft when a send is accepted, and carries pre-remap text and files across the id remap", async () => {
    deferStart = true;
    try {
      const store = createChatStore();
      const draft = freshDraftKey();
      const followUpFile = new File(["bytes"], "follow-up.md", { type: "text/markdown" });
      store.setDraft(draft, { text: "hi" });

      const pending = store.sendTurn(draft, { text: "hi" });
      expect(store.getDraft(draft).text).toBe("");

      // Typed and attached under the temporary draft key before /chat/start
      // returns the server-assigned conversation id.
      store.setDraft(draft, { text: "pre-id follow-up", files: [followUpFile] });
      resolvePendingStart();
      await pending;

      expect(store.getDraft("conv_1").text).toBe("pre-id follow-up");
      expect(store.getDraft("conv_1").files.map((f) => f.name)).toEqual(["follow-up.md"]);
      expect(store.getDraft(draft).text).toBe("pre-id follow-up");
      expect(store.getDraft(draft).files.map((f) => f.name)).toEqual(["follow-up.md"]);

      // Further edits once the composer is keyed by the real id stay aliased.
      store.setDraft("conv_1", { text: "follow-up" });
      expect(store.getDraft(draft).text).toBe("follow-up");
    } finally {
      deferStart = false;
    }
  });

  it("leaves the draft intact when a send is refused mid-turn", async () => {
    const store = createChatStore();
    await store.sendTurn("kA", { text: "first" });
    store.setDraft("kA", { text: "second" });
    await store.sendTurn("kA", { text: "second" }); // refused — a turn is running
    expect(streams).toHaveLength(1);
    expect(store.getDraft("kA").text).toBe("second");
  });

  it("keeps a draft edited after the send was issued", async () => {
    const store = createChatStore();
    store.setDraft("kA", { text: "original, then more" });
    await store.sendTurn("kA", { text: "original" });
    expect(store.getDraft("kA").text).toBe("original, then more");
  });

  it("notifies draft subscribers without touching the transcript snapshot", () => {
    const store = createChatStore();
    store.ensureSlice("kA");
    const before = store.getSnapshot("kA");
    let sliceCalls = 0;
    let draftCalls = 0;
    store.subscribeSlice("kA", () => {
      sliceCalls += 1;
    });
    store.subscribeDraft("kA", () => {
      draftCalls += 1;
    });
    store.setDraft("kA", { text: "x" });
    expect(draftCalls).toBe(1);
    expect(sliceCalls).toBe(0);
    expect(store.getSnapshot("kA")).toBe(before);
  });

  it("keeps drafts across LRU slice eviction without pinning conversation slices", () => {
    const store = createChatStore();
    const unsent = freshDraftKey();
    const file = new File(["bytes"], "notes.md", { type: "text/markdown" });
    store.setDraft("conv_keep", { text: "unsent" });
    store.setDraft(unsent, { text: "kept draft", files: [file] });
    // Writing drafts never allocates conversation slices.
    expect(store.sliceCount()).toBe(0);

    for (let i = 0; i < 40; i++) store.ensureSlice(`kFill${i}`);
    expect(store.sliceCount()).toBeLessThanOrEqual(30);
    expect(store.getDraft("conv_keep").text).toBe("unsent");
    expect(store.getDraft(unsent).text).toBe("kept draft");
    expect(store.getDraft(unsent).files.map((f) => f.name)).toEqual(["notes.md"]);
  });

  it("never self-evicts an incoming slice when all 30 existing slices are active", async () => {
    const store = createChatStore();
    for (let i = 0; i < 30; i++) {
      const k = `conv_active_${i}`;
      store.ensureSlice(k);
      store.markActive(k);
    }
    expect(store.sliceCount()).toBe(30);

    const incoming = freshDraftKey();
    await store.sendTurn(incoming, { text: "fresh turn" });
    expect(store.getSnapshot(incoming).conversationId).toBe("conv_1");
    expect(store.sliceCount()).toBe(31);

    // Releasing active pins lets subsequent evictions return to MAX_SLICES.
    for (let i = 0; i < 30; i++) store.markInactive(`conv_active_${i}`);
    expect(store.sliceCount()).toBe(30);
  });

  it("does not evict an incoming uncached conversation during markInactive when all 30 existing slices are streaming", async () => {
    const store = createChatStore();
    for (let i = 0; i < 30; i++) {
      await store.sendTurn(freshDraftKey(), { text: `turn ${i}` });
    }
    expect(store.sliceCount()).toBe(30);
    store.markActive("conv_30");

    // Switching to an uncached conversation creates its slice before React
    // runs the previous effect's markInactive cleanup and the new markActive.
    const load = store.loadConversation("conv_recent");
    store.markInactive("conv_30");
    store.markActive("conv_recent");
    await load;

    expect(store.sliceCount()).toBe(31);
    expect(store.getSnapshot("conv_recent").conversationId).toBe("conv_recent");
    expect(store.getSnapshot("conv_recent").messages).toEqual(LOADED);
  });

  it("resets slices and drafts on syncUser when ownership changes", () => {
    const store = createChatStore();
    store.syncUser("u1");
    store.ensureSlice("conv_u1");
    store.setDraft("overview:ws_1", { text: "u1 draft" });
    expect(store.sliceCount()).toBe(1);
    expect(store.getDraft("overview:ws_1").text).toBe("u1 draft");

    store.syncUser("u1");
    expect(store.getDraft("overview:ws_1").text).toBe("u1 draft");

    store.syncUser("u2");
    expect(store.sliceCount()).toBe(0);
    expect(store.getDraft("overview:ws_1").text).toBe("");
  });

  it("drops every draft on reset", () => {
    const store = createChatStore();
    store.setDraft("kA", { text: "gone" });
    store.reset();
    expect(store.getDraft("kA").text).toBe("");
  });
});

describe("onToolDone — a finished tool call in a turn this tab sent", () => {
  beforeEach(() => {
    streams = [];
    convCounter = 0;
    getCalls = {};
    startCalls = [];
    deferStart = false;
    pendingStartResolvers = [];
  });

  it("announces each call of a sent turn once, with the input it was called with", async () => {
    const store = createChatStore();
    const heard: unknown[] = [];
    store.onToolDone((call) => heard.push(call));
    store.markActive("draft-open");
    await store.sendTurn("draft-open", { text: "open people" });
    const s = latestStream();

    s.onEvent("user.message", { content: "open people" }, 1);
    const input = { app: "People", target: "people://contacts/123" };
    s.onEvent("tool.start", { id: "t1", name: "nb__open_app", input }, 2);
    s.onEvent("tool.done", { id: "t1", name: "nb__open_app", ok: true, ms: 3, output: "" }, 3);
    // A replayed frame for the same call announces nothing new.
    s.onEvent("tool.done", { id: "t1", name: "nb__open_app", ok: true, ms: 3, output: "" }, 3);

    expect(heard).toEqual([{ id: "t1", name: "nb__open_app", ok: true, input }]);
  });

  it("never announces a call from a conversation re-attached to its running turn", async () => {
    const store = createChatStore();
    const heard: unknown[] = [];
    store.onToolDone((call) => heard.push(call));
    await store.loadConversation("conv_resume");
    const s = latestStream();

    s.onSubscribed?.({ isActive: true, activeSeq: 1 });
    s.onEvent("tool.start", { id: "t9", name: "nb__open_app", input: { app: "People" } }, 2);
    s.onEvent("tool.done", { id: "t9", name: "nb__open_app", ok: true, ms: 3, output: "" }, 3);

    expect(heard).toEqual([]);
  });

  it("never announces a call from a turn left streaming after the person moved away", async () => {
    const store = createChatStore();
    const heard: unknown[] = [];
    store.onToolDone((call) => heard.push(call));
    store.markActive("draft-away");
    await store.sendTurn("draft-away", { text: "open people" });
    const s = latestStream();
    // A new conversation or a workspace switch: the chat renders another key now,
    // and this turn keeps streaming in the background.
    store.markInactive("draft-away");

    s.onEvent("tool.start", { id: "t3", name: "nb__open_app", input: { app: "People" } }, 1);
    s.onEvent("tool.done", { id: "t3", name: "nb__open_app", ok: true, ms: 1, output: "" }, 2);

    expect(heard).toEqual([]);
  });

  it("stops announcing once the listener unsubscribes", async () => {
    const store = createChatStore();
    const heard: unknown[] = [];
    const off = store.onToolDone((call) => heard.push(call));
    off();
    await store.sendTurn("draft-off", { text: "x" });
    const s = latestStream();
    s.onEvent("tool.start", { id: "t2", name: "nb__open_app", input: {} }, 1);
    s.onEvent("tool.done", { id: "t2", name: "nb__open_app", ok: true, ms: 1, output: "" }, 2);

    expect(heard).toEqual([]);
  });
});
