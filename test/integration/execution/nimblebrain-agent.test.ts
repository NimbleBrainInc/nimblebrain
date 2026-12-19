import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { McpServer as AcpMcpServer } from "@agentclientprotocol/sdk/unstable";
import { createAnthropic } from "@ai-sdk/anthropic";
import { StaticToolRouter } from "../../../src/adapters/static-router.ts";
import type {
  EngineEvent,
  EngineEventOf,
  EngineResult,
  ToolCall,
  ToolSchema,
} from "../../../src/engine/types.ts";
import { createAcpRuntime } from "../../../src/execution/acp/acp-runtime.ts";
import { createNimbleBrainAgentDriver } from "../../../src/execution/acp/drivers/nimblebrain-agent.ts";
import { createNativeRuntime } from "../../../src/execution/native-runtime.ts";
import type { AgentRuntime, ResolvedRun } from "../../../src/execution/types.ts";
import { DEV_IDENTITY } from "../../../src/identity/providers/dev.ts";
import { providerEndpoints } from "../../../src/model/registry.ts";
import { Runtime } from "../../../src/runtime/runtime.ts";
import { usageMonthDir, usageMonthOf } from "../../../src/usage/paths.ts";
import type { ModelUsageLedgerEntry } from "../../../src/usage/types.ts";
import { agentCommand, agentConnection } from "../../helpers/acp/nimblebrain-agent-driver.ts";
import { devProvider } from "../../helpers/dev-provider.ts";
import { createEchoModel } from "../../helpers/echo-model.ts";
import {
  type FakeAnthropic,
  isTitleRequest,
  startFakeAnthropic,
} from "../../helpers/fake-anthropic.ts";
import { FAKE_GEMINI_USAGE, startFakeGemini } from "../../helpers/fake-gemini.ts";
import {
  FAKE_OPENAI_USAGE,
  startFakeOpenAIResponses,
} from "../../helpers/fake-openai-responses.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../../helpers/test-workspace.ts";

// nimblebrain-agent, the pinned dev dependency, against the native runtime on
// the same run, with both pointed at one fake Anthropic endpoint: no network,
// no key. The run makes one tool call through the run's tools and then answers
// in text, and both runtimes must leave the same record.
//
// The parity cases that land with the driver's next changes are not here: the
// stop-reason table (D1), the bound's idempotence (D2), parallel calls (D3),
// usage and cost (D4), compaction gating (D5), and two turns across runtimes (D6).

const MODEL = "anthropic:claude-sonnet-4-6";

const LOOKUP_ORDER: ToolSchema = {
  name: "lookup_order",
  description: "Look up an order's status by id",
  inputSchema: {
    type: "object",
    properties: { orderId: { type: "string" } },
    required: ["orderId"],
  },
};

let fake: FakeAnthropic;
beforeAll(() => {
  fake = startFakeAnthropic({ toolInput: '{"orderId":"8812"}' });
});
afterAll(async () => {
  await fake.close();
});

function resolvedRun(): ResolvedRun {
  return {
    runId: "run_agent",
    conversationId: null,
    system: "You are an order assistant.",
    messages: [{ role: "user", content: [{ type: "text", text: "Where is order 8812?" }] }],
    tools: [LOOKUP_ORDER],
    config: { model: MODEL, maxIterations: 5, maxInputTokens: 100_000, maxOutputTokens: 1_000 },
  };
}

function nativeRuntime(): AgentRuntime {
  const anthropic = createAnthropic({ apiKey: "sk-test", baseURL: fake.baseUrl });
  return createNativeRuntime((m) => anthropic(m.slice(m.indexOf(":") + 1)));
}

/** What a run left behind for the clean-up checks. */
interface Opened {
  root?: string;
  pids: number[];
  /** The MCP server the run declared for its projection. */
  projection?: AcpMcpServer;
}

/** The pinned agent as a child, recording the run's directory, process and projection. */
function agentRuntime(opened: Opened): AgentRuntime {
  const driver = createNimbleBrainAgentDriver();
  const connection = agentConnection(
    { modelEndpoint: fake.baseUrl },
    { NB_AGENT_API_KEY: "sk-test" },
  );
  return createAcpRuntime(
    "nimblebrain-agent",
    {
      ...driver,
      sessionMeta(run, plan) {
        opened.projection = plan.mcpServers[0];
        return driver.sessionMeta?.(run, plan) ?? {};
      },
    },
    {
      async open(run) {
        const target = await connection.open(run);
        opened.root = dirname(target.cwd);
        const found = Bun.spawnSync(["pgrep", "-f", agentCommand({})]).stdout.toString();
        opened.pids.push(...found.split("\n").filter(Boolean).map(Number));
        return target;
      },
    },
  );
}

