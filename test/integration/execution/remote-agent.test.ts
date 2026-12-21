import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StaticToolRouter } from "../../../src/adapters/static-router.ts";
import { createAcpRuntime } from "../../../src/execution/acp/acp-runtime.ts";
import { createNimbleBrainAgentDriver } from "../../../src/execution/acp/drivers/nimblebrain-agent.ts";
import { createHttpConnection } from "../../../src/execution/acp/http-connection.ts";
import type { ResolvedRun } from "../../../src/execution/types.ts";
import { DEV_IDENTITY } from "../../../src/identity/providers/dev.ts";
import { MODEL_GATEWAY_BUDGET_ACCOUNT } from "../../../src/model/gateway-refusal.ts";
import { ModelAuthError } from "../../../src/model/model-auth.ts";
import type { ProviderEndpoint } from "../../../src/model/registry.ts";
import { publicOrigin } from "../../../src/oauth/public-origin.ts";
import type { EngineEvent, ToolCall, ToolSchema } from "../../../src/run/types.ts";
import { BudgetNeedsGrantsError, RunDeadlineExceededError } from "../../../src/runtime/errors.ts";
import { createRunKey, parseRunKeyRing, type RunKey } from "../../../src/runtime/run-key.ts";
import { Runtime } from "../../../src/runtime/runtime.ts";
import { rejectionOf } from "../../helpers/acp/rejection.ts";
import { type ServedWorker, startWorker } from "../../helpers/acp/worker.ts";
import { devProvider } from "../../helpers/dev-provider.ts";
import { type FakeAnthropic, startFakeAnthropic } from "../../helpers/fake-anthropic.ts";
import { makeIdentity } from "../../helpers/identity.ts";
import { runKeyJwk, runKeyRingValue } from "../../helpers/run-key.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../../helpers/test-workspace.ts";

// An external runtime as an installation runs one (ADR-0057): the pinned
// nimblebrain-agent served as a worker (`nimblebrain-agent serve`), which the
// runtime dials over Streamable HTTP with a connection credential signed by
// its run key. The worker verifies it against the runtime's published key set.
// The turn's tools travel on the ACP connection; its model calls go to the
// gateway (a fake Anthropic endpoint) with the turn's model credential.

const MODEL = "anthropic:claude-sonnet-4-6";
const RUN_KEY_ENV = "NB_TEST_REMOTE_AGENT_RUN_KEY";

const LOOKUP_ORDER: ToolSchema = {
  name: "lookup_order",
  description: "Look up an order's status by id",
  inputSchema: {
    type: "object",
    properties: { orderId: { type: "string" } },
    required: ["orderId"],
  },
};

let gateway: FakeAnthropic;
let keySet: ReturnType<typeof Bun.serve>;
let worker: ReturnType<typeof Bun.spawn>;
let workerUrl: string;
let runKey: RunKey;
const ring = runKeyRingValue(runKeyJwk("run-1"));

/** Start the worker, checking connections against `jwksUrl`. */
function startCheckedWorker(jwksUrl: string): Promise<ServedWorker> {
  return startWorker({
    NB_AGENT_AUTH_JWKS_URL: jwksUrl,
    NB_AGENT_AUTH_ISSUER: publicOrigin(),
    NB_AGENT_MODEL: MODEL,
  });
}

beforeAll(async () => {
  gateway = startFakeAnthropic({ toolInput: '{"orderId":"8812"}' });
  runKey = createRunKey({ ring: parseRunKeyRing(ring), issuer: publicOrigin(), maxRunMs: 600_000 });
  keySet = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json(runKey.keySet()),
  });
  const started = await startCheckedWorker(
    `http://127.0.0.1:${keySet.port}/.well-known/run-keys.json`,
  );
  worker = started.proc;
  workerUrl = started.url;
});

