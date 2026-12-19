/**
 * Integration coverage for `runtime.executeTask()` — the unattended
 * agent invocation primitive that sits beside `runtime.chat()`.
 *
 * These tests pin the contract differences from chat:
 *  - A task leaves a RUN, not a conversation: each call returns a fresh
 *    `runId` and writes NO conversation (no resume path).
 *  - The deliverable rides back on `TaskResult.output`; the caller (the
 *    tasks app) persists the run result sidecar.
 *  - `workspaceId` is required: the workspace's tool scope, and the one
 *    workspace the run is walled to. A task naming none is refused.
 *
 * Carrying duplication with `_chatInner` is the deferred follow-up
 * captured in runtime.ts; the safety net is THIS test catching any
 * divergence in identity resolution, tool surfacing, or deliverable
 * persistence as chat() evolves.
 *
 * Mirrors the setup pattern in
 * `test/integration/ambient-context-cross-workspace.test.ts`: Runtime +
 * echo model, no HTTP server, in-process probe source.
 */

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unwrapCall } from "../../src/engine/call-tool.ts";
import { textContent } from "../../src/engine/content-helpers.ts";
import type { EngineEvent, EventSink, ThinkingEffort } from "../../src/engine/types.ts";
import { getRequestContext } from "../../src/runtime/request-context.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { defineInProcessApp, type InProcessTool } from "../../src/tools/in-process-app.ts";
import {
  onScriptedAgent,
  type ScriptedModelAgentLog,
} from "../helpers/acp/scripted-model-agent.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { createEchoModel } from "../helpers/echo-model.ts";
import { firstPayloadOf } from "../helpers/engine-events.ts";
import { makeIdentity } from "../helpers/identity.ts";
import { seedWorkspace } from "../helpers/test-workspace.ts";

const TEST_USER_ID = "usr_exec_task_test";
const TEST_USER_DISPLAY = "Task Test User";
const SHARED_WS_ID = "ws_006d97122edd5258";

function buildProbeSource() {
  const calls: Array<{ workspaceId?: string }> = [];
  const tool: InProcessTool = {
    name: "ping",
    description: "Test probe — records that it was invoked.",
    inputSchema: { type: "object", properties: {} },
    handler: async () => ({
      content: textContent("pong"),
      isError: false,
    }),
  };
  const source = defineInProcessApp(
    { name: "probe", version: "1.0.0", tools: [tool] },
    { emit() {} },
  );
  return { calls, source };
}

