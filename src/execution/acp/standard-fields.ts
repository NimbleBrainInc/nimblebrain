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
 * - the session's `model` config option (`category: "model"`): set to the
 *   run's model with `session/set_config_option` (`chooseModel`).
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
 * provider's own API, which for xAI, Nebius, GreenPT and Cloudflare is OpenAI's.
 */
const GATEWAY_PROTOCOL: Record<(typeof MODEL_PROVIDERS)[number], acp.LlmProtocol> = {
  anthropic: "anthropic",
  openai: "openai",
  google: "gemini",
  xai: "openai",
  nebius: "openai",
  greenpt: "openai",
  cloudflare: "openai",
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

/** What went by ACP's own fields, for the driver to leave out of its `_meta`. */
export function delivered(
  systemPrompt: acp.SystemPrompt | undefined,
  modelAccess: boolean,
): AcpStandardDelivery {
  return { systemPrompt: systemPrompt !== undefined, modelAccess };
}

/**
 * Run the session on the run's model through its `model` config option. An
 * agent that offers no such option runs its own model, and so does an internal
 * run. An agent that offers one runs the run's model or the run fails with
 * `agent_model_unavailable`: when it does not list that model (only an agent
 * that brings its own model, `ownModel`; any other keeps its own, since its
 * option names models the run's catalog does not), refuses it, or keeps
 * another one current.
 */
export async function chooseModel(
  agent: Pick<acp.ClientContext, "request">,
  sessionId: string,
  configOptions: acp.SessionConfigOption[] | null | undefined,
  run: ResolvedRun,
  agentName: string,
  ownModel: boolean,
): Promise<void> {
  if (run.internal) return;
  const option = configOptions?.find(
    (o): o is Extract<acp.SessionConfigOption, { type: "select" }> =>
      o.category === "model" && o.type === "select",
  );
  const model = run.config.model;
  if (!option || option.currentValue === model) return;
  const values = option.options.flatMap((o) =>
    "value" in o ? [o.value] : o.options.map((v) => v.value),
  );
  if (!values.includes(model)) {
    if (!ownModel) return;
    throw modelUnavailable(run, `${agentName} does not offer model "${model}".`);
  }
  let current: string | undefined;
  try {
    const response = await agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId,
      configId: option.id,
      value: model,
    });
    const updated = response.configOptions?.find((o) => o.id === option.id);
    current = updated?.type === "select" ? updated.currentValue : undefined;
  } catch (err) {
    if (run.config.signal?.aborted) throw err;
    throw modelUnavailable(run, `${agentName} refused model "${model}".`, err);
  }
  if (current !== model) {
    throw modelUnavailable(run, `${agentName} kept model "${current}" instead of "${model}".`);
  }
}

function modelUnavailable(run: ResolvedRun, reason: string, cause?: unknown): AgentRuntimeError {
  const fix = run.conversationId
    ? "Start a new conversation to pick a model it offers."
    : "Change the run's model to one it offers.";
  return new AgentRuntimeError(
    "agent_model_unavailable",
    `${reason} ${fix}`,
    cause === undefined ? undefined : { cause },
  );
}
