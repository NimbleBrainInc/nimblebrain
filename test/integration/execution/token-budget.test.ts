import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEV_IDENTITY } from "../../../src/identity/providers/dev.ts";
import { MODEL_GATEWAY_BUDGET_ACCOUNT } from "../../../src/model/gateway-refusal.ts";
import { Runtime } from "../../../src/runtime/runtime.ts";
import type { TaskRequest } from "../../../src/runtime/types.ts";
import {
  onScriptedAgent,
  type ScriptedModelAgentLog,
} from "../../helpers/acp/scripted-model-agent.ts";
import { devProvider } from "../../helpers/dev-provider.ts";
import { type FakeModelGateway, startFakeModelGateway } from "../../helpers/fake-model-gateway.ts";
import { createMockModel } from "../../helpers/mock-model.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../../helpers/test-workspace.ts";

// A budgeted task on a worker behind a gateway that holds it to a grant
// (ADR-0063): the door tells the agent the grant its credential carries as its
// token budget (`tokenBudget`), so the agent stops short of it with an answer instead of
// the gateway refusing a call mid-task, and the door names what set the grant
// for the agent's own stop as for the gateway's.

const MODEL = "anthropic:claude-sonnet-4-6";

/**
 * Each call reports 1,000 input and 100 output tokens, and calls a tool until
 * its prompt carries the final-step reminder; with `heeds`, it then answers.
 * Under a 4,000-token grant the third call carries the reminder (2,200 spent,
 * 1,800 left, less than two calls of 1,256), and a fourth is not sent.
 */
let heeds = true;
let modelCalls = 0;
const model = createMockModel((options) => {
  modelCalls++;
  const reminded = JSON.stringify(options.prompt.at(-1)).includes("final step");
  if (reminded && heeds) {
    return {
      content: [{ type: "text", text: "Partial answer: 3 of 12 items scored." }],
      inputTokens: 1_000,
      outputTokens: 100,
    };
  }
  return {
    content: [
      {
        type: "tool-call",
        toolCallId: `call_${modelCalls}`,
        toolName: "test__score",
        input: "{}",
      },
    ],
    inputTokens: 1_000,
    outputTokens: 100,
  };
});

const log: ScriptedModelAgentLog = { sessions: [] };
let gateway: FakeModelGateway;
let runtime: Runtime;
let workDir: string;

beforeAll(async () => {
  workDir = mkdtempSync(join(tmpdir(), "nb-token-budget-"));
  gateway = startFakeModelGateway();
  const agent = onScriptedAgent(model, {
    log,
    providers: { list: ["anthropic"], access: { modelGateway: gateway.rootUrl }, gate: gateway },
  });
  runtime = await Runtime.start({
    workDir,
    identityProvider: devProvider,
    ...agent,
    execution: { ...agent.execution, modelGateway: gateway.rootUrl },
    models: { default: MODEL, fast: MODEL },
    logging: { disabled: true },
    telemetry: { enabled: false },
  });
  await provisionTestWorkspace(runtime);
  // A budgeted run is held only once the gateway has said it enforces grants.
  const deadline = Date.now() + 5_000;
  while (!runtime.getGatewayProviders()?.enforcesGrants() && Date.now() < deadline) {
    await Bun.sleep(10);
  }
});

afterAll(async () => {
  await runtime?.shutdown();
  await gateway?.close();
  rmSync(workDir, { recursive: true, force: true });
});

async function runTask(
  budget: Pick<TaskRequest, "spendAccounts" | "maxRunInputTokens">,
  opts: { heeds: boolean },
) {
  heeds = opts.heeds;
  modelCalls = 0;
  const result = await runtime.executeTask({
    identity: DEV_IDENTITY,
    workspaceId: TEST_WORKSPACE_ID,
    prompt: "Score 12 items",
    trigger: "manual",
    ...budget,
  });
  return { result, session: log.sessions.at(-1) };
}

const ACCOUNT_BOUND = {
  spendAccounts: [{ id: "acct:batch", unit: "input_tokens" as const, remaining: 4_000 }],
};
const CAP_BOUND = {
  spendAccounts: [{ id: "acct:big", unit: "input_tokens" as const, remaining: 1_000_000 }],
  maxRunInputTokens: 4_000,
};

describe("a budgeted task, told its grant as its token budget", () => {
  test("an account-bound run is told the account's share", async () => {
    const { session } = await runTask(
      {
        spendAccounts: [
          { id: "acct:shared", unit: "input_tokens", remaining: 90_000, sharedBy: 3 },
        ],
      },
      { heeds: true },
    );
    expect(session?.tokenBudget).toBe(30_000);
  });

  test("a cap-bound run is told the cap", async () => {
    const { session } = await runTask(CAP_BOUND, { heeds: true });
    expect(session?.tokenBudget).toBe(4_000);
  });

  test("a run with no budget is told no token budget", async () => {
    const { session } = await runTask({}, { heeds: true });
    expect(session?.tokenBudget).toBeUndefined();
  });

  test("ends with its answer when the model heeds the final-step reminder", async () => {
    const { result } = await runTask(ACCOUNT_BOUND, { heeds: true });
    expect(result.stopReason).toBe("complete");
    expect(result.output).toContain("Partial answer");
    expect(modelCalls).toBe(3);
  });

  test("the agent's own stop names the account whose share set the grant, as the gateway's would", async () => {
    const { result } = await runTask(ACCOUNT_BOUND, { heeds: false });
    expect(result.stopReason).toBe("spend_limit");
    expect(result.spendAccountId).toBe("acct:batch");
    // The agent stopped before the gateway refused a call.
    expect(modelCalls).toBe(3);
  });

  test("the agent's own stop under a grant the cap set is told as the cap", async () => {
    const { result } = await runTask(CAP_BOUND, { heeds: false });
    expect(result.stopReason).toBe("max_input_tokens");
    expect(result.spendAccountId).toBe(MODEL_GATEWAY_BUDGET_ACCOUNT);
    expect(modelCalls).toBe(3);
  });
});
