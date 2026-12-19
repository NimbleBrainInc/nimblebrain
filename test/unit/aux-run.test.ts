import { describe, expect, test } from "bun:test";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { agentRuntimeFailuresTotal } from "../../src/api/metrics.ts";
import type { EngineEvent } from "../../src/engine/types.ts";
import { createNativeRuntime } from "../../src/execution/native-runtime.ts";
import type { AgentRuntime, ResolvedRun, RunIO } from "../../src/execution/types.ts";
import type { CompletionRequest } from "../../src/history/completion.ts";
import {
  completeOnRuntime,
  type InternalRunCredential,
  internalRunId,
} from "../../src/runtime/aux-run.ts";
import { getRequestContext, runWithRequestContext } from "../../src/runtime/request-context.ts";
import { createMockModel } from "../helpers/mock-model.ts";

/** A runtime that answers every run with `answer`, reporting one model call as `reported`. */
function answering(
  answer: string,
  opts: { reported?: string; usage?: "reported" | "measured"; ownModel?: string } = {},
) {
  const seen: { run?: ResolvedRun; tools?: number; agentRuntime?: string } = {};
  const runtime: AgentRuntime = {
    id: "worker",
    capabilities: {
      spendGate: false,
      usage: opts.usage ?? "reported",
      promotesTools: false,
      ...(opts.ownModel ? { ownModel: opts.ownModel } : {}),
    },
    async execute(run: ResolvedRun, io: RunIO) {
      seen.run = run;
      seen.tools = (await io.tools.availableTools()).length;
      seen.agentRuntime = getRequestContext()?.agentRuntime;
      const usage = { inputTokens: 12, outputTokens: 3 };
      if (opts.reported) {
        const done: EngineEvent = {
          type: "llm.done",
          data: {
            runId: run.runId,
            model: opts.reported,
            content: [],
            usage,
            llmMs: 0,
            ttftMs: null,
            estimatedInputTokens: 0,
            finishReason: "stop",
          },
        };
        io.events.emit(done);
      }
      return {
        output: answer,
        toolCalls: [],
        iterations: 1,
        usage,
        llmMs: 0,
        stopReason: "complete",
      };
    },
  };
  return { runtime, seen };
}

function request(over: Partial<CompletionRequest> = {}): CompletionRequest {
  return {
    system: "Title it.",
    text: "transcript",
    maxOutputTokens: 30,
    boundMs: 45_000,
    signal: new AbortController().signal,
    ...over,
  };
}

/** Run `fn` inside a turn's context: its run id and workspace. */
function inTurn<T>(fn: () => T): T {
  return runWithRequestContext(
    {
      identity: {
        id: "usr_1",
        email: "a@example.com",
        displayName: "A",
        orgRole: "member",
        preferences: {},
      },
      workspaceId: "ws_acme",
      credentialSubject: "run_turn42",
    },
    fn,
  );
}

describe("completeOnRuntime", () => {
  test("runs the door's work as a one-iteration run with no tools, no conversation and thinking off", async () => {
    const { runtime, seen } = answering("Quarterly Plan Review", { reported: "anthropic:haiku" });
    const out = await completeOnRuntime({
      runtime,
      model: "anthropic:claude-haiku-4-5",
      source: "title",
    })(request());
    expect(out).toEqual({
      text: "Quarterly Plan Review",
      usage: { inputTokens: 12, outputTokens: 3 },
      model: "anthropic:haiku",
      runtime: "worker",
    });
    expect(seen.run).toMatchObject({
      conversationId: null,
      internal: true,
      system: "Title it.",
      tools: [],
      config: {
        model: "anthropic:claude-haiku-4-5",
        maxIterations: 1,
        maxOutputTokens: 30,
        thinking: { mode: "off" },
      },
    });
    expect(seen.tools).toBe(0);
  });

  test("names the model it asked for when the agent reported none", async () => {
    const { runtime } = answering("ok", { ownModel: "own-sub" });
    const out = await completeOnRuntime({ runtime, model: "own-sub", source: "title" })(request());
    expect(out.model).toBe("own-sub");
  });

  test("a runtime NimbleBrain measures names no runtime on the usage", async () => {
    const { runtime, seen } = answering("ok", { usage: "measured" });
    const out = await inTurn(() =>
      completeOnRuntime({ runtime, model: "m:x", source: "compaction" })(request()),
    );
    expect(out.runtime).toBeUndefined();
    expect(seen.agentRuntime).toBeUndefined();
  });

  test("a reporting runtime executes in the cause's context stamped with its id", async () => {
    const { runtime, seen } = answering("ok");
    await inTurn(() => completeOnRuntime({ runtime, model: "m:x", source: "title" })(request()));
    expect(seen.agentRuntime).toBe("worker");
  });
});

