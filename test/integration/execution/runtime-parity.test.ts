import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LanguageModelV4Message } from "@ai-sdk/provider";
import { StaticToolRouter } from "../../../src/adapters/static-router.ts";
import type { StoredMessage } from "../../../src/conversation/types.ts";
import type {
  EngineEvent,
  EngineEventOf,
  EventSink,
  ToolCall,
  ToolSchema,
} from "../../../src/engine/types.ts";
import { CANCEL_GRACE_MS, createAcpRuntime } from "../../../src/execution/acp/acp-runtime.ts";
import { AgentConnectionLostError } from "../../../src/execution/acp/connection-lost.ts";
import type { AcpDriver, AcpOutcome } from "../../../src/execution/acp/driver.ts";
import { createNativeRuntime } from "../../../src/execution/native-runtime.ts";
import type { AgentRuntime, ResolvedRun, RunIO } from "../../../src/execution/types.ts";
import { DEV_IDENTITY } from "../../../src/identity/providers/dev.ts";
import { Runtime } from "../../../src/runtime/runtime.ts";
import type { RuntimeConfig } from "../../../src/runtime/types.ts";
import type { TokenUsage } from "../../../src/usage/types.ts";
import { rejectionOf } from "../../helpers/acp/rejection.ts";
import {
  emptyLog,
  type ScriptedAgentOptions,
  scriptedConnection,
  scriptedDriver,
  stepsFrom,
} from "../../helpers/acp/scripted-agent.ts";
import { conversationStore } from "../../helpers/conversation-store.ts";
import { devProvider } from "../../helpers/dev-provider.ts";
import { createEchoModel, type EchoModelResponse } from "../../helpers/echo-model.ts";
import { recordingModel } from "../../helpers/recording-model.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../../helpers/test-workspace.ts";

// The same resolved run through the native runtime and through the generic
// ACP runtime must leave the same record: the reply, the tool calls, and events
// the conversation log can replay. The ACP side is a scripted agent playing the
// echo model's script over plain ACP, so the prompt and history reach it as
// contained text in the turn, the path every ACP agent without a driver of its
// own takes.

const LOOKUP: ToolSchema = {
  name: "lookup",
  description: "Look a value up",
  inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
};

const SCRIPT: EchoModelResponse[] = [
  {
    text: "Let me check. ",
    toolCalls: [{ toolCallId: "m1", toolName: "lookup", input: '{"q":"answer"}' }],
  },
  { text: "The answer is 42." },
];

interface Collected extends EventSink {
  events: EngineEvent[];
  of<T extends EngineEvent["type"]>(type: T): EngineEventOf<T>[];
}

function collect(): Collected {
  const events: EngineEvent[] = [];
  return {
    events,
    emit: (e) => events.push(e),
    of: <T extends EngineEvent["type"]>(type: T) =>
      events.filter((e): e is EngineEventOf<T> => e.type === type),
  };
}

/** A run's IO with summaries billed nowhere, for a run that folds nothing. */
function io(tools: RunIO["tools"], events: RunIO["events"]): RunIO {
  return { tools, events, billSummary: () => {} };
}

function resolvedRun(signal?: AbortSignal): ResolvedRun {
  const messages: LanguageModelV4Message[] = [
    { role: "user", content: [{ type: "text", text: "What is the answer?" }] },
  ];
  return {
    runId: "run_test",
    conversationId: null,
    system: "You are a test agent.",
    messages,
    tools: [LOOKUP],
    config: {
      model: "test:echo",
      maxIterations: 5,
      maxInputTokens: 100_000,
      maxOutputTokens: 1_000,
      ...(signal ? { signal } : {}),
    },
  };
}

/** An ACP runtime over the scripted agent playing `script`. */
function scriptedRuntime(script: EchoModelResponse[], opts: Partial<ScriptedAgentOptions> = {}) {
  const steps = stepsFrom(script);
  return createAcpRuntime(
    "scripted-acp",
    scriptedDriver(),
    scriptedConnection({ script: () => steps, ...opts }),
  );
}

function runtimes(script: () => EchoModelResponse[]): [string, () => AgentRuntime][] {
  return [
    ["native", () => createNativeRuntime(() => createEchoModel({ responses: script() }))],
    ["acp", () => scriptedRuntime(script())],
  ];
}

describe.each(runtimes(() => structuredClone(SCRIPT)))("%s runtime", (_name, make) => {
  test("answers through an authorized tool and leaves a replayable record", async () => {
    const calls: ToolCall[] = [];
    const router = new StaticToolRouter([LOOKUP], (call) => {
      calls.push(call);
      return { content: [{ type: "text", text: "42" }], isError: false };
    });
    const sink = collect();

    const result = await make().execute(resolvedRun(), io(router, sink));

    expect(result.stopReason).toBe("complete");
    expect(result.output.trim()).toBe("Let me check. \n\nThe answer is 42.");
    expect(result.toolCalls.map((c) => [c.name, c.ok, c.output])).toEqual([["lookup", true, "42"]]);
    expect(calls.map((c) => c.input)).toEqual([{ q: "answer" }]);

    const streamed = sink
      .of("text.delta")
      .map((e) => e.data.text)
      .join("");
    expect(streamed.trim()).toBe("Let me check. The answer is 42.");

    const [done] = sink.of("tool.done");
    expect(done?.data).toMatchObject({ name: "lookup", ok: true, output: "42" });
    // The segment that ends in the call names it by the id its tool.done carries.
    const toolCallBlocks = sink
      .of("llm.done")
      .flatMap((e) => e.data.content)
      .filter((b) => b.type === "tool-call");
    expect(toolCallBlocks.map((b) => b.type === "tool-call" && b.toolCallId)).toEqual([
      done?.data.id,
    ]);
    expect(sink.of("run.done").map((e) => e.data.stopReason)).toEqual(["complete"]);
  });
});