interface Outcome {
  result: EngineResult;
  events: EngineEvent[];
  calls: ToolCall[];
}

async function execute(runtime: AgentRuntime): Promise<Outcome> {
  const calls: ToolCall[] = [];
  const router = new StaticToolRouter([LOOKUP_ORDER], (call) => {
    calls.push(call);
    return { content: [{ type: "text", text: "shipped Oct 20" }], isError: false };
  });
  const events: EngineEvent[] = [];
  const result = await runtime.execute(resolvedRun(), {
    tools: router,
    events: { emit: (e) => events.push(e) },
    billSummary: () => {},
  });
  return { result, events, calls };
}

/** The events a conversation log and the browser stream key on, in order. */
const RECORD_EVENTS: EngineEvent["type"][] = [
  "run.start",
  "execution.bound",
  "tool.start",
  "tool.done",
  "run.done",
];
const sequence = (events: EngineEvent[]) =>
  events.map((e) => e.type).filter((t) => RECORD_EVENTS.includes(t));

describe("nimblebrain-agent against the native runtime", () => {
  test("one tool call then text leaves the same record on both", async () => {
    const opened: Opened = { pids: [] };
    const native = await execute(nativeRuntime());
    const nativeRequests = fake.requests.length;
    const agent = await execute(agentRuntime(opened));

    // Each runtime's model calls reached the fake endpoint: the tool call, then the answer.
    expect(nativeRequests).toBe(2);
    expect(fake.requests.length - nativeRequests).toBe(2);

    for (const { result, events, calls } of [native, agent]) {
      expect(result.stopReason).toBe("complete");
      expect(result.output.trim()).toBe("The tool says: shipped Oct 20");
      expect(calls.map((c) => [c.name, c.input])).toEqual([["lookup_order", { orderId: "8812" }]]);
      expect(result.toolCalls.map((c) => [c.name, c.ok, c.output])).toEqual([
        ["lookup_order", true, "shipped Oct 20"],
      ]);
      expect(sequence(events)).toEqual(RECORD_EVENTS);
      const done = events.filter((e): e is EngineEventOf<"run.done"> => e.type === "run.done");
      expect(done.map((e) => e.data.stopReason)).toEqual(["complete"]);
    }
    expect(agent.result.output.trim()).toBe(native.result.output.trim());

    // The run's end takes everything the agent started with it.
    expect(opened.pids.length).toBeGreaterThan(0);
    for (const pid of opened.pids) expect(() => process.kill(pid, 0)).toThrow();
    expect(opened.root).toBeDefined();
    expect(existsSync(opened.root ?? "")).toBe(false);
    // The agent takes MCP servers on its ACP connection, so its tools travelled
    // there: an `acp` server under a random id, and nothing listening for it.
    expect(opened.projection).toMatchObject({ type: "acp", name: "nimblebrain" });
    expect(
      opened.projection && "serverId" in opened.projection && opened.projection.serverId,
    ).toMatch(/^nb_[0-9a-f]{32}$/);
    expect(opened.projection && "url" in opened.projection).toBe(false);
  }, 30_000);
});

// Through the door: the agent's model writes the tool-use id, the agent sends it
// on the call, and the record keeps it, so turn 2 replays turn 1 as the agent
// sent it and the agent's first request of turn 2 starts with its last request of
// turn 1. A call recorded under any other id changes that prefix, and the
// provider's cache misses from the first tool call.

/** A request as sent, without cache markers: those move every call by design. */
const wire = (value: unknown) =>
  JSON.stringify(value, (key, v) => (key === "cache_control" ? undefined : v));

/**
 * One scripted model reply: optional thinking (signed `sig_<request number>`),
 * optional text, then an optional call to the call tool, and `more` calls side
 * by side after it. A call with no `arguments` reads the tool's schema.
 */
interface ScriptedStep {
  thinking?: string;
  text?: string;
  call?: { name: string; arguments?: Record<string, unknown> };
  more?: { name: string; arguments?: Record<string, unknown> }[];
}

interface ScriptedRequest {
  system?: string | { type: string; text?: string }[];
  messages: unknown[];
}

