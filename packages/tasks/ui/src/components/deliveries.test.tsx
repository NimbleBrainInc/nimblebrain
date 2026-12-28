/** The task page's Delivery section and a run's delivery lines: what each state shows and what each control saves. */
import { afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import type { DeliverTarget, DeliveryOffer, TaskDetail } from "../types.ts";

type Mod<T> = T extends Promise<infer U> ? U : never;
const importDeliveries = () => import("./Deliveries.tsx");
let mod: Mod<ReturnType<typeof importDeliveries>>;
let React: typeof import("react");
let ReactDOMClient: typeof import("react-dom/client");
let act: typeof import("react").act;

beforeAll(async () => {
  const { window } = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "http://localhost",
  });
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  React = await import("react");
  act = React.act;
  ReactDOMClient = await import("react-dom/client");
  mod = await importDeliveries();
});

const EMAIL: DeliveryOffer = {
  id: "mail/email-me",
  connector: "Mail",
  label: "Email me the result",
  tool: "mail__send_to_me",
  input: { subject: "{{task}}: {{headline}}", markdown_body: "{{output}}", link: "{{link}}" },
};
const EMAIL_TARGET: DeliverTarget = { tool: EMAIL.tool, input: EMAIL.input };
const AGENT_TARGET: DeliverTarget = { tool: "chat__post", input: { text: "{{headline}}" } };

type Detail = Pick<TaskDetail, "deliver" | "allowedTools">;

let root: ReturnType<typeof import("react-dom/client").createRoot> | null = null;
let container: HTMLElement | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

async function render(node: React.ReactNode): Promise<HTMLElement> {
  const el = document.createElement("div");
  document.body.appendChild(el);
  container = el;
  root = ReactDOMClient.createRoot(el);
  await act(async () => {
    root?.render(node);
  });
  return el;
}

function section(d: Detail, offers: DeliveryOffer[] | undefined, onSave?: (m: Record<string, unknown>) => Promise<void>) {
  return React.createElement(mod.DeliverySection, { d, offers, onSave });
}

async function click(el: Element) {
  await act(async () => {
    (el as HTMLElement).click();
  });
}

describe("DeliverySection", () => {
  test("no offer and no target: says where results stay and how to send them", async () => {
    const el = await render(section({ allowedTools: ["*"] }, []));
    expect(el.textContent).toContain("No connector in this workspace offers a delivery");
    expect(el.querySelector("[role=switch]")).toBeNull();
  });

  test("an offer shows as a switch with its connector, off until the task makes its call", async () => {
    const el = await render(section({ allowedTools: ["files__*"] }, [EMAIL]));
    const sw = el.querySelector("[role=switch]");
    expect(sw?.getAttribute("aria-checked")).toBe("false");
    expect(sw?.getAttribute("aria-label")).toBe("Email me the result (Mail)");
    expect(el.textContent).toContain("Mail");
  });

  test("turning it on saves the call and its tool, and nothing else", async () => {
    const onSave = mock(async (_m: Record<string, unknown>) => {});
    const el = await render(section({ allowedTools: ["files__*"] }, [EMAIL], onSave));
    await click(el.querySelector("[role=switch]") as Element);
    expect(onSave.mock.calls).toEqual([
      [{ deliver: [EMAIL_TARGET], allowedTools: ["files__*", "mail__send_to_me"] }],
    ]);
  });

  test("turning it off removes exactly that call", async () => {
    const onSave = mock(async (_m: Record<string, unknown>) => {});
    const d = { deliver: [AGENT_TARGET, EMAIL_TARGET], allowedTools: ["*"] };
    const el = await render(section(d, [EMAIL], onSave));
    const sw = el.querySelector("[role=switch]");
    expect(sw?.getAttribute("aria-checked")).toBe("true");
    await click(sw as Element);
    expect(onSave.mock.calls).toEqual([[{ deliver: [AGENT_TARGET] }]]);
  });

  test("a target the agent wrote is shown read-only and can be removed", async () => {
    const onSave = mock(async (_m: Record<string, unknown>) => {});
    const el = await render(section({ deliver: [AGENT_TARGET], allowedTools: ["*"] }, [], onSave));
    expect(el.textContent).toContain("Calls chat__post after each run");
    expect(el.querySelector("input, textarea")).toBeNull();
    const remove = [...el.querySelectorAll("button")].find((b) => b.textContent === "Remove");
    await click(remove as Element);
    expect(onSave.mock.calls).toEqual([[{ deliver: null }]]);
  });

  test("a refused save is shown in the section", async () => {
    const onSave = mock(async () => {
      throw new Error("deliver[0].tool matches no allowedTools entry");
    });
    const el = await render(section({ allowedTools: ["*"] }, [EMAIL], onSave));
    await click(el.querySelector("[role=switch]") as Element);
    expect(el.querySelector("[role=alert]")?.textContent).toContain("matches no allowedTools");
  });

  test("without a list from the host, only the task's own targets show", async () => {
    const el = await render(section({ deliver: [EMAIL_TARGET], allowedTools: ["*"] }, undefined));
    expect(el.querySelector("[role=switch]")).toBeNull();
    expect(el.textContent).toContain("Calls mail__send_to_me after each run");
  });
});

describe("RunDeliveries", () => {
  test("each target's outcome, named by its offer, with why it did not deliver", async () => {
    const el = await render(
      React.createElement(mod.RunDeliveries, {
        offers: [EMAIL],
        deliveries: [
          { tool: EMAIL.tool, status: "delivered", attempts: 1 },
          { tool: "chat__post", status: "denied", attempts: 1, error: "tool_not_consented" },
        ],
      }),
    );
    const rows = [...el.querySelectorAll("li")].map((li) => li.textContent);
    expect(rows[0]).toContain("Delivered");
    expect(rows[0]).toContain("Email me the result (Mail)");
    expect(rows[1]).toContain("Not allowed");
    expect(rows[1]).toContain("chat__post");
    expect(rows[1]).toContain("the task's tools do not include it");
  });

  test("a run with no deliveries shows nothing", async () => {
    const el = await render(React.createElement(mod.RunDeliveries, { deliveries: [] }));
    expect(el.innerHTML).toBe("");
  });
});