describe("acp runtime over plain ACP", () => {
  test("the door's prompt and history reach the agent as contained context", async () => {
    const log = emptyLog();
    const runtime = scriptedRuntime([{ text: "ok" }], { log });
    const run = resolvedRun();
    run.messages = [
      { role: "user", content: [{ type: "text", text: "Remember 7." }] },
      { role: "assistant", content: [{ type: "text", text: "Noted." }] },
      ...run.messages,
    ];

    const result = await runtime.execute(
      run,
      io(new StaticToolRouter([LOOKUP], () => ({ content: [], isError: false })), collect()),
    );

    expect(result.stopReason).toBe("complete");
    const sent = log.prompts[0] ?? "";
    expect(sent).toContain("<host-instructions>");
    expect(sent).toContain("You are a test agent.");
    expect(sent).toContain("<conversation-history>");
    expect(sent).toContain("User: Remember 7.");
    expect(sent).toContain("Assistant: Noted.");
    expect(sent).toContain("What is the answer?");
  });
});

describe("acp runtime: the projection holds the run's bound", () => {
  test("a tool the router does not serve is refused, and never reaches a handler", async () => {
    const reached: string[] = [];
    const router = new StaticToolRouter([LOOKUP], (call) => {
      reached.push(call.name);
      return { content: [{ type: "text", text: "ok" }], isError: false };
    });
    const sink = collect();
    const runtime = scriptedRuntime([
      { toolCalls: [{ toolCallId: "m1", toolName: "secret_tool", input: "{}" }] },
      { text: "done" },
    ]);

    const result = await runtime.execute(resolvedRun(), io(router, sink));

    expect(result.stopReason).toBe("complete");
    expect(reached).toEqual([]);
    expect(sink.of("tool.done")).toEqual([]);
  });

  test("cancelling mid-tool ends the run as cancelled", async () => {
    const controller = new AbortController();
    let toolStarted = false;
    const router = new StaticToolRouter([LOOKUP], async (_call) => {
      controller.abort();
      await Bun.sleep(20);
      return { content: [{ type: "text", text: "late" }], isError: false };
    });
    const sink = collect();
    const runtime = scriptedRuntime(structuredClone(SCRIPT));

    const run = runtime.execute(resolvedRun(controller.signal), {
      tools: router,
      events: {
        emit(e) {
          sink.emit(e);
          if (e.type === "tool.start") toolStarted = true;
        },
      },
      billSummary: () => {},
    });

    expect(await rejectionOf(run)).toBeDefined();
    expect(toolStarted).toBe(true);
    expect(sink.of("run.done").map((e) => e.data.stopReason)).toEqual(["cancelled"]);
    expect(sink.of("run.error")).toEqual([]);
  });

  test("cancelling during session setup ends the run before it prompts", async () => {
    const controller = new AbortController();
    const log = emptyLog();
    const runtime = createAcpRuntime(
      "scripted-acp",
      {
        ...scriptedDriver(),
        async prepareSession() {
          controller.abort();
        },
      },
      scriptedConnection({ script: () => stepsFrom(structuredClone(SCRIPT)), log }),
    );
    const sink = collect();

    expect(
      await rejectionOf(
        runtime.execute(resolvedRun(controller.signal), {
          tools: new StaticToolRouter([LOOKUP], () => ({ content: [], isError: false })),
          events: sink,
          billSummary: () => {},
        }),
      ),
    ).toBeDefined();
    expect(log.prompts).toEqual([]);
    expect(sink.of("run.done").map((e) => e.data.stopReason)).toEqual(["cancelled"]);
  });

  test("an agent that ignores the cancel is cut off after the grace, and the run ends cancelled", async () => {
    const controller = new AbortController();
    const runtime = createAcpRuntime(
      "scripted-acp",
      scriptedDriver(),
      scriptedConnection({ script: () => [], unresponsive: true }),
    );
    const sink = collect();
    const execution = runtime.execute(resolvedRun(controller.signal), {
      tools: new StaticToolRouter([LOOKUP], () => ({ content: [], isError: false })),
      events: {
        emit(e) {
          sink.emit(e);
          if (e.type === "execution.bound") setTimeout(() => controller.abort(), 20);
        },
      },
      billSummary: () => {},
    });

    const started = Date.now();
    expect(await rejectionOf(execution)).toBeDefined();
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(CANCEL_GRACE_MS);
    expect(waited).toBeLessThan(CANCEL_GRACE_MS + 2_000);
    expect(sink.of("run.done").map((e) => e.data.stopReason)).toEqual(["cancelled"]);
  }, 10_000);

  test("an agent that fails the session is a run error, not a crash", async () => {
    const sink = collect();
    const runtime = createAcpRuntime(
      "broken",
      scriptedDriver(),
      scriptedConnection({ script: () => [], refuseSession: true }),
    );

    expect(
      await rejectionOf(
        runtime.execute(resolvedRun(), {
          tools: new StaticToolRouter([], () => ({ content: [], isError: false })),
          events: sink,
          billSummary: () => {},
        }),
      ),
    ).toMatchObject({ message: expect.stringMatching(/Invalid params/) });
    expect(sink.of("run.error")).toHaveLength(1);
  });
});

