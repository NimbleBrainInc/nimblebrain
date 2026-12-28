/**
 * The door executes a run on the runtime `execution.default` names when that
 * runtime can hold the run to its terms. A budgeted run it cannot hold is
 * refused before it starts: naming a gateway where the installation has none
 * (ADR-0086), and naming grants where its gateway holds the default to none
 * (ADR-0088). A conversation outlives any one runtime: every turn is recorded
 * in one vocabulary, so the next turn replays it whichever runtime runs it.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutionConfig } from "../../../src/config/execution.ts";
import type { ConversationEvent } from "../../../src/conversation/types.ts";
import { createAcpRuntime } from "../../../src/execution/acp/acp-runtime.ts";
import type { UserIdentity } from "../../../src/identity/provider.ts";
import {
  BudgetNeedsGatewayError,
  BudgetNeedsGrantsError,
  type BudgetTerm,
} from "../../../src/runtime/errors.ts";
import { Runtime } from "../../../src/runtime/runtime.ts";
import type { RuntimeConfig, TaskRequest } from "../../../src/runtime/types.ts";
import { usageMonthDir, usageMonthOf } from "../../../src/usage/paths.ts";
import type { ModelUsageLedgerEntry } from "../../../src/usage/types.ts";
import { emptyLog, scriptedConnection, scriptedDriver } from "../../helpers/acp/scripted-agent.ts";
import { devProvider } from "../../helpers/dev-provider.ts";
import { makeIdentity } from "../../helpers/identity.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../../helpers/test-workspace.ts";

const USER: UserIdentity = makeIdentity({
  id: "usr_exec",
  email: "exec@example.com",
  displayName: "Exec",
  orgRole: "member",
});

/** Everything the ACP agent received, in order. */
const agentLog = emptyLog();
/** Everything the second runtime's agent received, in order. */
const secondLog = emptyLog();

/** A scripted ACP runtime that echoes the turn's last line, as the echo model answers. */
const echoing = (id: string, log: typeof agentLog) =>
  createAcpRuntime(
    id,
    scriptedDriver(),
    scriptedConnection({
      script: (prompt) => [{ text: prompt.trim().split("\n").at(-1) ?? "" }],
      log,
    }),
  );

const workDir = join(tmpdir(), `nimblebrain-exec-select-${Date.now()}`);
const config: RuntimeConfig = {
  identityProvider: devProvider,
  models: { default: "anthropic:claude-sonnet-4-6" },
  logging: { disabled: true },
  workDir,
  execution: { default: "scripted-acp" },
  agentRuntimes: [
    echoing("scripted-acp", agentLog),
    echoing("second-acp", secondLog),
    // A runtime that takes the run's model credential, as nimblebrain-agent does.
    createAcpRuntime(
      "credentialed-acp",
      { ...scriptedDriver(), capabilities: { modelCredential: "session" } },
      scriptedConnection({ script: () => [{ text: "ok" }], log: emptyLog() }),
    ),
  ],
};
let runtime: Runtime;

beforeAll(async () => {
  mkdirSync(workDir, { recursive: true });
  runtime = await Runtime.start(config);
  await provisionTestWorkspace(runtime);
  await runtime.getWorkspaceStore().addMember(TEST_WORKSPACE_ID, USER.id, "member");
});

afterAll(async () => {
  await runtime?.shutdown();
  rmSync(workDir, { recursive: true, force: true });
});

async function eventsOf(conversationId: string): Promise<ConversationEvent[]> {
  const store = await runtime.resolveConversationStore(TEST_WORKSPACE_ID, conversationId, USER.id);
  return store!.readEvents(conversationId);
}

function bindings(events: ConversationEvent[]) {
  return events
    .filter(
      (e): e is Extract<ConversationEvent, { type: "ai.nimblebrain.execution.bound" }> =>
        e.type === "ai.nimblebrain.execution.bound",
    )
    .map((e) => ({ runtime: e.runtime, hasSession: e.runtimeSessionId !== undefined }));
}

