/**
 * The scripted agent that runs a test runtime's turns: an in-process ACP agent
 * that speaks nimblebrain-agent's contract, driven by the production
 * nimblebrain-agent driver, whose model is the test's scripted model (the echo
 * model, a mock or a recording model). A test boots a runtime on it with
 * `onScriptedAgent` and needs no worker, no provider and no key.
 *
 * It does what nimblebrain-agent does with a turn, with the test's model in
 * place of a provider: it takes the history, model and limits from the session
 * options and the system prompt from ACP's `systemPrompt`, sends the model that
 * prompt and the tools the run's projection lists, streams the model's
 * reasoning and text, calls its tools through the projection, and reports its
 * stop reason and every model call's usage. A model call that fails with an
 * HTTP status fails the turn with the contract's model error.
 *
 * Two things a model on a worker does that a script need not know about are
 * the agent's:
 * - The projection lists the kernel tools and `nb__call_tool` (ADR-0080). A
 *   scripted call to any other tool goes through `nb__call_tool`, reading the
 *   tool's instructions first the first time the run uses it, as the call
 *   tool's own description tells a model to.
 * - A conversation's title is written by the model on its own (`doGenerate`), so
 *   a scripted model answers it apart from its script (`isTitleCall`), as the
 *   runtime's own title call did.
 */

import { tmpdir } from "node:os";
import * as acp from "@agentclientprotocol/sdk/unstable";
import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4FunctionTool,
  LanguageModelV4StreamPart,
  LanguageModelV4Usage,
} from "@ai-sdk/provider";
import type { Message, ProviderMetadata } from "../../../src/conversation/message.ts";
import {
  type AcpRuntimeOptions,
  createAcpRuntime,
} from "../../../src/execution/acp/acp-runtime.ts";
import type { AcpConnection } from "../../../src/execution/acp/driver.ts";
import {
  AGENT_MODEL_ERROR_KEY,
  AGENT_SESSION_META_KEY,
  AGENT_STOP_REASON_META_KEY,
  AGENT_USAGE_META_KEY,
  createNimbleBrainAgentDriver,
} from "../../../src/execution/acp/drivers/nimblebrain-agent.ts";
import {
  AGENT_CONTRACT_MAJOR,
  AGENT_CONTRACT_META_KEY,
} from "../../../src/execution/acp/drivers/nimblebrain-agent-contract.ts";
import { CALL_TOOL_NAME, unwrapCall } from "../../../src/execution/call-tool.ts";
import type { AgentRuntime } from "../../../src/execution/types.ts";
import { estimateMessageTokens } from "../../../src/history/token-estimate.ts";
import {
  MODEL_MESSAGE_ID_META_KEY,
  PROVIDER_METADATA_META_KEY,
  TOOL_CALL_ID_META_KEY,
  type ToolResult,
  type ToolSchema,
} from "../../../src/run/types.ts";
import type { RuntimeConfig } from "../../../src/runtime/types.ts";
import { type TokenUsage, tokenUsageFromV4 } from "../../../src/usage/types.ts";
import { createEchoModel } from "../echo-model.ts";
import type { GrantGate } from "../fake-model-gateway.ts";
import { isTitleCall } from "../mock-model.ts";
import { acpMcpClientTransport } from "./acp-mcp-client-transport.ts";
import { connectMcpToolRouter, type McpToolRouter } from "./mcp-tool-router.ts";

/** The id a test runtime's scripted agent runs under: its `execution.default`. */
export const SCRIPTED_AGENT_RUNTIME_ID = "scripted-agent";

/** What the scripted agent saw, for a test to inspect. */
export interface ScriptedModelAgentLog {
  /** Each session's options (`nimblebrain-agent/session`), decoded. */
  sessions: ScriptedSession[];
}

interface ScriptedSession {
  model: string;
  system: string | undefined;
  history: Message[];
  maxIterations: number;
  maxOutputTokens: number | undefined;
  maxInputTokens: number | undefined;
  thinking: unknown;
  compaction: unknown;
  /** The token budget the session was told, when the runtime sent one. */
  tokenBudget: number | undefined;
}

