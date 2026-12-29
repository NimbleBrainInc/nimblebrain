import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatResponse } from "../../src/api/schemas/responses.ts";
import { conversationKey } from "../../src/conversation/contract-store.ts";
import { AgentConnectionLostError } from "../../src/execution/acp/connection-lost.ts";
import { DEV_IDENTITY } from "../../src/identity/providers/dev.ts";
import { providerEndpoints } from "../../src/model/registry.ts";
import {
  ConversationNotFoundError,
  RunDeadlineExceededError,
  RunInProgressError,
} from "../../src/runtime/errors.ts";
import type { BufferedRunEvent, RunStatus } from "../../src/runtime/run-bus.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { ownerConversationsDir } from "../helpers/conversation-store.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { createMockModel } from "../helpers/mock-model.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../helpers/test-workspace.ts";

/** The scope the dev identity's turns in the test workspace run in. */
const SCOPE = { workspaceId: TEST_WORKSPACE_ID, ownerId: DEV_IDENTITY.id };

let runtime: Runtime;
const testDir = join(tmpdir(), `nimblebrain-detached-${Date.now()}`);

beforeAll(async () => {
  mkdirSync(testDir, { recursive: true });
  runtime = await Runtime.start({
    identityProvider: devProvider,
    ...onScriptedAgent(),
    logging: { disabled: true },
    workDir: testDir,
  });
  await provisionTestWorkspace(runtime);
});

afterAll(async () => {
  await runtime.shutdown();
  rmSync(testDir, { recursive: true, force: true });
});

/** Wait for a turn to finish, then snapshot its full buffered event log. The
 *  terminal frame (done/error/cancelled) is the last published event, so the
 *  status is read off it — same view a late SSE viewer reconstructs from the
 *  grace buffer. */
async function awaitTurn(
  conversationId: string,
): Promise<{ events: BufferedRunEvent[]; status: RunStatus }> {
  await waitFor(() => !runtime.isTurnActive(SCOPE, conversationId));
  const events = runtime.getTurnReplay(SCOPE, conversationId, 0);
  const last = events[events.length - 1];
  const status: RunStatus =
    last?.type === "done" ? "done" : last?.type === "cancelled" ? "cancelled" : "error";
  return { events, status };
}

