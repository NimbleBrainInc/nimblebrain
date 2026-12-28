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
import { unwrapCall } from "../../src/execution/call-tool.ts";
import { textContent } from "../../src/run/content-helpers.ts";
import type { EventSink, RunEvent, ThinkingEffort } from "../../src/run/types.ts";
import { getRequestContext } from "../../src/runtime/request-context.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { defineInProcessApp, type InProcessTool } from "../../src/tools/in-process-app.ts";
import {
  onScriptedAgent,
  type ScriptedModelAgentLog,
} from "../helpers/acp/scripted-model-agent.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { createEchoModel } from "../helpers/echo-model.ts";
import { makeIdentity } from "../helpers/identity.ts";
import { firstPayloadOf } from "../helpers/run-events.ts";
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

  async function bootRuntime(echoResponses: Parameters<typeof createEchoModel>[0]) {
    workDir = mkdtempSync(join(tmpdir(), "nb-exec-task-"));
    mkdirSync(workDir, { recursive: true });
    const model = createEchoModel(echoResponses);
    const r = await Runtime.start({
      identityProvider: devProvider,
      ...onScriptedAgent(model),
      logging: { disabled: true },
      workDir,
    });
    return r;
  }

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

  it("a task's output is its final message; the same turn in chat replies with every message", async () => {
    const probe = buildProbeSource();
    await probe.source.start();
    const turn = [
      {
        text: "Let me check.",
        toolCalls: [{ toolCallId: "call_1", toolName: "probe__ping", input: "{}" }],
      },
      { text: '{"n":3}' },
    ];
    runtime = await bootRuntime({ responses: [...turn, ...turn] });
    await provisionWorkspaces(runtime);
    (await runtime.ensureWorkspaceRegistry(SHARED_WS_ID)).addSource(probe.source);
    const identity = makeIdentity({ id: TEST_USER_ID, displayName: TEST_USER_DISPLAY });

    const task = await runtime.executeTask({
      prompt: "count them",
      identity,
      workspaceId: SHARED_WS_ID,
    });
    expect(task.output).toBe('{"n":3}');

    const chat = await runtime.chat({
      message: "count them",
      identity,
      workspaceId: SHARED_WS_ID,
    });
    expect(chat.response).toBe('Let me check.\n\n{"n":3}');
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
      emit(event: RunEvent): void {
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
    // What the run had written when it was stopped.
    expect(result.output).toBe("pinging the probe");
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

  describe("refuses the task-authoring surface from inside a run, even when named directly", () => {
    // The self-modification boundary. A task runs unattended and can
    // ingest untrusted content, so it must not be able to rewrite/spawn/fire
    // tasks from within its own run: the contract marks these tools
    // `unattended: "refused"`. Surfacing subtraction keeps the model from seeing
    // them; these tests pin the HARD half — the bound source refuses
    // the call even when the model emits the name directly (the injection /
    // hallucination path), with VALID input so the refusal is the run-wall, not
    // schema validation.
    //
    // One test per tool, each on its own runtime. A boot spawns the system
    // plugins' servers and is most of a test's time, so one boot per test keeps
    // each case inside bun's default per-test timeout under CI load, and keeps
    // the tools from seeing each other's state.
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
      it(tool, async () => {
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
      });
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
    // observed off the run event stream via a per-request sink instead of
    // a persisted conversation log.
    const captured: RunEvent[] = [];
    const captureSink: EventSink = {
      emit(event: RunEvent): void {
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
