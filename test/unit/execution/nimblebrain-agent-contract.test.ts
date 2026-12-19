import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import {
  AGENT_MODEL_ERROR_KEY,
  AGENT_SESSION_META_KEY,
  AGENT_STOP_REASON_META_KEY,
  AGENT_USAGE_META_KEY,
  agentModelFailure,
  agentSessionMeta,
  createNimbleBrainAgentDriver,
} from "../../../src/execution/acp/drivers/nimblebrain-agent.ts";
import {
  AGENT_CONTRACT_MAJOR,
  AGENT_CONTRACT_META_KEY,
  contractValidator,
} from "../../../src/execution/acp/drivers/nimblebrain-agent-contract.ts";
import type { AgentRuntime, ResolvedRun } from "../../../src/execution/types.ts";
import { completeOnRuntime } from "../../../src/runtime/aux-run.ts";

const COPY = join(
  import.meta.dir,
  "../../../src/execution/acp/drivers/nimblebrain-agent-contract.v1.json",
);

/** The contract the pinned agent release publishes. */
function pinnedContract(): unknown {
  const require = createRequire(import.meta.url);
  const root = dirname(require.resolve("nimblebrain-agent/package.json"));
  return JSON.parse(readFileSync(join(root, "contract/v1/contract.json"), "utf8"));
}

const init = (meta?: Record<string, unknown>) =>
  ({ protocolVersion: 1, ...(meta ? { _meta: meta } : {}) }) as acp.InitializeResponse;

describe("nimblebrain-agent's contract", () => {
  test("the driver's copy is the document the pinned agent release publishes", () => {
    expect(JSON.parse(readFileSync(COPY, "utf8"))).toEqual(pinnedContract());
  });

  test("the keys the driver reads and sends are the contract's", () => {
    const doc = pinnedContract() as {
      $defs: Record<string, { properties: Record<string, unknown> }>;
      locations: { schema: string; at: string }[];
    };
    expect(Object.keys(doc.$defs.PromptResponseMeta?.properties ?? {}).sort()).toEqual(
      [AGENT_STOP_REASON_META_KEY, AGENT_USAGE_META_KEY].sort(),
    );
    expect(Object.keys(doc.$defs.PromptErrorData?.properties ?? {})).toContain(
      AGENT_MODEL_ERROR_KEY,
    );
    expect(doc.locations.find((l) => l.schema === "SessionOptions")?.at).toBe(
      `_meta["${AGENT_SESSION_META_KEY}"]`,
    );
  });

  test("the session options the driver sends match it", () => {
    const run: ResolvedRun = {
      runId: "run_1",
      conversationId: null,
      system: "Be brief.",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: [],
      config: {
        model: "anthropic:claude-sonnet-5-5",
        maxIterations: 25,
        maxInputTokens: 500_000,
        maxOutputTokens: 16_384,
        thinking: { mode: "effort", effort: "high", source: "operator" },
      },
      compaction: { model: "anthropic:claude-haiku-4-5" },
    };
    const options = contractValidator("SessionOptions");
    expect(options(agentSessionMeta(run)[AGENT_SESSION_META_KEY])).toBe(true);
    const { compaction: _, ...off } = run;
    expect(options(agentSessionMeta(off)[AGENT_SESSION_META_KEY])).toBe(true);
  });

  test("the door's own model work asks for thinking off, one iteration and no fold, within the contract", async () => {
    let sent: Record<string, unknown> | undefined;
    const capture: AgentRuntime = {
      id: "nimblebrain-agent",
      capabilities: { spendGate: false, usage: "reported", promotesTools: false },
      async execute(run) {
        sent = agentSessionMeta(run)[AGENT_SESSION_META_KEY] as Record<string, unknown>;
        return {
          output: "A Title",
          toolCalls: [],
          iterations: 1,
          usage: { inputTokens: 1, outputTokens: 1 },
          llmMs: 0,
          stopReason: "complete",
        };
      },
    };
    await completeOnRuntime({
      runtime: capture,
      model: "anthropic:claude-haiku-4-5",
      source: "title",
    })({
      system: "Title it.",
      text: "transcript",
      maxOutputTokens: 30,
      boundMs: 45_000,
      signal: new AbortController().signal,
    });
    expect(sent).toMatchObject({
      model: "anthropic:claude-haiku-4-5",
      maxIterations: 1,
      maxOutputTokens: 30,
      thinking: { mode: "off" },
      compaction: false,
      history: "[]",
    });
    expect(contractValidator("SessionOptions")(sent)).toBe(true);
  });

  test("an agent of this major is admitted, any other refused before a session opens", () => {
    const { admit } = createNimbleBrainAgentDriver();
    expect(
      admit?.(init({ [AGENT_CONTRACT_META_KEY]: `${AGENT_CONTRACT_MAJOR}.0` })),
    ).toBeUndefined();
    expect(
      admit?.(init({ [AGENT_CONTRACT_META_KEY]: `${AGENT_CONTRACT_MAJOR}.7` })),
    ).toBeUndefined();
    expect(admit?.(init({ [AGENT_CONTRACT_META_KEY]: `${AGENT_CONTRACT_MAJOR + 1}.0` }))).toMatch(
      /speaks contract 2\.0 and this runtime speaks 1\.x/,
    );
    expect(admit?.(init())).toMatch(/announces no contract version/);
    expect(admit?.(init({ [AGENT_CONTRACT_META_KEY]: "one" }))).toMatch(/not MAJOR\.MINOR/);
  });

  test("a model error outside the contract is not read as one", () => {
    const usage = { inputTokens: 10, outputTokens: 2 };
    const err = (data: unknown) => ({ data });
    expect(
      agentModelFailure(
        err({
          [AGENT_MODEL_ERROR_KEY]: { status: 429, reason: "rate limited" },
          [AGENT_USAGE_META_KEY]: {
            calls: [{ model: "m", purpose: "turn", usage, llmMs: 5 }],
            total: usage,
          },
        }),
      ),
    ).toEqual({
      status: 429,
      reason: "rate limited",
      outcome: { calls: [{ model: "m", purpose: "turn", usage, llmMs: 5 }] },
    });
    expect(agentModelFailure(err({ [AGENT_MODEL_ERROR_KEY]: { status: "429" } }))).toBeUndefined();
    expect(agentModelFailure(err({}))).toBeUndefined();
  });
});
