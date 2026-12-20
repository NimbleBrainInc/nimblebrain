/**
 * What the model is told about reaching its tools matches the run's tool
 * surface (`RuntimeCapabilities.promotesTools`). A run on an ACP runtime, which
 * reaches the tools it is not sent through `nb__call_tool`, is told so, and its
 * search results say so too; neither says to promote with `nb__manage_tools`.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAcpRuntime } from "../../../src/execution/acp/acp-runtime.ts";
import { DEV_IDENTITY } from "../../../src/identity/providers/dev.ts";
import { textContent } from "../../../src/run/content-helpers.ts";
import type { ToolResult } from "../../../src/run/types.ts";
import { Runtime } from "../../../src/runtime/runtime.ts";
import type { RuntimeConfig } from "../../../src/runtime/types.ts";
import type { ToolSource } from "../../../src/tools/types.ts";
import { emptyLog, scriptedConnection, scriptedDriver } from "../../helpers/acp/scripted-agent.ts";
import { devProvider } from "../../helpers/dev-provider.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../../helpers/test-workspace.ts";

const SEARCH_CALL = { id: "s1", name: "nb__search", input: { scope: "tools", query: "widget" } };

const agentLog = emptyLog();

/** An installed app whose tools push the workspace past the direct-tool limit. */
function widgetSource(): ToolSource {
  return {
    name: "widgets",
    async start() {},
    async stop() {},
    async tools() {
      return Array.from({ length: 40 }, (_, i) => ({
        name: `widgets__widget_${i}`,
        description: `Widget tool ${i}`,
        inputSchema: { type: "object", properties: {} },
        source: "mcp:widgets",
      }));
    },
    async execute(): Promise<ToolResult> {
      return { content: textContent("ok"), isError: false };
    },
  };
}

const workDir = join(tmpdir(), `nimblebrain-tool-guidance-${Date.now()}`);
const config: RuntimeConfig = {
  identityProvider: devProvider,
  logging: { disabled: true },
  telemetry: { enabled: false },
  workDir,
  execution: { default: "scripted-acp" },
  agentRuntimes: [
    createAcpRuntime(
      "scripted-acp",
      scriptedDriver(),
      scriptedConnection({
        script: () => [
          { toolCalls: [{ toolName: SEARCH_CALL.name, input: SEARCH_CALL.input }] },
          { text: "done" },
        ],
        systemPrompt: {},
        log: agentLog,
      }),
    ),
  ],
};
let runtime: Runtime;

beforeAll(async () => {
  mkdirSync(workDir, { recursive: true });
  runtime = await Runtime.start(config);
  await provisionTestWorkspace(runtime);
  runtime.getRegistryForWorkspace(TEST_WORKSPACE_ID).addSource(widgetSource());
  // The prompt narrates installed connectors; this source stands in for one.
  runtime.buildAppsList = async () => [{ name: "widgets", ui: null }];
});

afterAll(async () => {
  await runtime?.shutdown();
  rmSync(workDir, { recursive: true, force: true });
});

function chat(message: string) {
  return runtime.chat({ message, workspaceId: TEST_WORKSPACE_ID, identity: DEV_IDENTITY });
}

describe("tool guidance follows the run's tool surface", () => {
  test("a run the projection serves is told to reach unlisted tools through nb__call_tool", async () => {
    await chat("find the widget tools");

    const text = JSON.stringify(agentLog.systemPrompts.at(-1));
    expect(text).toContain("## Installed Apps");
    expect(text).toContain("then call a match through `nb__call_tool`");
    expect(text).toContain("find one with `nb__search` and call it through `nb__call_tool`");
    expect(text).toContain("Your tool list is only a small part of what you can use.");
    expect(text).not.toContain("nb__manage_tools");

    const search = JSON.stringify(agentLog.toolResults.at(-1));
    expect(search).toContain("widgets__widget_");
    expect(search).toContain("Call any other through nb__call_tool");
    expect(search).not.toContain("nb__manage_tools");
  });
});