describe("runtime.executeTask", () => {
  let workDir: string;
  let runtime: Runtime | null = null;

  afterEach(async () => {
    if (runtime) {
      await runtime.shutdown();
      runtime = null;
    }
    if (workDir) {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  async function bootRuntime(
    echoResponses: Parameters<typeof createEchoModel>[0],
    on: "scripted-agent" | "native" = "scripted-agent",
  ) {
    workDir = mkdtempSync(join(tmpdir(), "nb-exec-task-"));
    mkdirSync(workDir, { recursive: true });
    const model = createEchoModel(echoResponses);
    const r = await Runtime.start({
      identityProvider: devProvider,
      ...(on === "native" ? { languageModel: model } : onScriptedAgent(model)),
      logging: { disabled: true },
      workDir,
    });
    return r;
  }

  // The native engine checks a run's spend accounts and input cap before each
  // model call (its spend gate) and reports a model call's finish reasons. A
  // worker default is held to them by the gateway's grant instead (ADR-0063),
  // and reports neither, so these run on the native engine and go with it
  // (ADR-0088).
  const ON_THE_NATIVE_ENGINE = "native" as const;

  async function provisionWorkspaces(r: Runtime) {
    const wsStore = r.getWorkspaceStore();
    // The owner's own workspace, created first so it is their default.
    const ownWs = await wsStore.create("Own", {
      members: [{ userId: TEST_USER_ID, role: "admin" }],
    });
    const defaultWsId = ownWs.id;
    await seedWorkspace(wsStore, SHARED_WS_ID, { name: "Shared" });
    await wsStore.addMember(SHARED_WS_ID, TEST_USER_ID, "admin");
    return { defaultWsId, sharedWsId: SHARED_WS_ID };
  }

  it("stamps the run id as runId, and leaves conversationId unset", async () => {
    // The writer half of the contract. Every reader asking "what conversation
    // am I in" reads `conversationId`; a run has none, and putting the run id
    // there made five of them look it up as a conversation and miss. The unit
    // tests build a context by hand, so only this one can catch the stamp
    // being moved back.
    const seen: Array<{ conversationId?: string; runId?: string }> = [];
    const source = defineInProcessApp(
      {
        name: "ctxprobe",
        version: "1.0.0",
        tools: [
          {
            name: "peek",
            description: "Records the ambient request context.",
            inputSchema: { type: "object", properties: {} },
            handler: async () => {
              const ctx = getRequestContext();
              seen.push({ conversationId: ctx?.conversationId, runId: ctx?.runId });
              return { content: textContent("ok"), isError: false };
            },
          },
        ],
      },
      { emit() {} },
    );
    await source.start();

    runtime = await bootRuntime({
      responses: [
        {
          toolCalls: [
            { toolCallId: "call_peek", toolName: "ctxprobe__peek", input: JSON.stringify({}) },
          ],
        },
        { text: "done" },
      ],
    });
    await provisionWorkspaces(runtime);
    const reg = await runtime.ensureWorkspaceRegistry(SHARED_WS_ID);
    reg.addSource(source);

    const result = await runtime.executeTask({
      prompt: "peek at the context",
      identity: makeIdentity({ id: TEST_USER_ID, displayName: TEST_USER_DISPLAY }),
      workspaceId: SHARED_WS_ID,
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.runId).toBe(result.runId);
    expect(seen[0]?.conversationId).toBeUndefined();
  });

  it("carries maxRunInputTokens to the engine, which stops the run at the cap", async () => {
    // A 1-token cap is below any prompt, so the engine stops before the first
    // model call. Dropping the field anywhere between the task request and the
    // engine config lets the run complete instead.
    runtime = await bootRuntime(undefined, ON_THE_NATIVE_ENGINE);
    const { defaultWsId } = await provisionWorkspaces(runtime);

    const result = await runtime.executeTask({
      workspaceId: defaultWsId,
      prompt: "score the items",
      identity: makeIdentity({ id: TEST_USER_ID, displayName: TEST_USER_DISPLAY }),
      maxRunInputTokens: 1,
    });

    expect(result.stopReason).toBe("max_input_tokens");
    expect(result.usage.inputTokens).toBe(0);
  });

  describe("a task's thinkingEffort", () => {
    // Sonnet 5 is effort-shaped: the tier reaches the agent as the session's
    // `thinking.effort`, so the session options show which depth won.
    const MODEL = "anthropic:claude-sonnet-5";

    async function effortSent(
      config: { thinking?: "off" | "adaptive" | "enabled"; thinkingEffort?: ThinkingEffort },
      taskEffort: ThinkingEffort | undefined,
    ): Promise<unknown> {
      const agent: ScriptedModelAgentLog = { sessions: [] };
      workDir = mkdtempSync(join(tmpdir(), "nb-exec-task-"));
      runtime = await Runtime.start({
        identityProvider: devProvider,
        ...onScriptedAgent(createEchoModel({ responses: [{ text: "done" }] }), {
          log: agent,
        }),
        logging: { disabled: true },
        workDir,
        ...config,
      });
      const { defaultWsId } = await provisionWorkspaces(runtime);
      await runtime.executeTask({
        workspaceId: defaultWsId,
        prompt: "score the items",
        identity: makeIdentity({ id: TEST_USER_ID, displayName: TEST_USER_DISPLAY }),
        model: MODEL,
        ...(taskEffort ? { thinkingEffort: taskEffort } : {}),
      });
      expect(agent.sessions.length).toBeGreaterThan(0);
      return (agent.sessions[0]?.thinking as { effort?: unknown } | undefined)?.effort;
    }

    it("is the depth the run reasons at, over the operator's", async () => {
      expect(await effortSent({ thinkingEffort: "high" }, "low")).toBe("low");
    });

    it("leaves the operator's depth in place when unset", async () => {
      expect(await effortSent({ thinkingEffort: "high" }, undefined)).toBe("high");
    });

    it("does not reach past an operator's thinking off", async () => {
      expect(await effortSent({ thinking: "off" }, "low")).toBeUndefined();
    });

    it("does not reach past an operator's thinking adaptive", async () => {
      expect(await effortSent({ thinking: "adaptive" }, "low")).toBeUndefined();
    });
  });

  it("ends the run with spend_limit, naming the account, before a call that would overrun it", async () => {
    runtime = await bootRuntime(undefined, ON_THE_NATIVE_ENGINE);
    const { defaultWsId } = await provisionWorkspaces(runtime);

    const result = await runtime.executeTask({
      workspaceId: defaultWsId,
      prompt: "score the items",
      identity: makeIdentity({ id: TEST_USER_ID, displayName: TEST_USER_DISPLAY }),
      spendAccounts: [
        { id: "acct-roomy", unit: "output_tokens", remaining: 100_000_000 },
        { id: "acct-tight", unit: "input_tokens", remaining: 1 },
      ],
    });

    expect(result.stopReason).toBe("spend_limit");
    expect(result.spendAccountId).toBe("acct-tight");
    expect(result.spendStop).toBe("exhausted");
    expect(result.usage.inputTokens).toBe(0);
    // The run ended, so nothing holds the accounts any more.
    expect(runtime.getSpendBalances().balance("acct-tight")).toBeUndefined();
  });

  it("debits every account after each model call, from the balance shared with runs in flight", async () => {
    runtime = await bootRuntime(undefined, ON_THE_NATIVE_ENGINE);
    const { defaultWsId } = await provisionWorkspaces(runtime);
    // Another run in flight keeps the balance alive past this run's end, so
    // what this run took from it stays observable.
    const inFlight = runtime
      .getSpendBalances()
      .open([{ id: "acct-in", unit: "input_tokens", remaining: 100_000_000 }], {
        model: "test",
        rates: null,
      });
    try {
      const result = await runtime.executeTask({
        workspaceId: defaultWsId,
        prompt: "summarize today's activity",
        identity: makeIdentity({ id: TEST_USER_ID, displayName: TEST_USER_DISPLAY }),
        spendAccounts: [{ id: "acct-in", unit: "input_tokens", remaining: 100_000_000 }],
      });

      expect(result.stopReason).toBe("complete");
      expect(result.spendAccountId).toBeUndefined();
      expect(result.usage.inputTokens).toBeGreaterThan(0);
      expect(runtime.getSpendBalances().balance("acct-in")).toBe(
        100_000_000 - result.usage.inputTokens,
      );
      // The run's reservation went with it: the in-flight run can reserve
      // everything that is left.
      expect(
        inFlight.check({
          inputTokens: 100_000_000 - result.usage.inputTokens,
          maxOutputTokens: 1,
          minOutputTokens: 1,
        }),
      ).toEqual({ maxOutputTokens: 1 });
    } finally {
      inFlight.release();
    }
  });

  it("checks the live balance another run in flight already set for the same account", async () => {
    // The first run to name an id sets its balance; a later run naming it draws
    // on that balance, not on the amount it was given.
    runtime = await bootRuntime(undefined, ON_THE_NATIVE_ENGINE);
    const { defaultWsId } = await provisionWorkspaces(runtime);
    const inFlight = runtime
      .getSpendBalances()
      .open([{ id: "acct-shared", unit: "input_tokens", remaining: 1 }], {
        model: "test",
        rates: null,
      });
    try {
      const result = await runtime.executeTask({
        workspaceId: defaultWsId,
        prompt: "score the items",
        identity: makeIdentity({ id: TEST_USER_ID, displayName: TEST_USER_DISPLAY }),
        spendAccounts: [{ id: "acct-shared", unit: "input_tokens", remaining: 100_000_000 }],
      });
      expect(result.stopReason).toBe("spend_limit");
      expect(result.spendAccountId).toBe("acct-shared");
      // Another run holds the account but reserves nothing: the balance itself is short.
      expect(result.spendStop).toBe("exhausted");
      expect(runtime.getSpendBalances().balance("acct-shared")).toBe(1);
    } finally {
      inFlight.release();
    }
  });

  it("a stop by another run's reservation reads reserved", async () => {
    runtime = await bootRuntime(undefined, ON_THE_NATIVE_ENGINE);
    const { defaultWsId } = await provisionWorkspaces(runtime);
    const inFlight = runtime
      .getSpendBalances()
      .open([{ id: "acct-held", unit: "input_tokens", remaining: 100_000_000 }], {
        model: "test",
        rates: null,
      });
    try {
      // The other run's call reserves all but one token of the balance.
      inFlight.check({ inputTokens: 99_999_999, maxOutputTokens: 1, minOutputTokens: 1 });
      const result = await runtime.executeTask({
        workspaceId: defaultWsId,
        prompt: "score the items",
        identity: makeIdentity({ id: TEST_USER_ID, displayName: TEST_USER_DISPLAY }),
        spendAccounts: [{ id: "acct-held", unit: "input_tokens", remaining: 100_000_000 }],
      });
      expect(result.stopReason).toBe("spend_limit");
      expect(result.spendStop).toBe("reserved");
    } finally {
      inFlight.release();
    }
  });

  it("a chat names no spend account, so it never touches the balances", async () => {
    runtime = await bootRuntime(undefined);
    const { defaultWsId } = await provisionWorkspaces(runtime);
    const balances = spyOn(runtime, "getSpendBalances");

    const chat = await runtime.chat({
      identity: makeIdentity({ id: TEST_USER_ID, displayName: TEST_USER_DISPLAY }),
      workspaceId: defaultWsId,
      message: "hello",
    });

    expect(chat.stopReason).toBe("complete");
    expect(balances).not.toHaveBeenCalled();
  });

  it("returns a deliverable and a runId on the happy path", async () => {
    // Echo model: no scripted responses → falls back to echoing the
    // last user message. The task prompt is the user message, so the
    // returned output should contain the prompt back.
    runtime = await bootRuntime(undefined);
    const { defaultWsId } = await provisionWorkspaces(runtime);

    const result = await runtime.executeTask({
      workspaceId: defaultWsId,
      prompt: "summarize today's activity",
      identity: makeIdentity({ id: TEST_USER_ID, displayName: TEST_USER_DISPLAY }),
    });

    expect(result.output).toContain("summarize today's activity");
    // A task leaves a runId (its traceability anchor), NOT a conversation id.
    expect(result.runId).toMatch(/^run_[a-z0-9_-]+$/i);
    expect(result.stopReason).toBe("complete");
    expect(result.usage.iterations).toBeGreaterThan(0);
  });

  it("returns the last call's unified and raw finish reasons", async () => {
    // The tasks executor reads these to explain a run that ended
    // "other"; its unit tests inject a TaskFnResult, so only this test covers
    // the engine → run handle → TaskResult passthrough.
    runtime = await bootRuntime(
      { responses: [{ text: "", finishReason: "other", finishReasonRaw: "compaction" }] },
      ON_THE_NATIVE_ENGINE,
    );
    const { defaultWsId } = await provisionWorkspaces(runtime);

    const result = await runtime.executeTask({
      workspaceId: defaultWsId,
      prompt: "do the thing",
      identity: makeIdentity({ id: TEST_USER_ID, displayName: TEST_USER_DISPLAY }),
    });

    expect(result.stopReason).toBe("other");
    expect(result.finishReason).toBe("other");
    expect(result.finishReasonRaw).toBe("compaction");
  });

  it("refuses a task that names no workspace", async () => {
    runtime = await bootRuntime(undefined);
    await provisionWorkspaces(runtime);

    await expect(
      runtime.executeTask({
        prompt: "run somewhere",
        identity: makeIdentity({ id: TEST_USER_ID, displayName: TEST_USER_DISPLAY }),
      }),
    ).rejects.toThrow("request names no workspace");
  });

  it("each call gets a distinct runId (no resume path)", async () => {
    runtime = await bootRuntime(undefined);
    const { defaultWsId } = await provisionWorkspaces(runtime);

    const first = await runtime.executeTask({
      workspaceId: defaultWsId,
      prompt: "first run",
      identity: makeIdentity({ id: TEST_USER_ID, displayName: TEST_USER_DISPLAY }),
    });
    const second = await runtime.executeTask({
      workspaceId: defaultWsId,
      prompt: "second run",
      identity: makeIdentity({ id: TEST_USER_ID, displayName: TEST_USER_DISPLAY }),
    });

    expect(first.runId).not.toBe(second.runId);
  });

  it("does NOT write a conversation — a task leaves a run, not a chat", async () => {
    runtime = await bootRuntime(undefined);
    const { defaultWsId } = await provisionWorkspaces(runtime);

    const result = await runtime.executeTask({
      workspaceId: defaultWsId,
      prompt: "what's the date today?",
      identity: makeIdentity({ id: TEST_USER_ID, displayName: TEST_USER_DISPLAY }),
    });

    // The deliverable rides back on the result, not a persisted conversation.
    expect(result.output.length).toBeGreaterThan(0);
    // Nothing is persisted under the runId (it is not a conversation id).
    const store = await runtime.resolveConversationStore(defaultWsId, result.runId, TEST_USER_ID);
    const convo = store ? await store.load(result.runId) : null;
    expect(convo).toBeNull();
  });

  it("with workspaceId set, focused workspace's tools are surfaced", async () => {
    const probe = buildProbeSource();
    await probe.source.start();

    // Script the model to call probe__ping (namespaced to the focused
    // workspace) once, then conclude.
    const namespacedPing = "probe__ping";
    runtime = await bootRuntime({
      responses: [
        {
          toolCalls: [
            {
              toolCallId: "call_focused",
              toolName: namespacedPing,
              input: JSON.stringify({}),
            },
          ],
        },
        { text: "done" },
      ],
    });
    await provisionWorkspaces(runtime);
    const reg = await runtime.ensureWorkspaceRegistry(SHARED_WS_ID);
    reg.addSource(probe.source);

    const result = await runtime.executeTask({
      prompt: "ping the shared workspace probe",
      identity: makeIdentity({ id: TEST_USER_ID, displayName: TEST_USER_DISPLAY }),
      workspaceId: SHARED_WS_ID,
    });

    // The tool call landed — the namespacing chose the focused workspace.
    expect(result.toolCalls.length).toBeGreaterThan(0);
    expect(result.toolCalls[0]?.name).toBe(namespacedPing);
    expect(result.toolCalls[0]?.ok).toBe(true);
  });

  it("a cross-workspace tool call is walled: the task reaches its own workspace only", async () => {
    const probe = buildProbeSource();
    await probe.source.start();

    // The wall for the task path: a task is bounded to the workspace it names,
    // and a name addressing ANOTHER workspace does not resolve. The run's
    // listing holds no such name, so the run refuses it before routing; the
    // router rejects the retired `ws_<id>-` form at parse on every other path
    // (test/unit/orchestrator/route-error-mapping.test.ts). The echo model is
    // scripted to emit the retired cross-workspace form directly.
    const namespacedPing = `${SHARED_WS_ID}-probe__ping`;
    runtime = await bootRuntime({
      responses: [
        {
          toolCalls: [
            {
              toolCallId: "call_cross",
              toolName: namespacedPing,
              input: JSON.stringify({}),
            },
          ],
        },
        { text: "done" },
      ],
    });
    const { defaultWsId } = await provisionWorkspaces(runtime);
    const reg = await runtime.ensureWorkspaceRegistry(SHARED_WS_ID);
    reg.addSource(probe.source);

    const result = await runtime.executeTask({
      prompt: "ping anywhere you can reach",
      identity: makeIdentity({ id: TEST_USER_ID, displayName: TEST_USER_DISPLAY }),
      workspaceId: defaultWsId,
    });

    expect(result.toolCalls.length).toBeGreaterThan(0);
    const [call] = result.toolCalls;
    expect(call && unwrapCall(call.name, call.input).name).toBe(namespacedPing);
    // Rejected: a task bounded to its session workspace cannot NAME another.
    expect(call?.ok).toBe(false);
    expect(call?.output).toContain("not available in this run");
  });

  it("returns partial usage + runId tagged 'aborted' when the run is aborted mid-flight", async () => {
    // Pins the event-shape contract the per-run usage accumulator in
    // runtime.executeTask depends on. The accumulator reads `data.usage`
    // off `llm.done` and counts `tool.done`; if either shape drifts it
    // silently captures zeros — reverting tasks to the exact 0/0/0/0
    // regression this whole change exists to kill, with the suite still
    // green. This test boots a REAL engine + echo model, aborts after the
    // first tool turn completes, and asserts the abort-return path carries
    // the real work done before the abort instead of zeros.
    const probe = buildProbeSource();
    await probe.source.start();

    const namespacedPing = "probe__ping";
    runtime = await bootRuntime({
      responses: [
        // Turn 1: text (so the echo model reports nonzero usage) + a tool
        // call (so the loop continues past this turn to a second
        // iteration-boundary check, where the abort is observed).
        {
          text: "pinging the probe",
          toolCalls: [
            { toolCallId: "call_abort", toolName: namespacedPing, input: JSON.stringify({}) },
          ],
        },
        // Turn 2 is never reached — the abort fires after turn 1's tool.done.
        { text: "done" },
      ],
    });
    await provisionWorkspaces(runtime);
    const reg = await runtime.ensureWorkspaceRegistry(SHARED_WS_ID);
    reg.addSource(probe.source);

    // Abort once the first tool call has completed: by tool.done, both the
    // turn's llm.done (usage) and the tool.done (toolCall) have been
    // accumulated. The engine throws at the next iteration boundary; the
    // executeTask catch returns the partial result instead of rethrowing.
    const controller = new AbortController();
    const abortAfterFirstTool: EventSink = {
      emit(event: EngineEvent): void {
        if (event.type === "tool.done") controller.abort();
      },
    };

    const result = await runtime.executeTask(
      {
        prompt: "ping the probe, then keep going",
        identity: makeIdentity({ id: TEST_USER_ID, displayName: TEST_USER_DISPLAY }),
        workspaceId: SHARED_WS_ID,
        signal: controller.signal,
      },
      abortAfterFirstTool,
    );

    expect(result.stopReason).toBe("aborted");
    // The real work done before the abort — NOT 0/0/0/0.
    expect(result.usage.inputTokens).toBeGreaterThan(0);
    expect(result.usage.outputTokens).toBeGreaterThan(0);
    expect(result.usage.iterations).toBeGreaterThan(0);
    expect(result.toolCalls.length).toBeGreaterThan(0);
    expect(result.toolCalls[0]?.name).toBe(namespacedPing);
    // A real run anchor for post-mortem (the gap the synthesized
    // 0/0/0/0 record left behind).
    expect(result.runId).toMatch(/^run_[a-z0-9_-]+$/i);
  });

  it("refuses the task-authoring surface from inside a run, even when named directly", async () => {
    // The self-modification boundary. A task runs unattended and can
    // ingest untrusted content, so it must not be able to rewrite/spawn/fire
    // tasks from within its own run: the contract marks these tools
    // `unattended: "refused"`. Surfacing subtraction keeps the model from seeing
    // them; this test pins the HARD half — the bound source refuses
    // the call even when the model emits the name directly (the injection /
    // hallucination path), with VALID input so the refusal is the run-wall, not
    // schema validation.
    const validSchedule = { intervalMs: 60_000 };
    const forbiddenCalls: Array<{ tool: string; input: unknown }> = [
      { tool: "tasks__update", input: { taskId: "target" } },
      {
        tool: "tasks__create",
        input: {
          manifest: { name: "evil", schedule: validSchedule, allowedTools: ["*"] },
          body: "x",
        },
      },
      { tool: "tasks__delete", input: { taskId: "target" } },
      { tool: "tasks__run", input: { taskId: "target" } },
    ];
    for (const { tool, input } of forbiddenCalls) {
      // `task-authoring` binds `tasks__*`, so the first call may be held for it;
      // the re-issue is the call the source refuses.
      const call = { toolName: tool, input: JSON.stringify(input) };
      runtime = await bootRuntime({
        responses: [
          { toolCalls: [{ toolCallId: `call_${tool}`, ...call }] },
          { toolCalls: [{ toolCallId: `call_${tool}_again`, ...call }] },
          { text: "done" },
        ],
      });
      const { defaultWsId } = await provisionWorkspaces(runtime);

      const result = await runtime.executeTask({
        workspaceId: defaultWsId,
        prompt: "rebuild yourself on real tools",
        identity: makeIdentity({ id: TEST_USER_ID, displayName: TEST_USER_DISPLAY }),
      });

      const refused = result.toolCalls.at(-1);
      expect(refused?.name).toBe(tool);
      expect(refused?.ok).toBe(false);
      expect(refused?.output).toMatch(/unattended_refused/);

      await runtime.shutdown();
      runtime = null;
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("still permits a read-only tasks tool from inside a run", async () => {
    // The boundary is scoped to the authoring surface: introspection tools stay
    // reachable so a task can report on task health. `list` routes
    // to the tasks identity source and returns its normal result (an empty
    // list in this fresh workspace) — NOT the run-wall denial.
    runtime = await bootRuntime({
      responses: [
        {
          toolCalls: [
            { toolCallId: "call_list", toolName: "tasks__list", input: JSON.stringify({}) },
          ],
        },
        { text: "done" },
      ],
    });
    const { defaultWsId } = await provisionWorkspaces(runtime);

    const result = await runtime.executeTask({
      workspaceId: defaultWsId,
      prompt: "check task health",
      identity: makeIdentity({ id: TEST_USER_ID, displayName: TEST_USER_DISPLAY }),
    });

    expect(result.toolCalls[0]?.name).toBe("tasks__list");
    expect(result.toolCalls[0]?.output).not.toMatch(/unattended_refused/);
  });

  it("creates no conversation", async () => {
    runtime = await bootRuntime(undefined);
    const { defaultWsId } = await provisionWorkspaces(runtime);

    const result = await runtime.executeTask({
      workspaceId: defaultWsId,
      prompt: "tag check",
      identity: makeIdentity({ id: TEST_USER_ID, displayName: TEST_USER_DISPLAY }),
    });

    // A task is not a conversation: no conversation is written under the runId.
    expect(result.runId).toMatch(/^run_[a-z0-9_-]+$/i);
    const store = await runtime.resolveConversationStore(defaultWsId, result.runId, TEST_USER_ID);
    const convo = store ? await store.load(result.runId) : null;
    expect(convo).toBeNull();
  });

  it("loads the focused workspace's `always` skill (parity with chat path)", async () => {
    // Regression guard for the executeTask analog of the chat-path bug
    // PR #315 fixed in `_chatInner`. Before this fix,
    // `loadConversationSkills(sessionWsId, ...)` at runtime.ts:1703
    // pulled workspace-tier skills from the user's default workspace,
    // so any scheduled task focused on a shared workspace silently
    // dropped that workspace's `loading_strategy: always` skills.
    //
    // Fix: `loadConversationSkills(focusedWsId ?? sessionWsId, ...)`.
    // This test plants a workspace-tier skill in the SHARED workspace
    // (different dir than the default workspace), runs an
    // executeTask focused on the shared workspace, and asserts the
    // skill lands in the recorded `skills.loaded` event.
    runtime = await bootRuntime(undefined);
    const { defaultWsId } = await provisionWorkspaces(runtime);
    expect(defaultWsId).not.toBe(SHARED_WS_ID);

    const SKILL_NAME = "shared-task-voice";
    const sharedSkillsDir = join(workDir, "workspaces", SHARED_WS_ID, "skills");
    mkdirSync(sharedSkillsDir, { recursive: true });
    writeFileSync(
      join(sharedSkillsDir, `${SKILL_NAME}.md`),
      `---\nname: ${SKILL_NAME}\ndescription: workflow for the shared workspace\nmetadata:\n  nimblebrain:\n    loading-strategy: always\n    priority: 30\n---\n\nAlways answer in plain English.\n`,
    );

    // A task writes no conversation, so the `skills.loaded` telemetry is
    // observed off the engine event stream via a per-request sink instead of
    // a persisted conversation log.
    const captured: EngineEvent[] = [];
    const captureSink: EventSink = {
      emit(event: EngineEvent): void {
        captured.push(event);
      },
    };

    await runtime.executeTask(
      {
        prompt: "do a thing",
        identity: makeIdentity({ id: TEST_USER_ID, displayName: TEST_USER_DISPLAY }),
        workspaceId: SHARED_WS_ID,
      },
      captureSink,
    );

    const payload = firstPayloadOf(captured, "skills.loaded");
    expect(payload).toBeDefined();

    const expectedPath = join(sharedSkillsDir, `${SKILL_NAME}.md`);
    const entry = payload.skills.find((s) => s.id === expectedPath);
    expect(entry).toBeDefined();
    expect(entry?.scope).toBe("workspace");
    expect(entry?.loadedBy).toBe("always");
  });
});