/** Replay a run's events from a conversation log, as the next turn reads them. */
async function replayed(events: EngineEvent[]): Promise<StoredMessage[]> {
  const dir = mkdtempSync(join(tmpdir(), "acp-replay-"));
  const store = conversationStore(dir, "ws_0076759dbbe19fcc", "user_test");
  const conversation = await store.create({ model: "test:echo", ownerId: "user_test" });
  store.setActiveConversation(conversation.id);
  for (const event of events) store.emit(event);
  await store.flush();
  return store.history(conversation);
}

const shape = (messages: StoredMessage[]) =>
  messages.map((m) => [
    m.role,
    (Array.isArray(m.content) ? m.content : []).map((p) =>
      // Whitespace between segments differs by runtime, as `output` does.
      p.type === "text" ? `text:${p.text.trim()}` : p.type,
    ),
  ]);

describe("acp runtime with the driver's per-call usage", () => {
  const callUsage = (inputTokens: number): TokenUsage => ({ inputTokens, outputTokens: 5 });

  test("prices each call, bills summaries, and replays as the native turn does", async () => {
    const steps = stepsFrom(structuredClone(SCRIPT));
    const runtime = createAcpRuntime(
      "reported-usage",
      {
        ...scriptedDriver(),
        outcome: () => ({
          stopReason: "complete",
          calls: [
            { model: "test:echo", purpose: "turn", usage: callUsage(100) },
            { model: "test:fast", purpose: "summary", usage: callUsage(40) },
            { model: "test:echo", purpose: "turn", usage: callUsage(30) },
          ],
        }),
      },
      scriptedConnection({ script: () => steps }),
    );
    const router = () =>
      new StaticToolRouter([LOOKUP], () => ({
        content: [{ type: "text", text: "42" }],
        isError: false,
      }));
    const acpSink = collect();
    const summaries: [string, number][] = [];
    const result = await runtime.execute(resolvedRun(), {
      tools: router(),
      events: acpSink,
      billSummary: (model, usage) => summaries.push([model, usage.inputTokens]),
    });
    const nativeSink = collect();
    await createNativeRuntime(() =>
      createEchoModel({ responses: structuredClone(SCRIPT) }),
    ).execute(resolvedRun(), io(router(), nativeSink));

    expect(
      acpSink
        .of("llm.done")
        .map((e) => e.data.usage.inputTokens)
        .filter((n) => n > 0),
    ).toEqual([100, 30]);
    expect(summaries).toEqual([["test:fast", 40]]);
    expect(result.usage.inputTokens).toBe(130);
    expect(result.iterations).toBe(2);
    expect(shape(await replayed(acpSink.events))).toEqual(shape(await replayed(nativeSink.events)));
  });
});

describe("acp runtime cancelled with the driver's per-call usage", () => {
  const callUsage = (inputTokens: number): TokenUsage => ({ inputTokens, outputTokens: 5 });

  const CALLS: AcpOutcome["calls"] = [
    { model: "test:echo", purpose: "turn", usage: callUsage(100) },
    { model: "test:fast", purpose: "summary", usage: callUsage(40) },
  ];

  /** Cancel mid-tool, with the driver reading `calls` from the agent's `cancelled` answer. */
  async function cancelMidTool(
    calls: AcpOutcome["calls"],
    driver: Partial<AcpDriver> = calls ? { outcome: () => ({ calls }) } : {},
    cancelledAnswer?: ScriptedAgentOptions["cancelledAnswer"],
  ) {
    const controller = new AbortController();
    const steps = stepsFrom(structuredClone(SCRIPT));
    const runtime = createAcpRuntime(
      "reported-usage",
      { ...scriptedDriver(), ...driver },
      scriptedConnection({ script: () => steps, cancelledAnswer }),
    );
    const router = new StaticToolRouter([LOOKUP], async () => {
      controller.abort();
      await Bun.sleep(20);
      return { content: [{ type: "text", text: "late" }], isError: false };
    });
    const sink = collect();
    const summaries: [string, number][] = [];
    expect(
      await rejectionOf(
        runtime.execute(resolvedRun(controller.signal), {
          tools: router,
          events: sink,
          billSummary: (model, usage) => summaries.push([model, usage.inputTokens]),
        }),
      ),
    ).toBeDefined();
    return { sink, summaries };
  }

  test("prices the calls made before the cancel and replays as an unpriced cancel", async () => {
    const reported = await cancelMidTool(CALLS);
    const unpriced = await cancelMidTool(undefined);

    expect(
      reported.sink
        .of("llm.done")
        .filter((e) => !e.data.transcriptOnly)
        .map((e) => e.data.usage.inputTokens),
    ).toEqual([100]);
    expect(reported.summaries).toEqual([["test:fast", 40]]);
    expect(reported.sink.of("run.done").map((e) => e.data.stopReason)).toEqual(["cancelled"]);
    expect(shape(await replayed(reported.sink.events))).toEqual(
      shape(await replayed(unpriced.sink.events)),
    );
  });

  test.each([
    [
      "fails its prompt with the model failure",
      { modelFailure: () => ({ status: 500, outcome: { calls: CALLS } }) },
      () => {
        throw new Error("the model call failed");
      },
    ],
    [
      "answers end_turn",
      { outcome: () => ({ calls: CALLS }) },
      () => ({ stopReason: "end_turn" as const }),
    ],
  ] as const)(
    "an agent that %s as the cancel lands is priced once and ends cancelled",
    async (_case, driver, answer) => {
      const { sink, summaries } = await cancelMidTool(CALLS, driver, answer);

      expect(
        sink
          .of("llm.done")
          .filter((e) => !e.data.transcriptOnly)
          .map((e) => e.data.usage.inputTokens),
      ).toEqual([100]);
      expect(summaries).toEqual([["test:fast", 40]]);
      expect(sink.of("run.done").map((e) => e.data.stopReason)).toEqual(["cancelled"]);
    },
  );
});

