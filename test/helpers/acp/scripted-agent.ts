/**
 * A scripted ACP agent, for tests of the generic ACP runtime with no model and
 * no external agent. It speaks plain ACP over an in-memory connection, reaches
 * tools only through the MCP servers named at `session/new` (the run's tool
 * projection), and plays a script: each step streams its reasoning (closed with
 * its provider metadata, when it has any), then its text, then calls its tools
 * in order, as a model's turn would.
 *
 * Given the same steps as an echo model's responses, it leaves the record the
 * native engine leaves for that script, which is what the parity tests compare.
 */

import { tmpdir } from "node:os";
import * as acp from "@agentclientprotocol/sdk/unstable";
import type { ProviderMetadata } from "../../../src/conversation/message.ts";
import type { AcpConnection, AcpDriver } from "../../../src/execution/acp/driver.ts";
import {
  MODEL_MESSAGE_ID_META_KEY,
  PROVIDER_METADATA_META_KEY,
  TOOL_CALL_ID_META_KEY,
} from "../../../src/run/types.ts";
import type { EchoModelResponse } from "../echo-model.ts";
import { TEST_TITLE, TITLE_PROMPT_PREFIX } from "../mock-model.ts";
import { acpMcpClientTransport } from "./acp-mcp-client-transport.ts";
import {
  connectMcpToolRouter,
  type McpToolRouter,
  type ReachableMcpServer,
} from "./mcp-tool-router.ts";

/** One model call's worth of a turn: its reasoning, its text, then its tool calls. */
export interface ScriptStep {
  reasoning?: string;
  /** Sent on the chunk that closes the reasoning, as nimblebrain-agent sends a signature. */
  reasoningProviderMetadata?: ProviderMetadata;
  text?: string;
  toolCalls?: { toolName: string; input: Record<string, unknown> }[];
}

/** What the agent received, for a test to inspect. */
export interface ScriptedAgentLog {
  /** Each turn's prompt, as text. */
  prompts: string[];
  /** The id of each tool call the agent made, in order. */
  toolCallIds: string[];
  /** Each tool result's text, in the order they returned. */
  toolResults: string[];
  /** Whether each of those results was an error, in the same order. */
  toolErrors: boolean[];
  /** Each session's `_meta`. */
  sessionMeta: (Record<string, unknown> | undefined)[];
  /** Each session's MCP servers, as declared. */
  mcpServers: acp.McpServer[][];
  /** Each session's `systemPrompt`, when it was sent one. */
  systemPrompts: (acp.SystemPrompt | undefined)[];
  /** Every `providers/set` and `providers/disable`, in order. */
  providerCalls: { method: "set" | "disable"; params: Record<string, unknown> }[];
  /** Every `session/set_config_option`, as `{configId, value}`, in order. */
  configCalls: { configId: string; value: unknown }[];
}

export interface ScriptedAgentOptions {
  /** The turn's steps, given its prompt as text. */
  script(prompt: string): ScriptStep[];
  /** Refuse `session/new`, as an agent that cannot run the session would. */
  refuseSession?: boolean;
  /**
   * Pass a conversation's title to `script` instead of answering it with
   * `TEST_TITLE` apart from the script, as a scripted model does.
   */
  scriptTitles?: boolean;
  /** Answer no prompt and ignore `session/cancel`, as a hung agent would. */
  unresponsive?: boolean;
  /**
   * The MCP transports the agent advertises. Default: `acp`, the client's
   * tools on the ACP connection itself, the one the runtime serves.
   */
  mcp?: { http?: boolean; acp?: boolean };
  /** Advertise ACP's `systemPrompt`; `override` adds that mode to `append`. */
  systemPrompt?: { override?: boolean };
  /** Advertise ACP's `providers/*`, listing these. */
  providers?: acp.ProviderInfo[];
  /**
   * Send each call's id as `TOOL_CALL_ID_META_KEY` on its `tools/call`, as an
   * agent that reports its model's tool-use id does.
   */
  sendToolCallIds?: boolean;
  /**
   * Send one id per step as `MODEL_MESSAGE_ID_META_KEY` on each of its
   * `tools/call`s, and run the step's calls side by side, as an agent whose
   * model makes parallel calls does.
   */
  parallelCalls?: boolean;
  /** Fail the turn after its steps with this error, as a model call that failed would. */
  failTurn?: () => unknown;
  /** `_meta` on the `initialize` answer, as an agent that describes itself there would send. */
  initMeta?: Record<string, unknown>;
  /**
   * Offer a `model` session config option (ACP `category: "model"`) with
   * these values, the first current, and take `session/set_config_option` on it.
   */
  modelOption?: string[];
  /** Refuse `session/set_config_option` with this error (e.g. an ACP `RequestError`). */
  refuseConfigOption?: () => unknown;
  /** Override `session/set_config_option`'s reported `currentValue` instead of echoing the request. */
  setConfigOptionCurrentValue?: string;
  /**
   * Answer a cancelled turn with this instead of `cancelled`, as an agent whose
   * turn ended as the cancel arrived would; a throw fails the turn instead.
   */
  cancelledAnswer?: () => acp.PromptResponse;
  /** Answer a turn that ran its steps with this instead of `end_turn`. */
  turnAnswer?: () => acp.PromptResponse;
  log?: ScriptedAgentLog;
}

