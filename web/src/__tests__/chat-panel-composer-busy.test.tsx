// ---------------------------------------------------------------------------
// ChatPanel — a running turn gates sending, never composing.
//
// The composer is editable for the whole of a turn, its draft belongs to the
// conversation it was written in, and a turn ending returns the cursor to it
// without taking focus the user put somewhere else. This mounts the real panel
// over the real provider and drives the textarea the way a person does.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { defineHappyDomErrorClasses } from "../../test/happy-dom";
import { realClient } from "../../test/setup";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

defineHappyDomErrorClasses();

/** Makes the workspace's `/chat/start` fail, as a network error on the first send would. */
let failStart = false;

const DEFAULT_MODEL = "anthropic:claude-sonnet-4-6";
/** The model a loaded conversation is bound to. */
let boundModel: string | undefined = DEFAULT_MODEL;
/** What runs the turns, when it is not the default runtime. */
let runsOn: RunsOnInfo | undefined;

mock.module("../api/client", () => ({
  ...realClient,
  callTool: mock(async (server: string, tool: string, args?: { id?: string }) => {
    if (server === "conversations" && tool === "get") {
      return {
        isError: false,
        structuredContent: {
          metadata: {
            id: args?.id ?? "conv_other",
            model: boundModel,
          },
          messages: [],
        },
        content: [],
      };
    }
    return { structuredContent: null, content: [] };
  }),
  startChatTurn: mock(async () => {
    if (failStart) throw new Error("start failed");
    return { conversationId: "conv_busy" };
  }),
}));

mock.module("../api/conversation-stream", () => ({
  connectConversationStream: () => ({ close() {} }),
}));

const React = await import("react");
const ReactDOMClient = await import("react-dom/client");
const { act } = await import("react");
const { MemoryRouter } = await import("react-router-dom");
const { ChatProvider, useChatContext } = await import("../context/ChatContext");
const { WorkspaceProvider } = await import("../context/WorkspaceContext");
const { ChatPanel } = await import("../components/ChatPanel");
const { chatStore } = await import("../hooks/chat-store");

import type { ChatContextValue } from "../context/ChatContext";
import type { WorkspaceInfo } from "../context/WorkspaceContext";
import type { ChatMessage } from "../hooks/chat-store";
import type { RunsOnInfo } from "../types";

const WS_A: WorkspaceInfo = {
  id: "ws_00079598e311c160",
  name: "Alpha",
  connectorCount: 0,
  memberCount: 1,
  userRole: "admin",
};

let container: HTMLDivElement;
let root: ReturnType<typeof ReactDOMClient.createRoot>;
let sent: Array<{ text: string }>;
let newChats: number;
/** The provider's live value, for driving New chat and Recent the way the shell does. */
let chat: ChatContextValue;

function ChatProbe() {
  chat = useChatContext();
  return null;
}

async function render(isStreaming: boolean, messages: ChatMessage[] = []): Promise<void> {
  await act(async () => {
    root.render(
      React.createElement(
        MemoryRouter,
        { initialEntries: ["/w/00079598e311c160/overview"] },
        React.createElement(WorkspaceProvider, {
          initialWorkspaces: [WS_A],
          initialActiveId: "ws_00079598e311c160",
          children: React.createElement(ChatProvider, {
            currentUserId: "u1",
            initialConfig: {
              configuredProviders: ["anthropic"],
              newConversationModel: DEFAULT_MODEL,
              runsOn,
            },
            children: React.createElement(
              React.Fragment,
              null,
              React.createElement(ChatProbe),
              React.createElement(ChatPanel, {
                messages,
                isStreaming,
                error: null,
                sendMessage: async (text: string) => {
                  sent.push({ text });
                },
                newConversation: () => {
                  newChats++;
                },
              }),
            ),
          }),
        }),
      ),
    );
  });
}

async function mountPanel(isStreaming: boolean, messages: ChatMessage[] = []): Promise<void> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = ReactDOMClient.createRoot(container);
  await render(isStreaming, messages);
}

function textarea(): HTMLTextAreaElement {
  const el = container.querySelector("textarea");
  if (!el) throw new Error("composer textarea not rendered");
  return el;
}

// happy-dom's `dispatchEvent` accepts only its own window's event classes, not
// the runtime's globals.
const win = window;