describe("acp runtime cancelled on a connection the worker lost", () => {
  test("ends cancelled with the abort's reason, never as a lost connection", async () => {
    const controller = new AbortController();
    const reason = new DOMException("the person cancelled", "AbortError");
    const failures: unknown[] = [];
    const steps = stepsFrom(structuredClone(SCRIPT));
    const scripted = scriptedConnection({
      script: () => steps,
      cancelledAnswer: () => {
        throw new Error("the transport failed");
      },
    });
    const runtime = createAcpRuntime(
      "lost-and-cancelled",
      {
        ...scriptedDriver(),
        modelFailure(err) {
          failures.push(err);
          return undefined;
        },
      },
      { open: async (run) => ({ ...(await scripted.open(run)), lost: () => true }) },
    );
    const router = new StaticToolRouter([LOOKUP], async () => {
      controller.abort(reason);
      await Bun.sleep(20);
      return { content: [{ type: "text", text: "late" }], isError: false };
    });
    const sink = collect();

    const caught = await runtime.execute(resolvedRun(controller.signal), io(router, sink)).then(
      () => undefined,
      (err: unknown) => err,
    );

    expect(caught).toBe(reason);
    // The driver reads the turn's own failure, not the lost-connection error.
    expect(failures).toHaveLength(1);
    expect(failures[0]).not.toBeInstanceOf(AgentConnectionLostError);
    expect(sink.of("run.done").map((e) => e.data.stopReason)).toEqual(["cancelled"]);
    expect(sink.of("run.error")).toEqual([]);
  });
});

describe("bound skill guidance", () => {
  const GUIDE = {
    name: "lookup-guide",
    body: "Always quote the answer.",
    scope: "connector",
    toolAffinity: ["lookup"],
  };
  // The first call is held for its guidance, the second runs, then the reply.
  const HELD_SCRIPT: EchoModelResponse[] = [
    { toolCalls: [{ toolCallId: "m1", toolName: "lookup", input: '{"q":"answer"}' }] },
    { toolCalls: [{ toolCallId: "m2", toolName: "lookup", input: '{"q":"answer"}' }] },
    { text: "The answer is 42." },
  ];

  function boundRun(): ResolvedRun {
    const run = resolvedRun();
    run.config = { ...run.config, connectorSkillCandidates: [GUIDE] };
    return run;
  }

  async function runOn(runtime: AgentRuntime, run = boundRun()) {
    const calls: ToolCall[] = [];
    const router = new StaticToolRouter([LOOKUP], (call) => {
      calls.push(call);
      return { content: [{ type: "text", text: "42" }], isError: false };
    });
    const sink = collect();
    const result = await runtime.execute(run, io(router, sink));
    return { calls, sink, result };
  }

  test("holds the first call on every runtime, and leaves the engine's record", async () => {
    const log = emptyLog();
    const native = await runOn(
      createNativeRuntime(() => createEchoModel({ responses: structuredClone(HELD_SCRIPT) })),
    );
    const acp = await runOn(scriptedRuntime(structuredClone(HELD_SCRIPT), { log }));

    for (const { calls, sink, result } of [native, acp]) {
      expect(result.output.trim()).toBe("The answer is 42.");
      // The tool ran once: the held call did not reach it.
      expect(calls).toHaveLength(1);
      expect(sink.of("tool.done").map((e) => [e.data.ok, e.data.held ?? false])).toEqual([
        [false, true],
        [true, false],
      ]);
      const [injected] = sink.of("connector.skill.injected");
      expect(injected?.data).toMatchObject({
        skillName: "lookup-guide",
        skillBody: "Always quote the answer.",
        toolName: "lookup",
      });
      expect(injected?.data.heldToolCallId).toBe(sink.of("tool.done")[0]?.data.id);
    }

    // The agent read the guidance in the held call's result.
    expect(log.toolResults[0]).toContain("<connector-skill>");
    expect(log.toolResults[0]).toContain("Always quote the answer.");

    // And a later turn replays the guidance where the native turn put it.
    expect(shape(await replayed(acp.sink.events))).toEqual(
      shape(await replayed(native.sink.events)),
    );
  });

  test("a skill the conversation already delivered holds nothing", async () => {
    const run = boundRun();
    run.config = { ...run.config, alreadyInjectedConnectorSkills: ["lookup-guide"] };
    const { calls, sink } = await runOn(scriptedRuntime(structuredClone(SCRIPT)), run);
    expect(calls).toHaveLength(1);
    expect(sink.of("connector.skill.injected")).toEqual([]);
  });
});