/**
 * A fake Messages API that answers each request with the next scripted step,
 * so a model call can open with text before its tool call.
 */
function startScriptedAnthropic(steps: ScriptedStep[]) {
  const requests: ScriptedRequest[] = [];
  let n = 0;
  const sse = (event: string, data: unknown) =>
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (!new URL(req.url).pathname.endsWith("/messages")) {
        return new Response(null, { status: 404 });
      }
      const request = (await req.json()) as ScriptedRequest;
      // The first turn's title runs beside it: answered apart from the script,
      // which it would otherwise consume, and not one of the turn's requests.
      const title = isTitleRequest(request);
      if (!title) {
        requests.push(request);
        n++;
      }
      const step = title ? { text: "Scripted Title" } : (steps[n - 1] ?? { text: "Done." });
      let body = sse("message_start", {
        type: "message_start",
        message: {
          id: `msg_${n}`,
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [],
          stop_reason: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      });
      let index = 0;
      if (step.thinking) {
        body += sse("content_block_start", {
          type: "content_block_start",
          index,
          content_block: { type: "thinking", thinking: "", signature: "" },
        });
        body += sse("content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "thinking_delta", thinking: step.thinking },
        });
        body += sse("content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "signature_delta", signature: `sig_${n}` },
        });
        body += sse("content_block_stop", { type: "content_block_stop", index });
        index++;
      }
      if (step.text) {
        body += sse("content_block_start", {
          type: "content_block_start",
          index,
          content_block: { type: "text", text: "" },
        });
        body += sse("content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "text_delta", text: step.text },
        });
        body += sse("content_block_stop", { type: "content_block_stop", index });
        index++;
      }
      if (step.call) {
        body += sse("content_block_start", {
          type: "content_block_start",
          index,
          content_block: { type: "tool_use", id: `toolu_${n}`, name: "nb__call_tool", input: {} },
        });
        body += sse("content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(step.call) },
        });
        body += sse("content_block_stop", { type: "content_block_stop", index });
        index++;
      }
      for (const [k, extra] of (step.more ?? []).entries()) {
        body += sse("content_block_start", {
          type: "content_block_start",
          index,
          content_block: {
            type: "tool_use",
            id: `toolu_${n}_${k}`,
            name: "nb__call_tool",
            input: {},
          },
        });
        body += sse("content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(extra) },
        });
        body += sse("content_block_stop", { type: "content_block_stop", index });
        index++;
      }
      body += sse("message_delta", {
        type: "message_delta",
        delta: { stop_reason: step.call ? "tool_use" : "end_turn" },
        usage: { output_tokens: 1 },
      });
      body += sse("message_stop", { type: "message_stop" });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return {
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    requests,
    close: () => server.stop(true),
  };
}

