/**
 * Behavioral tests for `<SkillsBrowser lockedScope="org" />` after the
 * skills-redesign rewrite. The org-admin tab uses this surface.
 *
 *   1. No scope filter (single-scope view).
 *   2. The create form's "Name it" + "What should the agent do?" submit
 *      sends `scope: "org"` regardless of internal state — the load-
 *      bearing assertion the server's checkPathAccess can't catch.
 *   3. Initial skills__list fetch is pre-scoped to org-tier.
 */

import { afterEach, describe, expect, mock, test } from "bun:test";
import { defineHappyDomErrorClasses } from "./happy-dom";
import { realClient } from "./setup";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

defineHappyDomErrorClasses();

type CallToolArgs = { server: string; tool: string; args: Record<string, unknown> };
const callToolCalls: CallToolArgs[] = [];
// Calls that went through the workspace-scoped `callTool`. The org vantage is
// in no workspace, so this must stay empty.
const workspaceCalls: CallToolArgs[] = [];

mock.module("../src/api/client", () => ({
  ...realClient,
  callTool: async (server: string, tool: string, args: Record<string, unknown>) => {
    workspaceCalls.push({ server, tool, args });
    return { structuredContent: {}, isError: false };
  },
  callToolWithoutWorkspace: async (server: string, tool: string, args: Record<string, unknown>) => {
    callToolCalls.push({ server, tool, args });
    if (server === "skills" && tool === "list") {
      return {
        structuredContent: {
          skills: [
            {
              id: "/tmp/org/a.md",
              name: "org-a",
              description: "Org rule A.",
              scope: "org",
              layer: 3,
              status: "active",
              priority: 50,
              tokens: 40,
              source: { path: "/tmp/org/a.md" },
              loading: { wouldLoad: true, mechanism: "always" },
            },
            {
              id: "/tmp/org/b.md",
              name: "org-b",
              description: "Org rule B.",
              scope: "org",
              layer: 3,
              status: "disabled",
              priority: 50,
              tokens: 30,
              source: { path: "/tmp/org/b.md" },
              loading: { wouldLoad: true, mechanism: "always" },
            },
            {
              // Created with no description: the form stored the name as one.
              id: "/tmp/org/refund-rules.md",
              name: "refund-rules",
              description: "refund-rules",
              scope: "org",
              layer: 3,
              status: "active",
              priority: 50,
              tokens: 30,
              source: { path: "/tmp/org/refund-rules.md" },
              loading: { wouldLoad: true, mechanism: "always" },
            },
          ],
        },
        isError: false,
      };
    }
    if (server === "skills" && tool === "create") {
      return { structuredContent: { id: "/tmp/org/test.md" }, isError: false };
    }
    if (server === "skills" && tool === "read") {
      return {
        structuredContent: {
          id: args.id,
          content: "Org rule A body.",
          layer: 3,
          scope: "org",
          source: { path: args.id },
          metadata: { name: "org-a", description: "Org rule A.", priority: 50, status: "active" },
        },
        isError: false,
      };
    }
    return { structuredContent: {}, isError: false };
  },
}));

const React = await import("react");
const ReactDOMClient = await import("react-dom/client");
const { act } = await import("react");
const { MemoryRouter } = await import("react-router-dom");
const { SkillsBrowser } = await import("../src/pages/settings/SkillsTab");
const { NoticeProvider } = await import("../src/components/notices");

interface Mounted {
  container: HTMLDivElement;
  unmount(): void;
}

let mounted: Mounted | null = null;
afterEach(() => {
  mounted?.unmount();
  mounted = null;
  callToolCalls.length = 0;
  workspaceCalls.length = 0;
});

async function mount(element: React.ReactElement): Promise<Mounted> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = ReactDOMClient.createRoot(container);
  await act(async () => {
    root.render(
      React.createElement(MemoryRouter, null, React.createElement(NoticeProvider, null, element)),
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
  });
  return {
    container,
    unmount() {
      root.unmount();
      container.remove();
    },
  };
}

function clickByText(container: HTMLElement, text: string): boolean {
  for (const el of Array.from(container.querySelectorAll("button"))) {
    if (el.textContent?.includes(text)) {
      el.click();
      return true;
    }
  }
  return false;
}