describe("an internal run's id", () => {
  test("derives from the turn that caused it", async () => {
    const { runtime, seen } = answering("ok");
    await inTurn(() => completeOnRuntime({ runtime, model: "m:x", source: "title" })(request()));
    expect(seen.run?.runId).toBe("run_turn42.title");
    expect(seen.run?.config.runId).toBe("run_turn42.title");
    await inTurn(() =>
      completeOnRuntime({ runtime, model: "m:x", source: "compaction" })(request()),
    );
    expect(seen.run?.runId).toBe("run_turn42.fold");
  });

  test("outside any run is its own", () => {
    const a = internalRunId("title", undefined);
    const b = internalRunId("title", undefined);
    expect(a).toMatch(/^run_[0-9a-f-]{12}\.title$/);
    expect(a).not.toBe(b);
  });
});

describe("an internal run's model credential", () => {
  test("names the turn's run and workspace and lasts the work's own bound", async () => {
    const { runtime, seen } = answering("ok");
    const asked: InternalRunCredential[] = [];
    await inTurn(() =>
      completeOnRuntime({
        runtime,
        model: "m:x",
        source: "compaction",
        credential: (sub) => {
          asked.push(sub);
          return "cred-1";
        },
      })(request({ boundMs: 45_000 })),
    );
    expect(asked).toEqual([{ subject: "run_turn42", workspaceId: "ws_acme", boundMs: 45_000 }]);
    expect(seen.run?.modelCredential).toBe("cred-1");
  });

  test("outside any run names the internal run itself", async () => {
    const { runtime, seen } = answering("ok");
    const asked: InternalRunCredential[] = [];
    await completeOnRuntime({
      runtime,
      model: "m:x",
      source: "title",
      credential: (sub) => {
        asked.push(sub);
        return undefined;
      },
    })(request());
    expect(asked[0]?.subject).toBe(seen.run?.runId);
    expect(asked[0]?.workspaceId).toBe("none");
    // None minted: the run carries none.
    expect(seen.run?.modelCredential).toBeUndefined();
  });
});

describe("a failed internal run", () => {
  async function count(code: string, source: string): Promise<number> {
    const metric = await agentRuntimeFailuresTotal.get();
    return (
      metric.values.find((v) => v.labels.code === code && v.labels.source === source)?.value ?? 0
    );
  }

  test("counts in nb_agent_runtime_failures_total under its source", async () => {
    const runtime: AgentRuntime = {
      id: "worker",
      capabilities: { spendGate: false, usage: "reported", promotesTools: false },
      async execute(run, io) {
        io.events.emit({
          type: "run.error",
          data: { runId: run.runId, error: "busy", type: "AgentRuntimeError", code: "agent_busy" },
        });
        throw new Error("busy");
      },
    };
    const before = {
      title: await count("agent_busy", "title"),
      compaction: await count("agent_busy", "compaction"),
      turn: await count("agent_busy", "turn"),
    };
    for (const source of ["title", "compaction", "compaction"] as const) {
      await completeOnRuntime({ runtime, model: "m:x", source })(request()).catch(() => {});
    }
    expect(await count("agent_busy", "title")).toBe(before.title + 1);
    expect(await count("agent_busy", "compaction")).toBe(before.compaction + 2);
    expect(await count("agent_busy", "turn")).toBe(before.turn);
  });
});

describe("an internal run on the native engine", () => {
  test("is one plain call: no tools, no skill delivery, one iteration, no thinking", async () => {
    const calls: LanguageModelV4CallOptions[] = [];
    const model = createMockModel(
      (opts) => {
        calls.push(opts);
        return { content: [{ type: "text", text: "Quarterly Plan Review" }] };
      },
      { scriptTitles: true },
    );
    const native = createNativeRuntime(() => model);
    const out = await completeOnRuntime({
      runtime: native,
      model: "anthropic:claude-haiku-4-5",
      source: "title",
    })(request());

    expect(out.text).toBe("Quarterly Plan Review");
    // NimbleBrain measured it: no runtime on its usage line.
    expect(out.runtime).toBeUndefined();
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.tools ?? []).toEqual([]);
    expect(call?.prompt.map((m) => m.role)).toEqual(["system", "user"]);
    expect(call?.prompt[0]?.content).toBe("Title it.");
    expect(call?.prompt[1]?.content).toEqual([{ type: "text", text: "transcript" }]);
    // Thinking off sends no thinking option.
    expect(JSON.stringify(call?.providerOptions ?? {})).not.toContain("thinking");
    expect(call?.maxOutputTokens).toBe(30);
  });
});
