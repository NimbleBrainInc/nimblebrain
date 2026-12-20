/**
 * Org → About is four facts: the runtime's version (its build beside it only
 * when that differs), the agent `nb__about` reports when the tab opens, the
 * gateway: the bootstrap's providers, and whether it enforces run limits, and
 * who holds a run with a spend budget.
 */

import { afterEach, describe, expect, mock, test } from "bun:test";
import type { AboutOutput } from "../src/_generated/platform-schemas/about";
import type * as ApiClient from "../src/api/client";
import type * as Chat from "../src/context/ChatContext";
import type { ToolCallResponse } from "../src/types";
import { defineHappyDomErrorClasses } from "./happy-dom";
import { realClient } from "./setup";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

defineHappyDomErrorClasses();

let version: ReturnType<typeof ApiClient.getPlatformVersion> = {
  version: "1.2.0",
  buildSha: null,
};
let providers: string[] = ["anthropic"];
let answer: () => Promise<ToolCallResponse>;
const calls: string[] = [];

const answering = (about: AboutOutput) => () =>
  Promise.resolve<ToolCallResponse>({
    content: [{ type: "text", text: "about" }],
    structuredContent: about,
    isError: false,
  });

const NO_GATEWAY: AboutOutput["modelGateway"] = { configured: false };
const ADMITTED: AboutOutput["agentRuntime"] = {
  title: "worker",
  probe: { status: "admitted", agent: { name: "nimblebrain-agent", version: "0.9.0" } },
};

mock.module("../src/api/client", () => ({
  ...realClient,
  getPlatformVersion: () => version,
  callToolWithoutWorkspace: mock<typeof ApiClient.callToolWithoutWorkspace>(
    async (server, tool) => {
      calls.push(`${server}__${tool}`);
      return answer();
    },
  ),
}));

const realChat = { ...(await import("../src/context/ChatContext")) };
mock.module("../src/context/ChatContext", () => ({
  ...realChat,
  useChatConfigContext: (): Pick<Chat.ChatConfigContextValue, "configuredProviders"> => ({
    configuredProviders: providers,
  }),
}));

const React = await import("react");
const ReactDOMClient = await import("react-dom/client");
const { act } = await import("react");
const { MemoryRouter } = await import("react-router-dom");
const { OrgAboutTab } = await import("../src/pages/settings/OrgAboutTab");

let unmount: (() => void) | null = null;
afterEach(async () => {
  await act(async () => unmount?.());
  unmount = null;
  calls.length = 0;
  version = { version: "1.2.0", buildSha: null };
  providers = ["anthropic"];
});

async function render(): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = ReactDOMClient.createRoot(container);
  await act(async () => {
    root.render(React.createElement(MemoryRouter, null, React.createElement(OrgAboutTab)));
  });
  for (let i = 0; i < 4; i++) await act(async () => await Promise.resolve());
  unmount = () => {
    root.unmount();
    container.remove();
  };
  return container;
}

/** Each fact on the page, `label → value`. */
function facts(container: HTMLElement): Record<string, string> {
  const out: Record<string, string> = {};
  for (const dt of Array.from(container.querySelectorAll("dt"))) {
    out[dt.textContent ?? ""] = dt.nextElementSibling?.textContent ?? "";
  }
  return out;
}

const worker = (probe: NonNullable<AboutOutput["agentRuntime"]["probe"]>, title = "worker") => ({
  title,
  probe,
});

describe("Org → About", () => {
  test("asks nb__about when it opens, and shows four facts", async () => {
    answer = answering({
      agentRuntime: ADMITTED,
      modelGateway: NO_GATEWAY,
      budgetedRuns: "no_gateway",
    });
    const page = await render();
    expect(calls).toEqual(["nb__about"]);
    expect(facts(page)).toEqual({
      Version: "1.2.0",
      Agent: "nimblebrain-agent 0.9.0 · admitted",
      Gateway: "None",
      Budgets: "Refused: configure a model gateway",
    });
    expect(page.textContent).not.toContain("What is running here");
    expect(page.querySelector("h3")).toBeNull();
  });

  test("shows the build beside the version only when it differs", async () => {
    answer = answering({
      agentRuntime: ADMITTED,
      modelGateway: NO_GATEWAY,
      budgetedRuns: "no_gateway",
    });
    version = { version: "abc1234", buildSha: "abc1234" };
    expect(facts(await render()).Version).toBe("abc1234");
    await act(async () => unmount?.());
    version = { version: "1.2.0", buildSha: "abc1234" };
    expect(facts(await render()).Version).toBe("1.2.0abc1234");
  });

  test("an admitted worker, behind a gateway that enforces run limits", async () => {
    providers = ["anthropic", "google"];
    answer = answering({
      agentRuntime: worker({
        status: "admitted",
        agent: { name: "nimblebrain-agent", version: "0.9.0" },
        contract: "1.4",
      }),
      modelGateway: { configured: true, enforcesGrants: true },
      budgetedRuns: "gateway",
    });
    expect(facts(await render())).toMatchObject({
      Agent: "nimblebrain-agent 0.9.0 · contract 1.4 · admitted",
      Gateway: "anthropic, google · enforces run limits",
      Budgets: "Held by the gateway",
    });
  });

  test("a refused worker shows the driver's reason, and a gateway that enforces nothing its providers alone", async () => {
    answer = answering({
      agentRuntime: worker({
        status: "refused",
        code: "agent_contract_mismatch",
        reason: "it speaks contract 2.0 and this runtime speaks 1.x",
        agent: { name: "nimblebrain-agent", version: "2.0.0" },
        contract: "2.0",
      }),
      modelGateway: { configured: true, enforcesGrants: false },
      budgetedRuns: "no_grants",
    });
    expect(facts(await render())).toMatchObject({
      Agent:
        "nimblebrain-agent 2.0.0 · contract 2.0 · refused: it speaks contract 2.0 and this runtime speaks 1.x",
      Gateway: "anthropic",
      Budgets: "Refused: the gateway does not enforce run limits",
    });
  });

  test("a worker that is not answering is named by its runtime", async () => {
    answer = answering({
      agentRuntime: worker(
        {
          status: "not_answering",
          code: "agent_unreachable",
          message: "Claude Code isn't answering. Start it with `npx nimblebrain up`.",
        },
        "Claude Code",
      ),
      modelGateway: NO_GATEWAY,
      budgetedRuns: "no_gateway",
    });
    const shown = facts(await render());
    expect(shown.Agent).toBe("Claude Code · not answering");
    expect(shown.Budgets).toBe("Refused: configure a model gateway");
  });

  test("keeps the version and shows the error when the call fails", async () => {
    answer = () => Promise.reject(new Error("network down"));
    const page = await render();
    expect(facts(page).Version).toBe("1.2.0");
    expect(page.querySelector('[role="alert"]')?.textContent).toContain("network down");
  });
});
