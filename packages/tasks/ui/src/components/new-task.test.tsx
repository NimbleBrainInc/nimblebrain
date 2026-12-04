/** New asks for one sentence and sends it to chat; without chat it opens the form. */
import { beforeAll, beforeEach, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import type * as ReactDOMClient from "react-dom/client";
import type * as HomeModule from "./HomeView.tsx";
import { TEMPLATES, type Template } from "./templates.ts";

let home: typeof HomeModule;
let createRoot: typeof ReactDOMClient.createRoot;
let container: HTMLElement;
let sent: string[];
let created: (Template | undefined)[];

beforeAll(async () => {
  const { window } = new JSDOM("", { url: "http://localhost" });
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  home = await import("./HomeView.tsx");
  ({ createRoot } = await import("react-dom/client"));
});

beforeEach(() => {
  sent = [];
  created = [];
});

async function mount(chat: boolean) {
  document.body.replaceChildren();
  container = document.createElement("div");
  document.body.appendChild(container);
  const actions: HomeModule.HomeActions = {
    onOpenTask: () => {},
    onOpenRun: () => {},
    onRunNow: () => {},
    onSetEnabled: async () => true,
    onCreate: (t) => created.push(t),
    onDescribe: chat ? (s) => sent.push(s) : undefined,
    onEditTask: () => {},
    onSeeActivity: () => {},
    onOpenBatch: () => {},
    onOpenOneoff: () => {},
  };
  await act(async () =>
    createRoot(container).render(
      createElement(home.HomeBody, {
        tasks: [],
        loading: false,
        error: null,
        stats: null,
        upcoming: null,
        readError: null,
        actions,
      }),
    ),
  );
}

async function press(label: string) {
  const button = Array.from(container.querySelectorAll("button")).find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent) === label,
  );
  if (!button) throw new Error(`no button ${label}`);
  await act(async () => button.click());
}

async function type(value: string) {
  const box = container.querySelector("textarea");
  if (!box) throw new Error("no text box");
  // React tracks the value property, so set it through the prototype's setter.
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), "value")?.set?.call(box, value);
  await act(async () => {
    box.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

test("New sends the sentence to chat and closes", async () => {
  await mount(true);
  await press("New");
  expect(container.querySelector("form")).toBeNull();
  await type(" Every Monday, email me ");
  await press("Set it up");
  expect(sent).toEqual(["Every Monday, email me"]);
  expect(created).toEqual([]);
  expect(container.querySelector('[role="dialog"]')).toBeNull();
});

test("the full form keeps what was typed", async () => {
  await mount(true);
  await press("New");
  await type("Every Monday, email me");
  await press("Use the full form");
  expect(created[0]?.prompt).toBe("Every Monday, email me");
  expect(sent).toEqual([]);
});

test("an example goes to chat", async () => {
  await mount(true);
  await press("Set up Weekly recap");
  expect(sent).toEqual([TEMPLATES.find((t) => t.name === "Weekly recap")?.sentence ?? ""]);
});

test("without chat, New and an example open the form", async () => {
  await mount(false);
  await press("New");
  await press("Set up Weekly recap");
  expect(created.map((t) => t?.id)).toEqual([undefined, "weekly-summary"]);
});