describe("nimblebrain-agent through the door", () => {
  test("turn 2's first model request starts with turn 1's last, cache markers aside", async () => {
    // The door serves the call tool first, so the fake model calls it, naming a
    // tool every run has: input the agent itself would refuse never reaches the run.
    const model = startFakeAnthropic({ toolInput: '{"name":"nb__status","arguments":{}}' });
    const driver = createNimbleBrainAgentDriver();
    const agent = createAcpRuntime(
      "nimblebrain-agent",
      driver,
      agentConnection({ modelEndpoint: model.baseUrl }, { NB_AGENT_API_KEY: "sk-test" }),
    );
    const workDir = mkdtempSync(join(tmpdir(), "agent-turns-"));
    const runtime = await Runtime.start({
      identityProvider: devProvider,
      logging: { disabled: true },
      workDir,
      telemetry: { enabled: false },
      languageModel: createEchoModel(),
      execution: { default: "nimblebrain-agent" },
      agentRuntimes: [agent],
    });
    try {
      await provisionTestWorkspace(runtime);
      const first = await runtime.chat({
        identity: DEV_IDENTITY,
        workspaceId: TEST_WORKSPACE_ID,
        message: "What is the status?",
      });
      // The first turn's title runs beside it on the same model: not one of its calls.
      const turnRequests = () => model.requests.filter((r) => !isTitleRequest(r));
      const turnOneCalls = turnRequests().length;
      await runtime.chat({
        identity: DEV_IDENTITY,
        workspaceId: TEST_WORKSPACE_ID,
        conversationId: first.conversationId,
        message: "And again?",
      });

      // Turn 1: the tool call, then the answer to its result.
      expect(turnOneCalls).toBe(2);
      const turnOneLast = turnRequests()[turnOneCalls - 1];
      const turnTwoFirst = turnRequests()[turnOneCalls];
      if (!turnOneLast || !turnTwoFirst) throw new Error("a turn made no model request");
      expect(
        turnOneLast.messages.some(
          (m) => Array.isArray(m.content) && m.content.some((p) => p.type === "tool_result"),
        ),
      ).toBe(true);
      expect(wire(turnTwoFirst.tools)).toBe(wire(turnOneLast.tools));
      expect(wire(turnTwoFirst.messages.slice(0, turnOneLast.messages.length))).toBe(
        wire(turnOneLast.messages),
      );
    } finally {
      await runtime.shutdown();
      await model.close();
      rmSync(workDir, { recursive: true, force: true });
    }
  }, 60_000);
  test("text written before a later tool call replays as the model wrote it", async () => {
    // The second model call opens with text: the agent joins it to the first
    // segment in its output, and turn 2 must still replay the text unchanged.
    const status = { name: "nb__status", arguments: {} };
    const model = startScriptedAnthropic([
      { text: "Let me check.", call: status },
      { text: "Let me check again.", call: status },
      { text: "All good." },
      { text: "Still good." },
    ]);
    const agent = createAcpRuntime(
      "nimblebrain-agent",
      createNimbleBrainAgentDriver(),
      agentConnection({ modelEndpoint: model.baseUrl }, { NB_AGENT_API_KEY: "sk-test" }),
    );
    const workDir = mkdtempSync(join(tmpdir(), "agent-text-"));
    const runtime = await Runtime.start({
      identityProvider: devProvider,
      logging: { disabled: true },
      workDir,
      telemetry: { enabled: false },
      languageModel: createEchoModel(),
      execution: { default: "nimblebrain-agent" },
      agentRuntimes: [agent],
    });
    try {
      await provisionTestWorkspace(runtime);
      const first = await runtime.chat({
        identity: DEV_IDENTITY,
        workspaceId: TEST_WORKSPACE_ID,
        message: "Status?",
      });
      const turnOneCalls = model.requests.length;
      await runtime.chat({
        identity: DEV_IDENTITY,
        workspaceId: TEST_WORKSPACE_ID,
        conversationId: first.conversationId,
        message: "Again?",
      });

      expect(turnOneCalls).toBe(3);
      const turnOneLast = model.requests[turnOneCalls - 1];
      const turnTwoFirst = model.requests[turnOneCalls];
      if (!turnOneLast || !turnTwoFirst) throw new Error("a turn made no model request");
      expect(wire(turnTwoFirst.messages.slice(0, turnOneLast.messages.length))).toBe(
        wire(turnOneLast.messages),
      );
    } finally {
      await runtime.shutdown();
      await model.close();
      rmSync(workDir, { recursive: true, force: true });
    }
  }, 60_000);

  test("thinking before a tool call replays with its signature, byte for byte", async () => {
    // The thinking is signed at its block's end, after its last delta. The
    // agent closes the block with that signature, so the record keeps it and
    // turn 2 sends the block back as the model wrote it.
    const model = startScriptedAnthropic([
      { call: { name: "nb__status" } },
      {
        thinking: "The status tool takes no input, so call it with {}.",
        call: { name: "nb__status", arguments: {} },
      },
      { text: "All good." },
      { text: "You're welcome." },
    ]);
    const agent = createAcpRuntime(
      "nimblebrain-agent",
      createNimbleBrainAgentDriver(),
      agentConnection({ modelEndpoint: model.baseUrl }, { NB_AGENT_API_KEY: "sk-test" }),
    );
    const workDir = mkdtempSync(join(tmpdir(), "agent-thinking-"));
    const runtime = await Runtime.start({
      identityProvider: devProvider,
      logging: { disabled: true },
      workDir,
      telemetry: { enabled: false },
      languageModel: createEchoModel(),
      execution: { default: "nimblebrain-agent" },
      agentRuntimes: [agent],
    });
    try {
      await provisionTestWorkspace(runtime);
      const first = await runtime.chat({
        identity: DEV_IDENTITY,
        workspaceId: TEST_WORKSPACE_ID,
        message: "Status?",
      });
      const turnOneCalls = model.requests.length;
      await runtime.chat({
        identity: DEV_IDENTITY,
        workspaceId: TEST_WORKSPACE_ID,
        conversationId: first.conversationId,
        message: "Thanks.",
      });

      expect(turnOneCalls).toBe(3);
      const turnOneLast = model.requests[turnOneCalls - 1];
      const turnTwoFirst = model.requests[turnOneCalls];
      if (!turnOneLast || !turnTwoFirst) throw new Error("a turn made no model request");
      const thinkingOf = (request: ScriptedRequest) =>
        (request.messages as { content?: unknown }[]).flatMap((m) =>
          Array.isArray(m.content)
            ? m.content.filter((p: { type?: string }) => p.type === "thinking").map(wire)
            : [],
        );
      expect(thinkingOf(turnOneLast)).toEqual([
        wire({
          type: "thinking",
          thinking: "The status tool takes no input, so call it with {}.",
          signature: "sig_2",
        }),
      ]);
      expect(thinkingOf(turnTwoFirst)).toEqual(thinkingOf(turnOneLast));
      expect(wire(turnTwoFirst.messages.slice(0, turnOneLast.messages.length))).toBe(
        wire(turnOneLast.messages),
      );
    } finally {
      await runtime.shutdown();
      await model.close();
      rmSync(workDir, { recursive: true, force: true });
    }
  }, 60_000);
  test("thinking before parallel calls replays as one assistant message", async () => {
    // One model message thinks, then calls the status tool twice side by side.
    // The record holds the message whole, so turn 2 sends it back as one
    // assistant message with both calls, its thinking with them, then one
    // message of both results, as turn 1 sent it.
    const status = { name: "nb__status", arguments: {} };
    const model = startScriptedAnthropic([
      { call: { name: "nb__status" } },
      { thinking: "Check status twice, side by side.", call: status, more: [status] },
      { text: "All good." },
      { text: "You're welcome." },
    ]);
    const agent = createAcpRuntime(
      "nimblebrain-agent",
      createNimbleBrainAgentDriver(),
      agentConnection({ modelEndpoint: model.baseUrl }, { NB_AGENT_API_KEY: "sk-test" }),
    );
    const workDir = mkdtempSync(join(tmpdir(), "agent-parallel-"));
    const runtime = await Runtime.start({
      identityProvider: devProvider,
      logging: { disabled: true },
      workDir,
      telemetry: { enabled: false },
      languageModel: createEchoModel(),
      execution: { default: "nimblebrain-agent" },
      agentRuntimes: [agent],
    });
    try {
      await provisionTestWorkspace(runtime);
      const first = await runtime.chat({
        identity: DEV_IDENTITY,
        workspaceId: TEST_WORKSPACE_ID,
        message: "Status?",
      });
      const turnOneCalls = model.requests.length;
      await runtime.chat({
        identity: DEV_IDENTITY,
        workspaceId: TEST_WORKSPACE_ID,
        conversationId: first.conversationId,
        message: "Thanks.",
      });

      expect(turnOneCalls).toBe(3);
      const turnOneLast = model.requests[turnOneCalls - 1];
      const turnTwoFirst = model.requests[turnOneCalls];
      if (!turnOneLast || !turnTwoFirst) throw new Error("a turn made no model request");
      expect(wire(turnTwoFirst.messages.slice(0, turnOneLast.messages.length))).toBe(
        wire(turnOneLast.messages),
      );
    } finally {
      await runtime.shutdown();
      await model.close();
      rmSync(workDir, { recursive: true, force: true });
    }
  }, 60_000);
});