/** Type the way a person does: set the value natively, then fire `input`. */
async function type(value: string): Promise<void> {
  const el = textarea();
  const setter = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(el) as HTMLTextAreaElement,
    "value",
  )?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
}

async function pressEnter(): Promise<void> {
  await act(async () => {
    textarea().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
}

beforeEach(() => {
  chatStore.reset();
  sent = [];
  newChats = 0;
  failStart = false;
  boundModel = DEFAULT_MODEL;
  runsOn = undefined;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("the composer during a turn", () => {
  test("stays editable, and Enter waits instead of sending", async () => {
    await mountPanel(true);
    expect(textarea().disabled).toBe(false);

    await type("the next thought");
    await pressEnter();

    expect(sent).toHaveLength(0);
    expect(textarea().value).toBe("the next thought");
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Still replying");
  });

  test("sends on Enter once no turn is running", async () => {
    await mountPanel(false);
    await type("go");
    await pressEnter();
    expect(sent).toEqual([{ text: "go" }]);
  });
});

describe("a chat whose model cannot run", () => {
  const failed: ChatMessage[] = [
    { role: "user", content: "hello" },
    { role: "assistant", content: "", error: "It cannot run.", errorCode: "model_unavailable" },
  ];
  const offered = () =>
    Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "New chat" && !b.getAttribute("aria-label"),
    );

  test("opens a new chat from the message", async () => {
    boundModel = "openai:gpt-5";
    await mountPanel(false, failed);
    await act(async () => chat.loadConversation("conv_other"));
    await act(async () => offered()?.click());
    expect(newChats).toBe(1);
  });

  test("offers none when a new chat would open on the same model", async () => {
    await mountPanel(false, failed);
    await act(async () => chat.loadConversation("conv_other"));
    expect(offered()).toBeUndefined();
  });

  test("offers none for a chat with no recorded model, which runs on the default", async () => {
    boundModel = undefined;
    await mountPanel(false, failed);
    await act(async () => chat.loadConversation("conv_other"));
    expect(offered()).toBeUndefined();
  });

  test("offers none on a runtime that brings its own model to every chat", async () => {
    boundModel = "openai:gpt-5";
    runsOn = { id: "codex", title: "Codex", reachable: true };
    await mountPanel(false, failed);
    await act(async () => chat.loadConversation("conv_other"));
    expect(offered()).toBeUndefined();
  });

  test("offers none while a reply runs, as the header's own button does not", async () => {
    boundModel = "openai:gpt-5";
    await mountPanel(true, [...failed, { role: "user", content: "again" }]);
    await act(async () => chat.loadConversation("conv_other"));
    expect(offered()).toBeUndefined();
  });
});

describe("an unsent chat's draft", () => {
  test("survives New chat, which returns to the same unsent chat", async () => {
    await mountPanel(false);
    await type("typed, never sent");
    await act(async () => chat.newConversation());
    expect(textarea().value).toBe("typed, never sent");
  });

  test("waits in its own chat while a Recent conversation is open", async () => {
    await mountPanel(false);
    await type("typed, never sent");

    await act(async () => chat.loadConversation("conv_other"));
    expect(textarea().value).toBe("");

    await act(async () => chat.newConversation());
    expect(textarea().value).toBe("typed, never sent");
  });

  test("stops being the chat New chat returns to once its first send fails", async () => {
    await mountPanel(false);
    failStart = true;
    await act(async () => chat.sendMessage("hello"));
    expect(chat.canRetry).toBe(true);
    const failed = chat.conversationKey;

    await act(async () => chat.newConversation());
    expect(chat.conversationKey).not.toBe(failed);
    expect(chat.error).toBeNull();
    expect(chat.canRetry).toBe(false);
  });
});

describe("focus when a turn ends", () => {
  test("returns to the textarea from the composer's own Stop button", async () => {
    await mountPanel(true);
    const stop = container.querySelector<HTMLButtonElement>('button[aria-label="Stop generating"]');
    act(() => stop?.focus());
    expect(document.activeElement).toBe(stop);

    await render(false);
    expect(document.activeElement).toBe(textarea());
  });

  test("stays on a field the user moved to outside the composer", async () => {
    await mountPanel(true);
    const outside = document.createElement("input");
    document.body.appendChild(outside);
    act(() => outside.focus());

    await render(false);
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });
});
