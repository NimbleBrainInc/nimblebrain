/**
 * The driver for a vendor's own agent CLI (Claude Code, Codex) run as a worker
 * on the person's machine by the `nimblebrain` CLI (`npx nimblebrain use`,
 * `packages/cli/src/subscription/`), signed in to their subscription. The CLI
 * calls its vendor with its own login, so:
 *
 * - It takes no model credential and no gateway route: the run's spend is the
 *   subscription's, which nothing here can cap, so the door gives it no spend
 *   gate and sends a budgeted run to the native engine (ADR-0062).
 * - It reports each model call under a name the catalog does not price
 *   (`<cli>-subscription:<model>`), so the ledger counts tokens at $0.
 * - Claude Code's only tools are the run's projection; Codex keeps a read-only
 *   shell it cannot switch off, so it is `mixed` and runs only under the dev
 *   identity provider, on one person's machine.
 */

import type { RuntimeDescription, RuntimeModel } from "../../types.ts";
import type { AcpAgentFailure, AcpDriver, AcpOutcome, ReportedModelCall } from "../driver.ts";

/** The worker's response key: every model call of the turn. */
export const SUBSCRIPTION_USAGE_META_KEY = "nimblebrain-subscription/usage";
/** The worker's `initialize` key: the plan its CLI is signed in to (`Claude Max`). */
export const SUBSCRIPTION_PLAN_META_KEY = "nimblebrain-subscription/plan";
/** The worker's `initialize` key: the model its turns run on, as a person names it (`Sonnet`). */
export const SUBSCRIPTION_MODEL_META_KEY = "nimblebrain-subscription/model";
/**
 * The worker's `initialize` key: the models a session may choose,
 * `[{id, name}]`, its own first. Each `id` is a value of the session's
 * `model` config option, which the runtime sets per run (`acp/standard-fields.ts`).
 */
export const SUBSCRIPTION_MODELS_META_KEY = "nimblebrain-subscription/models";
/** The `session/new` key that marks the door's own model work: `{ purpose: "internal" }`. */
export const SUBSCRIPTION_SESSION_META_KEY = "nimblebrain-subscription/session";
/** The worker's `session/prompt` error key: why the turn failed, `{ code, message }`. */
export const SUBSCRIPTION_FAILURE_META_KEY = "nimblebrain-subscription/failure";

const SUBSCRIPTION_CLIS: Record<
  "claude-code" | "codex",
  { readonly title: string; readonly useCommand?: string }
> = {
  "claude-code": { title: "Claude Code", useCommand: "npx nimblebrain use claude" },
  codex: { title: "Codex" },
};

export type SubscriptionCli = keyof typeof SUBSCRIPTION_CLIS;

/** The `ownModel` prefix for a subscription CLI (`claude-code-subscription`). */
export function subscriptionOwnModel(cli: SubscriptionCli): string {
  return `${cli}-subscription`;
}

/**
 * If `model` is named under a subscription CLI's own model
 * (`claude-code-subscription:opus`), return that CLI's name, model id, and the
 * `use` command pinned to that model when the CLI exposes a session model
 * option; otherwise `undefined`.
 */
export function parseSubscriptionModel(model: string):
  | {
      cli: SubscriptionCli;
      ownModel: string;
      modelId: string;
      title: string;
      useCommand?: string;
    }
  | undefined {
  for (const [cli, info] of Object.entries(SUBSCRIPTION_CLIS) as [
    SubscriptionCli,
    (typeof SUBSCRIPTION_CLIS)[SubscriptionCli],
  ][]) {
    const ownModel = subscriptionOwnModel(cli);
    if (model.startsWith(`${ownModel}:`) && model.length > ownModel.length + 1) {
      const modelId = model.slice(ownModel.length + 1);
      return {
        cli,
        ownModel,
        modelId,
        title: info.title,
        ...(info.useCommand ? { useCommand: useModelCommand(info.useCommand, modelId) } : {}),
      };
    }
  }
  return undefined;
}