/** The usage ledger's lines for one conversation. */
function ledgerLines(conversationId: string): ModelUsageLedgerEntry[] {
  const dir = usageMonthDir(workDir, usageMonthOf(new Date()));
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .flatMap((f) => readFileSync(join(dir, f), "utf-8").split("\n").filter(Boolean))
    .map((l) => JSON.parse(l) as ModelUsageLedgerEntry)
    .filter((l) => l.conversationId === conversationId);
}

/**
 * A model gateway the door sees configured. It never answers, so it does not
 * say it enforces grants and holds no run to one; the runtime's models stay
 * the injected one.
 */
const GATEWAY = "http://model-gateway.invalid";

/** Run `act` with `execution` as the installation's execution config, then restore it. */
async function withExecution<T>(execution: ExecutionConfig, act: () => Promise<T>): Promise<T> {
  const configured = config.execution;
  config.execution = execution;
  try {
    return await act();
  } finally {
    config.execution = configured;
  }
}

/** The runtime each `execution.bound` of a task run names, from the run's own sink. */
async function taskRuntimeOf(request: TaskRequest): Promise<string[]> {
  const bound: string[] = [];
  await runtime.executeTask(request, {
    emit(event) {
      if (event.type === "execution.bound") bound.push(event.data.runtime as string);
    },
  });
  return bound;
}

