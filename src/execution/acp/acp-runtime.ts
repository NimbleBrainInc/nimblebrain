/**
 * Any ACP agent as an agent runtime.
 *
 * One run is one connection and one session: the door owns the conversation,
 * so every execution opens a fresh session from the history it hands over and
 * no agent-side session is the record of anything. The steps:
 *
 *   1. Open the run's tool projection, the only way the agent reaches tools.
 *   2. Open the connection, and give the agent the projection on it, as an
 *      `acp` MCP server (`./mcp-over-acp.ts`), so nothing listens.
 *   3. `session/new` naming the projection, then the driver's own preparation.
 *   4. `session/prompt`, recording every update in the engine's vocabulary
 *      (`./run-recorder.ts`), until the agent answers.
 *   5. Close the connection, the projection, and whatever the connection
 *      started, whatever happened.
 *
 * The run's signal ends the run here, never in the transport, so the agent
 * hears it: an abort before the session exists closes the connection, and one
 * after sends `session/cancel` and waits for the agent's `cancelled` answer,
 * closing the connection if none comes within `CANCEL_GRACE_MS`.
 *
 * The client advertises no filesystem and no terminal, so an agent cannot ask
 * this process to read, write, or run anything. It answers a permission
 * request with an allow only for a NimbleBrain tool the projection serves,
 * which re-checks the call anyway; anything else is rejected.
 */

import * as acp from "@agentclientprotocol/sdk/unstable";
import { getProviderFromModel } from "../../model/catalog.ts";
import {
  isGatewayBudgetRefusal,
  MODEL_GATEWAY_BUDGET_ACCOUNT,
} from "../../model/gateway-refusal.ts";
import { ModelAuthError, ModelProviderNotConfiguredError } from "../../model/model-auth.ts";
import { ModelCallError } from "../../model/model-call-error.ts";
import { log } from "../../observability/log.ts";
import type { RunResult } from "../../run/types.ts";
import { AGENT_BUSY_MESSAGE, AgentRuntimeError } from "../agent-runtime-error.ts";
import { collectToolCallIds, openToolProjection, type ToolProjection } from "../tool-projection.ts";
import type { AgentRuntime, ResolvedRun, RunIO, RuntimeDescription } from "../types.ts";
import { AgentConnectionLostError } from "./connection-lost.ts";
import type {
  AcpConnection,
  AcpDriver,
  AcpModelFailure,
  AcpOutcome,
  AcpStandardDelivery,
} from "./driver.ts";
import { type AcpMcpServers, createAcpMcpServers } from "./mcp-over-acp.ts";
import { type AcpRunRecorder, createAcpRunRecorder } from "./run-recorder.ts";
import {
  chooseModel,
  delivered,
  deliverModelAccess,
  type ModelAccessSource,
  standardSystemPrompt,
} from "./standard-fields.ts";
import { historyPrompt, transcriptPrompt } from "./transcript.ts";

/** The name an agent sees NimbleBrain's tools under. */
export const PROJECTION_SERVER_NAME = "nimblebrain";

/**
 * How long a cancelled turn waits for the agent to answer its prompt
 * `cancelled`, as ACP has it do, before the connection is closed. The close
 * ends the run whether or not the agent heeded the cancel, and a worker ends
 * the turns of a connection that closes.
 */
export const CANCEL_GRACE_MS = 5_000;

/**
 * Where an agent's model calls go (`deliverModelAccess`): the installation's
 * model gateway (`execution.modelGateway`), else its own providers' endpoints.
 */
export type AcpRuntimeOptions = ModelAccessSource;

/** The client's `initialize`: no filesystem and no terminal, whichever agent it reaches. */
const INITIALIZE: acp.InitializeRequest = {
  protocolVersion: acp.PROTOCOL_VERSION,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: "nimblebrain", version: "1" },
};

export function createAcpRuntime(
  id: string,
  driver: AcpDriver,
  connection: AcpConnection,
  opts: AcpRuntimeOptions = {},
): AgentRuntime {
  return {
    id,
    ...(driver.title ? { title: driver.title } : {}),
    probe: () => probeOverAcp(id, driver, connection),
    capabilities: { ...driver.capabilities },
    execute: (run, io) => executeOverAcp(id, driver, connection, opts, run, io),
  };
}

