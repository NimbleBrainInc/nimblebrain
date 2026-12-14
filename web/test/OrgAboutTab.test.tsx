/**
 * Org → About shows what is running here: the runtime's version (its build
 * only when that differs), and what `nb__about` answers when the tab opens
 * about the agent runtime and the model gateway, in each state it reports.
 */

import { afterEach, describe, expect, mock, test } from "bun:test";
import type { AboutOutput } from "../src/_generated/platform-schemas/about";
import type * as ApiClient from "../src/api/client";
import type { ToolCallResponse } from "../src/types";
import { defineHappyDomErrorClasses } from "./happy-dom";
import { realClient } from "./setup";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

defineHappyDomErrorClasses();

let version: ReturnType<typeof ApiClient.getPlatformVersion> = {
  version: "1.2.0",
  buildSha: null,
};
let answer: () => Promise<ToolCallResponse>;
const calls: string[] = [];

const answering = (about: AboutOutput) => () =>
  Promise.resolve<ToolCallResponse>({
    content: [{ type: "text", text: "about" }],
    structuredContent: about,
    isError: false,
  });

const NO_GATEWAY: AboutOutput["modelGateway"] = { configured: false };
const NATIVE: AboutOutput["agentRuntime"] = {
  id: "native",
  title: "Native engine",
  kind: "in_process",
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

describe("Org → About", () => {
  test("asks nb__about when it opens, and shows the native engine and no gateway", async () => {
    answer = answering({ agentRuntime: NATIVE, modelGateway: NO_GATEWAY });
    const page = await render();
    expect(calls).toEqual(["nb__about"]);
    expect(facts(page)).toEqual({
      Version: "1.2.0",
      Runtime: "Native engine",
      Runs: "In this process",
    });
    expect(page.textContent).toContain("None configured");
  });

  test("shows the build only when it differs from the version", async () => {
    answer = answering({ agentRuntime: NATIVE, modelGateway: NO_GATEWAY });
    version = { version: "abc1234", buildSha: "abc1234" };
    expect(facts(await render()).Build).toBeUndefined();
    await act(async () => unmount?.());
    version = { version: "1.2.0", buildSha: "abc1234" };
    expect(facts(await render()).Build).toBe("abc1234");
  });

  test("shows an admitted worker's agent and contract", async () => {
    answer = answering({
      agentRuntime: {
        id: "worker",
        title: "worker",
        kind: "worker",
        probe: {
          status: "admitted",
          agent: { name: "nimblebrain-agent", version: "0.9.0" },
          contract: "1.4",
        },
      },
      modelGateway: {
        configured: true,
        answering: true,
        providers: ["anthropic", "google"],
        enforcesGrants: true,
      },
    });
    expect(facts(await render())).toMatchObject({
      Runs: "On a worker this runtime dials",
      Agent: "nimblebrain-agent 0.9.0",
      Contract: "1.4",
      Status: "Admitted",
      Gateway: "Answering",
      Providers: "anthropic, google",
      "Run grants": "Enforced",
    });
  });

  test("shows a refused worker with the driver's reason", async () => {
    answer = answering({
      agentRuntime: {
        id: "worker",
        title: "worker",
        kind: "worker",
        probe: {
          status: "refused",
          code: "agent_contract_mismatch",
          reason: "it speaks contract 2.0 and this runtime speaks 1.x",
          agent: { name: "nimblebrain-agent", version: "2.0.0" },
          contract: "2.0",
        },
      },
      modelGateway: NO_GATEWAY,
    });
    const f = facts(await render());
    expect(f.Status).toContain("Refused");
    expect(f.Status).toContain("it speaks contract 2.0 and this runtime speaks 1.x");
    expect(f.Contract).toBe("2.0");
  });

  test("shows a worker that is not answering, and a gateway that has not answered", async () => {
    answer = answering({
      agentRuntime: {
        id: "cli",
        title: "Claude Code",
        kind: "worker",
        probe: {
          status: "not_answering",
          code: "agent_unreachable",
          message: "Claude Code isn't answering. Start it with `npx nimblebrain up`.",
        },
      },
      modelGateway: { configured: true, answering: false },
    });
    const f = facts(await render());
    expect(f.Runtime).toBe("Claude Code");
    expect(f.Agent).toBeUndefined();
    expect(f.Status).toContain("Not answering");
    expect(f.Status).toContain("npx nimblebrain up");
    expect(f.Gateway).toBe("Not answering");
    expect(f.Providers).toBe("Not yet known");
    expect(f["Run grants"]).toBeUndefined();
  });

  test("keeps the version and says so when the call fails", async () => {
    answer = () => Promise.reject(new Error("network down"));
    const page = await render();
    expect(facts(page).Version).toBe("1.2.0");
    expect(page.querySelector('[role="alert"]')?.textContent).toContain("network down");
  });
});