afterAll(async () => {
  // Killed, not drained: a title the stalled gateway below never answers holds
  // a session on the worker until its own bound, which a drain would wait out.
  worker?.kill("SIGKILL");
  await worker?.exited;
  await keySet?.stop(true);
  await gateway?.close();
});

function resolvedRun(runId: string, modelCredential?: string): ResolvedRun {
  return {
    runId,
    conversationId: null,
    system: "You are an order assistant.",
    messages: [{ role: "user", content: [{ type: "text", text: "Where is order 8812?" }] }],
    tools: [LOOKUP_ORDER],
    config: { model: MODEL, maxIterations: 5, maxInputTokens: 100_000, maxOutputTokens: 1_000 },
    ...(modelCredential ? { modelCredential } : {}),
  };
}

function lookupRouter(calls: ToolCall[]) {
  return new StaticToolRouter([LOOKUP_ORDER], (call) => {
    calls.push(call);
    return { content: [{ type: "text", text: "shipped Oct 20" }], isError: false };
  });
}

describe("an external runtime over the network", () => {
  test("runs a turn on the worker, tools on the connection, models through the gateway", async () => {
    const credential = runKey.mintModelCredential({ runId: "run_remote", workspaceId: "ws_test" });
    const runtime = createAcpRuntime(
      "pool",
      createNimbleBrainAgentDriver(),
      createHttpConnection({
        url: workerUrl,
        credential: () => runKey.mintConnectionCredential(),
      }),
      { modelGateway: gateway.rootUrl },
    );
    const calls: ToolCall[] = [];
    const events: EngineEvent[] = [];
    const before = gateway.authorizations.length;

    const result = await runtime.execute(resolvedRun("run_remote", credential), {
      tools: lookupRouter(calls),
      events: { emit: (e) => events.push(e) },
      billSummary: () => {},
    });

    expect(result.stopReason).toBe("complete");
    expect(result.output.trim()).toBe("The tool says: shipped Oct 20");
    expect(calls.map((c) => c.input)).toEqual([{ orderId: "8812" }]);
    // Every model call carried the turn's credential, not a provider key.
    const authorizations = gateway.authorizations.slice(before);
    expect(authorizations.length).toBe(2);
    expect(new Set(authorizations)).toEqual(new Set([`Bearer ${credential}`]));
    // At the session model's provider on the gateway, with no provider key.
    expect(new Set(gateway.paths.slice(before))).toEqual(new Set(["/anthropic/v1/messages"]));
    expect(new Set(gateway.apiKeys.slice(before))).toEqual(new Set([null]));
    expect(events.some((e) => e.type === "execution.bound")).toBe(true);
  });

  test("a runtime whose credential the worker cannot verify is refused, as a run error", async () => {
    const stranger = createRunKey({
      ring: parseRunKeyRing(runKeyRingValue(runKeyJwk("run-1"))),
      issuer: publicOrigin(),
      maxRunMs: 600_000,
    });
    const runtime = createAcpRuntime(
      "pool",
      createNimbleBrainAgentDriver(),
      createHttpConnection({
        url: workerUrl,
        credential: () => stranger.mintConnectionCredential(),
      }),
    );
    const events: EngineEvent[] = [];
    expect(
      await rejectionOf(
        runtime.execute(resolvedRun("run_stranger"), {
          tools: lookupRouter([]),
          events: { emit: (e) => events.push(e) },
          billSummary: () => {},
        }),
      ),
    ).toBeInstanceOf(Error);
    expect(events.filter((e) => e.type === "run.error")).toHaveLength(1);
  });

  test("cancelling mid-turn ends the worker's turn: its model call is aborted, no other starts", async () => {
    // A gateway that takes each model call and answers only when the caller
    // gives up on it, so the worker's turn is in flight when the run is cancelled.
    let calls = 0;
    let callAborted!: () => void;
    const aborted = new Promise<void>((resolve) => {
      callAborted = resolve;
    });
    let callReached!: () => void;
    const reached = new Promise<void>((resolve) => {
      callReached = resolve;
    });
    const stalled = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        calls++;
        callReached();
        return new Promise<Response>((resolve) =>
          req.signal.addEventListener(
            "abort",
            () => {
              callAborted();
              resolve(new Response(null));
            },
            { once: true },
          ),
        );
      },
    });
    try {
      const credential = runKey.mintModelCredential({
        runId: "run_cancel",
        workspaceId: "ws_test",
      });
      const runtime = createAcpRuntime(
        "pool",
        createNimbleBrainAgentDriver(),
        createHttpConnection({
          url: workerUrl,
          credential: () => runKey.mintConnectionCredential(),
        }),
        { modelGateway: `http://127.0.0.1:${stalled.port}` },
      );
      const controller = new AbortController();
      const run = resolvedRun("run_cancel", credential);
      run.config.signal = controller.signal;
      const events: EngineEvent[] = [];

      const execution = runtime.execute(run, {
        tools: lookupRouter([]),
        events: { emit: (e) => events.push(e) },
        billSummary: () => {},
      });
      await reached;
      controller.abort();

      expect(await rejectionOf(execution)).toBeDefined();
      const settled = await Promise.race([
        aborted.then(() => true),
        Bun.sleep(3_000).then(() => false),
      ]);
      expect(settled).toBe(true);
      await Bun.sleep(200);
      expect(calls).toBe(1);
      expect(events.flatMap((e) => (e.type === "run.done" ? [e.data.stopReason] : []))).toEqual([
        "cancelled",
      ]);
    } finally {
      await stalled.stop(true);
    }
  });
});