/** An echo model's scripted responses as the agent's steps. */
export function stepsFrom(responses: EchoModelResponse[]): ScriptStep[] {
  return responses.map((r) => ({
    ...(r.reasoning !== undefined ? { reasoning: r.reasoning } : {}),
    ...(r.reasoningProviderMetadata
      ? { reasoningProviderMetadata: r.reasoningProviderMetadata }
      : {}),
    ...(r.text ? { text: r.text } : {}),
    ...(r.toolCalls
      ? {
          toolCalls: r.toolCalls.map((c) => ({
            toolName: c.toolName,
            input: JSON.parse(c.input || "{}") as Record<string, unknown>,
          })),
        }
      : {}),
  }));
}

export function emptyLog(): ScriptedAgentLog {
  return {
    prompts: [],
    toolCallIds: [],
    toolResults: [],
    toolErrors: [],
    sessionMeta: [],
    mcpServers: [],
    systemPrompts: [],
    providerCalls: [],
    configCalls: [],
  };
}

/** A `model` select option over `values`, at `current` (default the first). */
function modelOption(values: string[], current = values[0] ?? ""): acp.SessionConfigOption[] {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: current,
      options: values.map((value) => ({ value, name: value })),
    },
  ];
}

export function createScriptedAgent(opts: ScriptedAgentOptions): acp.AgentApp {
  const sessions = new Map<
    string,
    { router: McpToolRouter; turn?: AbortController; logSession?: () => void }
  >();
  return acp
    .agent({ name: "scripted" })
    .onRequest(acp.methods.agent.initialize, () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: { image: true, embeddedContext: true },
        mcpCapabilities: opts.mcp ?? { acp: true },
        ...(opts.systemPrompt
          ? {
              sessionCapabilities: {
                systemPrompt: opts.systemPrompt.override ? { mode: { override: {} } } : {},
              },
            }
          : {}),
        ...(opts.providers ? { providers: {} } : {}),
      },
      agentInfo: { name: "scripted", version: "1" },
      ...(opts.initMeta ? { _meta: opts.initMeta } : {}),
    }))
    .onRequest(acp.methods.agent.providers.list, () => ({ providers: opts.providers ?? [] }))
    .onRequest(acp.methods.agent.providers.set, (ctx) => {
      opts.log?.providerCalls.push({ method: "set", params: { ...ctx.params } });
      return {};
    })
    .onRequest(acp.methods.agent.providers.disable, (ctx) => {
      opts.log?.providerCalls.push({ method: "disable", params: { ...ctx.params } });
      return {};
    })
    .onRequest(acp.methods.agent.session.new, async (ctx) => {
      if (opts.refuseSession) throw acp.RequestError.invalidParams(undefined, "no session");
      // Logged with the session's first prompt, so a title's session is left out.
      const logSession = () => {
        opts.log?.sessionMeta.push(ctx.params._meta ?? undefined);
        opts.log?.mcpServers.push(ctx.params.mcpServers);
        opts.log?.systemPrompts.push(ctx.params.systemPrompt ?? undefined);
      };
      const systemText = ctx.params.systemPrompt?.content
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("");
      const router = await connectMcpToolRouter(
        ctx.params.mcpServers.flatMap((s): ReachableMcpServer[] => {
          if (!("type" in s)) return [];
          if (s.type === "acp") {
            return [
              { name: s.name, transport: () => acpMcpClientTransport(ctx.client, s.serverId) },
            ];
          }
          return [];
        }),
      );
      const sessionId = crypto.randomUUID();
      sessions.set(sessionId, {
        router,
        logSession: systemText?.startsWith(TITLE_PROMPT_PREFIX) ? undefined : logSession,
      });
      return opts.modelOption
        ? { sessionId, configOptions: modelOption(opts.modelOption) }
        : { sessionId };
    })
    .onRequest(acp.methods.agent.session.setConfigOption, (ctx) => {
      if (opts.refuseConfigOption) throw opts.refuseConfigOption();
      const value = "value" in ctx.params ? ctx.params.value : undefined;
      if (!opts.modelOption?.includes(String(value))) {
        throw acp.RequestError.invalidParams(undefined, "no such option value");
      }
      opts.log?.configCalls.push({ configId: ctx.params.configId, value });
      const reported = opts.setConfigOptionCurrentValue ?? String(value);
      return { configOptions: modelOption(opts.modelOption, reported) };
    })
    .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
      const session = sessions.get(ctx.params.sessionId);
      if (!session) throw acp.RequestError.invalidParams(undefined, "unknown session");
      if (opts.unresponsive) return new Promise<never>(() => {});
      const turn = new AbortController();
      session.turn = turn;
      const prompt = ctx.params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("\n");
      // A conversation's title, the door's own model work, runs beside the
      // first turn: answered apart from the script, which it would otherwise
      // consume, and left out of the log, as a scripted model answers it.
      if (!opts.scriptTitles && (!session.logSession || prompt.includes(TITLE_PROMPT_PREFIX))) {
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: TEST_TITLE },
          },
        });
        return { stopReason: "end_turn" as const };
      }
      session.logSession?.();
      session.logSession = () => {};
      opts.log?.prompts.push(prompt);
      const send = (update: acp.SessionUpdate) =>
        ctx.client.notify(acp.methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update,
        });
      const cancelled = () => opts.cancelledAnswer?.() ?? { stopReason: "cancelled" as const };
      try {
        for (const step of opts.script(prompt)) {
          if (step.reasoning) {
            await send({
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: step.reasoning },
            });
          }
          if (step.reasoningProviderMetadata) {
            await send({
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "" },
              _meta: { [PROVIDER_METADATA_META_KEY]: step.reasoningProviderMetadata },
            });
          }
          if (step.text) {
            await send({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: step.text },
            });
          }
          const messageId = `msg_${crypto.randomUUID().slice(0, 6)}`;
          const runCall = async (
            call: NonNullable<ScriptStep["toolCalls"]>[number],
            i: number,
          ): Promise<void> => {
            const toolCallId = `t${i}_${crypto.randomUUID().slice(0, 6)}`;
            await send({
              sessionUpdate: "tool_call",
              toolCallId,
              title: call.toolName,
              status: "in_progress",
            });
            opts.log?.toolCallIds.push(toolCallId);
            const meta = {
              ...(opts.sendToolCallIds ? { [TOOL_CALL_ID_META_KEY]: toolCallId } : {}),
              ...(opts.parallelCalls ? { [MODEL_MESSAGE_ID_META_KEY]: messageId } : {}),
            };
            const result = await session.router.execute(
              {
                id: toolCallId,
                name: call.toolName,
                input: call.input,
                ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
              },
              turn.signal,
            );
            const text = result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
            opts.log?.toolResults.push(text);
            opts.log?.toolErrors.push(result.isError === true);
            await send({
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: result.isError ? "failed" : "completed",
            });
          };
          const calls = step.toolCalls ?? [];
          if (opts.parallelCalls) await Promise.all(calls.map(runCall));
          else for (const [i, call] of calls.entries()) await runCall(call, i);
          if (turn.signal.aborted) return cancelled();
        }
        if (opts.failTurn) throw opts.failTurn();
        return opts.turnAnswer?.() ?? { stopReason: "end_turn" as const };
      } catch (err) {
        if (turn.signal.aborted) return cancelled();
        throw err;
      }
    })
    .onNotification(acp.methods.agent.session.cancel, (ctx) => {
      sessions.get(ctx.params.sessionId)?.turn?.abort();
    })
    .onConnect((connection) => {
      void connection.closed.then(async () => {
        for (const session of sessions.values()) {
          session.turn?.abort();
          await session.router.close();
        }
        sessions.clear();
      });
    });
}

/** The scripted agent's driver: plain ACP, so the transcript prompt and no `_meta`. */
export function scriptedDriver(): AcpDriver {
  return { toolSurface: "projection" };
}

/** A connection to the scripted agent, in this process. */
export function scriptedConnection(opts: ScriptedAgentOptions): AcpConnection {
  return {
    async open() {
      return {
        target: createScriptedAgent(opts),
        cwd: tmpdir(),
        close: async () => {},
      };
    },
  };
}
