/**
 * The ACP agent the runtime dials: one turn per session, run by the backend
 * CLI. The runtime owns the conversation, so a session keeps nothing between
 * turns; each prompt carries the whole turn.
 */

import { randomUUID } from "node:crypto";
import * as acp from "@agentclientprotocol/sdk/unstable";
import { FAILURE_META_KEY, type FailureCode, TurnFailed } from "./backends/failure.ts";
import {
  type Backend,
  BackendRefused,
  type Refusal,
  type SessionPurpose,
  type TurnInput,
} from "./backends/types.ts";
import type { Bridge } from "./bridge.ts";
import { log } from "./log.ts";

/** The response key the runtime's driver reads each model call from. */
export const USAGE_META_KEY = "nimblebrain-subscription/usage";
/** The `initialize` key the runtime's driver reads the plan from, for the composer: "Claude Max". */
export const PLAN_META_KEY = "nimblebrain-subscription/plan";
/** The `initialize` key the runtime reads the turn model from, as a person reads it: "Sonnet". */
export const MODEL_META_KEY = "nimblebrain-subscription/model";
/**
 * The `initialize` key the runtime reads the models a session may choose from,
 * `[{id, name}]` with the worker's own first, so the composer can list them
 * before any session exists. Each `id` is the value of the session's `model`
 * config option.
 */
export const MODELS_META_KEY = "nimblebrain-subscription/models";
/** The session config option that chooses a session's model (ACP `category: "model"`). */
export const MODEL_OPTION = "model";
/**
 * The `session/new` key that says what a session is for: `{purpose: "internal"}`
 * for the door's own model work (a title, a summary); absent is a normal turn.
 */
export const SESSION_META_KEY = "nimblebrain-subscription/session";
export const AGENT_VERSION = "0.1.0";

interface Session {
  system?: string;
  purpose: SessionPurpose;
  /** The session's bridge to its NimbleBrain tools; none for an internal session. */
  mcpUrl?: string;
  /** The model the session chose, as the CLI takes it; absent, the worker's own. */
  model?: string;
  release(): void;
  turn?: AbortController;
}

/**
 * `plan` is the short name the sign-in check read at start ("Claude Max",
 * "ChatGPT"); the runtime shows it beside the CLI's name.
 */
export function createWorkerAgent(backend: Backend, bridge: Bridge, plan?: string): acp.AgentApp {
  const sessions = new Map<string, Session>();
  // Each choice by its option value (`claude-code-subscription:opus`) and the id its CLI takes.
  const models = (backend.models ?? []).map((m) => ({
    value: modelOptionValue(backend, m.id),
    cliId: m.id,
    name: m.name,
  }));
  /** The session's `model` option, at the model it runs on; none when the backend offers no choice. */
  const configOptions = (session: Session): acp.SessionConfigOption[] => {
    const current = models.find((m) => m.cliId === session.model) ?? models[0];
    if (!current) return [];
    return [
      {
        id: MODEL_OPTION,
        name: "Model",
        category: "model",
        type: "select",
        currentValue: current.value,
        options: models.map((m) => ({ value: m.value, name: m.name })),
      },
    ];
  };
  const closeSession = (id: string) => {
    const session = sessions.get(id);
    sessions.delete(id);
    session?.turn?.abort();
    session?.release();
  };
  return acp
    .agent({ name: `nimblebrain-subscription-${backend.id}` })
    .onRequest(acp.methods.agent.initialize, () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: { embeddedContext: true },
        mcpCapabilities: { acp: true, http: false },
        ...(backend.takesSystemPrompt
          ? { sessionCapabilities: { systemPrompt: { mode: { override: {} } } } }
          : {}),
      },
      agentInfo: { name: `nimblebrain-subscription-${backend.id}`, version: AGENT_VERSION },
      ...(plan || backend.modelLabel || models.length > 0
        ? {
            _meta: {
              ...(plan ? { [PLAN_META_KEY]: plan } : {}),
              ...(backend.modelLabel ? { [MODEL_META_KEY]: backend.modelLabel } : {}),
              ...(models.length > 0
                ? { [MODELS_META_KEY]: models.map((m) => ({ id: m.value, name: m.name })) }
                : {}),
            },
          }
        : {}),
    }))
    .onRequest(acp.methods.agent.session.new, (ctx) => {
      const purpose = sessionPurpose(ctx.params._meta);
      const sessionId = randomUUID();
      const system = ctx.params.systemPrompt?.content
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("\n\n");
      const extra = system ? { system } : {};
      // The door's own work calls no tool, so it gets no bridge, whatever servers it names.
      if (purpose === "internal") {
        sessions.set(sessionId, { purpose, release: () => {}, ...extra });
        return { sessionId };
      }
      const server = ctx.params.mcpServers.find((s) => "type" in s && s.type === "acp");
      if (!server || !("serverId" in server)) {
        throw acp.RequestError.invalidParams(undefined, "the session names no acp MCP server");
      }
      const { url, release } = bridge.bind(ctx.client, server.serverId);
      const session: Session = { purpose, mcpUrl: url, release, ...extra };
      sessions.set(sessionId, session);
      const options = configOptions(session);
      return options.length > 0 ? { sessionId, configOptions: options } : { sessionId };
    })
    .onRequest(acp.methods.agent.session.setConfigOption, (ctx) => {
      const session = sessions.get(ctx.params.sessionId);
      if (!session) throw acp.RequestError.invalidParams(undefined, "unknown session");
      // An internal session runs on the fast model and offered no option.
      const chosen =
        session.purpose === "turn" && ctx.params.configId === MODEL_OPTION && "value" in ctx.params
          ? models.find((m) => m.value === ctx.params.value)
          : undefined;
      if (!chosen) {
        throw acp.RequestError.invalidParams(
          undefined,
          `no session option ${ctx.params.configId} takes ${String(ctx.params.value)}`,
        );
      }
      session.model = chosen.cliId;
      return { configOptions: configOptions(session) };
    })
    .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
      const session = sessions.get(ctx.params.sessionId);
      if (!session) throw acp.RequestError.invalidParams(undefined, "unknown session");
      session.turn?.abort();
      const turn = new AbortController();
      session.turn = turn;
      const started = performance.now();
      log(`${RUN_NAMES[session.purpose]} started on ${backend.label}`);
      try {
        const result = await backend.run({
          prompt: promptText(ctx.params.prompt),
          ...sessionInput(session),
          signal: turn.signal,
          emit: (update) =>
            void ctx.client
              .notify(acp.methods.client.session.update, {
                sessionId: ctx.params.sessionId,
                update,
              })
              .catch(() => {}),
        });
        const u = result.usage;
        log(
          `turn ${result.stopReason} in ${Math.round(performance.now() - started)}ms: ${u.inputTokens + (u.cacheReadTokens ?? 0)} in / ${u.outputTokens} out tokens, billed to the subscription`,
        );
        return {
          stopReason: result.stopReason,
          usage: {
            inputTokens: u.inputTokens,
            outputTokens: u.outputTokens,
            totalTokens: u.inputTokens + u.outputTokens,
            cachedReadTokens: u.cacheReadTokens ?? 0,
            cachedWriteTokens: u.cacheWriteTokens ?? 0,
          },
          _meta: { [USAGE_META_KEY]: { calls: result.calls } },
        };
      } catch (err) {
        const failure = turnFailure(err, backend.label);
        log(`turn failed (${failure.code}): ${failure.message}`);
        throw acp.RequestError.internalError(
          { [FAILURE_META_KEY]: { code: failure.code, message: failure.message } },
          `${backend.label} turn failed: ${failure.code}`,
        );
      } finally {
        if (session.turn === turn) session.turn = undefined;
      }
    })
    .onNotification(acp.methods.agent.session.cancel, (ctx) => {
      sessions.get(ctx.params.sessionId)?.turn?.abort();
    })
    .onRequest(acp.methods.agent.session.close, (ctx) => {
      closeSession(ctx.params.sessionId);
      return {};
    })
    .onConnect((connection) => {
      void connection.closed.then(() => {
        for (const id of [...sessions.keys()]) closeSession(id);
      });
    });
}

