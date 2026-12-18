/**
 * `nb__about`: what runs this installation's turns, each fact asked of its
 * owner when the tool is called. The default runtime's agent is probed (the
 * native engine has nothing to probe), and a probe that fails or times out
 * reads as not answering without failing the call. The model gateway reports
 * whether it enforces a run's grant, from its own answer to `GET /providers`;
 * the providers it serves are the bootstrap's. Nothing in the result names a
 * host.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAcpRuntime } from "../../../src/execution/acp/acp-runtime.ts";
import type { AcpConnection } from "../../../src/execution/acp/driver.ts";
import { createNimbleBrainAgentDriver } from "../../../src/execution/acp/drivers/nimblebrain-agent.ts";
import { AGENT_CONTRACT_META_KEY } from "../../../src/execution/acp/drivers/nimblebrain-agent-contract.ts";
import { createSubscriptionCliDriver } from "../../../src/execution/acp/drivers/subscription-cli.ts";
import { createHttpConnection } from "../../../src/execution/acp/http-connection.ts";
import type { AgentRuntime } from "../../../src/execution/types.ts";
import type { AboutOutput } from "../../../src/platform/schemas/about.ts";
import { Runtime } from "../../../src/runtime/runtime.ts";
import type { RuntimeConfig } from "../../../src/runtime/types.ts";
import { createCoreToolDefs } from "../../../src/tools/core-source.ts";
import type { McpSource } from "../../../src/tools/mcp-source.ts";
import { scriptedConnection } from "../../helpers/acp/scripted-agent.ts";
import { asDevUser, devProvider } from "../../helpers/dev-provider.ts";
import { createEchoModel } from "../../helpers/echo-model.ts";
import { type FakeAnthropic, startFakeAnthropic } from "../../helpers/fake-anthropic.ts";
import { makeInProcessSource } from "../../helpers/in-process-source.ts";
import { runKeyJwk, runKeyRingValue } from "../../helpers/run-key.ts";

const RUN_KEY_ENV = "NB_TEST_ABOUT_TOOL_RUN_KEY";

/** A worker address that refuses at once: nothing listens on port 1. */
const DEAD_WORKER = "http://127.0.0.1:1/acp";

let runtime: Runtime | undefined;
let source: McpSource | undefined;
let gateway: FakeAnthropic | undefined;
let workDir: string | undefined;

afterEach(async () => {
  await source?.stop();
  await runtime?.shutdown();
  await gateway?.close();
  delete process.env[RUN_KEY_ENV];
  if (workDir) rmSync(workDir, { recursive: true, force: true });
  runtime = undefined;
  source = undefined;
  gateway = undefined;
  workDir = undefined;
});

async function start(over: Partial<RuntimeConfig> = {}): Promise<Runtime> {
  workDir = join(tmpdir(), `nb-about-tool-${Date.now()}-${Math.random()}`);
  mkdirSync(workDir, { recursive: true });
  runtime = await Runtime.start({
    identityProvider: devProvider,
    logging: { disabled: true },
    workDir,
    ...over,
  });
  return runtime;
}

/** A runtime whose default is `agent`, injected as an embedder would. */
function startOn(agent: AgentRuntime): Promise<Runtime> {
  return start({
    languageModel: createEchoModel(),
    agentRuntimes: [agent],
    execution: { default: agent.id },
  });
}

/** Call `nb__about` through the `nb` server, its output schema checked by the client. */
async function about(rt: Runtime): Promise<AboutOutput> {
  source = await makeInProcessSource("nb", createCoreToolDefs(rt));
  // The client validates a result against the output schema it has listed.
  await source.tools();
  const result = await asDevUser(() => source?.execute("about", {}));
  expect(result?.isError).toBe(false);
  const out = result?.structuredContent as AboutOutput;
  expect(JSON.stringify(out)).not.toMatch(/https?:|127\.0\.0\.1|localhost/);
  return out;
}

/** A nimblebrain-agent worker that announces `contract` at `initialize`. */
function agentAnnouncing(contract: string): AgentRuntime {
  return createAcpRuntime(
    "worker",
    createNimbleBrainAgentDriver(),
    scriptedConnection({
      script: () => [],
      initMeta: { [AGENT_CONTRACT_META_KEY]: contract },
    }),
  );
}

