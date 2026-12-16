// ---------------------------------------------------------------------------
// ChatPanel — the model control states a binding or says nothing.
//
// A conversation created before the binding existed carries no model, and the
// runtime resolves its turns from current config instead. There is nothing true
// for the control to state, and a pick there would genuinely retarget an
// existing conversation — so the control does not render at all.
//
// This is the seam that has been wrong twice: once because the client could not
// learn a binding it did have, and once because the server announced a binding
// that did not exist. Both times the picker's own tests stayed green, because
// they drive the component with hand-built props. This mounts the real panel
// over the real provider and lets `conversations__get` decide.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { defineHappyDomErrorClasses } from "../../test/happy-dom";
import { realClient } from "../../test/setup";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

defineHappyDomErrorClasses();

/** The pin `conversations__get` reports; `null` omits it from the mock. */
let mockConversationModel: string | null = null;

mock.module("../api/client", () => ({
  ...realClient,
  callTool: mock(async (server: string, tool: string, args?: { id?: string }) => {
    if (server === "conversations" && tool === "get") {
      return {
        isError: false,
        structuredContent: {
          metadata: {
            id: args?.id ?? "conv_existing",
            title: null,
            ...(mockConversationModel ? { model: mockConversationModel } : {}),
          },
          messages: [],
        },
        content: [],
      };
    }
    return { structuredContent: null, content: [] };
  }),
  startChatTurn: mock(async () => ({ conversationId: "conv_existing" })),
}));

mock.module("../api/conversation-stream", () => ({
  connectConversationStream: () => ({ close() {} }),
}));

const React = await import("react");
const ReactDOMClient = await import("react-dom/client");
const { act } = await import("react");
const { MemoryRouter } = await import("react-router-dom");
const { ChatProvider } = await import("../context/ChatContext");
const { WorkspaceProvider } = await import("../context/WorkspaceContext");
const { ChatPanel } = await import("../components/ChatPanel");
const { chatStore } = await import("../hooks/chat-store");

import type { WorkspaceInfo } from "../context/WorkspaceContext";
import type { RunsOnInfo } from "../types";

const WS_A: WorkspaceInfo = {
  id: "ws_00079598e311c160",
  name: "Alpha",
  connectorCount: 0,
  memberCount: 1,
  userRole: "admin",
};

/** Two models so the control has something to offer when it does render. */
const AVAILABLE = {
  anthropic: [
    { id: "claude-sonnet-5", name: "Claude Sonnet 5" },
    { id: "claude-haiku-4-5", name: "Claude Haiku 4.5" },
  ],
};

let container: HTMLDivElement;
let root: ReturnType<typeof ReactDOMClient.createRoot>;

async function mountPanel(convId?: string, runsOn?: RunsOnInfo): Promise<void> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = ReactDOMClient.createRoot(container);
  await act(async () => {
    root.render(
      React.createElement(
        MemoryRouter,
        { initialEntries: ["/w/00079598e311c160/overview"] },
        React.createElement(WorkspaceProvider, {
          initialWorkspaces: [WS_A],
          initialActiveId: "ws_00079598e311c160",
          children: React.createElement(ChatProvider, {
            ...(convId ? { initialConversationId: convId } : {}),
            currentUserId: "u1",
            initialConfig: {
              configuredProviders: ["anthropic"],
              newConversationModel: "anthropic:claude-sonnet-5",
              availableModels: AVAILABLE,
              ...(runsOn ? { runsOn } : {}),
            },
            children: React.createElement(ChatPanel, {
              messages: [],
              isStreaming: false,
              error: null,
              sendMessage: async () => {},
              newConversation: () => {},
            }),
          }),
        }),
      ),
    );
  });
  // Opening an existing conversation loads its metadata, exactly as the
  // conversation list does — `initialConversationId` alone only sets the id.
  // Without this the control would be absent because nothing had arrived yet,
  // and the no-binding case would pass for the wrong reason.
  if (convId) {
    await act(async () => {
      await chatStore.loadConversation(convId);
    });
  }
}

/** The control is the only listbox trigger in the composer. */
function modelControl(): HTMLElement | null {
  return container.querySelector('button[aria-haspopup="listbox"]');
}

beforeEach(() => {
  chatStore.reset();
  mockConversationModel = null;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("the composer's model control", () => {
  test("offers a choice before there is a conversation to bind", async () => {
    await mountPanel();
    expect(modelControl()?.textContent).toContain("Sonnet 5");
  });

  test("states the binding of a conversation that has one", async () => {
    mockConversationModel = "anthropic:claude-haiku-4-5";
    await mountPanel("conv_existing");
    expect(modelControl()?.textContent).toContain("Haiku 4.5");
  });
});

describe("ChatPanel model control on a runtime that brings its own model", () => {
  const CLAUDE = { id: "claude-code", title: "Claude Code", plan: "Claude Max", reachable: true };

  test("names the runtime and its plan and offers no model, before and after a binding", async () => {
    await mountPanel(undefined, CLAUDE);
    expect(modelControl()).toBeNull();
    expect(container.textContent).toContain("Claude Code · Claude Max");
    act(() => root.unmount());
    container.remove();

    mockConversationModel = "anthropic:claude-sonnet-5";
    await mountPanel("conv_existing", CLAUDE);
    expect(modelControl()).toBeNull();
    expect(container.textContent).toContain("Claude Code · Claude Max");
  });

  const OFFERING = {
    ...CLAUDE,
    model: "Opus",
    models: [
      { id: "anthropic:claude-opus-5-5", name: "Claude Opus 5.5" },
      { id: "anthropic:claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
    ],
  };

  test("offers the models its agent lists, starting at its own, and states a binding to one", async () => {
    await mountPanel(undefined, OFFERING);
    expect(modelControl()?.textContent).toContain("Opus 5.5");
    expect(container.textContent).not.toContain("(Opus)");
    act(() => root.unmount());
    container.remove();

    mockConversationModel = "anthropic:claude-sonnet-5-5";
    await mountPanel("conv_existing", OFFERING);
    expect(modelControl()?.textContent).toContain("Sonnet 5.5");
  });

  test("offers nothing for a conversation bound to a model its agent does not list", async () => {
    mockConversationModel = "openai:gpt-5";
    await mountPanel("conv_existing", OFFERING);
    expect(modelControl()).toBeNull();
    expect(container.textContent).toContain("Claude Code · Claude Max");
    expect(container.textContent).not.toContain("Opus");
  });

  test("says the runtime is not running, with the fix on hover, when its agent did not answer", async () => {
    await mountPanel(undefined, {
      id: "claude-code",
      title: "Claude Code",
      reachable: false,
      problem: "Claude Code isn't answering. Start it on this machine with `npx nimblebrain up`.",
    });
    expect(modelControl()).toBeNull();
    const status = container.querySelector('[role="status"]');
    expect(status?.textContent).toBe("Claude Code isn't running");
    expect(status?.getAttribute("title")).toContain("npx nimblebrain up");
  });
});