describe("runtime selection", () => {
  test("a chat runs on the configured ACP runtime, and its turn is recorded", async () => {
    const result = await runtime.chat({
      message: "first question",
      workspaceId: TEST_WORKSPACE_ID,
      identity: USER,
    });

    expect(result.response).toContain("first question");
    const events = await eventsOf(result.conversationId);
    expect(bindings(events)).toEqual([{ runtime: "scripted-acp", hasSession: true }]);
    expect(events.filter((e) => e.type === "llm.response")).toHaveLength(1);
    expect(events.filter((e) => e.type === "run.done")).toHaveLength(1);
  });

  test("a later turn replays the conversation, and the runtime can change between turns", async () => {
    const first = await runtime.chat({
      message: "turn one",
      workspaceId: TEST_WORKSPACE_ID,
      identity: USER,
    });

    config.execution = { ...config.execution, default: "second-acp" };
    await runtime.chat({
      message: "turn two",
      conversationId: first.conversationId,
      workspaceId: TEST_WORKSPACE_ID,
      identity: USER,
    });
    // The second runtime read the turn the first ran.
    expect(secondLog.prompts.at(-1) ?? "").toContain("turn one");

    config.execution = { ...config.execution, default: "scripted-acp" };
    agentLog.prompts.length = 0;
    await runtime.chat({
      message: "turn three",
      conversationId: first.conversationId,
      workspaceId: TEST_WORKSPACE_ID,
      identity: USER,
    });
    // And the agent behind ACP read both, from the history the door handed it.
    const seen = agentLog.prompts.at(-1) ?? "";
    expect(seen).toContain("turn one");
    expect(seen).toContain("turn two");

    expect(bindings(await eventsOf(first.conversationId))).toEqual([
      { runtime: "scripted-acp", hasSession: true },
      { runtime: "second-acp", hasSession: true },
      { runtime: "scripted-acp", hasSession: true },
    ]);
  });

  test("usage an external runtime reports is recorded as that runtime's", async () => {
    config.execution = { ...config.execution, default: "scripted-acp" };
    const external = await runtime.chat({
      message: "count me",
      workspaceId: TEST_WORKSPACE_ID,
      identity: USER,
    });

    const externalLines = ledgerLines(external.conversationId).filter((l) => l.source === "main");
    expect(externalLines.length).toBeGreaterThan(0);
    expect(externalLines.every((l) => l.runtime === "scripted-acp")).toBe(true);
  });

  test("the title an external runtime's turn causes runs on it, and its line names it", async () => {
    config.execution = { ...config.execution, default: "scripted-acp" };
    const external = await runtime.chat({
      message: "title me",
      workspaceId: TEST_WORKSPACE_ID,
      identity: USER,
    });

    // The title runs beside the turn as an internal run on the default runtime.
    let title: ModelUsageLedgerEntry | undefined;
    for (let i = 0; i < 50 && !title; i++) {
      title = ledgerLines(external.conversationId).find((l) => l.source === "title");
      if (!title) await Bun.sleep(20);
    }
    const main = ledgerLines(external.conversationId).find((l) => l.source === "main");
    expect(main?.runtime).toBe("scripted-acp");
    // Counted by the agent that ran it, under the turn's run.
    expect(title).toBeDefined();
    expect(title?.runId).toBe(main?.runId);
    expect(title?.runtime).toBe("scripted-acp");
  });

  test("a gateway that has not answered may yet hold a run on a default that takes its credential", async () => {
    let thrown: unknown;
    await withExecution({ default: "credentialed-acp", modelGateway: GATEWAY }, async () => {
      try {
        await runtime.executeTask(
          {
            prompt: "refused",
            workspaceId: TEST_WORKSPACE_ID,
            identity: USER,
            maxRunInputTokens: 1_000_000,
          },
          { emit: () => {} },
        );
      } catch (err) {
        thrown = err;
      }
    });
    expect(thrown).toBeInstanceOf(BudgetNeedsGrantsError);
    expect((thrown as BudgetNeedsGrantsError).transient).toBe(true);
  });

  const budgets: [BudgetTerm, Pick<TaskRequest, "spendAccounts" | "maxRunInputTokens">][] = [
    [
      "spend_accounts",
      { spendAccounts: [{ id: "t:3", unit: "input_tokens", remaining: 1_000_000 }] },
    ],
    ["max_run_input_tokens", { maxRunInputTokens: 1_000_000 }],
  ];
  for (const [term, budget] of budgets) {
    test(`with a gateway that holds no grant, a run with ${term} is refused before it starts, naming grants`, async () => {
      const agentPromptsBefore = agentLog.prompts.length;
      const events: string[] = [];
      let thrown: unknown;
      await withExecution({ default: "scripted-acp", modelGateway: GATEWAY }, async () => {
        try {
          await runtime.executeTask(
            { prompt: "refused", workspaceId: TEST_WORKSPACE_ID, identity: USER, ...budget },
            { emit: (event) => events.push(event.type) },
          );
        } catch (err) {
          thrown = err;
        }
      });

      expect(thrown).toBeInstanceOf(BudgetNeedsGrantsError);
      const refusal = thrown as BudgetNeedsGrantsError;
      expect(refusal.code).toBe("budget_needs_grants");
      expect(refusal.term).toBe(term);
      // This default takes no model credential, so no later run is held either.
      expect(refusal.transient).toBe(false);
      expect(refusal.message).not.toContain("Configure execution.modelGateway");
      expect(refusal.message).toContain("a model gateway that enforces grants");
      expect(events).toEqual([]);
      expect(agentLog.prompts.length).toBe(agentPromptsBefore);
    });

    test(`without a gateway, a run with ${term} is refused before it starts, naming the fix`, async () => {
      config.execution = { ...config.execution, default: "scripted-acp" };
      const agentPromptsBefore = agentLog.prompts.length;
      const events: string[] = [];
      let thrown: unknown;
      try {
        await runtime.executeTask(
          { prompt: "refused", workspaceId: TEST_WORKSPACE_ID, identity: USER, ...budget },
          { emit: (event) => events.push(event.type) },
        );
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeInstanceOf(BudgetNeedsGatewayError);
      const refusal = thrown as BudgetNeedsGatewayError;
      expect(refusal.code).toBe("budget_needs_gateway");
      expect(refusal.term).toBe(term);
      expect(refusal.message).toContain("Configure execution.modelGateway, or remove the budget.");
      // Nothing started: no event, no agent turn.
      expect(events).toEqual([]);
      expect(agentLog.prompts.length).toBe(agentPromptsBefore);
    });
  }

  test("a run with neither executes on the default", async () => {
    config.execution = { ...config.execution, default: "scripted-acp" };
    const bound = await taskRuntimeOf({
      prompt: "unbudgeted",
      workspaceId: TEST_WORKSPACE_ID,
      identity: USER,
    });
    expect(bound).toEqual(["scripted-acp"]);
  });
});