describe("the door, with the worker configured in execution", () => {
  const workDir = join(tmpdir(), `nb-remote-agent-${Date.now()}`);
  let runtime: Runtime;

  beforeAll(async () => {
    mkdirSync(workDir, { recursive: true });
    process.env[RUN_KEY_ENV] = ring;
    runtime = await Runtime.start({
      identityProvider: devProvider,
      models: { default: MODEL },
      logging: { disabled: true },
      workDir,
      secrets: { runKeyEnv: RUN_KEY_ENV },
      execution: {
        default: "pool",
        modelGateway: gateway.rootUrl,
        runtimes: { pool: { driver: "nimblebrain-agent", url: workerUrl } },
      },
    });
    await provisionTestWorkspace(runtime);
  });

  afterAll(async () => {
    await runtime?.shutdown();
    delete process.env[RUN_KEY_ENV];
    rmSync(workDir, { recursive: true, force: true });
  });

  test("mints the turn's model credential, naming the run and the workspace", async () => {
    const before = gateway.authorizations.length;
    const result = await runtime.chat({
      message: "hello",
      workspaceId: TEST_WORKSPACE_ID,
      identity: makeIdentity({ id: "usr_dev", email: "dev@example.com", orgRole: "admin" }),
    });
    expect(result.response.length).toBeGreaterThan(0);

    // The turn's credential, not the one the first turn's title (an internal
    // run beside it on the worker) is minted: the turn's lasts the run's
    // longest allowed duration.
    const decoded = gateway.authorizations.slice(before).map((authorization) => {
      const token = authorization.replace(/^Bearer /, "");
      return JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString());
    });
    const claims = decoded.find((c) => c.exp - c.iat >= 600) ?? decoded[0];
    expect(claims).toMatchObject({
      iss: publicOrigin(),
      aud: "model-gateway",
      workspace: TEST_WORKSPACE_ID,
    });
    expect(typeof claims.sub).toBe("string");
    // A chat turn has no limit of its own, so the door holds it to the
    // installation's longest run (600s by default) and mints to that.
    expect(claims.exp - claims.iat).toBeGreaterThanOrEqual(660);
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(661);
  });

  test("runs the first turn's title on the worker, on a credential naming the turn, bounded by the title's own work", async () => {
    const before = gateway.requests.length;
    const result = await runtime.chat({
      message: "Plan the quarterly review with finance",
      workspaceId: TEST_WORKSPACE_ID,
      identity: makeIdentity({ id: "usr_dev", email: "dev@example.com", orgRole: "admin" }),
    });
    const isTitle = (i: number) =>
      JSON.stringify((gateway.requests[i] as { system?: unknown }).system ?? "").includes(
        "Generate a 3-6 word title",
      );
    // The title runs beside the turn and is not awaited: wait for its call.
    const deadline = Date.now() + 10_000;
    let titleAt = -1;
    while (titleAt < 0 && Date.now() < deadline) {
      for (let i = before; i < gateway.requests.length; i++) if (isTitle(i)) titleAt = i;
      if (titleAt < 0) await Bun.sleep(25);
    }
    expect(titleAt).toBeGreaterThanOrEqual(before);

    const decode = (a: string | null | undefined) =>
      JSON.parse(
        Buffer.from(a?.replace(/^Bearer /, "").split(".")[1] ?? "", "base64url").toString(),
      );
    const title = decode(gateway.authorizations[titleAt]);
    const turn = gateway.authorizations
      .slice(before)
      .map(decode)
      .find((c) => c.exp - c.iat >= 600);
    // The turn's subject, so the gateway counts one turn's cost as one.
    expect(title.sub).toBe(turn.sub);
    expect(title).toMatchObject({ aud: "model-gateway", workspace: TEST_WORKSPACE_ID });
    // No grant: the door's own work is not checked against a run's accounts.
    expect(title.grant).toBeUndefined();
    // The title's own bound (45 s) plus the gateway's leeway, not the turn's deadline.
    expect(title.exp - title.iat).toBeGreaterThanOrEqual(105);
    expect(title.exp - title.iat).toBeLessThanOrEqual(106);
    // Thinking off, at the gateway's Anthropic path, from the worker.
    expect(gateway.paths[titleAt]).toBe("/anthropic/v1/messages");
    expect((gateway.requests[titleAt] as { thinking?: unknown }).thinking).toBeUndefined();
    expect(result.conversationId).toBeTruthy();
  });

  test("refuses a capped run when the gateway does not say it enforces grants", async () => {
    const refusal = await runTask(runtime, { maxRunInputTokens: 50_000 }).catch((err) => err);
    expect(refusal).toBeInstanceOf(BudgetNeedsGrantsError);
    expect((refusal as BudgetNeedsGrantsError).code).toBe("budget_needs_grants");
  });

  test("offers the providers the gateway says it serves, with no provider config of its own", async () => {
    const deadline = Date.now() + 5_000;
    while (runtime.getGatewayProviders()?.served() === undefined && Date.now() < deadline) {
      await Bun.sleep(10);
    }
    expect(runtime.getConfiguredProviders()).toEqual(["anthropic"]);
    expect(runtime.getProviderConfigs()).toEqual({ anthropic: {} });
    expect(runtime.isModelPermitted(MODEL)).toBe(true);
    expect(runtime.isModelPermitted("openai:gpt-5")).toBe(false);
    // The gateway was asked with a model credential of its own, outside any run.
    const [listing] = gateway.providerListings;
    const claims = JSON.parse(
      Buffer.from(listing?.replace(/^Bearer /, "").split(".")[1] ?? "", "base64url").toString(),
    );
    expect(claims).toMatchObject({ aud: "model-gateway", iss: publicOrigin() });
    expect(claims.sub).toMatch(/^call_/);
  });

  test("mints a task run's credential to the run's own duration cap", async () => {
    const before = gateway.authorizations.length;
    await runtime.executeTask({
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      prompt: "Where is order 8812?",
      trigger: "manual",
      maxRunDurationMs: 30_000,
    });

    // The previous chat's title is written through the gateway too, under that
    // chat's run, and may land in this window: take the first call of a new run.
    const decode = (a: string | null) =>
      JSON.parse(
        Buffer.from(a?.replace(/^Bearer /, "").split(".")[1] ?? "", "base64url").toString(),
      );
    const earlier = new Set(gateway.authorizations.slice(0, before).map((a) => decode(a).sub));
    const claims = gateway.authorizations
      .slice(before)
      .map(decode)
      .find((c) => !earlier.has(c.sub));
    expect(claims.exp - claims.iat).toBeGreaterThanOrEqual(90);
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(91);
  });
});