describe("how the agent reaches the projection", () => {
  const router = () =>
    new StaticToolRouter([LOOKUP], () => ({
      content: [{ type: "text", text: "42" }],
      isError: false,
    }));

  async function declared(mcp: ScriptedAgentOptions["mcp"]) {
    const log = emptyLog();
    await scriptedRuntime(structuredClone(SCRIPT), { mcp, log }).execute(
      resolvedRun(),
      io(router(), collect()),
    );
    return log;
  }

  test("an agent gets the projection on its own connection, and nothing listens", async () => {
    const log = await declared({ acp: true, http: true });
    const [server] = log.mcpServers[0] ?? [];
    expect(server).toMatchObject({ type: "acp", name: "nimblebrain" });
    expect(server && "url" in server).toBe(false);
    expect(log.toolResults).toEqual(["42"]);
  });

  test("a server id is random per run, never reused", async () => {
    const ids = await Promise.all(
      [0, 1].map(async () => {
        const [server] = (await declared({ acp: true })).mcpServers[0] ?? [];
        return server && "serverId" in server ? server.serverId : undefined;
      }),
    );
    expect(ids[0]).toMatch(/^nb_[0-9a-f]{32}$/);
    expect(ids[1]).not.toBe(ids[0]);
  });

  test.each([
    ["only HTTP", { http: true }],
    ["no MCP server", {}],
  ])(
    "an agent that takes %s is refused before its session: it runs behind the bridge",
    async (_what, mcp) => {
      const log = emptyLog();
      const sink = collect();
      expect(
        await rejectionOf(
          scriptedRuntime(structuredClone(SCRIPT), { mcp, log }).execute(
            resolvedRun(),
            io(router(), sink),
          ),
        ),
      ).toMatchObject({
        message: expect.stringMatching(/takes no acp MCP server: it runs behind the bridge/),
      });
      expect(log.mcpServers).toEqual([]);
      expect(sink.of("run.error")).toHaveLength(1);
    },
  );
});

// Through the door: each turn's user message leads with the `<runtime-context>`
// head it was sent with, and a later turn sends that message back with the same
// bytes. So turn 2's first request starts with turn 1's last request, up to the
// rolling cache breakpoint at the end of turn 1, and the provider's cache holds.

/** A message list as sent, without cache markers: those move every call by design. */
const wire = (messages: LanguageModelV4Message[]) =>
  JSON.stringify(messages, (key, value) => (key === "providerOptions" ? undefined : value));

/** The text of every leading `<runtime-context>` part, one per user message that has one. */
const headsOf = (messages: LanguageModelV4Message[]) =>
  messages.flatMap((m) =>
    m.role === "user" &&
    m.content[0]?.type === "text" &&
    m.content[0].text.startsWith("<runtime-context>")
      ? [m.content[0].text]
      : [],
  );

/** A runtime through the door, its work directory, and two turns on one conversation. */
async function twoTurnsThroughTheDoor(config: Partial<RuntimeConfig>) {
  const workDir = mkdtempSync(join(tmpdir(), "turn-head-"));
  const runtime = await Runtime.start({
    identityProvider: devProvider,
    logging: { disabled: true },
    workDir,
    telemetry: { enabled: false },
    ...config,
  });
  try {
    await provisionTestWorkspace(runtime);
    const first = await runtime.chat({
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      message: "What is the answer?",
    });
    await runtime.chat({
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      conversationId: first.conversationId,
      message: "And again?",
    });
  } finally {
    await runtime.shutdown();
    rmSync(workDir, { recursive: true, force: true });
  }
}

describe("a later turn sends each earlier head back unchanged", () => {
  test("native: turn 2's first model call starts with turn 1's last call, byte for byte", async () => {
    const recorder = recordingModel(
      createEchoModel({
        responses: [
          { toolCalls: [{ toolCallId: "c1", toolName: "nb__status", input: "{}" }] },
          { text: "All good." },
          { text: "Still good." },
        ],
      }),
    );
    await twoTurnsThroughTheDoor({ languageModel: recorder.model });

    // Turn 1 made two calls (the tool call, then the answer); turn 2 made one.
    expect(recorder.calls).toHaveLength(3);
    const turnOneLast = recorder.calls[1]?.prompt ?? [];
    const turnTwoFirst = recorder.calls[2]?.prompt ?? [];
    expect(wire(turnTwoFirst.slice(0, turnOneLast.length))).toBe(wire(turnOneLast));
    // Both user messages lead with a head; the fresh one is on the newest message.
    expect(headsOf(turnTwoFirst)).toHaveLength(2);
    expect(headsOf(turnTwoFirst)[0]).toBe(headsOf(turnOneLast)[0]);
  });

  test("acp: turn 2's run starts with turn 1's run, and the agent reads the old head", async () => {
    const log = emptyLog();
    const scripted = createAcpRuntime(
      "scripted-acp",
      scriptedDriver(),
      scriptedConnection({ script: () => [{ text: "ok" }], log }),
    );
    const runs: LanguageModelV4Message[][] = [];
    const recorded: AgentRuntime = {
      ...scripted,
      execute(run, runIo) {
        // The first turn's title runs beside it as an internal run: not a turn.
        if (!run.internal) runs.push(structuredClone(run.messages));
        return scripted.execute(run, runIo);
      },
    };
    await twoTurnsThroughTheDoor({
      languageModel: createEchoModel(),
      execution: { default: "scripted-acp" },
      agentRuntimes: [recorded],
    });

    expect(runs).toHaveLength(2);
    const [turnOne = [], turnTwo = []] = runs;
    expect(wire(turnTwo.slice(0, turnOne.length))).toBe(wire(turnOne));
    const [oldHead] = headsOf(turnOne);
    expect(oldHead).toBeDefined();
    expect(headsOf(turnTwo)[0]).toBe(oldHead);
    // Plain ACP carries history as text: the old head reaches the agent verbatim.
    expect(log.prompts[1]).toContain(`User: ${oldHead}`);
  });
});