async function executeOverAcp(
  runtimeId: string,
  driver: AcpDriver,
  connection: AcpConnection,
  opts: AcpRuntimeOptions,
  run: ResolvedRun,
  io: RunIO,
): Promise<RunResult> {
  const signal = run.config.signal;
  const recorder = createAcpRunRecorder(run, io, driver.capabilities?.ownModel);
  recorder.start();

  const cleanup: (() => Promise<void>)[] = [];
  // Whether the worker lost the connection, once one is open.
  const link: ConnectionLink = { lost: () => false };
  // The model call that failed the turn, as the agent reported it in its
  // `session/prompt` error, read before anything wraps that error.
  let modelFailed: AcpModelFailure | undefined;
  try {
    signal?.throwIfAborted();
    const turn = await openSession(
      runtimeId,
      driver,
      connection,
      opts,
      run,
      io,
      recorder,
      cleanup,
      link,
    );
    // From here an abort cancels the turn instead of closing the connection.
    // The swap is synchronous, so no abort falls between the two listeners.
    turn.releaseSetupAbort();
    signal?.throwIfAborted();
    let grace: ReturnType<typeof setTimeout> | undefined;
    cleanup.push(async () => clearTimeout(grace));
    const cancel = () => {
      const end = () => turn.close(signal?.reason);
      void turn.agent
        .notify(acp.methods.agent.session.cancel, { sessionId: turn.sessionId })
        .catch(end);
      grace = setTimeout(end, CANCEL_GRACE_MS);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    cleanup.push(async () => signal?.removeEventListener("abort", cancel));

    const response = await turn.agent
      .request(acp.methods.agent.session.prompt, {
        sessionId: turn.sessionId,
        prompt: turnPrompt(driver, run, turn.delivered),
      })
      .catch((err: unknown) => {
        if (!signal?.aborted) modelFailed = driver.modelFailure?.(err);
        const spent = signal?.aborted ? undefined : budgetRefusal(driver, turn.viaGateway, err);
        if (!spent) {
          if (signal?.aborted) throw err;
          throw (
            keyRefusal(driver, run, turn.viaInstallation, err) ||
            plainModelFailure(run, modelFailed, err) ||
            err
          );
        }
        log.warn(
          "[execution] the model gateway refused the agent's call: the run's budget is spent",
          {
            runId: run.runId,
          },
        );
        return spent;
      });
    if ("outcome" in response) {
      return recorder.stopped(
        { stopReason: "spend_limit", spendAccountId: MODEL_GATEWAY_BUDGET_ACCOUNT },
        response.outcome,
        turn.projection.calls(),
      );
    }
    if (response.stopReason === "cancelled" || signal?.aborted) {
      recorder.cancelled(response, outcomeOf(driver, response));
      throw signal?.reason ?? new DOMException("The agent cancelled the turn", "AbortError");
    }
    return grantStop(
      recorder.finish(response, outcomeOf(driver, response), turn.projection.calls()),
      turn.viaGateway,
    );
  } catch (err) {
    throw runFailure(run, driver, recorder, link, err, modelFailed);
  } finally {
    for (const step of cleanup.reverse()) {
      await step().catch((err) =>
        log.warn(`[execution] ACP cleanup failed: ${String(err)}`, { runId: run.runId }),
      );
    }
  }
}

/** The run's connection, as far as the run's end needs to know it. */
interface ConnectionLink {
  lost(): boolean;
}

/**
 * Record a run that threw, and return what it fails with. A run its own signal
 * ended (a cancel, its deadline) is cancelled, and is never a lost connection.
 * A turn the agent reports a model call failed (`modelFailed`) records that
 * call's failure.
 */
function runFailure(
  run: ResolvedRun,
  driver: AcpDriver,
  recorder: AcpRunRecorder,
  link: ConnectionLink,
  caught: unknown,
  modelFailed?: AcpModelFailure,
): unknown {
  const signal = run.config.signal;
  const err = signal?.aborted
    ? caught
    : link.lost()
      ? connectionLost(run, caught)
      : (agentFailureOf(driver, caught) ?? caught);
  if (!recorder.ended()) {
    // A turn that failed as it was cancelled still reports the calls it made.
    if (signal?.aborted) {
      recorder.cancelled(undefined, (modelFailed ?? driver.modelFailure?.(err))?.outcome);
    } else recorder.failed(err, modelFailed);
  }
  return signal?.aborted ? (signal.reason ?? err) : err;
}

/**
 * The failure of a run whose worker lost its connection mid-turn: the turn
 * cannot finish, so the run ends naming the cut, and is never retried here
 * (the tools it called ran). The transport's own failure is the cause.
 */
function connectionLost(run: ResolvedRun, cause: unknown): AgentConnectionLostError {
  log.warn("[execution] the agent's worker lost the connection mid-turn", {
    runId: run.runId,
    cause: cause instanceof Error ? cause.message : String(cause),
  });
  return new AgentConnectionLostError(cause);
}

/**
 * The prompt that opens the turn: the driver's, else the transcript, without the
 * system prompt when it went by ACP's own field.
 */
function turnPrompt(
  driver: AcpDriver,
  run: ResolvedRun,
  delivered: AcpStandardDelivery,
): acp.ContentBlock[] {
  return (
    driver.prompt?.(run) ?? (delivered.systemPrompt ? historyPrompt(run) : transcriptPrompt(run))
  );
}

/**
 * A turn the agent ended itself with `spend_limit` naming no account, told as
 * the gateway's refusal (`MODEL_GATEWAY_BUDGET_ACCOUNT`): an agent told the
 * run's grant as its token budget (`ResolvedRun.tokenBudget`) stops short of it, before the
 * gateway would refuse its next call, so the door attributes either stop to
 * what set the grant alike. Only when the run's model access went to the
 * gateway, the one holder of a grant.
 */
function grantStop(result: RunResult, viaGateway: boolean): RunResult {
  if (!viaGateway || result.stopReason !== "spend_limit" || result.spendAccountId !== undefined) {
    return result;
  }
  return { ...result, spendAccountId: MODEL_GATEWAY_BUDGET_ACCOUNT };
}

/**
 * The agent's report of a model call the gateway refused because the run's
 * budget is spent, read from its `session/prompt` error by its driver. Only
 * when the run's model access went to the installation's gateway: an agent
 * on its own provider key may hear the same words for a limit that clears.
 */
function budgetRefusal(
  driver: AcpDriver,
  viaGateway: boolean,
  err: unknown,
): AcpModelFailure | undefined {
  if (!viaGateway) return undefined;
  const failure = driver.modelFailure?.(err);
  return failure && isGatewayBudgetRefusal(failure.status, failure.reason) ? failure : undefined;
}

/**
 * The agent's report of a model call its provider refused for the key, as
 * `ModelAuthError` naming the provider, so the person reads "set a key" rather
 * than the provider's status. Only when the run's model access went to the
 * installation's own providers: the key is then the installation's, so fixing
 * it is the operator's. Behind a gateway a 401 is the gateway's, and an agent
 * that brings its own model holds no key of the installation's.
 */
function keyRefusal(
  driver: AcpDriver,
  run: ResolvedRun,
  viaInstallation: boolean,
  err: unknown,
): ModelAuthError | undefined {
  if (!viaInstallation) return undefined;
  const failure = driver.modelFailure?.(err);
  if (!failure || !isKeyRefusal(failure)) return undefined;
  return new ModelAuthError(getProviderFromModel(run.config.model), { cause: err });
}

/**
 * The agent's report of a failed model call as `ModelCallError`, whose message
 * the chat shows: a sentence chosen by the call's status, never the provider's
 * body. The body is logged here, so an operator still reads what the provider
 * said. `undefined` when the agent reported no model call.
 */
function plainModelFailure(
  run: ResolvedRun,
  failure: AcpModelFailure | undefined,
  err: unknown,
): ModelCallError | undefined {
  if (!failure) return undefined;
  log.warn("[execution] the agent's model call failed", {
    runId: run.runId,
    model: run.config.model,
    status: failure.status,
    ...(failure.kind !== undefined ? { kind: failure.kind } : {}),
    ...(failure.reason !== undefined ? { reason: failure.reason } : {}),
  });
  return new ModelCallError(
    failure.status,
    { model: run.config.model, conversationId: run.conversationId },
    { cause: err },
  );
}

/**
 * Refuse a run whose model's provider the installation did not configure, when
 * its model access goes to the installation's own providers: the agent was
 * turned off from it, so the turn could only fail, and the fix is the
 * operator's, or a run on another model (`ModelProviderNotConfiguredError`).
 */
function assertProviderRouted(
  run: ResolvedRun,
  endpoints: Readonly<Record<string, unknown>>,
): void {
  const provider = getProviderFromModel(run.config.model);
  if (Object.hasOwn(endpoints, provider)) return;
  throw new ModelProviderNotConfiguredError(
    { model: run.config.model, conversationId: run.conversationId },
    provider,
    Object.keys(endpoints).length === 0,
  );
}

/**
 * Whether the provider refused the call's key, as the agent classified it: the
 * agent knows each provider's answer (a 401, Gemini's or xAI's 400), so the
 * runtime reads its `kind` and no status or reason.
 */
function isKeyRefusal(failure: AcpModelFailure): boolean {
  return failure.kind === "auth";
}

/** What the driver read from its agent's response, or nothing for a driver that reads none. */
function outcomeOf(driver: AcpDriver, response: acp.PromptResponse): AcpOutcome {
  return driver.outcome?.(response) ?? {};
}

/**
 * Steps 1 to 3: the projection, the connection, negotiation and the session.
 * Each thing opened pushes its own close onto `cleanup`, so a failure at any
 * step closes exactly what was opened before it.
 */
async function openSession(
  runtimeId: string,
  driver: AcpDriver,
  agentConnection: AcpConnection,
  opts: AcpRuntimeOptions,
  run: ResolvedRun,
  io: RunIO,
  recorder: AcpRunRecorder,
  cleanup: (() => Promise<void>)[],
  link: ConnectionLink,
): Promise<{
  agent: acp.ClientContext;
  sessionId: string;
  projection: ToolProjection;
  delivered: AcpStandardDelivery;
  /** Whether the run's model access went to the installation's gateway. */
  viaGateway: boolean;
  /** Whether it went to the installation's own providers, with its keys. */
  viaInstallation: boolean;
  /** Close the connection, rejecting what is in flight with `reason`. */
  close(reason?: unknown): void;
  /** Stop closing the connection on an abort: the session exists, so an abort cancels its turn. */
  releaseSetupAbort(): void;
}> {
  const signal = run.config.signal;
  const projection = await openToolProjection({
    runId: run.runId,
    router: io.tools,
    tools: run.tools,
    ...(run.config.isToolEligible ? { isToolEligible: run.config.isToolEligible } : {}),
    schemaReads: run.config.schemaReads ?? [],
    historyCallIds: collectToolCallIds(run.messages),
    events: recorder.events,
    signal: run.config.signal,
    maxToolResultSize: run.config.maxToolResultSize,
    ...(run.config.hooks ? { hooks: run.config.hooks } : {}),
    skills: {
      candidates: run.config.connectorSkillCandidates ?? [],
      delivered: run.config.alreadyInjectedConnectorSkills ?? [],
    },
    observer: recorder,
  });
  cleanup.push(() => projection.close());
  const projected = new Set(run.tools.map((t) => t.name));

  const opened = await agentConnection.open(run);
  cleanup.push(() => opened.close());
  link.lost = () => opened.lost?.() ?? false;
  const acpServers = createAcpMcpServers();
  const app = acpServers.serve(clientApp(recorder, driver.toolSurface, projected));
  const connection =
    opened.target instanceof acp.AgentApp ? app.connect(opened.target) : app.connect(opened.target);
  cleanup.push(async () => connection.close());
  // Until the session exists there is no turn to cancel, so an abort closes the
  // connection, which ends every request in flight (a stalled `initialize` too).
  const closeOnAbort = () => connection.close(signal?.reason);
  if (signal?.aborted) closeOnAbort();
  signal?.addEventListener("abort", closeOnAbort, { once: true });
  const releaseSetupAbort = () => signal?.removeEventListener("abort", closeOnAbort);
  cleanup.push(async () => releaseSetupAbort());
  const agent = connection.agent;

  const init = await agent.request(acp.methods.agent.initialize, INITIALIZE).catch((err) => {
    throw signal?.aborted ? err : unreachable(runtimeId, driver, err, opened.busy?.());
  });
  refuseUnadmitted(runtimeId, driver, init);
  const mcpServers = [
    projectionServer(runtimeId, init.agentCapabilities?.mcpCapabilities, projection, acpServers),
  ];
  const capabilities = init.agentCapabilities;
  const systemPrompt = standardSystemPrompt(capabilities, run);
  const modelAccess = await deliverModelAccess(agent, capabilities, run, opts);
  if (modelAccess === "installation") assertProviderRouted(run, opts.providerEndpoints ?? {});
  const sent = delivered(systemPrompt, modelAccess);
  const sessionMeta = driver.sessionMeta?.(run, { mcpServers, delivered: sent });
  const newSession: acp.NewSessionRequest = {
    cwd: opened.cwd,
    mcpServers,
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(sessionMeta ? { _meta: sessionMeta } : {}),
  };
  const { sessionId, configOptions } = await agent.request(
    acp.methods.agent.session.new,
    newSession,
  );
  if (driver.capabilities?.modelProvider) {
    await chooseModel(agent, sessionId, configOptions, run, driver.title ?? runtimeId);
  }
  io.events.emit({
    type: "execution.bound",
    data: { runId: run.runId, runtime: runtimeId, runtimeSessionId: sessionId },
  });
  await driver.prepareSession?.(
    { request: (method, params) => agent.request(method, params) },
    sessionId,
    run,
  );
  return {
    agent,
    sessionId,
    projection,
    delivered: sent,
    viaGateway: modelAccess === "gateway",
    viaInstallation: modelAccess === "installation",
    close: (reason) => connection.close(reason),
    releaseSetupAbort,
  };
}

/**
 * The projection as an `acp` MCP server on the agent's own connection, so
 * nothing listens. An agent that takes no `acp` server is refused: it runs
 * behind the bridge, which serves the server to it on its own host (ADR-0057).
 */
function projectionServer(
  runtimeId: string,
  mcp: acp.McpCapabilities | null | undefined,
  projection: ToolProjection,
  acpServers: AcpMcpServers,
): acp.McpServer {
  if (mcp?.acp) return acpServers.declare(PROJECTION_SERVER_NAME, projection.channel());
  throw new Error(
    `ACP agent ${runtimeId} takes no acp MCP server: it runs behind the bridge (ADR-0057)`,
  );
}

function clientApp(
  recorder: AcpRunRecorder,
  toolSurface: AcpDriver["toolSurface"],
  projected: Set<string>,
): acp.ClientApp {
  return acp
    .client({ name: "nimblebrain" })
    .onNotification(acp.methods.client.session.update, (ctx) => recorder.update(ctx.params.update))
    .onRequest(acp.methods.client.session.requestPermission, (ctx) => {
      const allow =
        toolSurface === "projection" || isProjectedToolCall(ctx.params.toolCall, projected);
      log.debug("execution", `[acp] permission ${allow ? "allowed" : "rejected"}`, {
        toolCallId: ctx.params.toolCall.toolCallId,
      });
      const option = ctx.params.options.find((o) =>
        allow ? o.kind === "allow_once" : o.kind === "reject_once",
      );
      if (!option) return { outcome: { outcome: "cancelled" as const } };
      return { outcome: { outcome: "selected" as const, optionId: option.optionId } };
    });
}

/**
 * Whether a permission request's title names a tool the projection serves: the
 * tool's name, or the name after a separator (agents prefix a server name).
 * Best effort, for an agent that has tools of its own: ACP names a tool call
 * only by a free-text title.
 */
function isProjectedToolCall(toolCall: acp.ToolCallUpdate, projected: Set<string>): boolean {
  const title = toolCall.title ?? "";
  for (const name of projected) {
    if (title === name || title.endsWith(`__${name}`) || title.endsWith(`/${name}`)) return true;
  }
  return false;
}

/**
 * Ask the agent about itself on a connection of its own, with no run: the name
 * and version it gives at `initialize` (ACP's `agentInfo`), what else it says
 * there, read by its driver, and whether its driver admits it. Rejects as
 * `agent_unreachable` when the worker does not answer; an agent its driver
 * refuses answered, so the probe resolves with the refusal.
 */
async function probeOverAcp(
  runtimeId: string,
  driver: AcpDriver,
  agentConnection: AcpConnection,
): Promise<RuntimeDescription> {
  let opened: Awaited<ReturnType<AcpConnection["open"]>> | undefined;
  let connection: ReturnType<acp.ClientApp["connect"]> | undefined;
  try {
    opened = await agentConnection.open();
    const app = acp.client({ name: "nimblebrain" });
    connection =
      opened.target instanceof acp.AgentApp
        ? app.connect(opened.target)
        : app.connect(opened.target);
    const init = await connection.agent
      .request(acp.methods.agent.initialize, INITIALIZE)
      .catch((err: unknown) => {
        throw unreachable(runtimeId, driver, err, opened?.busy?.());
      });
    const described: RuntimeDescription = {
      ...agentInfoOf(init),
      ...(driver.describe?.(init) ?? {}),
    };
    const refusal = refusalOf(runtimeId, driver, init);
    return refusal ? { ...described, refusal } : described;
  } catch (err) {
    throw err instanceof AgentRuntimeError
      ? err
      : unreachable(runtimeId, driver, err, opened?.busy?.());
  } finally {
    connection?.close();
    await opened?.close().catch(() => {});
  }
}

/**
 * Refuse an agent its driver cannot drive, before any session opens, as the
 * named error the chat shows. The agent answered, so it is not unreachable.
 */
function refuseUnadmitted(
  runtimeId: string,
  driver: AcpDriver,
  init: acp.InitializeResponse,
): void {
  const refusal = refusalOf(runtimeId, driver, init);
  if (!refusal) return;
  log.warn("[execution] the agent cannot be driven", {
    runtime: runtimeId,
    refusal: refusal.reason,
  });
  throw new AgentRuntimeError("agent_contract_mismatch", refusal.message);
}

/** Why the driver will not drive the agent that answered, and how a run refused for it reads. */
function refusalOf(
  runtimeId: string,
  driver: AcpDriver,
  init: acp.InitializeResponse,
): RuntimeDescription["refusal"] {
  const reason = driver.admit?.(init);
  if (!reason) return undefined;
  const name = driver.title ?? runtimeId;
  return {
    reason,
    message: `${name} can't run this turn: ${reason}. Deploy the agent release this runtime was tested with.`,
  };
}

/** Longest agent name or version a description carries: the agent's own text, shown to a person. */
const MAX_AGENT_INFO_CHARS = 80;

/** The agent as it names itself at `initialize`, ACP's `agentInfo`, when it gives both fields. */
function agentInfoOf(init: acp.InitializeResponse): Pick<RuntimeDescription, "agent"> {
  const text = (value: unknown) =>
    typeof value === "string" && value.trim()
      ? value.trim().slice(0, MAX_AGENT_INFO_CHARS)
      : undefined;
  const name = text(init.agentInfo?.name);
  const version = text(init.agentInfo?.version);
  return name && version ? { agent: { name, version } } : {};
}

/**
 * The run's failure when the worker never answered `initialize`: every worker
 * stayed at its session cap (`busy`), the network refused it, or the
 * connection broke before an answer. An agent that answered with an error
 * reached us, so that error stands as it is.
 */
function unreachable(runtimeId: string, driver: AcpDriver, err: unknown, busy = false): unknown {
  if (err instanceof acp.RequestError) return err;
  if (busy) {
    log.warn("[execution] every agent worker stayed at its session cap", { runtime: runtimeId });
    return new AgentRuntimeError("agent_busy", AGENT_BUSY_MESSAGE, { cause: err });
  }
  const name = driver.title ?? runtimeId;
  return new AgentRuntimeError(
    "agent_unreachable",
    `${name} isn't answering.${driver.unreachableFix ? ` ${driver.unreachableFix}` : ""}`,
    { cause: err },
  );
}

/** A failure the agent classified, as the named error the chat shows, or `undefined`. */
function agentFailureOf(driver: AcpDriver, err: unknown): AgentRuntimeError | undefined {
  const failure = driver.agentFailure?.(err);
  return failure
    ? new AgentRuntimeError(`agent_${failure.code}`, failure.message, { cause: err })
    : undefined;
}