describe("the door, holding a credentialed chat turn to the installation's longest run", () => {
  const workDir = join(tmpdir(), `nb-remote-agent-deadline-${Date.now()}`);
  let stalled: ReturnType<typeof Bun.serve>;
  let runtime: Runtime;

  beforeAll(async () => {
    // A gateway that takes each model call and never answers, so the turn
    // stalls on the worker until something ends it.
    stalled = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) =>
        new Promise<Response>((resolve) =>
          req.signal.addEventListener("abort", () => resolve(new Response(null)), { once: true }),
        ),
    });
    mkdirSync(workDir, { recursive: true });
    process.env[RUN_KEY_ENV] = ring;
    runtime = await Runtime.start({
      identityProvider: devProvider,
      models: { default: MODEL },
      logging: { disabled: true },
      workDir,
      secrets: { runKeyEnv: RUN_KEY_ENV },
      execution: {
        default: "pool",
        modelGateway: `http://127.0.0.1:${stalled.port}`,
        runtimes: { pool: { driver: "nimblebrain-agent", url: workerUrl } },
      },
    });
    await provisionTestWorkspace(runtime);
  });

  afterAll(async () => {
    await runtime?.shutdown();
    delete process.env[RUN_KEY_ENV];
    rmSync(workDir, { recursive: true, force: true });
    await stalled?.stop(true);
  });

  test("ends a stalled turn at the limit with RunDeadlineExceededError", async () => {
    // The configured ceiling's floor is 10s; a shorter one keeps the test fast.
    const runs = runtime.getRunsConfig();
    const ceiling = spyOn(runtime, "getRunsConfig").mockReturnValue({
      ...runs,
      maxRunDurationMs: 1_000,
    });
    try {
      const started = Date.now();
      const turn = runtime.chat({
        message: "hello",
        workspaceId: TEST_WORKSPACE_ID,
        identity: makeIdentity({ id: "usr_dev", email: "dev@example.com", orgRole: "admin" }),
      });
      expect(await rejectionOf(turn)).toBeInstanceOf(RunDeadlineExceededError);
      expect(await rejectionOf(turn)).toMatchObject({
        message: expect.stringContaining("reached its 1s limit (runs.maxRunDurationMs)"),
      });
      expect(Date.now() - started).toBeGreaterThanOrEqual(1_000);
    } finally {
      ceiling.mockRestore();
    }
  });
});