// Reasoning an agent closes with its provider metadata is recorded where the
// native engine records it, so a later turn replays the signed block and the
// provider's cache holds past it.
describe("reasoning the agent closes with its metadata", () => {
  const SIGNATURE = { anthropic: { signature: "sig_1" } };
  const SIGNED: EchoModelResponse[] = [
    {
      reasoning: "Look it up.",
      reasoningProviderMetadata: SIGNATURE,
      text: "Let me check. ",
      toolCalls: [{ toolCallId: "m1", toolName: "lookup", input: '{"q":"answer"}' }],
    },
    { text: "The answer is 42." },
  ];
  const router = () =>
    new StaticToolRouter([LOOKUP], () => ({
      content: [{ type: "text", text: "42" }],
      isError: false,
    }));
  /** Each recorded model message's content, with tool call ids left out: each runtime mints its own. */
  const recordOf = (sink: Collected) =>
    sink
      .of("llm.done")
      .map((e) =>
        e.data.content.map((p) => (p.type === "tool-call" ? { ...p, toolCallId: "" } : p)),
      )
      .filter((content) => content.length > 0);

  test("the ACP record holds the reasoning as the native record does", async () => {
    const acpSink = collect();
    await scriptedRuntime(structuredClone(SIGNED)).execute(resolvedRun(), io(router(), acpSink));
    const nativeSink = collect();
    await createNativeRuntime(() =>
      createEchoModel({ responses: structuredClone(SIGNED) }),
    ).execute(resolvedRun(), io(router(), nativeSink));

    expect(recordOf(acpSink)[0]?.[0]).toEqual({
      type: "reasoning",
      text: "Look it up.",
      providerMetadata: SIGNATURE,
    });
    expect(recordOf(acpSink)).toEqual(recordOf(nativeSink));
    expect(shape(await replayed(acpSink.events))).toEqual(shape(await replayed(nativeSink.events)));
  });

  test("a later turn replays the reasoning with its provider options, as native does", async () => {
    const reply: EchoModelResponse = {
      reasoning: "Answer directly.",
      reasoningProviderMetadata: SIGNATURE,
      text: "All good.",
    };
    const recorder = recordingModel(
      createEchoModel({ responses: [structuredClone(reply), { text: "Still good." }] }),
    );
    await twoTurnsThroughTheDoor({ languageModel: recorder.model });

    const turns = [stepsFrom([structuredClone(reply)]), stepsFrom([{ text: "Still good." }])];
    const scripted = createAcpRuntime(
      "scripted-acp",
      scriptedDriver(),
      scriptedConnection({ script: () => turns.shift() ?? [] }),
    );
    const runs: LanguageModelV4Message[][] = [];
    await twoTurnsThroughTheDoor({
      languageModel: createEchoModel(),
      execution: { default: "scripted-acp" },
      agentRuntimes: [
        {
          ...scripted,
          execute(run, runIo) {
            // The first turn's title runs beside it as an internal run: not a turn.
            if (!run.internal) runs.push(structuredClone(run.messages));
            return scripted.execute(run, runIo);
          },
        },
      ],
    });

    const assistantOf = (messages: LanguageModelV4Message[]) =>
      messages.filter((m) => m.role === "assistant").map((m) => m.content);
    const native = assistantOf(recorder.calls.at(-1)?.prompt ?? []);
    const acp = assistantOf(runs[1] ?? []);
    // As replay sends it: the stored metadata, and the same bag as the provider's options.
    expect(JSON.parse(JSON.stringify(acp))).toEqual([
      [
        {
          type: "reasoning",
          text: "Answer directly.",
          providerMetadata: SIGNATURE,
          providerOptions: SIGNATURE,
        },
        { type: "text", text: "All good." },
      ],
    ]);
    expect(JSON.stringify(acp)).toBe(
      JSON.stringify(native, (key, value) => (key === "cacheControl" ? undefined : value)),
    );
  });
});

// Calls one model message made side by side are one assistant message on
// every runtime: an agent that names each call's model message has them
// recorded as that message, however their dispatch interleaves, so a later
// turn replays the message as the model wrote it.
describe("calls one model message made side by side", () => {
  const SIGNATURE = { anthropic: { signature: "sig_1" } };
  const lookup = { toolName: "lookup", input: '{"q":"answer"}' };
  const PARALLEL: EchoModelResponse[] = [
    {
      reasoning: "Look it up twice.",
      reasoningProviderMetadata: SIGNATURE,
      text: "Checking both. ",
      toolCalls: [
        { toolCallId: "m1", ...lookup },
        { toolCallId: "m2", ...lookup },
      ],
    },
    { text: "Both say 42." },
  ];
  const answer = { content: [{ type: "text" as const, text: "42" }], isError: false };
  /** Answers once both calls have started, so neither finishes before the other starts. */
  const together = () => {
    let started = 0;
    let release: () => void = () => {};
    const both = new Promise<void>((resolve) => {
      release = resolve;
    });
    return new StaticToolRouter([LOOKUP], async () => {
      if (++started === 2) release();
      await both;
      return answer;
    });
  };
  /** Each recorded model message's content, with tool call ids left out: each runtime mints its own. */
  const recordOf = (sink: Collected) =>
    sink
      .of("llm.done")
      .map((e) =>
        e.data.content.map((p) => (p.type === "tool-call" ? { ...p, toolCallId: "" } : p)),
      )
      .filter((content) => content.length > 0);

  test("the ACP record is one model message with both calls, as the native record is", async () => {
    const acpSink = collect();
    await createAcpRuntime(
      "scripted-acp",
      scriptedDriver(),
      scriptedConnection({
        script: () => stepsFrom(structuredClone(PARALLEL)),
        parallelCalls: true,
      }),
    ).execute(resolvedRun(), io(together(), acpSink));
    const nativeSink = collect();
    await createNativeRuntime(() =>
      createEchoModel({ responses: structuredClone(PARALLEL) }),
    ).execute(resolvedRun(), io(new StaticToolRouter([LOOKUP], () => answer), nativeSink));

    // Both calls started before either finished.
    const toolEvents = acpSink.events.filter(
      (e) => e.type === "tool.start" || e.type === "tool.done",
    );
    expect(toolEvents.map((e) => e.type)).toEqual([
      "tool.start",
      "tool.start",
      "tool.done",
      "tool.done",
    ]);
    expect(recordOf(acpSink)[0]?.map((p) => p.type)).toEqual([
      "reasoning",
      "text",
      "tool-call",
      "tool-call",
    ]);
    expect(recordOf(acpSink)).toEqual(recordOf(nativeSink));
    expect(shape(await replayed(acpSink.events))).toEqual(shape(await replayed(nativeSink.events)));
  });
});