describe("nb__about's agent runtime", () => {
  test("the native engine runs in process and is not probed", async () => {
    const out = await about(await start({ languageModel: createEchoModel() }));
    expect(out.agentRuntime).toEqual({ title: "Native engine" });
  });

  test("a worker whose contract this runtime speaks is admitted, with the agent's name and contract", async () => {
    const out = await about(await startOn(agentAnnouncing("1.4")));
    expect(out.agentRuntime).toEqual({
      title: "worker",
      probe: {
        status: "admitted",
        agent: { name: "scripted", version: "1" },
        contract: "1.4",
      },
    });
  });

  test("a worker that speaks another contract major is refused, with the driver's reason", async () => {
    const out = await about(await startOn(agentAnnouncing("2.0")));
    expect(out.agentRuntime.probe).toEqual({
      status: "refused",
      code: "agent_contract_mismatch",
      reason: "it speaks contract 2.0 and this runtime speaks 1.x",
      agent: { name: "scripted", version: "1" },
      contract: "2.0",
    });
  });

  test("a worker that refuses the connection is not answering, in the runtime's own words", async () => {
    const out = await about(
      await startOn(
        createAcpRuntime(
          "cli",
          createSubscriptionCliDriver("claude-code"),
          createHttpConnection({ url: DEAD_WORKER, credential: null }),
        ),
      ),
    );
    expect(out.agentRuntime.title).toBe("Claude Code");
    const probe = out.agentRuntime.probe;
    if (probe?.status !== "not_answering") throw new Error(`expected not_answering, got ${probe}`);
    expect(probe.code).toBe("agent_unreachable");
    expect(probe.message).toStartWith("Claude Code isn't answering.");
  });

  test("a worker that never answers is not answering once the probe's time is up", async () => {
    const hanging: AcpConnection = { open: () => new Promise(() => {}) };
    const started = Date.now();
    const out = await about(
      await startOn(createAcpRuntime("slow", createNimbleBrainAgentDriver(), hanging)),
    );
    expect(out.agentRuntime.probe).toEqual({ status: "not_answering", code: "agent_unreachable" });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("bootstrap reads a refused own-model worker as not reachable, naming the refusal", async () => {
    const refused = createAcpRuntime(
      "own",
      {
        ...createSubscriptionCliDriver("claude-code"),
        admit: () => "it speaks another protocol",
      },
      scriptedConnection({ script: () => [] }),
    );
    const rt = await startOn(refused);
    const runsOn = await rt.describeRuntimeWithOwnModel();
    expect(runsOn).toMatchObject({ id: "own", reachable: false });
    expect(runsOn?.problem).toContain("it speaks another protocol");
  });
});

describe("nb__about's model gateway", () => {
  test("is not configured when the installation has none", async () => {
    const out = await about(await start({ languageModel: createEchoModel() }));
    expect(out.modelGateway).toEqual({ configured: false });
  });

  test("enforces a run's grant when the gateway says it does", async () => {
    gateway = startFakeAnthropic({
      toolInput: "{}",
      providers: ["anthropic", "google"],
      grants: true,
    });
    process.env[RUN_KEY_ENV] = runKeyRingValue(runKeyJwk("run-1"));
    const rt = await start({
      secrets: { runKeyEnv: RUN_KEY_ENV },
      execution: { modelGateway: gateway.rootUrl },
    });
    const deadline = Date.now() + 5_000;
    while (rt.getGatewayProviders()?.served() === undefined && Date.now() < deadline) {
      await Bun.sleep(10);
    }
    const out = await about(rt);
    expect(out.modelGateway).toEqual({ configured: true, enforcesGrants: true });
  });

  test("does not enforce a grant while the gateway has never answered", async () => {
    process.env[RUN_KEY_ENV] = runKeyRingValue(runKeyJwk("run-1"));
    const rt = await start({
      secrets: { runKeyEnv: RUN_KEY_ENV },
      execution: { modelGateway: "http://127.0.0.1:1" },
    });
    const out = await about(rt);
    expect(out.modelGateway).toEqual({ configured: true, enforcesGrants: false });
  });
});

describe("nb__about's budgeted runs", () => {
  /** Wait until the gateway has answered `GET /providers` once. */
  async function gatewayAnswered(rt: Runtime): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (rt.getGatewayProviders()?.served() === undefined && Date.now() < deadline) {
      await Bun.sleep(10);
    }
  }

  test("are held by the native engine's own spend gate when it is the default", async () => {
    const out = await about(await start({ languageModel: createEchoModel() }));
    expect(out.budgetedRuns).toBe("runtime");
  });

  test("are refused on a worker default with no gateway", async () => {
    const out = await about(await startOn(agentAnnouncing("1.4")));
    expect(out.budgetedRuns).toBe("refused");
  });

  test("run on the native engine behind a gateway that holds no grant", async () => {
    process.env[RUN_KEY_ENV] = runKeyRingValue(runKeyJwk("run-1"));
    const rt = await start({
      secrets: { runKeyEnv: RUN_KEY_ENV },
      agentRuntimes: [agentAnnouncing("1.4")],
      execution: { default: "worker", modelGateway: "http://127.0.0.1:1" },
    });
    const out = await about(rt);
    expect(out.budgetedRuns).toBe("native");
  });

  test("are held by a gateway that enforces grants", async () => {
    gateway = startFakeAnthropic({ toolInput: "{}", providers: ["anthropic"], grants: true });
    process.env[RUN_KEY_ENV] = runKeyRingValue(runKeyJwk("run-1"));
    const rt = await start({
      secrets: { runKeyEnv: RUN_KEY_ENV },
      agentRuntimes: [agentAnnouncing("1.4")],
      execution: { default: "worker", modelGateway: gateway.rootUrl },
    });
    await gatewayAnswered(rt);
    const out = await about(rt);
    expect(out.budgetedRuns).toBe("gateway");
  });
});
