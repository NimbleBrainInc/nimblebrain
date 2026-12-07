/**
 * ACP's standard fields for what a run hands an agent beyond its tools, used
 * for any agent that advertises them, so a driver carries only what ACP has no
 * field for (both fields are unstable in the spec):
 *
 * - `systemPrompt` on `session/new` (`sessionCapabilities.systemPrompt`): the
 *   door's system prompt, as `override` when the agent takes it, else `append`.
 * - `providers/*` (`agentCapabilities.providers`): every provider the agent
 *   lists that the installation's gateway serves, in a protocol the agent
 *   supports for it, is routed to its path on the gateway with that protocol
 *   and the run's model credential as its one header. Any other provider is
 *   turned off, so the agent's model calls reach the gateway or nothing; a run
 *   whose agent requires a provider the gateway cannot serve is refused.
 *   Only with a gateway and a credential: without them the agent
 *   calls its providers as it is configured (a developer's machine).
 * - `session/set_config_option` on the session's `model` option, when the
 *   door asks the agent to run a pinned model (`chooseModel`).
 *
 * The credential travels only to the agent, as a header it presents to the
 * gateway; it is never logged.
 */

import * as acp from "@agentclientprotocol/sdk/unstable";
import { type MODEL_PROVIDERS, modelGatewayBaseURL } from "../../model/registry.ts";
import { AgentRuntimeError } from "../agent-runtime-error.ts";
import type { ResolvedRun } from "../types.ts";
import type { AcpStandardDelivery } from "./driver.ts";

type AgentCapabilities = acp.InitializeResponse["agentCapabilities"];

/**
 * The protocol (ACP `apiType`) the gateway speaks at each provider's path: the
 * provider's own API, which for xAI, Nebius and GreenPT is OpenAI's.
 */
const GATEWAY_PROTOCOL: Record<(typeof MODEL_PROVIDERS)[number], acp.LlmProtocol> = {
  anthropic: "anthropic",
  openai: "openai",
  google: "gemini",
  xai: "openai",
  nebius: "openai",
  greenpt: "openai",
};

/** The run's system prompt in ACP's field, when the agent takes it and there is one. */
export function standardSystemPrompt(
  capabilities: AgentCapabilities,
  run: ResolvedRun,
): acp.SystemPrompt | undefined {
  const takes = capabilities?.sessionCapabilities?.systemPrompt;
  if (!takes || !run.system) return undefined;
  return {
    mode: takes.mode?.override ? "override" : "append",
    content: [{ type: "text", text: run.system }],
  };
}

/**
 * Route the agent's providers to the gateway with the run's credential, when
 * the agent takes `providers/*` and the run has a gateway and a credential.
 * Resolves whether the run's model access went this way.
 */
export async function deliverModelAccess(
  agent: Pick<acp.ClientContext, "request">,
  capabilities: AgentCapabilities,
  run: ResolvedRun,
  modelGateway: string | undefined,
): Promise<boolean> {
  if (!capabilities?.providers || !modelGateway || !run.modelCredential) return false;
  const { providers } = await agent.request(acp.methods.agent.providers.list, {});
  for (const provider of providers) {
    const { providerId, supported, required } = provider;
    const apiType = Object.hasOwn(GATEWAY_PROTOCOL, providerId)
      ? GATEWAY_PROTOCOL[providerId as keyof typeof GATEWAY_PROTOCOL]
      : undefined;
    if (apiType && supported.includes(apiType)) {
      await agent.request(acp.methods.agent.providers.set, {
        providerId,
        apiType,
        baseUrl: modelGatewayBaseURL(modelGateway, providerId),
        headers: { Authorization: `Bearer ${run.modelCredential}` },
      });
    } else if (required) {
      throw new Error(
        `the agent requires provider "${providerId}", which the installation's gateway does not serve in a protocol the agent supports for it`,
      );
    } else {
      await agent.request(acp.methods.agent.providers.disable, { providerId });
    }
  }
  return true;
}