// A conversation that holds an attachment keeps `files__read` within reach on
// every later turn: direct on the native runtime, named in the per-turn head on
// one that reaches its tools through the call tool, whose list does not change.
describe("an attachment keeps files__read within reach", () => {
  // An image travels as a link, with no text naming a file, so the files
  // skill's triggers do not fire and only the attachment keeps the tool.
  const ATTACHED = {
    contentParts: [
      {
        type: "resource_link" as const,
        uri: "files://fl_0123",
        mimeType: "image/png",
        name: "a.png",
      },
    ],
    fileRefs: [
      { id: "fl_0123", filename: "a.png", mimeType: "image/png", size: 9, extracted: false },
    ],
  };

  /** Two turns on one conversation, the first carrying an attachment. */
  async function attachedThenPlain(config: Partial<RuntimeConfig>) {
    const workDir = mkdtempSync(join(tmpdir(), "attach-carry-"));
    const runtime = await Runtime.start({
      identityProvider: devProvider,
      logging: { disabled: true },
      workDir,
      telemetry: { enabled: false },
      ...config,
    });
    try {
      await provisionTestWorkspace(runtime);
      const first = await runtime.chat({
        identity: DEV_IDENTITY,
        workspaceId: TEST_WORKSPACE_ID,
        message: "What is in this?",
        ...ATTACHED,
      });
      await runtime.chat({
        identity: DEV_IDENTITY,
        workspaceId: TEST_WORKSPACE_ID,
        conversationId: first.conversationId,
        message: "And the second part?",
      });
    } finally {
      await runtime.shutdown();
      rmSync(workDir, { recursive: true, force: true });
    }
  }

  test("native: files__read is direct on the attachment's turn and the next", async () => {
    const recorder = recordingModel(
      createEchoModel({ responses: [{ text: "A zip." }, { text: "Same zip." }] }),
    );
    await attachedThenPlain({ languageModel: recorder.model });

    expect(recorder.calls).toHaveLength(2);
    for (const call of recorder.calls) {
      const names = (call.tools ?? []).map((t) => t.name);
      expect(names).toContain("files__read");
      expect(names).not.toContain("files__create");
    }
  });

  test("acp: files__read is named in each turn's head, and the tool list is the same", async () => {
    const scripted = createAcpRuntime(
      "scripted-acp",
      scriptedDriver(),
      scriptedConnection({ script: () => [{ text: "ok" }] }),
    );
    const runs: { messages: LanguageModelV4Message[]; tools: string[] }[] = [];
    const recorded: AgentRuntime = {
      ...scripted,
      execute(run, runIo) {
        // The first turn's title runs beside it as an internal run: not a turn.
        if (!run.internal)
          runs.push({
            messages: structuredClone(run.messages),
            tools: run.tools.map((t) => t.name),
          });
        return scripted.execute(run, runIo);
      },
    };
    await attachedThenPlain({
      languageModel: createEchoModel(),
      execution: { default: "scripted-acp" },
      agentRuntimes: [recorded],
    });

    expect(runs).toHaveLength(2);
    const [one, two] = runs;
    expect(two?.tools).toEqual(one?.tools ?? []);
    expect(one?.tools).not.toContain("files__read");
    for (const run of runs) {
      const heads = headsOf(run.messages);
      expect(heads[heads.length - 1]).toContain("- files__read");
    }
  });
});

// A call that does not run still reaches the model with its result, and a later
// turn must send that exchange back as it was sent: the call, the result's text,
// and whether it was an error. Each script makes one call per model message,
// the shape whose live and replayed message lists line up one for one.

const CREATE_DIGEST = {
  manifest: { name: "Digest", allowedTools: ["files__*"] },
  body: "Sum up the files.",
};

const callTool = (toolCallId: string, input: Record<string, unknown>) => ({
  toolCalls: [{ toolCallId, toolName: "nb__call_tool", input: JSON.stringify(input) }],
});

interface UnrunCase {
  /** Turn 1's model messages; turn 2 answers in text. */
  script: EchoModelResponse[];
  /**
   * The calls an agent worker makes for it, when it can: its tools are the
   * call tool's, and a name it was not sent never leaves the agent.
   */
  acp?: EchoModelResponse[];
}

/** Read a tool through the call tool, call it with bad input, then call it right. */
const READ_THEN_CREATE: EchoModelResponse[] = [
  callTool("c1", { name: "tasks__create" }),
  callTool("c2", { name: "tasks__create", arguments: { manifest: { name: "Digest" } } }),
  callTool("c3", { name: "tasks__create", arguments: CREATE_DIGEST }),
  { text: "Saved." },
];

