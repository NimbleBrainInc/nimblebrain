/**
 * A run's deliveries are recorded after it ends, so a page already open when
 * one lands reads the result again on the data change that announces it: the
 * task page's latest result, and a run's own result. Both mount here against
 * stub tools.
 */
import { afterEach, beforeAll, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import type * as ReactDOMClient from "react-dom/client";
import type { RunDelivery, TaskDetail, TaskRun } from "../types.ts";
import type * as ResultModule from "./ResultView.tsx";
import type * as TaskPageModule from "./TaskPage.tsx";

let page: typeof TaskPageModule;
let result: typeof ResultModule;
let createRoot: typeof ReactDOMClient.createRoot;
/** What `run_result` carries as the run's deliveries now, and how often it was read. */
let deliveries: RunDelivery[] = [];
let resultReads = 0;

const TASK = {
  id: "digest",
  name: "Digest",
  prompt: "Summarize.",
  enabled: true,
  allowedTools: ["mail__send_to_me"],
  deliver: [{ tool: "mail__send_to_me" }],
} as unknown as TaskDetail;
const RUN: TaskRun = {
  id: "run-a",
  taskId: TASK.id,
  execution: "completed",
  startedAt: "2026-01-01T00:00:00.000Z",
  completedAt: "2026-01-01T00:01:00.000Z",
};

function answer(name: string): unknown {
  if (name === "status") return { task: TASK };
  if (name === "runs") return { runs: [RUN] };
  if (name === "stats") return { tasks: [] };
  if (name === "run_result") {
    resultReads++;
    return {
      run: RUN,
      result: { output: "Done.", ...(deliveries.length ? { deliveries } : {}) },
    };
  }
  return {};
}

beforeAll(async () => {
  const { window } = new JSDOM("", { url: "http://localhost" });
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  // `useCallTool` needs a connected host; one stable `call` per tool stands in.
  const real = await import("@nimblebrain/synapse/react");
  const tools = new Map<string, { call: () => Promise<unknown> }>();
  const toolOf = (name: string) => {
    let tool = tools.get(name);
    if (!tool) {
      tool = { call: async () => ({ data: answer(name), isError: false, content: [] }) };
      tools.set(name, tool);
    }
    return tool;
  };
  mock.module("@nimblebrain/synapse/react", () => ({
    ...real,
    useCallTool: (name: string) => ({ ...toolOf(name), isPending: false, error: null, data: null }),
    useHostContext: () => ({}),
  }));
  page = await import("./TaskPage.tsx");
  result = await import("./ResultView.tsx");
  ({ createRoot } = await import("react-dom/client"));
});

afterEach(() => {
  deliveries = [];
  resultReads = 0;
  document.body.innerHTML = "";
});

const noop = () => {};
const ACTIONS = {
  onRunNow: noop,
  onRunList: noop,
  onEdit: noop,
  onDuplicate: noop,
  onDelete: noop,
  onSetEnabled: async () => true,
  onOpenRun: noop,
  onSeeRuns: noop,
};

/** Let the reads a render started settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await act(async () => {});
}

test("the task page shows a delivery recorded after it read the latest result", async () => {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  const render = (refreshKey: number) =>
    createElement(page.TaskPage, { taskId: TASK.id, refreshKey, actions: ACTIONS, onBack: noop });
  await act(async () => root.render(render(0)));
  await settle();
  expect(resultReads).toBe(1);
  expect(el.querySelector('[aria-label="Deliveries"]')).toBeNull();

  deliveries = [{ tool: "mail__send_to_me", status: "delivered", attempts: 1 }];
  await act(async () => root.render(render(1)));
  await settle();
  expect(resultReads).toBe(2);
  expect(el.querySelector('[aria-label="Deliveries"]')).not.toBeNull();
  act(() => root.unmount());
});

test("a run's result reads again when the data changes after the run ended", async () => {
  let seen: RunDelivery[] | undefined;
  function Probe({ refreshKey }: { refreshKey: number }) {
    const state = result.useRunResult(RUN.id, TASK.id, undefined, refreshKey);
    seen = state.result?.deliveries;
    return null;
  }
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  await act(async () => root.render(createElement(Probe, { refreshKey: 0 })));
  await settle();
  expect(resultReads).toBe(1);
  expect(seen).toBeUndefined();

  deliveries = [{ tool: "mail__send_to_me", status: "delivered", attempts: 1 }];
  await act(async () => root.render(createElement(Probe, { refreshKey: 1 })));
  await settle();
  expect(resultReads).toBe(2);
  expect(seen).toEqual(deliveries);
  act(() => root.unmount());
});