/**
 * The least output nimblebrain-agent sends a call with under a token budget: a
 * call the budget cannot pay for that much past its input is not sent.
 */
const MIN_BUDGETED_OUTPUT_TOKENS = 256;

/** The final-step reminder nimblebrain-agent adds when the budget is near. */
export const FINAL_STEP_REMINDER =
  "<system-reminder>This is your final step. Do NOT call any more tools. " +
  "Give your final answer now with what you have; if anything remains " +
  "unfinished, say so within that answer.</system-reminder>";

/** The protocol a provider speaks, as nimblebrain-agent lists it. */
function providerProtocol(providerId: string): acp.LlmProtocol {
  if (providerId === "anthropic") return "anthropic";
  if (providerId === "google") return "gemini";
  return "openai";
}

/** One model call the agent reports, in the contract's shape. */
interface ReportedCall {
  model: string;
  purpose: "turn" | "summary";
  usage: TokenUsage;
  llmMs: number;
}

const DEFAULT_MAX_ITERATIONS = 10;

export interface ScriptedModelAgentOptions {
  /** Where the agent records what it saw. */
  log?: ScriptedModelAgentLog;
  /**
   * Take model access over ACP's `providers/*`, listing these providers, and
   * have the runtime route them as it routes a worker's
   * (`AcpRuntimeOptions`: the installation's own endpoints, or its gateway).
   * The model is still the script. With `gate`, a gateway that enforces grants
   * (`test/helpers/fake-model-gateway.ts`), each model call is admitted under
   * the credential the runtime routed and its tokens counted, and a refused
   * call fails as the gateway refuses it (429, `rate limit exceeded`).
   */
  providers?: { list: string[]; access: AcpRuntimeOptions; gate?: GrantGate };
  /**
   * Answer a scripted call to an unlisted tool with the read of its
   * instructions alone, as a model on a worker sees them, so the script calls
   * it again to run it. Default: the read and the call go out together, so a
   * script written for a model that was sent the tool plays unchanged.
   */
  readsAnswer?: boolean;
}

/**
 * Boot a runtime whose turns run on the scripted agent, with `model` as its
 * script (default: the echo model). Spread it into a `RuntimeConfig`. The
 * door's own model work (titles, folds between turns) runs on it too, as an
 * internal run on the default runtime (ADR-0088).
 */
export function onScriptedAgent(
  model: LanguageModelV4 = createEchoModel(),
  opts: ScriptedModelAgentOptions = {},
): Pick<RuntimeConfig, "agentRuntimes" | "execution"> {
  return {
    agentRuntimes: [scriptedAgentRuntime(model, opts)],
    execution: { default: SCRIPTED_AGENT_RUNTIME_ID },
  };
}

/** An agent runtime over the scripted agent playing `model`, under nimblebrain-agent's driver. */
export function scriptedAgentRuntime(
  model: LanguageModelV4,
  opts: ScriptedModelAgentOptions = {},
  id = SCRIPTED_AGENT_RUNTIME_ID,
): AgentRuntime {
  return createAcpRuntime(
    id,
    createNimbleBrainAgentDriver(),
    scriptedModelConnection(model, opts),
    opts.providers?.access ?? {},
  );
}

/** A connection to the scripted agent, in this process. */
export function scriptedModelConnection(
  model: LanguageModelV4,
  opts: ScriptedModelAgentOptions = {},
): AcpConnection {
  return {
    async open() {
      return {
        target: createScriptedModelAgent(model, opts),
        cwd: tmpdir(),
        close: async () => {},
      };
    },
  };
}

interface Session extends ScriptedSession {
  router: McpToolRouter;
  tools: ToolSchema[];
  /** Tools reached through the call tool whose instructions this session has read. */
  read: Set<string>;
  turn?: AbortController;
  /** Tokens, input and output, every model call of the session has spent. */
  spent: number;
}

