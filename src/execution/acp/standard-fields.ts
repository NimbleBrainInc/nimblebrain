/**
 * ACP's standard fields for what a run hands an agent beyond its tools, used
 * for any agent that advertises them, so a driver carries only what ACP has no
 * field for (both fields are unstable in the spec):
 *
 * - `systemPrompt` on `session/new` (`sessionCapabilities.systemPrompt`): the
 *   door's system prompt, as `override` when the agent takes it, else `append`.
 * - `providers/*` (`agentCapabilities.providers`): the runtime is the one
 *   source of an agent's model access. With a gateway, every provider the
 *   agent lists that the gateway serves, in a protocol the agent supports for
 *   it, is routed to its path on the gateway with the run's model credential
 *   as its one header. Without one, every provider the agent lists that the
 *   installation configured is routed to that provider's own endpoint with the
 *   installation's key in its header (`providerEndpoints`,
 *   `src/model/registry.ts`). Any other provider is turned off, so the agent
 *   never calls a provider on keys of its own; a run whose agent requires a
 *   provider the runtime cannot route is refused.
 * - the session's `model` config option (`category: "model"`): set to the
 *   run's model with `session/set_config_option` (`chooseModel`).
 *
 * The credential and the installation's keys travel only to the agent, as
 * headers it presents to the gateway or the provider; they are never logged.
 */

import * as acp from "@agentclientprotocol/sdk/unstable";
import {
  type MODEL_PROVIDERS,
  modelGatewayBaseURL,
  type ProviderEndpoint,
} from "../../model/registry.ts";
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

/**
 * The protocol each of the installation's own providers speaks at its own
 * endpoint: the gateway's, plus a local model server, which speaks OpenAI's.
 */
const DIRECT_PROTOCOL: Record<string, acp.LlmProtocol> = { ...GATEWAY_PROTOCOL, local: "openai" };

/**
 * Where a run's model access comes from: the installation's gateway, or, with
 * none, the installation's own providers (`providerEndpoints`). An agent is
 * routed to one of them and nothing else.
 */
export interface ModelAccessSource {
  modelGateway?: string;
  providerEndpoints?: Readonly<Record<string, ProviderEndpoint>>;
}

/** Which way a run's model access went, when it went by `providers/*`. */
export type ModelAccessRoute = "gateway" | "installation";

/** Where one provider's calls go: its protocol, base URL and headers. */
type Route = { apiType: acp.LlmProtocol; baseUrl: string; headers: Record<string, string> };

function protocolOf(table: Record<string, acp.LlmProtocol>, id: string) {
  return Object.hasOwn(table, id) ? table[id] : undefined;
}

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
 * Route the agent's providers by `providers/*`, when the agent takes it: to
 * the gateway with the run's credential when the installation has a gateway
 * (and the run a credential), else to the installation's own providers with
 * their keys. Resolves which way the run's model access went, or `undefined`
 * when it went neither way (an agent that does not take `providers/*`, a
 * gateway run with no credential, or a runtime given no source).
 */
export async function deliverModelAccess(
  agent: Pick<acp.ClientContext, "request">,
  capabilities: AgentCapabilities,
  run: ResolvedRun,
  source: ModelAccessSource,
): Promise<ModelAccessRoute | undefined> {
  if (!capabilities?.providers) return undefined;
  const { modelGateway, providerEndpoints } = source;
  let routeFor: (providerId: string) => Route | undefined;
  let route: ModelAccessRoute;
  let where: string;
  if (modelGateway) {
    const credential = run.modelCredential;
    if (!credential) return undefined;
    route = "gateway";
    where = "the installation's gateway does not serve";
    routeFor = (providerId) => {
      const apiType = protocolOf(GATEWAY_PROTOCOL, providerId);
      return apiType
        ? {
            apiType,
            baseUrl: modelGatewayBaseURL(modelGateway, providerId),
            headers: { Authorization: `Bearer ${credential}` },
          }
        : undefined;
    };
  } else if (providerEndpoints) {
    route = "installation";
    where = "the installation has not configured";
    routeFor = (providerId) => {
      const apiType = protocolOf(DIRECT_PROTOCOL, providerId);
      const endpoint = Object.hasOwn(providerEndpoints, providerId)
        ? providerEndpoints[providerId]
        : undefined;
      return apiType && endpoint
        ? { apiType, baseUrl: endpoint.baseURL, headers: { ...endpoint.headers } }
        : undefined;
    };
  } else {
    return undefined;
  }
  const { providers } = await agent.request(acp.methods.agent.providers.list, {});
  for (const { providerId, supported, required } of providers) {
    const target = routeFor(providerId);
    if (target && supported.includes(target.apiType)) {
      await agent.request(acp.methods.agent.providers.set, { providerId, ...target });
    } else if (required) {
      throw new Error(
        `the agent requires provider "${providerId}", which ${where} in a protocol the agent supports for it`,
      );
    } else {
      await agent.request(acp.methods.agent.providers.disable, { providerId });
    }
  }
  return route;
}

/** What went by ACP's own fields, for the driver to leave out of its `_meta`. */
export function delivered(
  systemPrompt: acp.SystemPrompt | undefined,
  modelAccess: ModelAccessRoute | undefined,
): AcpStandardDelivery {
  return { systemPrompt: systemPrompt !== undefined, modelAccess: modelAccess !== undefined };
}

/**
 * Run the session on the run's model through its `model` config option, for an
 * agent whose driver declares the provider it runs (`modelProvider`): the value
 * is the run's catalog id (`anthropic:claude-opus-5-5`), and the option's listed
 * values are not consulted. The agent decides, and the run fails with
 * `agent_model_unavailable` when it offers no such option (a worker older than
 * its driver), refuses the model, or keeps another current. An internal run
 * keeps the agent's own model.
 */
export async function chooseModel(
  agent: Pick<acp.ClientContext, "request">,
  sessionId: string,
  configOptions: acp.SessionConfigOption[] | null | undefined,
  run: ResolvedRun,
  agentName: string,
): Promise<void> {
  if (run.internal) return;
  const option = configOptions?.find(
    (o): o is Extract<acp.SessionConfigOption, { type: "select" }> =>
      o.category === "model" && o.type === "select",
  );
  const model = run.config.model;
  if (!option) {
    throw modelUnavailable(run, `${agentName} does not let a session choose its model; update it.`);
  }
  if (option.currentValue === model) return;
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