/** Decode a bearer credential's claims, as a gateway reads them. */
function claimsOf(authorization: string | null): Record<string, unknown> {
  const token = authorization?.replace(/^Bearer /, "") ?? "";
  return JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString());
}

/** A task run's result and the runtime each `execution.bound` named. */
async function runTask(
  runtime: Runtime,
  extra: {
    maxRunInputTokens?: number;
    spendAccounts?: {
      id: string;
      unit: "input_tokens" | "output_tokens" | "usd";
      remaining: number;
      sharedBy?: number;
    }[];
  },
) {
  const bound: string[] = [];
  // Input tokens of the calls the worker reported, as usage consumers count them.
  let reported = 0;
  const result = await runtime.executeTask(
    {
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      prompt: "Where is order 8812?",
      trigger: "manual",
      ...extra,
    },
    {
      emit(event: EngineEvent) {
        if (event.type === "execution.bound") bound.push(event.data.runtime as string);
        if (event.type === "llm.done" && !event.data.transcriptOnly) {
          reported += event.data.usage.inputTokens;
        }
      },
    },
  );
  return { result, bound, reported };
}

/** A runtime whose default is the worker, behind `gw`; resolves once it has asked `gw`. */
async function startGrantedRuntime(gw: FakeAnthropic, workDir: string): Promise<Runtime> {
  mkdirSync(workDir, { recursive: true });
  process.env[RUN_KEY_ENV] = ring;
  const runtime = await Runtime.start({
    identityProvider: devProvider,
    models: { default: MODEL },
    logging: { disabled: true },
    workDir,
    secrets: { runKeyEnv: RUN_KEY_ENV },
    execution: {
      default: "pool",
      modelGateway: gw.rootUrl,
      runtimes: { pool: { driver: "nimblebrain-agent", url: workerUrl } },
    },
  });
  await provisionTestWorkspace(runtime);
  const deadline = Date.now() + 5_000;
  while (gw.providerListings.length === 0 && Date.now() < deadline) await Bun.sleep(10);
  await Bun.sleep(20);
  return runtime;
}