export function createScriptedModelAgent(
  model: LanguageModelV4,
  { log, readsAnswer = false, providers }: ScriptedModelAgentOptions = {},
): acp.AgentApp {
  const sessions = new Map<string, Session>();
  // The credential the runtime routed with the provider, as a gateway reads it.
  let authorization: string | undefined;
  return acp
    .agent({ name: "scripted-model" })
    .onRequest(acp.methods.agent.initialize, () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        ...(providers ? { providers: {} } : {}),
        loadSession: false,
        promptCapabilities: { image: true, embeddedContext: true },
        mcpCapabilities: { acp: true },
        sessionCapabilities: { systemPrompt: { mode: { override: {} } } },
      },
      agentInfo: { name: "scripted-model", version: "1" },
      _meta: { [AGENT_CONTRACT_META_KEY]: `${AGENT_CONTRACT_MAJOR}.1` },
    }))
    .onRequest(acp.methods.agent.providers.list, () => ({
      providers: (providers?.list ?? []).map((providerId) => ({
        providerId,
        supported: [providerProtocol(providerId)],
        required: false,
        current: null,
      })),
    }))
    .onRequest(acp.methods.agent.providers.set, (ctx) => {
      authorization = ctx.params.headers?.Authorization ?? authorization;
      return {};
    })
    .onRequest(acp.methods.agent.providers.disable, () => ({}))
    .onRequest(acp.methods.agent.session.new, async (ctx) => {
      const options = (ctx.params._meta?.[AGENT_SESSION_META_KEY] ?? {}) as Record<string, unknown>;
      const router = await connectMcpToolRouter(
        ctx.params.mcpServers.flatMap((s) =>
          "type" in s && s.type === "acp"
            ? [{ name: s.name, transport: () => acpMcpClientTransport(ctx.client, s.serverId) }]
            : [],
        ),
      );
      const system = ctx.params.systemPrompt?.content
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("");
      const session: Session = {
        model: typeof options.model === "string" ? options.model : "test:scripted",
        system: system || undefined,
        history: decodeHistory(options.history),
        maxIterations:
          typeof options.maxIterations === "number"
            ? options.maxIterations
            : DEFAULT_MAX_ITERATIONS,
        maxOutputTokens:
          typeof options.maxOutputTokens === "number" ? options.maxOutputTokens : undefined,
        maxInputTokens:
          typeof options.maxInputTokens === "number" ? options.maxInputTokens : undefined,
        thinking: options.thinking,
        compaction: options.compaction,
        tokenBudget: typeof options.tokenBudget === "number" ? options.tokenBudget : undefined,
        spent: 0,
        router,
        tools: await router.availableTools(),
        read: new Set(),
      };
      log?.sessions.push({
        model: session.model,
        system: session.system,
        history: session.history,
        maxIterations: session.maxIterations,
        maxOutputTokens: session.maxOutputTokens,
        maxInputTokens: session.maxInputTokens,
        thinking: session.thinking,
        compaction: session.compaction,
        tokenBudget: session.tokenBudget,
      });
      const sessionId = crypto.randomUUID();
      sessions.set(sessionId, session);
      return { sessionId };
    })
    .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
      const session = sessions.get(ctx.params.sessionId);
      if (!session) throw acp.RequestError.invalidParams(undefined, "unknown session");
      const turn = new AbortController();
      session.turn = turn;
      const send = (update: acp.SessionUpdate) =>
        ctx.client.notify(acp.methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update,
        });
      const calls: ReportedCall[] = [];
      const answer = (stopReason: string, acpStop: acp.StopReason = "end_turn") => ({
        stopReason: acpStop,
        _meta: {
          [AGENT_STOP_REASON_META_KEY]: stopReason,
          [AGENT_USAGE_META_KEY]: { calls, total: totalOf(calls) },
        },
      });
      const messages: Message[] = [
        ...session.history,
        { role: "user", content: ctx.params.prompt.flatMap(userPart) },
      ];
      // Every call of the turn draws on the session's budget, summaries included.
      const spentBefore = session.spent;
      const spentNow = () => spentBefore + tokensOf(calls);
      try {
        for (let iteration = 0; iteration < session.maxIterations; iteration++) {
          await foldIfOver(model, session, messages, turn.signal, calls);
          session.spent = spentNow();
          // Under a budget, as nimblebrain-agent holds one: stop before a call
          // the budget cannot pay for, and remind the model on the call before.
          const near = budgetStep(session, calls);
          if (near === "refused") return answer("spend_limit");
          const gate = providers?.gate;
          if (gate && !gate.admit(authorization)) {
            throw Object.assign(new Error("rate limit exceeded"), { statusCode: 429 });
          }
          const step = await callModel(
            model,
            session,
            near === "final" ? withFinalStepReminder(messages) : messages,
            turn.signal,
            send,
            calls,
          );
          session.spent = spentNow();
          const last = calls.at(-1);
          if (gate && last) {
            gate.charge(authorization, last.usage.inputTokens + last.usage.outputTokens);
          }
          messages.push({ role: "assistant", content: step.content });
          if (turn.signal.aborted) return answer("cancelled", "cancelled");
          if (step.finish === "length") return answer("length", "max_tokens");
          if (step.finish === "content-filter") return answer("content_filter", "refusal");
          if (step.toolCalls.length === 0) return answer("complete");
          const messageId = `msg_${crypto.randomUUID().slice(0, 8)}`;
          const results: ToolResultPart[] = [];
          for (const call of step.toolCalls) {
            const result = await callTool(session, call, messageId, readsAnswer, turn.signal, send);
            results.push({
              type: "tool-result",
              toolCallId: call.toolCallId,
              toolName: call.toolName,
              output: {
                type: result.isError ? "error-text" : "text",
                value: resultText(result),
              },
            });
            if (turn.signal.aborted) return answer("cancelled", "cancelled");
          }
          messages.push({ role: "tool", content: results });
        }
        return answer("max_iterations");
      } catch (err) {
        if (turn.signal.aborted) return answer("cancelled", "cancelled");
        throw modelError(err, calls);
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

/** The tokens, input and output, of every call reported. */
function tokensOf(calls: ReportedCall[]): number {
  return calls.reduce((sum, c) => sum + c.usage.inputTokens + c.usage.outputTokens, 0);
}

/**
 * Whether the session's budget lets the next call go (`go`), lets it go as the
 * last likely one (`final`: it and one more of its size would not fit), or
 * refuses it. A call's size is the previous call's input plus at least the
 * least output a call is sent with. No budget: always `go`.
 */
function budgetStep(session: Session, calls: ReportedCall[]): "go" | "final" | "refused" {
  if (session.tokenBudget === undefined) return "go";
  const left = session.tokenBudget - session.spent;
  const last = calls.findLast((c) => c.purpose === "turn")?.usage;
  const input = last?.inputTokens ?? 0;
  if (left - input < MIN_BUDGETED_OUTPUT_TOKENS) return "refused";
  const size = input + Math.max(last?.outputTokens ?? 0, MIN_BUDGETED_OUTPUT_TOKENS);
  return 2 * size > left ? "final" : "go";
}

/** The messages with the final-step reminder as a user message at their end. */
function withFinalStepReminder(messages: Message[]): Message[] {
  return [...messages, { role: "user", content: [{ type: "text", text: FINAL_STEP_REMINDER }] }];
}

type AssistantContent = Extract<Message, { role: "assistant" }>["content"];
type ToolResultPart = Extract<
  Extract<Message, { role: "tool" }>["content"][number],
  { type: "tool-result" }
>;
type UserPart = Extract<Message, { role: "user" }>["content"][number];

interface ModelToolCall {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
}

interface ModelStep {
  content: AssistantContent;
  toolCalls: ModelToolCall[];
  finish: string;
}

/** One model call: stream its reasoning and text to the client, and collect its tool calls. */
async function callModel(
  model: LanguageModelV4,
  session: Session,
  messages: Message[],
  signal: AbortSignal,
  send: (update: acp.SessionUpdate) => Promise<void>,
  calls: ReportedCall[],
): Promise<ModelStep> {
  const options: LanguageModelV4CallOptions = {
    prompt: [
      ...(session.system ? [{ role: "system" as const, content: session.system }] : []),
      ...messages,
    ],
    tools: session.tools.map(
      (t): LanguageModelV4FunctionTool => ({
        type: "function",
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema as LanguageModelV4FunctionTool["inputSchema"],
      }),
    ),
    ...(session.maxOutputTokens !== undefined ? { maxOutputTokens: session.maxOutputTokens } : {}),
    abortSignal: signal,
  };
  const started = performance.now();
  const parts = isTitleCall(options)
    ? generatedParts(await model.doGenerate(options))
    : (await model.doStream(options)).stream;

  const content: AssistantContent = [];
  const toolCalls: ModelToolCall[] = [];
  let reasoning = "";
  let reasoningMeta: ProviderMetadata | undefined;
  let text = "";
  let finish = "stop";
  let usage: LanguageModelV4Usage | undefined;

  const closeReasoning = async () => {
    if (reasoningMeta) {
      await send({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "" },
        _meta: { [PROVIDER_METADATA_META_KEY]: reasoningMeta },
      });
    }
    content.push({
      type: "reasoning",
      text: reasoning,
      ...(reasoningMeta ? { providerOptions: reasoningMeta } : {}),
    });
    reasoning = "";
    reasoningMeta = undefined;
  };

  const reader = (parts as ReadableStream<LanguageModelV4StreamPart>).getReader();
  while (true) {
    const { value: part, done } = await reader.read();
    if (done) break;
    switch (part.type) {
      case "reasoning-delta":
        if (part.delta) {
          reasoning += part.delta;
          await send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: part.delta },
          });
        }
        if (part.providerMetadata) reasoningMeta = part.providerMetadata;
        break;
      case "reasoning-end":
        if (part.providerMetadata) reasoningMeta = part.providerMetadata;
        await closeReasoning();
        break;
      case "text-delta":
        if (part.delta) {
          text += part.delta;
          await send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: part.delta },
          });
        }
        break;
      case "text-end":
        if (text) content.push({ type: "text", text });
        text = "";
        break;
      case "tool-call": {
        const input = parseInput(part.input);
        toolCalls.push({ toolCallId: part.toolCallId, toolName: part.toolName, input });
        content.push({
          type: "tool-call",
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          input,
        });
        break;
      }
      case "finish":
        finish = part.finishReason.unified;
        usage = part.usage;
        break;
      case "error":
        throw part.error;
    }
  }
  if (text) content.push({ type: "text", text });
  calls.push({
    model: session.model,
    purpose: "turn",
    usage: usage ? withoutZeros(tokenUsageFromV4(usage)) : { inputTokens: 0, outputTokens: 0 },
    llmMs: Math.round(performance.now() - started),
  });
  return { content, toolCalls, finish };
}