describe("SkillsBrowser with lockedScope='org' (org-admin /org/skills surface)", () => {
  test("does not render a scope filter", async () => {
    mounted = await mount(React.createElement(SkillsBrowser, { lockedScope: "org" }));
    expect(mounted.container.querySelector('select[aria-label="Filter by scope"]')).toBeNull();
  });

  test("a row reads its description, or its name as words when they are the same", async () => {
    mounted = await mount(React.createElement(SkillsBrowser, { lockedScope: "org" }));
    const labels = [...mounted.container.querySelectorAll("button[aria-expanded] span.block")].map(
      (el) => el.textContent,
    );
    expect(labels).toContain("Org rule A.");
    expect(labels).toContain("Refund rules");
    expect(labels).not.toContain("refund-rules");
  });

  test("submitting + Add a skill sends scope='org' regardless of internal state", async () => {
    mounted = await mount(React.createElement(SkillsBrowser, { lockedScope: "org" }));
    await act(async () => {
      clickByText(mounted!.container, "+ Add a skill");
    });

    const nameInput = mounted.container.querySelector("#rule-name") as HTMLInputElement | null;
    const bodyInput = mounted.container.querySelector("#rule-body") as HTMLTextAreaElement | null;
    expect(nameInput).not.toBeNull();
    expect(bodyInput).not.toBeNull();

    const WindowEvent = window.Event;
    await act(async () => {
      const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setVal?.call(nameInput, "voice-rule");
      nameInput!.dispatchEvent(new WindowEvent("input", { bubbles: true }));
      const setTa = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setTa?.call(bodyInput, "Match editorial voice.");
      bodyInput!.dispatchEvent(new WindowEvent("input", { bubbles: true }));
    });
    await act(async () => {
      clickByText(mounted!.container, "Create");
    });
    await act(async () => {
      await Promise.resolve();
    });

    const createCall = callToolCalls.find((c) => c.server === "skills" && c.tool === "create");
    expect(createCall).toBeDefined();
    expect(createCall!.args.scope).toBe("org");
    expect((createCall!.args.manifest as { name?: string }).name).toBe("voice-rule");
    // Title → on-disk description (required non-empty) + row label.
    expect((createCall!.args.manifest as { description?: string }).description).toBe("voice-rule");
    // Rules are always-on; sent explicitly so the skill actually loads.
    expect((createCall!.args.manifest as { loadingStrategy?: string }).loadingStrategy).toBe(
      "always",
    );
    // The removed `type` field is no longer sent.
    expect((createCall!.args.manifest as { type?: string }).type).toBeUndefined();
  });

  test("initial skills.list fetch is pre-scoped to org", async () => {
    mounted = await mount(React.createElement(SkillsBrowser, { lockedScope: "org" }));
    const listCall = callToolCalls.find((c) => c.server === "skills" && c.tool === "list");
    expect(listCall).toBeDefined();
    expect(listCall!.args.scope).toBe("org");
  });

  test("a single-tier surface still shows the count, and no segment filter", async () => {
    mounted = await mount(React.createElement(SkillsBrowser, { lockedScope: "org" }));
    const text = mounted.container.textContent ?? "";
    // The count is visible even though there's only one tier (two active, one off).
    expect(text).toContain("3 skills · 2 on");
    // One tier → nothing to slice → no segment chips.
    expect(mounted.container.querySelector("button[aria-pressed]")).toBeNull();
  });

  test("an edit saves with no workspace, as the org vantage reads", async () => {
    mounted = await mount(React.createElement(SkillsBrowser, { lockedScope: "org" }));
    const flush = async () => {
      for (let i = 0; i < 4; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
    };
    await act(async () => {
      clickByText(mounted!.container, "Org rule A.");
    });
    await flush();
    await act(async () => {
      clickByText(mounted!.container, "Edit");
    });
    await flush();

    const body = mounted.container.querySelector("#rule-body") as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        body,
        "Edited org body.",
      );
      body.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await act(async () => {
      body.dispatchEvent(new window.FocusEvent("focusout", { bubbles: true }));
    });
    await flush();

    const update = callToolCalls.find((c) => c.tool === "update");
    expect(update?.args).toEqual({
      id: "/tmp/org/a.md",
      body: "Edited org body.",
      body_mode: "replace",
      frontmatter: "ignore",
    });
    expect(workspaceCalls).toEqual([]);
  });
});