describe("the door, with a gateway that enforces grants (ADR-0063)", () => {
  const workDir = join(tmpdir(), `nb-remote-agent-grants-${Date.now()}`);
  let grantingGateway: FakeAnthropic;
  let runtime: Runtime;

  beforeAll(async () => {
    grantingGateway = startFakeAnthropic({ toolInput: '{"orderId":"8812"}', grants: true });
    runtime = await startGrantedRuntime(grantingGateway, workDir);
  });

  afterAll(async () => {
    await runtime?.shutdown();
    await grantingGateway?.close();
    delete process.env[RUN_KEY_ENV];
    rmSync(workDir, { recursive: true, force: true });
  });

  test("a capped run executes on the worker, its credential granting the cap", async () => {
    const before = grantingGateway.authorizations.length;
    const { bound } = await runTask(runtime, { maxRunInputTokens: 50_000 });
    expect(bound).toEqual(["pool"]);
    const grants = grantingGateway.authorizations.slice(before).map((a) => claimsOf(a).grant);
    expect(grants).toContain(50_000);
  });

  test("a run with a shared account executes on the worker, granted its share", async () => {
    const before = grantingGateway.authorizations.length;
    const { bound } = await runTask(runtime, {
      spendAccounts: [{ id: "acct:shared", unit: "input_tokens", remaining: 90_000, sharedBy: 3 }],
    });
    expect(bound).toEqual(["pool"]);
    const grants = grantingGateway.authorizations.slice(before).map((a) => claimsOf(a).grant);
    expect(grants).toContain(30_000);
  });

  test("debits the usage the run reports from a live shared balance, and returns the rest of its share", async () => {
    const spend = runtime.getSpendBalances();
    const account = { id: "acct:settle", unit: "input_tokens" as const, remaining: 90_000 };
    // Held open across the run, as a batch's driver holds its account.
    const anchor = spend.open([account], { model: "", rates: null });
    try {
      const { bound, reported } = await runTask(runtime, {
        spendAccounts: [{ ...account, sharedBy: 3 }],
      });
      expect(bound).toEqual(["pool"]);
      expect(reported).toBeGreaterThan(0);
      expect(spend.balance(account.id)).toBe(90_000 - reported);
      // Nothing of the run's reservation is still held: a lone run gets it all.
      const next = spend.open([account], { model: MODEL, rates: null });
      expect(next.reserveRun().tokens).toBe(90_000 - reported);
      next.release();
    } finally {
      anchor.release();
    }
  });

  test("a run with neither carries no grant", async () => {
    const before = grantingGateway.authorizations.length;
    const { bound } = await runTask(runtime, {});
    expect(bound).toEqual(["pool"]);
    const run = grantingGateway.authorizations.slice(before).map(claimsOf);
    expect(run.length).toBeGreaterThan(0);
    expect(run.every((c) => !("grant" in c))).toBe(true);
  });
});