/** The system prompt the agent writes a fold's summary with. */
export const FOLD_SYSTEM_PROMPT =
  "You are compacting the older portion of a conversation so it can continue with less context. " +
  "Write a dense, factual summary. Output only the summary.";

/**
 * The mid-turn fold, when the session turns it on (`compaction`): once the
 * turn's messages outgrow the session's `maxInputTokens`, everything before
 * the latest model message and its results is replaced by a summary the model
 * writes (`FOLD_SYSTEM_PROMPT`), reported as a `summary` call.
 */
async function foldIfOver(
  model: LanguageModelV4,
  session: Session,
  messages: Message[],
  signal: AbortSignal,
  calls: ReportedCall[],
): Promise<void> {
  if (!session.compaction || session.maxInputTokens === undefined) return;
  const size = messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
  if (size <= session.maxInputTokens) return;
  const keepFrom = messages.findLastIndex((m) => m.role === "assistant");
  if (keepFrom <= 0) return;
  const older = messages.slice(0, keepFrom);
  const started = performance.now();
  const answer = await model.doGenerate({
    prompt: [
      { role: "system", content: FOLD_SYSTEM_PROMPT },
      { role: "user", content: [{ type: "text", text: JSON.stringify(older) }] },
    ],
    abortSignal: signal,
  });
  const summary = answer.content.map((c) => (c.type === "text" ? c.text : "")).join("");
  calls.push({
    model: session.model,
    purpose: "summary",
    usage: withoutZeros(tokenUsageFromV4(answer.usage)),
    llmMs: Math.round(performance.now() - started),
  });
  messages.splice(0, keepFrom, {
    role: "user",
    content: [{ type: "text", text: `<summary>${summary}</summary>` }],
  });
}

