import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createNodeHttpHandler } from "@agentclientprotocol/sdk/experimental/node";
import { AcpServer } from "@agentclientprotocol/sdk/experimental/server";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { StaticToolRouter } from "../../../src/adapters/static-router.ts";
import { createAgentRuntimes } from "../../../src/execution/registry.ts";
import type { ResolvedRun } from "../../../src/execution/types.ts";
import { providerEndpoints } from "../../../src/model/registry.ts";
import { createScriptedAgent, emptyLog } from "../../helpers/acp/scripted-agent.ts";
import { createEchoModel } from "../../helpers/echo-model.ts";

// The model access the registry gives a configured worker, over the worker's
// own HTTP connection. An agent that brings its own access to models (a
// subscription CLI) is never handed the installation's providers or keys,
// even when the installation has no gateway and the agent takes `providers/*`.

const MODEL = "anthropic:claude-sonnet-4-6";
const log = emptyLog();
const listed: acp.ProviderInfo[] = [
  { providerId: "anthropic", supported: ["anthropic"], required: false, current: null },
  { providerId: "openai", supported: ["openai"], required: false, current: null },
];

let acpServer: AcpServer;
let http: Server;
let url: string;

beforeAll(async () => {
  acpServer = new AcpServer({
    createAgent: () =>
      createScriptedAgent({
        script: () => [{ text: "ok" }],
        providers: listed,
        modelOption: [MODEL],
        log,
      }),
  });
  http = createServer(createNodeHttpHandler(acpServer));
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/acp`;
});

afterAll(async () => {
  await acpServer?.close();
  http?.closeAllConnections();
  await new Promise<void>((resolve) => (http ? http.close(() => resolve()) : resolve()));
});

const run: ResolvedRun = {
  runId: "run_own_model",
  conversationId: null,
  system: "Be brief.",
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  tools: [],
  config: { model: MODEL, maxIterations: 2, maxInputTokens: 10_000, maxOutputTokens: 100 },
};

describe("a subscription worker without a gateway", () => {
  test("is handed none of the installation's providers or keys", async () => {
    const runtimes = createAgentRuntimes(
      {
        default: "claude-code",
        runtimes: { "claude-code": { driver: "claude-code", url } },
      },
      [],
      {
        resolveModel: () => createEchoModel(),
        connectionCredential: null,
        dev: true,
        providerEndpoints: providerEndpoints(
          { providers: { anthropic: { apiKey: "sk-ant-install" }, openai: { apiKey: "sk-oai" } } },
          {},
        ),
      },
    );
    await runtimes.select("claude-code").execute(run, {
      tools: new StaticToolRouter([], () => ({ content: [], isError: false })),
      events: { emit: () => {} },
      billSummary: () => {},
    });
    expect(log.prompts).toHaveLength(1);
    expect(log.providerCalls).toEqual([]);
  });
});