const REFUSAL_FAILURES: Record<Refusal, FailureCode> = {
  api_key: "api_key",
  not_signed_in: "signed_out",
  not_installed: "cli_missing",
  unreadable: "cli_failed",
};

/** Why the turn failed, as the runtime shows it: a backend's own class, else `cli_failed`. */
function turnFailure(err: unknown, label: string): { code: FailureCode; message: string } {
  if (err instanceof TurnFailed) return { code: err.code, message: err.message };
  if (err instanceof BackendRefused)
    return { code: REFUSAL_FAILURES[err.reason], message: err.message };
  return {
    code: "cli_failed",
    message: `${label} could not finish the turn. Check the agent worker's log, then send your message again.`,
  };
}

const RUN_NAMES: Record<SessionPurpose, string> = { turn: "turn", internal: "internal run" };

/** What a session gives each of its turns: its purpose, system prompt, bridge and model, when it has them. */
function sessionInput(
  session: Session,
): Pick<TurnInput, "purpose" | "system" | "mcpUrl" | "model"> {
  return {
    purpose: session.purpose,
    ...(session.system ? { system: session.system } : {}),
    ...(session.mcpUrl ? { mcpUrl: session.mcpUrl } : {}),
    ...(session.model ? { model: session.model } : {}),
  };
}

/**
 * A model's value in the session's `model` option: the id the runtime records
 * the backend's calls under (`claude-code-subscription`), then the id its CLI
 * takes. A conversation pinned to it runs on this backend's model by that name.
 */
export function modelOptionValue(backend: Pick<Backend, "id">, cliId: string): string {
  return `${backend.id}-subscription:${cliId}`;
}

/** What `session/new`'s `_meta` says the session is for; anything but `internal` is a turn. */
export function sessionPurpose(meta: Record<string, unknown> | null | undefined): SessionPurpose {
  const marker = meta?.[SESSION_META_KEY] as { purpose?: unknown } | null | undefined;
  return marker?.purpose === "internal" ? "internal" : "turn";
}

/** The prompt's text: text blocks and embedded text resources, in order. */
function promptText(blocks: acp.ContentBlock[]): string {
  return blocks
    .map((block) => {
      if (block.type === "text") return block.text;
      if (block.type === "resource" && "text" in block.resource) return block.resource.text;
      return "";
    })
    .filter(Boolean)
    .join("\n\n");
}