// Without a gateway, a worker reaches a local model server only through the
// route the runtime hands it (`providers/set`): the agent has no key or endpoint
// of its own for `local`. A server configured with no key gets no Authorization
// header, and the agent reports the server's usage, which the record carries.

const LOCAL_MODEL = "local:llama3.2:3b";
const LOCAL_USAGE = { prompt_tokens: 1200, completion_tokens: 20, total_tokens: 1220 };

/** A streaming Chat Completions server: a tool call first, then text, each with usage. */
function startFakeLocalServer() {
  const requests: { path: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const sse = (chunks: unknown[]) =>
    new Response(
      `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`,
      {
        headers: { "content-type": "text/event-stream" },
      },
    );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as Record<string, unknown>;
      requests.push({ path: new URL(req.url).pathname, headers: req.headers, body });
      const messages = body.messages as { role: string }[];
      const afterTool = messages[messages.length - 1]?.role === "tool";
      const base = { id: "c1", object: "chat.completion.chunk", created: 0, model: body.model };
      const delta = afterTool
        ? { content: "The tool says: shipped Oct 20" }
        : {
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                type: "function",
                function: { name: "lookup_order", arguments: '{"orderId":"8812"}' },
              },
            ],
          };
      return sse([
        {
          ...base,
          choices: [{ index: 0, delta, finish_reason: afterTool ? "stop" : "tool_calls" }],
        },
        { ...base, choices: [], usage: LOCAL_USAGE },
      ]);
    },
  });
  return {
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    requests,
    close: () => server.stop(true),
  };
}