// The tasks plugin's app instructions are bound to its tools, so its first
// write is held until they are read.
const UNRUN_CALLS: Record<string, UnrunCase> = {
  "a call to a tool the run does not have": {
    script: [
      { toolCalls: [{ toolCallId: "c1", toolName: "crm__gone", input: "{}" }] },
      callTool("c2", { name: "crm__gone", arguments: {} }),
      { text: "That tool is gone." },
    ],
    acp: [callTool("c1", { name: "crm__gone", arguments: {} }), { text: "That tool is gone." }],
  },
  "a first call through the call tool, to an app with instructions": {
    script: READ_THEN_CREATE,
    acp: READ_THEN_CREATE,
  },
  "a call held for its tool's guidance": {
    script: [
      {
        toolCalls: [
          { toolCallId: "c1", toolName: "tasks__create", input: JSON.stringify(CREATE_DIGEST) },
        ],
      },
      { text: "I read the guidance first." },
    ],
    // An agent worker reaches a tool through the call tool, whose read brings the guidance.
  },
};

/** The tool results in a message list, in order. */
const toolResultsOf = (messages: LanguageModelV4Message[]) =>
  messages.flatMap((m) =>
    m.role === "tool" ? m.content.flatMap((p) => (p.type === "tool-result" ? [p.output] : [])) : [],
  );

describe.each(Object.entries(UNRUN_CALLS))(
  "a later turn replays %s as it was sent",
  (_case, { script, acp }) => {
    test("native: turn 2's first model call starts with turn 1's last call, byte for byte", async () => {
      const recorder = recordingModel(
        createEchoModel({ responses: [...structuredClone(script), { text: "Again." }] }),
      );
      await twoTurnsThroughTheDoor({ languageModel: recorder.model });

      const turnOneLast = recorder.calls.at(-2)?.prompt ?? [];
      const turnTwoFirst = recorder.calls.at(-1)?.prompt ?? [];
      const calls = script.flatMap((r) => r.toolCalls ?? []).length;
      expect(toolResultsOf(turnOneLast)).toHaveLength(calls);
      expect(toolResultsOf(turnOneLast).some((o) => o.type === "error-text")).toBe(true);
      expect(wire(turnTwoFirst.slice(0, turnOneLast.length))).toBe(wire(turnOneLast));
    });

    test.if(acp !== undefined)(
      "acp: turn 2 replays each result as the agent received it",
      async () => {
        const calls = acp ?? [];
        const log = emptyLog();
        const turns = [stepsFrom(structuredClone(calls)), stepsFrom([{ text: "Again." }])];
        const scripted = createAcpRuntime(
          "scripted-acp",
          scriptedDriver(),
          scriptedConnection({ script: () => turns.shift() ?? [], log }),
        );
        const runs: LanguageModelV4Message[][] = [];
        await twoTurnsThroughTheDoor({
          languageModel: createEchoModel(),
          execution: { default: "scripted-acp" },
          agentRuntimes: [
            {
              ...scripted,
              execute(run, runIo) {
                // The first turn's title runs beside it as an internal run: not a turn.
                if (!run.internal) runs.push(structuredClone(run.messages));
                return scripted.execute(run, runIo);
              },
            },
          ],
        });

        const replayed = toolResultsOf(runs[1] ?? []);
        expect(log.toolResults).toHaveLength(calls.flatMap((r) => r.toolCalls ?? []).length);
        expect(log.toolErrors).toContain(true);
        expect(replayed.map((o) => ("value" in o ? o.value : undefined))).toEqual(log.toolResults);
        expect(replayed.map((o) => o.type === "error-text")).toEqual(log.toolErrors);
      },
    );

    test.if(acp !== undefined)(
      "acp: turn 2 replays each call and its result under the id the agent sent",
      async () => {
        const log = emptyLog();
        const turns = [stepsFrom(structuredClone(acp ?? [])), stepsFrom([{ text: "Again." }])];
        const scripted = createAcpRuntime(
          "scripted-acp",
          scriptedDriver(),
          scriptedConnection({ script: () => turns.shift() ?? [], log, sendToolCallIds: true }),
        );
        const runs: LanguageModelV4Message[][] = [];
        await twoTurnsThroughTheDoor({
          languageModel: createEchoModel(),
          execution: { default: "scripted-acp" },
          agentRuntimes: [
            {
              ...scripted,
              execute(run, runIo) {
                // The first turn's title runs beside it as an internal run: not a turn.
                if (!run.internal) runs.push(structuredClone(run.messages));
                return scripted.execute(run, runIo);
              },
            },
          ],
        });

        const turnTwo = runs[1] ?? [];
        expect(log.toolCallIds).toHaveLength((acp ?? []).flatMap((r) => r.toolCalls ?? []).length);
        expect(log.toolErrors).toContain(true);
        expect(toolCallIdsOf(turnTwo, "tool-call")).toEqual(log.toolCallIds);
        expect(toolCallIdsOf(turnTwo, "tool-result")).toEqual(log.toolCallIds);
        expect(toolCallNamesOf(turnTwo)).toEqual(log.toolCallIds.map(() => "nb__call_tool"));
      },
    );
  },
);

/** The ids of a message list's tool calls or tool results, in order. */
const toolCallIdsOf = (messages: LanguageModelV4Message[], type: "tool-call" | "tool-result") =>
  messages.flatMap((m) =>
    m.role === "assistant" || m.role === "tool"
      ? m.content.flatMap((p) => (p.type === type ? [p.toolCallId] : []))
      : [],
  );

/** The tool names of a message list's tool calls, in order. */
const toolCallNamesOf = (messages: LanguageModelV4Message[]) =>
  messages.flatMap((m) =>
    m.role === "assistant"
      ? m.content.flatMap((p) => (p.type === "tool-call" ? [p.toolName] : []))
      : [],
  );