async function waitFor(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("detached turns (server-authoritative streaming)", () => {
  it("returns a conversation id immediately and runs to completion in the background", async () => {
    const { conversationId } = await runtime.startTurn({
      identity: DEV_IDENTITY,
      message: "Hello detached",
      workspaceId: TEST_WORKSPACE_ID,
    });
    expect(conversationId).toMatch(/^conv_/);

    const { events, status } = await awaitTurn(conversationId);
    expect(status).toBe("done");
    expect(events.some((e) => e.type === "chat.start")).toBe(true);
    expect(events.length).toBeGreaterThan(0);
    // Sequence numbers are monotonic 1..n.
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    // `done` carries the finished turn's `ChatResponse`, cost included.
    const done = events[events.length - 1]?.data as ChatResponse;
    expect(done.conversationId).toBe(conversationId);
    expect(typeof done.inputTokens).toBe("number");
    expect(typeof done.outputTokens).toBe("number");
    expect(Number.isFinite(done.usage.costUsd)).toBe(true);
  });

  it("buffers only the events a viewer reads: no system prompt, no run accounting", async () => {
    const { conversationId } = await runtime.startTurn({
      identity: DEV_IDENTITY,
      message: "What reaches the viewer?",
      workspaceId: TEST_WORKSPACE_ID,
    });

    const { events, status } = await awaitTurn(conversationId);
    expect(status).toBe("done");
    const types = new Set(events.map((e) => e.type));
    // `run.start` carries the assembled system prompt; it never leaves the server.
    expect(types.has("run.start")).toBe(false);
    expect(types.has("run.done")).toBe(false);
    expect(types.has("chat.start")).toBe(true);
    expect(types.has("text.delta")).toBe(true);
  });

  it("announces the owner's conversations once the run has ended", async () => {
    // A conversations list reads `active` from the RunBus on each fetch, so the
    // view must hear about the run ending after the RunBus has moved — the
    // turn's last store write happens while the run is still active.
    const ownerId = "usr_default";
    const created = await runtime
      .workspaceConversationStore(TEST_WORKSPACE_ID, ownerId)
      .create({ model: "anthropic:claude-sonnet-4-6", ownerId, workspaceId: TEST_WORKSPACE_ID });
    const activeAtAnnounce: boolean[] = [];
    const original = runtime.announceIdentitySourceChange.bind(runtime);
    const spy = spyOn(runtime, "announceIdentitySourceChange").mockImplementation(
      (name: string, userId: string) => {
        if (name === "conversations" && userId === ownerId) {
          activeAtAnnounce.push(runtime.isTurnActive(SCOPE, created.id));
        }
        original(name, userId);
      },
    );
    try {
      await runtime.startTurn({
        identity: DEV_IDENTITY,
        message: "Announce my end",
        conversationId: created.id,
        workspaceId: TEST_WORKSPACE_ID,
      });
      await waitFor(() => !runtime.isTurnActive(SCOPE, created.id));
      await waitFor(() => activeAtAnnounce.at(-1) === false);

      expect(activeAtAnnounce).toContain(true);
      expect(activeAtAnnounce.at(-1)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("persists the turn server-side with no viewer attached", async () => {
    const { conversationId } = await runtime.startTurn({
      identity: DEV_IDENTITY,
      message: "Persist me",
      workspaceId: TEST_WORKSPACE_ID,
    });
    // Never attach — wait for the run to end purely via server state.
    await waitFor(() => !runtime.isTurnActive(SCOPE, conversationId));

    const conv = await runtime.findConversation(TEST_WORKSPACE_ID, conversationId, {
      userId: DEV_IDENTITY.id,
    });
    expect(conv).not.toBeNull();

    const store = await runtime.resolveConversationStore(
      TEST_WORKSPACE_ID,
      conversationId,
      DEV_IDENTITY.id,
    );
    expect(store).not.toBeNull();
    const events = await store!.readEvents(conversationId);
    expect(events.length).toBeGreaterThan(0);
  });

  // A viewer that reloads on `done` reads the stored conversation, so the reply
  // is stored by the time `done` is published.
  it("has stored the reply when it publishes `done`", async () => {
    let storedAtDone: string | undefined;
    const prev = runtime.onTurnEvent;
    runtime.onTurnEvent = (key, e) => {
      prev?.(key, e);
      if (e.type !== "done") return;
      const id = (e.data as ChatResponse).conversationId;
      storedAtDone = readFileSync(
        join(ownerConversationsDir(testDir, TEST_WORKSPACE_ID, DEV_IDENTITY.id), `${id}.jsonl`),
        "utf-8",
      );
    };
    try {
      const { conversationId } = await runtime.startTurn({
        identity: DEV_IDENTITY,
        message: "Store me before done",
        workspaceId: TEST_WORKSPACE_ID,
      });
      await waitFor(() => !runtime.isTurnActive(SCOPE, conversationId));
      expect(storedAtDone).toContain('"type":"run.done"');
    } finally {
      runtime.onTurnEvent = prev;
    }
  });

  it("refuses an unknown provided id without creating it or reserving a run", async () => {
    // A provided id is only ever resumed. One that is not in the workspace is
    // `ConversationNotFoundError`, before `begin`, and nothing is written.
    const id = "conv_face0000face0001"; // conv_ + 16 hex, never created
    await expect(
      runtime.startTurn({
        identity: DEV_IDENTITY,
        message: "a",
        conversationId: id,
        workspaceId: TEST_WORKSPACE_ID,
      }),
    ).rejects.toBeInstanceOf(ConversationNotFoundError);
    expect(
      existsSync(
        join(ownerConversationsDir(testDir, TEST_WORKSPACE_ID, DEV_IDENTITY.id), `${id}.jsonl`),
      ),
    ).toBe(false);
    expect(runtime.isTurnActive(SCOPE, id)).toBe(false);
    expect(
      await runtime.findConversation(TEST_WORKSPACE_ID, id, { userId: DEV_IDENTITY.id }),
    ).toBeNull();
  });

  it("serializes concurrent starts on the same existing conversation", async () => {
    const { conversationId: id } = await runtime.startTurn({
      identity: DEV_IDENTITY,
      message: "seed",
      workspaceId: TEST_WORKSPACE_ID,
    });
    await awaitTurn(id);

    const results = await Promise.allSettled([
      runtime.startTurn({
        identity: DEV_IDENTITY,
        message: "a",
        conversationId: id,
        workspaceId: TEST_WORKSPACE_ID,
      }),
      runtime.startTurn({
        identity: DEV_IDENTITY,
        message: "b",
        conversationId: id,
        workspaceId: TEST_WORKSPACE_ID,
      }),
    ]);
    const rejected = results.filter((r) => r.status === "rejected");
    expect(rejected.length).toBe(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(RunInProgressError);
    await awaitTurn(id);
  });

  it("refuses another user's conversation BEFORE reserving the run", async () => {
    // Seed a conversation owned by a different user. startTurn must refuse it
    // BEFORE runBus.begin() flips the run active — otherwise an unauthorized
    // caller could mutate another user's run state.
    const convId = "conv_d00dd00dd00dd00d";
    // Seed the foreign conversation in a workspace of its owner's
    // (`workspaces/<wsId>/conversations/<ownerId>/`).
    const foreignOwner = "usr_someone_else";
    const convDir = ownerConversationsDir(testDir, "ws_006f297ff466f8d6", foreignOwner);
    mkdirSync(convDir, { recursive: true });
    writeFileSync(
      join(convDir, `${convId}.jsonl`),
      `${JSON.stringify({
        id: convId,
        createdAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:00.000Z",
        title: null,
        format: "events",
        ownerId: foreignOwner,
      })}\n`,
    );

    await expect(
      runtime.startTurn({
        identity: DEV_IDENTITY,
        message: "hijack",
        conversationId: convId,
        workspaceId: TEST_WORKSPACE_ID,
      }),
    ).rejects.toBeInstanceOf(ConversationNotFoundError);
    // The run was never reserved.
    expect(runtime.isTurnActive(SCOPE, convId)).toBe(false);
  });

  it("allows a new turn on the same conversation once idle", async () => {
    const { conversationId } = await runtime.startTurn({
      identity: DEV_IDENTITY,
      message: "first",
      workspaceId: TEST_WORKSPACE_ID,
    });
    await awaitTurn(conversationId);

    const again = await runtime.startTurn({
      identity: DEV_IDENTITY,
      message: "second",
      conversationId,
      workspaceId: TEST_WORKSPACE_ID,
    });
    expect(again.conversationId).toBe(conversationId);
    await awaitTurn(conversationId);
  });

  it("refuses a turn that names no workspace", async () => {
    // Parity with the sync `chat()` path: the runtime never picks a workspace,
    // under any identity provider. (REST always names the workspace in its
    // path, so this is reachable only from in-process callers.)
    await expect(
      runtime.startTurn({ identity: DEV_IDENTITY, message: "no workspace here" }),
    ).rejects.toThrow("request names no workspace");
  });
});

describe("cancel delivers a terminal frame to live viewers (Stop button)", () => {
  let rt: Runtime;
  const dir = join(tmpdir(), `nimblebrain-cancel-${Date.now()}`);
  // Gate the model so the turn stays active until we cancel it mid-run.
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });

  beforeAll(async () => {
    mkdirSync(dir, { recursive: true });
    rt = await Runtime.start({
      identityProvider: devProvider,
      ...onScriptedAgent(
        createMockModel(async () => {
          await gate;
          return { content: [{ type: "text", text: "unreached" }] };
        }),
      ),
      logging: { disabled: true },
      workDir: dir,
    });
    await provisionTestWorkspace(rt);
  });

  afterAll(async () => {
    release(); // let the gated engine task unwind before shutdown
    await rt.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  it("keys a turn by its scope: the same id in another scope shares none of its state", async () => {
    const captured: string[] = [];
    rt.onTurnEvent = (key) => captured.push(key);
    const { conversationId } = await rt.startTurn({
      identity: DEV_IDENTITY,
      message: "hang",
      workspaceId: TEST_WORKSPACE_ID,
    });
    await waitFor(() => rt.isTurnActive(SCOPE, conversationId));

    for (const other of [
      { workspaceId: "ws_ffffffffffffffff", ownerId: DEV_IDENTITY.id },
      { workspaceId: TEST_WORKSPACE_ID, ownerId: "usr_someone_else" },
    ]) {
      expect(rt.isTurnActive(other, conversationId)).toBe(false);
      expect(rt.turnSeq(other, conversationId)).toBe(0);
      expect(rt.getTurnReplay(other, conversationId, 0)).toEqual([]);
      expect(rt.cancelTurn(other, conversationId)).toBe(false);
    }
    // Live events fan out under the turn's own scope only.
    expect(new Set(captured)).toEqual(new Set([conversationKey(SCOPE, conversationId)]));
    expect(rt.isTurnActive(SCOPE, conversationId)).toBe(true);
    expect(rt.getTurnReplay(SCOPE, conversationId, 0).length).toBeGreaterThan(0);

    expect(rt.cancelTurn(SCOPE, conversationId)).toBe(true);
  });

  it("publishes `cancelled` on the live onTurnEvent path (not just RunBus onEnd)", async () => {
    // Capture the SSE feed path: server.ts wires runtime.onTurnEvent →
    // ConversationEventManager. This is the channel the bug bypassed.
    const captured: BufferedRunEvent[] = [];
    rt.onTurnEvent = (_cid, e) => captured.push(e);

    const { conversationId } = await rt.startTurn({
      identity: DEV_IDENTITY,
      message: "hang",
      workspaceId: TEST_WORKSPACE_ID,
    });
    await waitFor(() => rt.isTurnActive(SCOPE, conversationId));

    const ok = rt.cancelTurn(SCOPE, conversationId);
    expect(ok).toBe(true);
    // The terminal frame must reach live viewers — RunBus.cancel ends the run
    // synchronously, so publishing after it (engine's catch) would no-op.
    expect(captured.some((e) => e.type === "cancelled")).toBe(true);
    expect(rt.isTurnActive(SCOPE, conversationId)).toBe(false);
  });
});

describe("a missing or rejected model key ends the turn with a structured error code", () => {
  let rt: Runtime;
  const dir = join(tmpdir(), `nimblebrain-auth-${Date.now()}`);

  beforeAll(async () => {
    mkdirSync(dir, { recursive: true });
    // The agent calls the installation's own anthropic provider with the key
    // the runtime routed to it, and the provider answers 401.
    rt = await Runtime.start({
      identityProvider: devProvider,
      providers: { anthropic: { apiKey: "sk-ant-rejected" } },
      ...onScriptedAgent(
        createMockModel(() => {
          throw Object.assign(new Error("invalid x-api-key"), { statusCode: 401 });
        }),
        {
          providers: {
            list: ["anthropic"],
            access: {
              providerEndpoints: providerEndpoints(
                { providers: { anthropic: { apiKey: "sk-ant-rejected" } } },
                {},
              ),
            },
          },
        },
      ),
      logging: { disabled: true },
      workDir: dir,
    });
    await provisionTestWorkspace(rt);
  });

  afterAll(async () => {
    await rt.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  it("publishes `error` with code model_auth_failed and the fix as its message", async () => {
    const { conversationId } = await rt.startTurn({
      identity: DEV_IDENTITY,
      message: "What can you help me with?",
      workspaceId: TEST_WORKSPACE_ID,
    });
    await waitFor(() => !rt.isTurnActive(SCOPE, conversationId));
    const last = rt.getTurnReplay(SCOPE, conversationId, 0).at(-1);
    expect(last?.type).toBe("error");
    const data = last?.data as { error: string; message: string };
    expect(data.error).toBe("model_auth_failed");
    expect(data.message).toBe(
      "The model provider has no valid API key. Set one for anthropic and restart NimbleBrain.",
    );
  });

  it("publishes `model_unavailable` for a conversation whose model's provider is gone", async () => {
    const { id } = await rt.workspaceConversationStore(TEST_WORKSPACE_ID, DEV_IDENTITY.id).create({
      model: "openai:gpt-5",
      ownerId: DEV_IDENTITY.id,
      workspaceId: TEST_WORKSPACE_ID,
    });
    const { conversationId } = await rt.startTurn({
      identity: DEV_IDENTITY,
      message: "Hello",
      conversationId: id,
      workspaceId: TEST_WORKSPACE_ID,
    });
    await waitFor(() => !rt.isTurnActive(SCOPE, conversationId));
    const data = rt.getTurnReplay(SCOPE, conversationId, 0).at(-1)?.data;
    expect(data).toEqual({
      error: "model_unavailable",
      message:
        'The model "openai:gpt-5" cannot run: its provider, openai, is not configured. Configure it and restart NimbleBrain, or start a new conversation with another model.',
    });
  });
});

describe("a provider's rate limit ends the turn with a plain message", () => {
  let rt: Runtime;
  const dir = join(tmpdir(), `nimblebrain-rate-limited-${Date.now()}`);
  const BODY =
    '{"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}';

  beforeAll(async () => {
    mkdirSync(dir, { recursive: true });
    // The provider answers 429 with its JSON body, which the agent passes on.
    rt = await Runtime.start({
      identityProvider: devProvider,
      ...onScriptedAgent(
        createMockModel(() => {
          throw Object.assign(new Error(BODY), { statusCode: 429 });
        }),
      ),
      logging: { disabled: true },
      workDir: dir,
    });
    await provisionTestWorkspace(rt);
  });

  afterAll(async () => {
    await rt.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  it("publishes `error` with code model_rate_limited and never the provider's body", async () => {
    const { conversationId } = await rt.startTurn({
      identity: DEV_IDENTITY,
      message: "What can you help me with?",
      workspaceId: TEST_WORKSPACE_ID,
    });
    await waitFor(() => !rt.isTurnActive(SCOPE, conversationId));
    const last = rt.getTurnReplay(SCOPE, conversationId, 0).at(-1);
    expect(last?.type).toBe("error");
    const data = last?.data as { error: string; message: string };
    expect(data.error).toBe("model_rate_limited");
    expect(data.message).toBe(
      "The model provider is rate-limiting requests. Try again in a moment.",
    );
    expect(data.message).not.toContain("rate_limit_error");
  });
});

describe("a turn that ends with a failure the runtime words itself", () => {
  it.each([
    ["agent_connection_lost", () => new AgentConnectionLostError(new Error("socket closed"))],
    ["run_deadline_exceeded", () => new RunDeadlineExceededError("agent", 60_000)],
  ])("publishes %s, not engine_error", async (code, failure) => {
    const dir = join(tmpdir(), `nimblebrain-worded-${code}-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const rt = await Runtime.start({
      identityProvider: devProvider,
      ...onScriptedAgent(),
      logging: { disabled: true },
      workDir: dir,
    });
    await provisionTestWorkspace(rt);
    try {
      const error = failure();
      rt.chat = () => Promise.reject(error);
      const { conversationId } = await rt.startTurn({
        identity: DEV_IDENTITY,
        message: "Hello",
        workspaceId: TEST_WORKSPACE_ID,
      });
      await waitFor(() => !rt.isTurnActive(SCOPE, conversationId));
      expect(rt.getTurnReplay(SCOPE, conversationId, 0).at(-1)?.data).toEqual({
        error: code,
        message: error.message,
      });
    } finally {
      await rt.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a runtime with no model provider configured", () => {
  let rt: Runtime;
  const dir = join(tmpdir(), `nimblebrain-no-provider-${Date.now()}`);
  let prevKey: string | undefined;

  beforeAll(async () => {
    // A key in the environment configures nothing when the config names no provider.
    prevKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-ant-stray";
    mkdirSync(dir, { recursive: true });
    // The worker is routed the installation's providers, of which there are none.
    rt = await Runtime.start({
      identityProvider: devProvider,
      ...onScriptedAgent(undefined, {
        providers: { list: ["anthropic", "openai"], access: { providerEndpoints: {} } },
      }),
      logging: { disabled: true },
      workDir: dir,
    });
    await provisionTestWorkspace(rt);
  });

  afterAll(async () => {
    await rt.shutdown();
    rmSync(dir, { recursive: true, force: true });
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevKey;
  });

  it("starts, reports no provider, and fails a turn naming how to configure one", async () => {
    expect(rt.getConfiguredProviders()).toEqual([]);
    const { conversationId } = await rt.startTurn({
      identity: DEV_IDENTITY,
      message: "What can you help me with?",
      workspaceId: TEST_WORKSPACE_ID,
    });
    await waitFor(() => !rt.isTurnActive(SCOPE, conversationId));
    const last = rt.getTurnReplay(SCOPE, conversationId, 0).at(-1);
    expect(last?.type).toBe("error");
    const data = last?.data as { error: string; message: string };
    expect(data.error).toBe("model_auth_failed");
    expect(data.message).toContain("No model provider is configured");
  });

  it("fails a turn that names a model the same way, rather than as not permitted", async () => {
    const { conversationId } = await rt.startTurn({
      identity: DEV_IDENTITY,
      message: "Hello",
      model: "openai:gpt-5",
      workspaceId: TEST_WORKSPACE_ID,
    });
    await waitFor(() => !rt.isTurnActive(SCOPE, conversationId));
    const data = rt.getTurnReplay(SCOPE, conversationId, 0).at(-1)?.data as { error: string };
    expect(data.error).toBe("model_auth_failed");
  });
});

describe("shutdown aborts in-flight detached turns (RunBus teardown)", () => {
  it("aborts active turn signals before tearing down workspace sources", async () => {
    const dir = join(tmpdir(), `nimblebrain-shutdown-runbus-${Date.now()}`);
    mkdirSync(dir, { recursive: true });

    // Gate the model so the turn is genuinely mid-flight when shutdown runs.
    // Capture the run's abort signal so we can prove shutdown aborted it.
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let capturedSignal: AbortSignal | undefined;

    const rt = await Runtime.start({
      identityProvider: devProvider,
      ...onScriptedAgent(
        createMockModel(async (options) => {
          capturedSignal = options.abortSignal;
          await gate;
          return { content: [{ type: "text", text: "unreached" }] };
        }),
      ),
      logging: { disabled: true },
      workDir: dir,
    });
    await provisionTestWorkspace(rt);

    try {
      const { conversationId } = await rt.startTurn({
        identity: DEV_IDENTITY,
        message: "hang until shutdown",
        workspaceId: TEST_WORKSPACE_ID,
      });
      // Wait until the engine has actually entered the model call (signal
      // captured) — `isTurnActive` flips true on `runBus.begin()`, before
      // `doStream`, so it alone would race the capture.
      await waitFor(() => capturedSignal !== undefined);
      expect(rt.isTurnActive(SCOPE, conversationId)).toBe(true);
      expect(capturedSignal?.aborted).toBe(false);

      // Shutdown must abort the in-flight turn (RunBus.reset) so it stops
      // issuing tool calls BEFORE its workspace sources are removed.
      await rt.shutdown();

      expect(capturedSignal?.aborted).toBe(true);
      expect(rt.isTurnActive(SCOPE, conversationId)).toBe(false);
    } finally {
      release(); // let the parked engine task unwind
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