export interface ChooseModelContext {
  /** Human-readable agent name (`Claude Code`, or the runtime id). */
  agentName: string;
  /**
   * True when the runtime brings its own model and the door did not set
   * `useOwnModel`: the run explicitly pinned one of this runtime's models, so
   * an agent offering no `model` option or not listing that model must fail
   * rather than run its own.
   */
  required: boolean;
  /** Actionable fix sentence for a person when the pinned model is unavailable. */
  fix?: (model: string, isConversation: boolean) => string;
  /** How to format a model id in user-facing error messages. Defaults to the raw id. */
  displayModelId?: (model: string) => string;
}

/**
 * Run the session on the run's pinned model via ACP's `model` session config
 * option (`category: "model"`, a select). When `run.internal` or
 * `run.useOwnModel` is set, the door has chosen the agent's own model and this
 * is a no-op. When `ctx.required` is false and the agent offers no `model`
 * option or does not list the run's model, the agent keeps its own model and
 * this returns `false`. Otherwise the pinned model must be current or listed
 * and accepted by `session/set_config_option`, or the run fails with
 * `AgentRuntimeError` (`agent_model_unavailable`) rather than silently running
 * on another model. Resolves whether it changed the option.
 */
export async function chooseModel(
  agent: Pick<acp.ClientContext, "request">,
  sessionId: string,
  configOptions: acp.SessionConfigOption[] | null | undefined,
  run: ResolvedRun,
  ctx: ChooseModelContext,
): Promise<boolean> {
  if (run.internal || run.useOwnModel) return false;
  const label = (model: string) => ctx.displayModelId?.(model) ?? model;
  const option = configOptions?.find((o) => o.category === "model" && o.type === "select");
  if (option?.type !== "select") {
    if (!ctx.required) return false;
    throw modelUnavailableError(
      ctx,
      run,
      `${ctx.agentName} does not offer model "${label(run.config.model)}".`,
    );
  }
  if (option.currentValue === run.config.model) return false;
  const values = option.options.flatMap((o) =>
    "value" in o ? [o.value] : o.options.map((v) => v.value),
  );
  if (!values.includes(run.config.model)) {
    if (!ctx.required) return false;
    throw modelUnavailableError(
      ctx,
      run,
      `${ctx.agentName} does not offer model "${label(run.config.model)}".`,
    );
  }
  let response: acp.SetSessionConfigOptionResponse;
  try {
    response = await agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId,
      configId: option.id,
      value: run.config.model,
    });
  } catch (err) {
    if (run.config.signal?.aborted) throw err;
    throw modelUnavailableError(
      ctx,
      run,
      `${ctx.agentName} refused model "${label(run.config.model)}".`,
      err,
    );
  }
  const updated = response.configOptions?.find(
    (o): o is Extract<acp.SessionConfigOption, { type: "select" }> =>
      o.id === option.id && o.type === "select",
  );
  if (updated?.currentValue !== run.config.model) {
    throw modelUnavailableError(
      ctx,
      run,
      `${ctx.agentName} kept model "${label(updated?.currentValue ?? option.currentValue)}" instead of "${label(run.config.model)}".`,
    );
  }
  return true;
}

function modelUnavailableError(
  ctx: ChooseModelContext,
  run: ResolvedRun,
  reason: string,
  cause?: unknown,
): AgentRuntimeError {
  const fix = ctx.fix?.(run.config.model, run.conversationId !== null);
  return new AgentRuntimeError(
    "agent_model_unavailable",
    fix ? `${reason} ${fix}` : reason,
    cause !== undefined ? { cause } : undefined,
  );
}

/** What went by ACP's own fields, for the driver to leave out of its `_meta`. */
export function delivered(
  systemPrompt: acp.SystemPrompt | undefined,
  modelAccess: boolean,
): AcpStandardDelivery {
  return { systemPrompt: systemPrompt !== undefined, modelAccess };
}