describe("the door, when the gateway stops a run at its grant", () => {
  const workDir = join(tmpdir(), `nb-remote-agent-grant-stop-${Date.now()}`);
  let refusingGateway: FakeAnthropic;
  let runtime: Runtime;

  beforeAll(async () => {
    refusingGateway = startFakeAnthropic({
      toolInput: '{"orderId":"8812"}',
      grants: true,
      refuseAfter: 0,
    });
    runtime = await startGrantedRuntime(refusingGateway, workDir);
  });

  afterAll(async () => {
    await runtime?.shutdown();
    await refusingGateway?.close();
    delete process.env[RUN_KEY_ENV];
    rmSync(workDir, { recursive: true, force: true });
  });

  test("names the account whose share set the grant", async () => {
    const { result, bound } = await runTask(runtime, {
      spendAccounts: [{ id: "acct:batch", unit: "input_tokens", remaining: 10_000 }],
    });
    expect(bound).toEqual(["pool"]);
    expect(result.stopReason).toBe("spend_limit");
    expect(result.spendAccountId).toBe("acct:batch");
  });

  test("tells a grant the run's own cap set as the cap, refused by the gateway", async () => {
    const { result } = await runTask(runtime, { maxRunInputTokens: 5_000 });
    expect(result.stopReason).toBe("max_input_tokens");
    expect(result.spendAccountId).toBe(MODEL_GATEWAY_BUDGET_ACCOUNT);
  });
});

describe("the worker, when the installation's own provider refuses its key", () => {
  // Each provider refuses a key in its own words: Anthropic with a 401, xAI
  // with a 400 whose text names the key. The worker classifies both as
  // `kind: "auth"`, so the runtime reads one thing for every provider.
  let provider: ReturnType<typeof Bun.serve>;

  beforeAll(() => {
    provider = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) =>
        new URL(req.url).pathname.startsWith("/anthropic/")
          ? Response.json(
              {
                type: "error",
                error: { type: "authentication_error", message: "invalid x-api-key" },
              },
              { status: 401 },
            )
          : Response.json(
              {
                code: "Client specified an invalid argument",
                error:
                  "Incorrect API key provided: xa***ed. You can obtain an API key from https://console.x.ai.",
              },
              { status: 400 },
            ),
    });
  });

  afterAll(async () => {
    await provider?.stop(true);
  });

  async function refusedTurn(model: string, endpoints: Record<string, ProviderEndpoint>) {
    const runtime = createAcpRuntime(
      "pool",
      createNimbleBrainAgentDriver(),
      createHttpConnection({
        url: workerUrl,
        credential: () => runKey.mintConnectionCredential(),
      }),
      { providerEndpoints: endpoints },
    );
    const run = resolvedRun(`run_refused_${model.split(":")[0]}`);
    return rejectionOf(
      runtime.execute(
        { ...run, config: { ...run.config, model } },
        { tools: lookupRouter([]), events: { emit: () => {} }, billSummary: () => {} },
      ),
    );
  }

  test("a 401 fails the turn as model_auth_failed naming the provider", async () => {
    const error = await refusedTurn(MODEL, {
      anthropic: {
        baseURL: `http://127.0.0.1:${provider.port}/anthropic/v1`,
        headers: { "x-api-key": "sk-ant-rejected" },
      },
    });
    expect(error).toBeInstanceOf(ModelAuthError);
    expect(error).toMatchObject({
      code: "model_auth_failed",
      message: expect.stringContaining("Set one for anthropic"),
    });
  });

  test("xAI's 400 refusing the key fails the turn the same way", async () => {
    const error = await refusedTurn("xai:grok-4.20-0309-non-reasoning", {
      xai: {
        baseURL: `http://127.0.0.1:${provider.port}/xai/v1`,
        headers: { Authorization: "Bearer xai-rejected" },
      },
    });
    expect(error).toBeInstanceOf(ModelAuthError);
    expect(error).toMatchObject({ message: expect.stringContaining("Set one for xai") });
  });
});