/** A `doGenerate` answer as the stream parts `doStream` would have sent. */
function generatedParts(
  result: Awaited<ReturnType<LanguageModelV4["doGenerate"]>>,
): ReadableStream<LanguageModelV4StreamPart> {
  const parts: LanguageModelV4StreamPart[] = [];
  for (const item of result.content) {
    if (item.type === "text") {
      parts.push({ type: "text-start", id: "t" });
      parts.push({ type: "text-delta", id: "t", delta: item.text });
      parts.push({ type: "text-end", id: "t" });
    } else if (item.type === "tool-call") {
      parts.push(item);
    }
  }
  parts.push({ type: "finish", usage: result.usage, finishReason: result.finishReason });
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });
}

/**
 * Call one tool through the projection: directly when the projection lists it,
 * else through the call tool, reading its instructions the first time (and
 * answering with the read alone when `readsAnswer`).
 */
async function callTool(
  session: Session,
  call: ModelToolCall,
  messageId: string,
  readsAnswer: boolean,
  signal: AbortSignal,
  send: (update: acp.SessionUpdate) => Promise<void>,
): Promise<ToolResult> {
  const listed = session.tools.some((t) => t.name === call.toolName);
  const callsThrough = !listed && session.tools.some((t) => t.name === CALL_TOOL_NAME);
  if (callsThrough && !session.read.has(call.toolName)) {
    const read = await dispatch(
      session,
      `${call.toolCallId}_read`,
      CALL_TOOL_NAME,
      { name: call.toolName },
      `${messageId}_read`,
      signal,
      send,
    );
    if (read.isError) return read;
    session.read.add(call.toolName);
    if (readsAnswer) return read;
  }
  return callsThrough
    ? dispatch(
        session,
        call.toolCallId,
        CALL_TOOL_NAME,
        { name: call.toolName, arguments: call.input },
        messageId,
        signal,
        send,
      )
    : dispatch(session, call.toolCallId, call.toolName, call.input, messageId, signal, send);
}