export function createSubscriptionCliDriver(cli: SubscriptionCli): AcpDriver {
  const info = SUBSCRIPTION_CLIS[cli];
  return {
    title: info.title,
    // The worker is the `nimblebrain` CLI's; `up` starts it again.
    unreachableFix:
      "Start it on this machine with `npx nimblebrain up`, then send your message again.",
    modelUnavailableFix: (model, isConversation) => {
      if (info.useCommand) {
        const id = parseSubscriptionModel(model)?.modelId ?? model;
        return `Run \`${useModelCommand(info.useCommand, id)}\`, or start a new conversation.`;
      }
      return isConversation ? "Start a new conversation." : "Update the run's model.";
    },
    displayModelId: (model) => parseSubscriptionModel(model)?.modelId ?? model,
    capabilities: { spendGate: false, ownModel: subscriptionOwnModel(cli) },
    toolSurface: cli === "claude-code" ? "projection" : "mixed",
    outcome: subscriptionOutcome,
    describe: subscriptionDescription,
    // The door's own model work runs on the worker's fast model with no tool
    // connection; a turn carries no marker.
    sessionMeta: (run) =>
      run.internal ? { [SUBSCRIPTION_SESSION_META_KEY]: { purpose: "internal" } } : {},
    agentFailure: subscriptionFailure,
  };
}

/** The plan the worker says its CLI bills, its model, and the models it offers, from its `initialize` answer. */
export function subscriptionDescription(init: {
  _meta?: Record<string, unknown> | null;
}): RuntimeDescription {
  const text = (key: string) => {
    const value = init._meta?.[key];
    return typeof value === "string" && value.trim() ? value.trim().slice(0, 60) : undefined;
  };
  const plan = text(SUBSCRIPTION_PLAN_META_KEY);
  const model = text(SUBSCRIPTION_MODEL_META_KEY);
  const listed = init._meta?.[SUBSCRIPTION_MODELS_META_KEY];
  const models = Array.isArray(listed) ? listed.filter(isRuntimeModel).slice(0, 20) : [];
  return {
    ...(plan ? { plan } : {}),
    ...(model ? { model } : {}),
    ...(models.length > 0 ? { models } : {}),
  };
}

/** A listed model the composer can show: a `provider:model` id and a short name. */
function isRuntimeModel(value: unknown): value is RuntimeModel {
  const m = value as Partial<RuntimeModel> | null;
  return (
    typeof m?.id === "string" &&
    /^[a-z0-9-]+:[A-Za-z0-9][A-Za-z0-9._:-]*(\[[A-Za-z0-9]+\])?$/.test(m.id) &&
    typeof m.name === "string" &&
    m.name.trim().length > 0 &&
    m.name.length <= 60
  );
}

/** Why the worker says the turn failed, from its `session/prompt` error's `data`. */
export function subscriptionFailure(err: unknown): AcpAgentFailure | undefined {
  const data = (err as { data?: unknown } | null)?.data;
  if (!data || typeof data !== "object") return undefined;
  const failure = (data as Record<string, unknown>)[SUBSCRIPTION_FAILURE_META_KEY] as
    | { code?: unknown; message?: unknown }
    | undefined;
  if (typeof failure?.code !== "string" || !/^[a-z_]{1,32}$/.test(failure.code)) return undefined;
  if (typeof failure.message !== "string" || !failure.message.trim()) return undefined;
  return { code: failure.code, message: failure.message.trim().slice(0, 500) };
}

export function subscriptionOutcome(response: {
  _meta?: Record<string, unknown> | null;
}): AcpOutcome {
  const usage = response._meta?.[SUBSCRIPTION_USAGE_META_KEY] as { calls?: unknown } | undefined;
  const calls = Array.isArray(usage?.calls) ? usage.calls.filter(isReportedCall) : undefined;
  return calls && calls.length > 0 ? { calls } : {};
}

function isReportedCall(value: unknown): value is ReportedModelCall {
  const c = value as Partial<ReportedModelCall> | null;
  return (
    typeof c?.model === "string" &&
    c.purpose === "turn" &&
    typeof c.usage?.inputTokens === "number" &&
    typeof c.usage.outputTokens === "number"
  );
}

function useModelCommand(baseCommand: string, modelId: string): string {
  return `${baseCommand} --model ${shellArg(modelId)}`;
}

function shellArg(arg: string): string {
  return /^[A-Za-z0-9._:/@-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`;
}
