/**
 * Each procedure the model follows is said once across the fixed starting text
 * (the system prompt) and the fixed tool list, at its point of use: how to call
 * a tool it was not sent, how to load a skill, and the credential rules. A
 * second copy costs its tokens on every cache write and can drift from the
 * first.
 *
 * Both paths a "hey" takes are checked, on the real composition and tool list:
 * the native engine (which promotes tools with `nb__manage_tools`) and the
 * nimblebrain-agent worker (which calls them through `nb__call_tool`), each
 * against one fake Anthropic endpoint, with an installed app so the apps
 * section is composed too.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAnthropic } from "@ai-sdk/anthropic";
import { textContent } from "../../../src/engine/content-helpers.ts";
import type { ToolResult } from "../../../src/engine/types.ts";
import { createAcpRuntime } from "../../../src/execution/acp/acp-runtime.ts";
import { createNimbleBrainAgentDriver } from "../../../src/execution/acp/drivers/nimblebrain-agent.ts";
import { DEV_IDENTITY } from "../../../src/identity/providers/dev.ts";
import { Runtime } from "../../../src/runtime/runtime.ts";
import type { RuntimeConfig } from "../../../src/runtime/types.ts";
import type { ToolSource } from "../../../src/tools/types.ts";
import { agentConnection } from "../../helpers/acp/nimblebrain-agent-driver.ts";
import { devProvider } from "../../helpers/dev-provider.ts";
import { createEchoModel } from "../../helpers/echo-model.ts";
import { type FakeAnthropic, startFakeAnthropic } from "../../helpers/fake-anthropic.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../../helpers/test-workspace.ts";

interface WireRequest {
  system?: string | { text: string }[];
  tools?: { name: string; description?: string; input_schema?: unknown }[];
}

/** An installed app with more tools than the direct list holds. */
function crmSource(): ToolSource {
  return {
    name: "crm",
    async start() {},
    async stop() {},
    async tools() {
      return Array.from({ length: 40 }, (_, i) => ({
        name: `crm__tool_${i}`,
        description: `CRM tool ${i}`,
        inputSchema: { type: "object", properties: {} },
        source: "mcp:crm",
      }));
    },
    async execute(): Promise<ToolResult> {
      return { content: textContent("ok"), isError: false };
    },
  };
}

/**
 * The system text and every served tool's description and schema of the first
 * request that carries tools, lower-cased with markdown emphasis and code
 * marks removed, so a phrase counts however it is formatted.
 */
async function startingText(path: "native" | "agent", fake: FakeAnthropic): Promise<string> {
  const workDir = mkdtempSync(join(tmpdir(), `nb-said-once-${path}-`));
  const config: RuntimeConfig = {
    identityProvider: devProvider,
    logging: { disabled: true },
    telemetry: { enabled: false },
    workDir,
    ...(path === "native"
      ? {
          languageModel: createAnthropic({ apiKey: "sk-test", baseURL: fake.baseUrl })(
            "claude-sonnet-4-6",
          ),
        }
      : {
          languageModel: createEchoModel(),
          execution: { default: "nimblebrain-agent" },
          agentRuntimes: [
            createAcpRuntime(
              "nimblebrain-agent",
              createNimbleBrainAgentDriver(),
              agentConnection({ modelEndpoint: fake.baseUrl }, { NB_AGENT_API_KEY: "sk-test" }),
            ),
          ],
        }),
  };
  const first = fake.requests.length;
  const runtime = await Runtime.start(config);
  try {
    await provisionTestWorkspace(runtime);
    runtime.getRegistryForWorkspace(TEST_WORKSPACE_ID).addSource(crmSource());
    runtime.buildAppsList = async () => [
      {
        name: "crm",
        description: "Track contacts and deals.",
        instructions: "Use this app for customers. Search before creating a contact.",
        ui: { name: "CRM" },
      },
    ];
    await runtime.chat({ identity: DEV_IDENTITY, workspaceId: TEST_WORKSPACE_ID, message: "hey" });
  } finally {
    await runtime.shutdown();
    rmSync(workDir, { recursive: true, force: true });
  }
  const req = (fake.requests.slice(first) as WireRequest[]).find((r) => r.tools?.length);
  if (!req) throw new Error(`no ${path} request carried tools`);
  const system =
    typeof req.system === "string" ? req.system : (req.system ?? []).map((b) => b.text).join("\n");
  const tools = (req.tools ?? []).map(
    (t) => `${t.description ?? ""}\n${JSON.stringify(t.input_schema ?? {})}`,
  );
  return [system, ...tools].join("\n").toLowerCase().replace(/[`*]/g, "");
}

function count(text: string, phrase: string): number {
  return text.split(phrase).length - 1;
}

let fake: FakeAnthropic;
let native: string;
let agent: string;

beforeAll(async () => {
  fake = startFakeAnthropic({ toolInput: "{}" });
  native = await startingText("native", fake);
  agent = await startingText("agent", fake);
}, 60_000);

afterAll(async () => {
  await fake?.close();
});

describe("each procedure is said once across the starting text and the tool list", () => {
  test("agent path: the call-tool steps are nb__call_tool's own", () => {
    expect(count(agent, "only its name")).toBe(1);
  });

  test("native path: the promote-then-call step is nb__manage_tools' own", () => {
    expect(count(native, "your next message")).toBe(1);
  });

  for (const path of ["native", "agent"] as const) {
    test(`${path} path: skill loading is said once`, () => {
      const text = path === "native" ? native : agent;
      expect(count(text, "exactly as listed")).toBe(1);
      expect(count(text, "before starting the task")).toBe(1);
    });

    test(`${path} path: the credential rules are said once`, () => {
      const text = path === "native" ? native : agent;
      expect(count(text, "never mention api keys")).toBe(1);
      expect(count(text, "use here")).toBe(1);
    });
  }
});