async function dispatch(
  session: Session,
  toolCallId: string,
  name: string,
  input: Record<string, unknown>,
  messageId: string,
  signal: AbortSignal,
  send: (update: acp.SessionUpdate) => Promise<void>,
): Promise<ToolResult> {
  await send({ sessionUpdate: "tool_call", toolCallId, title: name, status: "in_progress" });
  const result = await session.router.execute(
    {
      id: toolCallId,
      name,
      input,
      _meta: { [TOOL_CALL_ID_META_KEY]: toolCallId, [MODEL_MESSAGE_ID_META_KEY]: messageId },
    },
    signal,
  );
  await send({
    sessionUpdate: "tool_call_update",
    toolCallId,
    status: result.isError ? "failed" : "completed",
  });
  return result;
}

function resultText(result: ToolResult): string {
  return result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
}

function parseInput(input: unknown): Record<string, unknown> {
  if (typeof input !== "string") return (input ?? {}) as Record<string, unknown>;
  try {
    const parsed = JSON.parse(input || "{}") as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** A prompt block as the user message part it was sent from (`userMessageToPrompt`). */
function userPart(block: acp.ContentBlock): UserPart[] {
  if (block.type === "text") return [{ type: "text", text: block.text }];
  if (block.type === "image") {
    return [{ type: "file", mediaType: block.mimeType, data: { type: "data", data: block.data } }];
  }
  if (block.type === "resource" && "blob" in block.resource) {
    return [
      {
        type: "file",
        mediaType: block.resource.mimeType ?? "application/octet-stream",
        filename: block.resource.uri.replace(/^attachment:/, ""),
        data: { type: "data", data: block.resource.blob },
      },
    ];
  }
  return [];
}

/**
 * History in nimblebrain-agent's encoding (`encodeHistory`), decoded, with each
 * image as the latest message's image arrives over ACP (base64 bytes and a
 * media type), which is all a provider request carries of one. So a turn's
 * message reads the same to the model as the latest message and as history.
 */
function decodeHistory(history: unknown): Message[] {
  if (typeof history !== "string" || !history) return [];
  const messages = JSON.parse(history, (_key, value) =>
    value && typeof value === "object" && typeof value.__nb_agent_bytes === "string"
      ? value.__nb_agent_bytes
      : value,
  ) as Message[];
  return messages.map((m) =>
    m.role === "user"
      ? {
          ...m,
          content: m.content.map((p) => {
            if (p.type !== "file" || !p.mediaType.startsWith("image/")) return p;
            const { filename: _dropped, ...image } = p;
            return image;
          }),
        }
      : m,
  );
}

/** Usage without the zero fields the contract leaves out. */
function withoutZeros(usage: TokenUsage): TokenUsage {
  const out: TokenUsage = { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens };
  if (usage.cacheReadTokens) out.cacheReadTokens = usage.cacheReadTokens;
  if (usage.cacheWriteTokens) out.cacheWriteTokens = usage.cacheWriteTokens;
  if (usage.reasoningTokens) out.reasoningTokens = usage.reasoningTokens;
  return out;
}

function totalOf(calls: ReportedCall[]): TokenUsage {
  const total: TokenUsage = { inputTokens: 0, outputTokens: 0 };
  for (const { usage } of calls) {
    total.inputTokens += usage.inputTokens;
    total.outputTokens += usage.outputTokens;
  }
  return total;
}

/** The 400 text by which a provider refuses a key (Gemini's, xAI's), as nimblebrain-agent reads it. */
const KEY_REFUSAL_400 = /API_KEY_INVALID|API key not valid|Incorrect API key/;

/**
 * A failed model call as the agent reports it: an error with an HTTP status
 * (an AI SDK `APICallError`) carries the contract's model error and the usage
 * of the calls before it; anything else fails the turn as it is. A refused key
 * (401, or a 400 in Gemini's or xAI's words) is classified `kind: "auth"`, as
 * nimblebrain-agent classifies it.
 */
function modelError(err: unknown, calls: ReportedCall[]): unknown {
  const status = (err as { statusCode?: unknown } | null)?.statusCode;
  if (typeof status !== "number") return err;
  const reason = err instanceof Error ? err.message : undefined;
  const keyRefused = status === 401 || (status === 400 && KEY_REFUSAL_400.test(reason ?? ""));
  return new acp.RequestError(-32603, reason ?? "model call failed", {
    [AGENT_MODEL_ERROR_KEY]: {
      status,
      ...(reason ? { reason } : {}),
      ...(keyRefused ? { kind: "auth" } : {}),
    },
    [AGENT_USAGE_META_KEY]: { calls, total: totalOf(calls) },
  });
}

/**
 * The first call a run made to `name`, whether directly or through the call
 * tool (where the first record is the read of its instructions). A tool the run
 * cannot reach is recorded as the call tool's refused read.
 */
export function callTo<C extends { name: string; input: unknown }>(
  calls: readonly C[],
  name: string,
): C | undefined {
  return calls.find((c) => unwrapCall(c.name, c.input).name === name);
}