describe("nimblebrain-agent on a local model server, without a gateway", () => {
  test("the run completes through the runtime's route, unauthorized, with usage reported", async () => {
    const server = startFakeLocalServer();
    try {
      const agent = createAcpRuntime(
        "nimblebrain-agent",
        createNimbleBrainAgentDriver(),
        agentConnection({}, {}),
        {
          providerEndpoints: providerEndpoints(
            { providers: { local: { baseURL: server.baseUrl } } },
            {},
          ),
        },
      );
      const calls: ToolCall[] = [];
      const router = new StaticToolRouter([LOOKUP_ORDER], (call) => {
        calls.push(call);
        return { content: [{ type: "text", text: "shipped Oct 20" }], isError: false };
      });
      const events: EngineEvent[] = [];
      const run = resolvedRun();
      const result = await agent.execute(
        { ...run, config: { ...run.config, model: LOCAL_MODEL } },
        { tools: router, events: { emit: (e) => events.push(e) }, billSummary: () => {} },
      );

      expect(result.stopReason).toBe("complete");
      expect(result.output.trim()).toBe("The tool says: shipped Oct 20");
      expect(calls.map((c) => [c.name, c.input])).toEqual([["lookup_order", { orderId: "8812" }]]);

      // Both model calls went to the local server, as the server's own model id.
      expect(server.requests.map((r) => [r.path, r.body.model])).toEqual([
        ["/v1/chat/completions", "llama3.2:3b"],
        ["/v1/chat/completions", "llama3.2:3b"],
      ]);
      // No key configured, so nothing authorizes the calls.
      for (const r of server.requests) expect(r.headers.get("authorization")).toBeNull();

      // Each call's usage is the server's, as the agent reported it.
      const priced = events.filter(
        (e): e is EngineEventOf<"llm.done"> => e.type === "llm.done" && !e.data.transcriptOnly,
      );
      expect(priced.reduce((n, e) => n + e.data.usage.inputTokens, 0)).toBe(2 * 1200);
      expect(priced.reduce((n, e) => n + e.data.usage.outputTokens, 0)).toBe(2 * 20);
      expect(result.usage.inputTokens).toBe(2 * 1200);
      expect(result.usage.outputTokens).toBe(2 * 20);
    } finally {
      await server.close();
    }
  }, 30_000);
});

// Without a gateway, the runtime hands a worker each hosted provider the
// installation configured (ADR-0086): its own API with the installation's key
// in the one header that API reads. The worker holds no key of its own, and
// the agent must send that header alone: no second auth header, no empty one,
// no copy. The endpoints are `providerEndpoints`' own, with only the base URL
// moved to a fake of the provider's API, since the config takes no base URL
// for Anthropic or Google.

/** Every header a provider API reads a credential or account from. */
const AUTH_HEADERS = [
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "api-key",
  "openai-organization",
];

/** The auth headers a request carried, by lower-case name. */
function authHeaders(headers: Headers): Record<string, string> {
  const found: Record<string, string> = {};
  for (const name of AUTH_HEADERS) {
    const value = headers.get(name);
    if (value !== null) found[name] = value;
  }
  return found;
}

/** The installation's endpoints, with one provider's moved to a fake of its API. */
function routedTo(
  config: Parameters<typeof providerEndpoints>[0],
  providerId: string,
  baseURL: string,
): ReturnType<typeof providerEndpoints> {
  const endpoints = providerEndpoints(config, {});
  const endpoint = endpoints[providerId];
  if (!endpoint) throw new Error(`no endpoint for ${providerId}`);
  return { ...endpoints, [providerId]: { ...endpoint, baseURL } };
}

