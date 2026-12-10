// ---------------------------------------------------------------------------
// WorkspaceOverviewPage — starter clicks pin the worker's default catalog
// model on an own-model runtime, and send no model on a standard runtime.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { defineHappyDomErrorClasses } from "../../test/happy-dom";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
defineHappyDomErrorClasses();

let mockRunsOn:
  | {
      id: string;
      title: string;
      plan?: string;
      model?: string;
      reachable: boolean;
      models?: { id: string; name: string }[];
    }
  | undefined;

const sendMessage = mock(
  async (_text: string, _convId?: string, _files?: File[], _model?: string) => {},
);
const openFullscreen = mock(() => {});

mock.module("../context/WorkspaceContext", () => ({
  useWorkspaceContext: () => ({
    workspaces: [
      {
        id: "ws_00079598e311c160",
        name: "Alpha",
        connectorCount: 0,
        memberCount: 1,
        userRole: "admin",
      },
    ],
  }),
}));

mock.module("../context/WorkspaceAppIconsContext", () => ({
  useWorkspaceAppIcons: () => ({
    connectors: {
      workspaceId: "ws_00079598e311c160",
      installed: [{ serverName: "demo", displayName: "Demo", status: "ready" }],
    },
    iconFor: () => null,
  }),
}));

mock.module("../context/SessionContext", () => ({
  useSession: () => ({ user: { id: "u1", orgRole: "admin" } }),
}));

mock.module("../context/ChatPanelContext", () => ({
  useChatPanelContext: () => ({ openFullscreen }),
}));

mock.module("../context/ChatContext", () => ({
  useChatContext: () => ({
    conversationId: null,
    conversationMeta: null,
    conversationKey: "new",
    isStreaming: false,
    sendMessage,
    newConversation: () => {},
  }),
  useChatConfigContext: () => ({
    chat: true,
    availableModels: {
      anthropic: [{ id: "claude-sonnet-5", name: "Claude Sonnet 5" }],
    },
    newConversationModel: "anthropic:claude-sonnet-5",
    runsOn: mockRunsOn,
    fileLimits: undefined,
  }),
}));

mock.module("../hooks/useWorkspaceBriefing", () => ({
  useWorkspaceBriefing: () => ({
    briefing: null,
    loading: false,
    error: null,
    refresh: () => {},
  }),
}));

mock.module("../hooks/useRecentConversations", () => ({
  useRecentConversations: () => [],
}));

mock.module("../hooks/useRunsNeedingReview", () => ({
  useRunsNeedingReview: () => 0,
}));

mock.module("../hooks/useConversationStarters", () => ({
  useConversationStarters: () => [
    {
      serverName: "demo",
      plugin: "Demo",
      title: "Summarize today",
      text: "Summarize what happened today",
    },
  ],
}));

const React = await import("react");
const ReactDOMClient = await import("react-dom/client");
const { act } = await import("react");
const { MemoryRouter, Route, Routes } = await import("react-router-dom");
const { WorkspaceOverviewPage } = await import("../pages/WorkspaceOverviewPage");

let container: HTMLDivElement;
let root: ReturnType<typeof ReactDOMClient.createRoot>;

async function mountOverview() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = ReactDOMClient.createRoot(container);
  await act(async () => {
    root.render(
      React.createElement(
        MemoryRouter,
        { initialEntries: ["/w/00079598e311c160"] },
        React.createElement(
          Routes,
          null,
          React.createElement(Route, {
            path: "/w/:slug",
            element: React.createElement(WorkspaceOverviewPage),
          }),
        ),
      ),
    );
  });
}

beforeEach(() => {
  mockRunsOn = undefined;
  sendMessage.mockClear();
  openFullscreen.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function clickStarter(label: string) {
  const buttons = Array.from(container.querySelectorAll("button"));
  const btn = buttons.find((b) => b.textContent?.includes(label));
  expect(btn).toBeDefined();
  btn?.click();
}

describe("WorkspaceOverviewPage starter model binding", () => {
  test("passes the worker's default catalog model when an own-model runtime offers models", async () => {
    mockRunsOn = {
      id: "claude-code",
      title: "Claude Code",
      plan: "Claude Max",
      model: "Opus",
      reachable: true,
      models: [
        { id: "anthropic:claude-opus-5-5", name: "Claude Opus 5.5" },
        { id: "anthropic:claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
      ],
    };
    await mountOverview();
    await act(async () => {
      clickStarter("Summarize today");
    });
    expect(openFullscreen).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(
      "Summarize what happened today",
      undefined,
      undefined,
      "anthropic:claude-opus-5-5",
    );
  });

  test("passes undefined when no own-model runtime is active", async () => {
    await mountOverview();
    await act(async () => {
      clickStarter("Summarize today");
    });
    expect(openFullscreen).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(
      "Summarize what happened today",
      undefined,
      undefined,
      undefined,
    );
  });
});