interface RoutedCase {
  model: string;
  endpoints: (fakeUrl: string) => ReturnType<typeof providerEndpoints>;
  start: () => {
    baseUrl: string;
    requests: () => { path: string; headers: Headers }[];
    close: () => Promise<void>;
  };
  path: string;
  auth: Record<string, string>;
  /** One entry per model call, in order: the tool-call turn, then the final answer. */
  usage: { inputTokens: number; outputTokens: number }[];
}

const ANTHROPIC_KEY = "sk-ant-routing-test";
const OPENAI_KEY = "sk-openai-routing-test";
const OPENAI_ORG = "org-routing-test";
const GOOGLE_KEY = "goog-routing-test";

const ROUTED: Record<string, RoutedCase> = {
  anthropic: {
    model: MODEL,
    endpoints: (url) =>
      routedTo({ providers: { anthropic: { apiKey: ANTHROPIC_KEY } } }, "anthropic", url),
    start: () => {
      const f = startFakeAnthropic({ toolInput: '{"orderId":"8812"}' });
      return {
        baseUrl: f.baseUrl,
        requests: () => f.paths.map((path, i) => ({ path, headers: f.headers[i] as Headers })),
        close: f.close,
      };
    },
    path: "/v1/messages",
    auth: { "x-api-key": ANTHROPIC_KEY },
    usage: [
      { inputTokens: 12, outputTokens: 9 },
      { inputTokens: 12, outputTokens: 7 },
    ],
  },
  openai: {
    model: "openai:gpt-5-mini",
    endpoints: (url) =>
      providerEndpoints(
        { providers: { openai: { apiKey: OPENAI_KEY, organization: OPENAI_ORG, baseURL: url } } },
        {},
      ),
    start: () => {
      const f = startFakeOpenAIResponses({ toolInput: '{"orderId":"8812"}' });
      return { baseUrl: f.baseUrl, requests: () => f.requests, close: f.close };
    },
    path: "/v1/responses",
    auth: { authorization: `Bearer ${OPENAI_KEY}`, "openai-organization": OPENAI_ORG },
    usage: Array(2).fill({
      inputTokens: FAKE_OPENAI_USAGE.input_tokens,
      outputTokens: FAKE_OPENAI_USAGE.output_tokens,
    }),
  },
  google: {
    model: "google:gemini-2.5-flash",
    endpoints: (url) => routedTo({ providers: { google: { apiKey: GOOGLE_KEY } } }, "google", url),
    start: () => {
      const f = startFakeGemini({ toolArgs: { orderId: "8812" } });
      return { baseUrl: f.baseUrl, requests: () => f.requests, close: f.close };
    },
    path: "/v1beta/models/gemini-2.5-flash:streamGenerateContent",
    auth: { "x-goog-api-key": GOOGLE_KEY },
    usage: Array(2).fill({
      inputTokens: FAKE_GEMINI_USAGE.promptTokenCount,
      outputTokens: FAKE_GEMINI_USAGE.candidatesTokenCount,
    }),
  },
};

// The runtime never calls a model (ADR-0088): a conversation's title is an
// internal run on the default runtime. Here that is the pinned agent, with no
// gateway: the runtime hands it the installation's Anthropic endpoint and key
// over `providers/set`, and the fake Anthropic API writes the title.
describe("the door's own model work on nimblebrain-agent, without a gateway", () => {
  test("the first turn's title is written on the worker, from the installation's provider", async () => {
    const model = startFakeAnthropic({ toolInput: '{"name":"nb__status","arguments":{}}' });
    const FAST = "anthropic:claude-haiku-4-5";
    const agent = createAcpRuntime(
      "nimblebrain-agent",
      createNimbleBrainAgentDriver(),
      // No key and no endpoint of the agent's own: only what the runtime routes.
      agentConnection({ routed: true }, {}),
      {
        providerEndpoints: routedTo(
          { providers: { anthropic: { apiKey: ANTHROPIC_KEY } } },
          "anthropic",
          model.baseUrl,
        ),
      },
    );
    const workDir = mkdtempSync(join(tmpdir(), "agent-title-"));
    const runtime = await Runtime.start({
      identityProvider: devProvider,
      logging: { disabled: true },
      workDir,
      telemetry: { enabled: false },
      // Answers nothing here: every model call this test sees is the worker's.
      languageModel: createEchoModel(),
      models: { default: MODEL, fast: FAST },
      execution: { default: "nimblebrain-agent" },
      agentRuntimes: [agent],
    });
    try {
      await provisionTestWorkspace(runtime);
      const message = "Where does the quarterly review stand?";
      const { conversationId } = await runtime.chat({
        identity: DEV_IDENTITY,
        workspaceId: TEST_WORKSPACE_ID,
        message,
      });

      // The title runs beside the turn and is not awaited.
      let title: string | null | undefined;
      for (let i = 0; i < 200 && !title; i++) {
        title = (
          await runtime.findConversation(TEST_WORKSPACE_ID, conversationId, {
            userId: DEV_IDENTITY.id,
          })
        )?.title;
        if (!title) await Bun.sleep(25);
      }
      // The fake model's answer, not the fallback cut from the message.
      expect(title).toBe("Hello from the fake model.");
      expect(title).not.toBe(message);

      const titleRequests = model.requests.filter((r) => isTitleRequest(r));
      expect(titleRequests).toHaveLength(1);
      const [request] = titleRequests;
      // On the fast slot's model, with no tools and no thinking requested.
      expect(request?.model).toBe("claude-haiku-4-5");
      expect(request?.tools ?? []).toEqual([]);
      expect(request?.thinking).toBeUndefined();
      // With the installation's key, routed by the runtime.
      const at = model.requests.indexOf(request as (typeof model.requests)[number]);
      expect(model.apiKeys[at]).toBe(ANTHROPIC_KEY);

      // Billed as the door's title, naming the agent runtime that counted it.
      const dir = usageMonthDir(workDir, usageMonthOf(new Date()));
      let line: ModelUsageLedgerEntry | undefined;
      for (let i = 0; i < 100 && !line; i++) {
        line = readdirSync(dir)
          .filter((f) => f.endsWith(".jsonl"))
          .flatMap((f) => readFileSync(join(dir, f), "utf-8").split("\n").filter(Boolean))
          .map((l) => JSON.parse(l) as ModelUsageLedgerEntry)
          .find((l) => l.conversationId === conversationId && l.source === "title");
        if (!line) await Bun.sleep(25);
      }
      expect(line?.runtime).toBe("nimblebrain-agent");
      expect(line?.usage.inputTokens).toBe(12);
    } finally {
      await runtime.shutdown();
      await model.close();
      rmSync(workDir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("nimblebrain-agent on a hosted provider, without a gateway", () => {
  for (const [providerId, c] of Object.entries(ROUTED)) {
    test(`${providerId}: the run goes to the provider's API with the installation's key alone`, async () => {
      const server = c.start();
      try {
        const agent = createAcpRuntime(
          "nimblebrain-agent",
          createNimbleBrainAgentDriver(),
          agentConnection({ routed: true }, {}),
          { providerEndpoints: c.endpoints(server.baseUrl) },
        );
        const calls: ToolCall[] = [];
        const router = new StaticToolRouter([LOOKUP_ORDER], (call) => {
          calls.push(call);
          return { content: [{ type: "text", text: "shipped Oct 20" }], isError: false };
        });
        const events: EngineEvent[] = [];
        const run = resolvedRun();
        const result = await agent.execute(
          { ...run, config: { ...run.config, model: c.model } },
          { tools: router, events: { emit: (e) => events.push(e) }, billSummary: () => {} },
        );

        expect(result.stopReason).toBe("complete");
        expect(result.output.trim()).toBe("The tool says: shipped Oct 20");
        expect(calls.map((c) => [c.name, c.input])).toEqual([
          ["lookup_order", { orderId: "8812" }],
        ]);

        // Both model calls reached the fake on the provider's own path, each
        // with the provider's one auth header carrying exactly the key.
        const requests = server.requests();
        expect(requests.map((r) => r.path)).toEqual([c.path, c.path]);
        for (const r of requests) expect(authHeaders(r.headers)).toEqual(c.auth);

        const priced = events.filter(
          (e): e is EngineEventOf<"llm.done"> => e.type === "llm.done" && !e.data.transcriptOnly,
        );
        // Each model call is priced on its own event with that call's usage,
        // and the run's total is their sum.
        expect(
          priced.map((e) => ({
            inputTokens: e.data.usage.inputTokens,
            outputTokens: e.data.usage.outputTokens,
          })),
        ).toEqual(c.usage);
        expect(result.usage.inputTokens).toBe(c.usage.reduce((n, u) => n + u.inputTokens, 0));
        expect(result.usage.outputTokens).toBe(c.usage.reduce((n, u) => n + u.outputTokens, 0));
      } finally {
        await server.close();
      }
    }, 30_000);
  }
});
