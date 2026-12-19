/**
 * The tool projection: a run's walled tool router, served as an MCP endpoint
 * that lives exactly as long as the run.
 *
 * A runtime outside the engine loop reaches NimbleBrain's tools through this
 * and nothing else. Every call dispatches through the router the door built
 * for the run, so the workspace wall, `allowedTools`, the unattended policy and
 * connector permissions hold for an external agent exactly as for the native
 * engine. `/mcp/<wsId>` is not used: it serves a person's attended surface, not
 * a run's bound (ADR-0056).
 *
 * The projection is also where the run's tool record comes from. It emits
 * `tool.start` / `tool.done` itself, from the call it dispatched and the result
 * the tool returned, so the conversation log holds what ran, not an agent's
 * description of it. Its `ToolCallRecord`s carry the engine's fields
 * (`errorReason`, `held`), since the run worker reports a run's calls from them
 * whichever runtime ran it.
 *
 * It serves exactly the run's own list. Every other tool the run may call is
 * reached through the call tool in that list (`src/engine/call-tool.ts`), which
 * is unwrapped before any check, so each gate and each record sees the tool it
 * names.
 *
 * Skills bound to tools are delivered here as the engine delivers them, by the
 * same module (`src/engine/skill-delivery.ts`): the first call to a bound tool
 * is held until its guidance has been read, and a call that runs first gets the
 * guidance after it. An external agent's history is its own, so the guidance
 * travels in the call's result. The record is the engine's: the held result in
 * `tool.done`, and each body in `connector.skill.injected`, from which a later
 * turn on any runtime replays it in the native engine's position.
 *
 * It is served over the agent's own ACP connection ({@link ToolProjection.channel}),
 * as an MCP server on ACP's `acp` transport, and dies with the run. Nothing
 * listens: only the connection the runtime dialed reaches the tools (ADR-0057).
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { LanguageModelV4Message } from "@ai-sdk/provider";
import type { CallToolResult, Tool } from "@modelcontextprotocol/server";
import { InMemoryTransport, Server } from "@modelcontextprotocol/server";
import {
  CALL_TOOL_NAME,
  createSchemaReads,
  namingTool,
  notListedMessage,
  parseCallTool,
  type SchemaReads,
  schemaHash,
  searchedRead,
  unavailableInner,
} from "../engine/call-tool.ts";
import {
  type CallView,
  callView,
  contentForAgent,
  startViewUri,
  viewUri,
} from "../engine/call-view.ts";
import {
  boundToolResultForModel,
  extractResourceLinks,
  extractTextForModel,
  textContent,
} from "../engine/content-helpers.ts";
import type { SchemaRead } from "../engine/schemas/events.ts";
import { createSkillDelivery, type SkillDelivery } from "../engine/skill-delivery.ts";
import { estimateToolDescriptionTokens } from "../engine/token-estimate.ts";
import {
  buildToolDoneData,
  coerceAndValidateToolInput,
  enforceMaxToolResultSize,
  errorReasonField,
} from "../engine/tool-call.ts";
import {
  type ConnectorSkillCandidate,
  type EngineHooks,
  type EventSink,
  isAgentCallable,
  MODEL_MESSAGE_ID_META_KEY,
  SKILL_ACTIVATED_META_KEY,
  SKILL_SUPPRESSION_META_KEY,
  TOOL_CALL_ID_META_KEY,
  TOOL_SCHEMA_PENDING,
  type ToolCall,
  type ToolCallRecord,
  type ToolResult,
  type ToolRouter,
  type ToolSchema,
} from "../engine/types.ts";
import { log } from "../observability/log.ts";
import { formatConnectorSkillBlock } from "../prompt/containment.ts";

/**
 * Tools an external loop cannot use, because they act on the native engine's
 * own state: promotion edits the engine's active tool set, which an agent
 * reached over a protocol does not have.
 */
const ENGINE_STATE_TOOLS = new Set(["nb__manage_tools"]);

/** Told of every call, in order, so a runtime can place it in the run's record. */
export interface ToolProjectionObserver {
  /**
   * Before `tool.start`: the call has passed its checks and is about to run.
   * `call` is the one the agent's model made, with the arguments it sent, so a
   * later turn replays it as it was. `messageId` is the model message the
   * agent says the call came from (`MODEL_MESSAGE_ID_META_KEY`), so the calls
   * one message made, run side by side, replay as that one message.
   */
  callStarting(call: ToolCall, messageId?: string): void;
}

export interface ToolProjectionOptions {
  runId: string;
  router: ToolRouter;
  /** The run's list (`ResolvedRun.tools`): what `tools/list` answers, in this order. */
  tools: readonly ToolSchema[];
  /** Whether the run may call a tool that is not in `tools`. Absent allows every one the router has. */
  isToolEligible?: (tool: ToolSchema) => boolean;
  /** Tools whose instructions the conversation's history already carries. */
  schemaReads?: readonly SchemaRead[];
  /**
   * The tool-call ids the conversation's history already holds. A call the
   * agent offers under one of them is recorded under a minted id instead, so
   * no prompt carries the id twice.
   */
  historyCallIds?: Iterable<string>;
  events: EventSink;
  signal?: AbortSignal;
  maxToolResultSize?: number;
  /**
   * The run's call-level hooks (`beforeToolCall`, `afterToolCall`): the
   * privilege gate among them. Applied to every call as the engine applies
   * them, so a gate the door installed holds for an external agent too.
   */
  hooks?: Pick<EngineHooks, "beforeToolCall" | "afterToolCall">;
  /**
   * The run's tool-bound skills (`EngineConfig.connectorSkillCandidates`) and
   * those the conversation already delivered
   * (`EngineConfig.alreadyInjectedConnectorSkills`).
   */
  skills?: { candidates: ConnectorSkillCandidate[]; delivered: string[] };
  observer?: ToolProjectionObserver;
}

/** A live projection: how an agent reaches it, and how it ends. */
export interface ToolProjection {
  /**
   * Serve the projection over MCP messages the caller carries: one MCP session
   * for the run, whatever transport brings its messages.
   */
  channel(): McpChannel;
  /** Every call the projection dispatched, in the order they started. */
  calls(): ToolCallRecord[];
  close(): Promise<void>;
}

/** An inner MCP error, as JSON-RPC carries it. */
export interface McpErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

/** One MCP session with the projection, fed message by message. */
export interface McpChannel {
  /** Send one MCP request; resolves with its result or error. Aborting cancels it. */
  request(
    id: string,
    method: string,
    params: Record<string, unknown> | undefined,
    signal?: AbortSignal,
  ): Promise<{ result: unknown } | { error: McpErrorObject }>;
  /** Send one MCP notification. */
  notify(method: string, params: Record<string, unknown> | undefined): void;
}

/** JSON-RPC's "request cancelled" code, as MCP uses it. */
const REQUEST_CANCELLED = -32800;

/**
 * Open a projection for one run. Call it from inside the run's request
 * context: the projection carries that context to every tool call, which
 * reads the run's identity from it.
 */
export async function openToolProjection(opts: ToolProjectionOptions): Promise<ToolProjection> {
  const runInRunContext = AsyncLocalStorage.snapshot();
  const records: ToolCallRecord[] = [];
  const skills = createSkillDelivery({
    runId: opts.runId,
    candidates: opts.skills?.candidates ?? [],
    delivered: opts.skills?.delivered ?? [],
    events: opts.events,
  });
  const served = opts.tools.filter((t) => isAgentCallable(t) && !ENGINE_STATE_TOOLS.has(t.name));
  const catalog = await openCatalog(opts, served);
  const run: ProjectedRun = {
    opts,
    catalog,
    records,
    skills,
    reads: createSchemaReads(opts.schemaReads ?? [], opts.maxToolResultSize),
    takenIds: new Set(opts.historyCallIds ?? []),
  };
  logToolSizes(opts.runId, served, catalog.callable());

  // A call ends with the run or with its own request, whichever is cancelled first.
  const callTool: CallTool = (offered, request) => {
    const signal = opts.signal ? AbortSignal.any([opts.signal, request]) : request;
    return runInRunContext(() => dispatch(run, offered, signal));
  };

  let mcp: (McpChannel & { close(): Promise<void> }) | null = null;

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await mcp?.close();
  };
  opts.signal?.addEventListener("abort", () => void close(), { once: true });

  return {
    channel() {
      if (closed) throw new Error("tool projection is closed");
      mcp ??= openChannel(() => createServer(served, callTool));
      return mcp;
    },
    calls: () => [...records],
    close,
  };
}

/**
 * The projection's MCP server on an in-memory link, fed by the caller: each
 * request is matched to its response by its id. The server never asks the
 * agent anything, so a message it sends that is not a response is dropped.
 */
function openChannel(server: () => Server): McpChannel & { close(): Promise<void> } {
  const [agentSide, serverSide] = InMemoryTransport.createLinkedPair();
  const pending = new Map<
    string,
    (answer: { result: unknown } | { error: McpErrorObject }) => void
  >();
  agentSide.onmessage = (message) => {
    const id = "id" in message ? String(message.id) : undefined;
    const settle = id === undefined ? undefined : pending.get(id);
    if (!settle || !("result" in message || "error" in message)) {
      log.debug("execution", "[projection] dropped a message the server sent unprompted");
      return;
    }
    pending.delete(id as string);
    settle("error" in message ? { error: message.error } : { result: message.result });
  };
  const ready = server().connect(serverSide);
  return {
    async request(id, method, params, signal) {
      await ready;
      // A request cancelled before it was sent is never sent.
      if (signal?.aborted)
        return { error: { code: REQUEST_CANCELLED, message: "request cancelled" } };
      if (pending.has(id)) {
        return { error: { code: -32600, message: `request id ${id} is already in flight` } };
      }
      const answer = new Promise<{ result: unknown } | { error: McpErrorObject }>((resolve) =>
        pending.set(id, resolve),
      );
      const cancel = () => {
        const settle = pending.get(id);
        if (!settle) return;
        pending.delete(id);
        void agentSide.send({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: id },
        });
        settle({ error: { code: REQUEST_CANCELLED, message: "request cancelled" } });
      };
      signal?.addEventListener("abort", cancel, { once: true });
      await agentSide.send({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
      try {
        return await answer;
      } finally {
        signal?.removeEventListener("abort", cancel);
      }
    },
    notify(method, params) {
      void ready.then(() =>
        agentSide.send({ jsonrpc: "2.0", method, ...(params ? { params } : {}) }),
      );
    },
    async close() {
      for (const settle of pending.values()) {
        settle({ error: { code: REQUEST_CANCELLED, message: "the run ended" } });
      }
      pending.clear();
      await agentSide.close();
    },
  };
}

/** One run's projection: what every call reads and adds to. */
interface ProjectedRun {
  opts: ToolProjectionOptions;
  catalog: Catalog;
  records: ToolCallRecord[];
  skills: SkillDelivery;
  reads: SchemaReads;
  /** Every call id the history holds or this run has recorded under. */
  takenIds: Set<string>;
}

/** The run's tools by name: those it serves, and those it reaches through the call tool. */
interface Catalog {
  /** The run's list holds the call tool. */
  callsUnlisted: boolean;
  served(name: string): ToolSchema | undefined;
  /** A tool by name, re-reading the router once when the name is unknown. */
  find(name: string): Promise<ToolSchema | undefined>;
  /** Read the router again. Calls that arrive while it is being read share the read. */
  refresh(): Promise<void>;
  callable(): ReadonlyMap<string, ToolSchema>;
}

async function openCatalog(
  opts: ToolProjectionOptions,
  served: readonly ToolSchema[],
): Promise<Catalog> {
  const servedByName = new Map(served.map((t) => [t.name, t]));
  const callsUnlisted = servedByName.has(CALL_TOOL_NAME);
  let byName = new Map(servedByName);
  let reading: Promise<void> | undefined;

  const read = async () => {
    const all = await opts.router.availableTools();
    const reachable = all.filter(
      (t) =>
        isAgentCallable(t) && !ENGINE_STATE_TOOLS.has(t.name) && (opts.isToolEligible?.(t) ?? true),
    );
    byName = new Map([...reachable.map((t) => [t.name, t] as const), ...servedByName]);
  };
  const refresh = () => {
    reading ??= read().finally(() => {
      reading = undefined;
    });
    return reading;
  };
  if (callsUnlisted) await refresh();

  return {
    callsUnlisted,
    served: (name) => servedByName.get(name),
    async find(name) {
      if (!byName.has(name)) await refresh();
      return byName.get(name);
    },
    refresh,
    callable: () => byName,
  };
}

/**
 * The run's tool surface in one line: what `tools/list` answers (served), what
 * dispatch accepts (callable), and where the served size comes from. Counts,
 * estimates and source names only. The estimate is the one the message budget
 * uses (name, description, input schema), so it compares with
 * `context.assembled`; it is not what a provider bills.
 */
function logToolSizes(
  runId: string,
  served: readonly ToolSchema[],
  callable: ReadonlyMap<string, ToolSchema>,
): void {
  const sources = new Map<string, { source: string; tools: number; estimated_tokens: number }>();
  let servedTokens = 0;
  for (const tool of served) {
    const tokens = estimateToolDescriptionTokens(tool);
    servedTokens += tokens;
    const source = toolSource(tool.name);
    const entry = sources.get(source) ?? { source, tools: 0, estimated_tokens: 0 };
    entry.tools += 1;
    entry.estimated_tokens += tokens;
    sources.set(source, entry);
  }
  let callableTokens = 0;
  for (const tool of callable.values()) callableTokens += estimateToolDescriptionTokens(tool);
  log.info("[projection] tools", {
    run_id: runId,
    served_tools: served.length,
    served_estimated_tokens: servedTokens,
    callable_tools: callable.size,
    callable_estimated_tokens: callableTokens,
    served_by_source: [...sources.values()].sort((a, b) => b.estimated_tokens - a.estimated_tokens),
  });
}

/** The source in a `<source>__<tool>` name; a name with no source is its own. */
function toolSource(name: string): string {
  const at = name.indexOf("__");
  return at > 0 ? name.slice(0, at) : name;
}

/** A call as the agent sent it. */
interface OfferedCall {
  name: string;
  input: Record<string, unknown>;
  /** The model message it came from, when the agent says. */
  messageId?: string;
  /** The tool-use id the agent's model gave the call, when the agent says. */
  toolCallId?: string;
}

type CallTool = (offered: OfferedCall, request: AbortSignal) => Promise<CallToolResult>;

function createServer(tools: ToolSchema[], callTool: CallTool): Server {
  const server = new Server(
    { name: "nimblebrain-run", version: "1" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler("tools/list", () => ({ tools: tools.map(toMcpTool) }));
  server.setRequestHandler("tools/call", (request, ctx) => {
    const messageId = request.params._meta?.[MODEL_MESSAGE_ID_META_KEY];
    const toolCallId = request.params._meta?.[TOOL_CALL_ID_META_KEY];
    return callTool(
      {
        name: request.params.name,
        input: (request.params.arguments ?? {}) as Record<string, unknown>,
        ...(typeof messageId === "string" ? { messageId } : {}),
        ...(typeof toolCallId === "string" ? { toolCallId } : {}),
      },
      ctx.mcpReq.signal,
    );
  });
  return server;
}

function toMcpTool(tool: ToolSchema): Tool {
  return {
    name: tool.name,
    description: tool.description,
    // A ToolSchema's inputSchema is the connector's own, and always an object schema.
    inputSchema: { type: "object", ...tool.inputSchema } as Tool["inputSchema"],
    ...(tool.annotations ? { annotations: tool.annotations } : {}),
    ...(tool.outputSchema ? { outputSchema: tool.outputSchema as Tool["outputSchema"] } : {}),
  };
}

/**
 * The tool a call reaches: the one it names, or the one the call tool names.
 * A name the run was not sent is refused with how to reach it.
 */
async function resolveCall(
  run: ProjectedRun,
  offered: OfferedCall,
): Promise<
  | {
      schema: ToolSchema;
      /** Set when the call came through the call tool. */
      unwrapped?: { arguments: Record<string, unknown> | undefined };
    }
  | { refusal: ToolResult }
> {
  const { catalog } = run;
  if (offered.name !== CALL_TOOL_NAME || !catalog.callsUnlisted) {
    const schema = catalog.served(offered.name);
    if (schema) return { schema };
    const text = catalog.callsUnlisted
      ? notListedMessage(offered.name)
      : `Tool not available: ${offered.name}`;
    return { refusal: { content: textContent(text), isError: true } };
  }
  const parsed = parseCallTool(offered.input);
  if ("refusal" in parsed) return parsed;
  const schema = await catalog.find(parsed.name);
  if (!schema) return { refusal: unavailableInner(parsed.name) };
  return { schema, unwrapped: { arguments: parsed.arguments } };
}

/** A call id the agent may offer: it lands in provider requests, event ids, logs and UI keys. */
const OFFERED_CALL_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The id a call is recorded under: the one the agent's model gave it, when the
 * agent offers one that is well formed and not taken, else a minted one. Taken
 * means recorded earlier in this run, where a second record under it would
 * overwrite the first's result, or held by the conversation's history, where a
 * provider refuses a prompt that repeats a tool-use id. The id is a label:
 * nothing that decides whether or how the call runs reads it.
 */
function callId(run: ProjectedRun, offered: OfferedCall): string {
  const { toolCallId } = offered;
  let id = toolCallId;
  if (id !== undefined && (!OFFERED_CALL_ID.test(id) || run.takenIds.has(id))) {
    log.debug("execution", "[projection] offered tool-call id not taken; minting one", {
      run_id: run.opts.runId,
      reason: OFFERED_CALL_ID.test(id) ? "duplicate" : "malformed",
    });
    id = undefined;
  }
  id ??= mintCallId(run.takenIds);
  run.takenIds.add(id);
  return id;
}

function mintCallId(taken: ReadonlySet<string>): string {
  for (;;) {
    const id = `call_${crypto.randomUUID().slice(0, 12)}`;
    if (!taken.has(id)) return id;
  }
}

/**
 * The tool-call ids a history holds: those its model calls and their results
 * carry. The projection's `historyCallIds`.
 */
export function collectToolCallIds(messages: readonly LanguageModelV4Message[]): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant" && message.role !== "tool") continue;
    for (const part of message.content) {
      if (part.type === "tool-call" || part.type === "tool-result") ids.add(part.toolCallId);
    }
  }
  return ids;
}

/**
 * One call, end to end: the call tool unwrapped, the read check, the checks the
 * engine applies to a model's call, the hold for bound guidance, the router,
 * the result bound, and the record. An unknown or hidden tool is an error
 * result, never a thrown request, so the agent sees why and can recover.
 */
async function dispatch(
  run: ProjectedRun,
  offered: OfferedCall,
  signal: AbortSignal,
): Promise<CallToolResult> {
  const { opts, skills, reads } = run;
  // Taken before the first await, so two calls in flight never share an id.
  const id = callId(run, offered);
  const resolved = await resolveCall(run, offered);
  if ("refusal" in resolved) return refuse(run, id, offered, resolved.refusal);
  const { schema, unwrapped } = resolved;
  const { name } = schema;
  const rawInput = unwrapped ? (unwrapped.arguments ?? {}) : offered.input;
  const checked = await checkCall(run, offered, resolved, { id, name, input: rawInput }, signal);
  const { call, held, heldReason } = checked;

  opts.observer?.callStarting({ id, name: offered.name, input: offered.input }, offered.messageId);
  opts.events.emit({
    type: "tool.start",
    data: {
      runId: opts.runId,
      name,
      id,
      resourceUri: startViewUri(schema.meta),
      input: rawInput,
      ...(unwrapped ? { unwrapped: true as const } : {}),
    },
  });
  // A call that runs gets its tool's guidance after it, as in the engine; a read
  // gets it with the instructions, so the call that follows is not held for it.
  if (checked.schemaRead || checked.runs) skills.claimFor(name);

  const start = performance.now();
  const ran = await runCall(run, offered, checked, unwrapped !== undefined, signal);
  let { result } = ran;
  const { schemaRead } = ran;
  const ms = performance.now() - start;
  if (!held && opts.hooks?.afterToolCall) result = await opts.hooks.afterToolCall(call, result);

  // A held call did not run, so it has no result to draw.
  const view = held ? undefined : callView(schema.meta, result);
  const { modelOutput, bounded } = recordDone(run, {
    id,
    call,
    result,
    ms,
    view,
    held,
    // A refusal in place of the router's answer that is not a hold: never dispatched.
    refused: checked.refusal && !held ? true : undefined,
    heldReason,
    schemaRead,
  });

  // The agent's model sees what the native engine's model would: the bounded
  // text, then any guidance delivered with this call.
  const guidance = (await skills.settle()).map((d) =>
    formatConnectorSkillBlock(d.skillName, d.scope, d.skillBody, d.heldToolCallId !== undefined),
  );
  if (schemaRead) reads.answered(schemaRead.name);
  const seen = bounded ? textContent(modelOutput) : contentForAgent(result.content, view);
  return toCallToolResult({ ...result, content: withGuidanceText(seen, modelOutput, guidance) });
}

/**
 * A result's content with the guidance delivered after it. A text result
 * becomes one text block joined as the engine joins it (`withGuidance`), which
 * is how replay writes it, so an agent that joins content blocks its own way
 * still sends a later turn's replay the bytes it sent live.
 */
function withGuidanceText(
  seen: ToolResult["content"],
  modelOutput: string,
  guidance: string[],
): ToolResult["content"] {
  if (guidance.length === 0) return seen;
  if (seen.every((c) => c.type === "text")) {
    return textContent([modelOutput, ...guidance].join("\n\n"));
  }
  return [...seen, ...guidance.flatMap((text) => textContent(text))];
}

/**
 * A call refused before it reached a tool (one the run was not sent, or a call
 * tool that names none it may call), recorded as the engine records one: the
 * segment it ends, `tool.start` and a failed `tool.done` under the name the
 * agent sent, so a later turn replays the call and its error as the agent saw
 * them.
 */
function refuse(
  run: ProjectedRun,
  id: string,
  offered: OfferedCall,
  refusal: ToolResult,
): CallToolResult {
  const { opts } = run;
  opts.observer?.callStarting({ id, name: offered.name, input: offered.input }, offered.messageId);
  opts.events.emit({
    type: "tool.start",
    data: { runId: opts.runId, name: offered.name, id, input: offered.input },
  });
  const call: ToolCall = { id, name: offered.name, input: offered.input };
  const { modelOutput, bounded } = recordDone(run, {
    id,
    call,
    result: refusal,
    ms: 0,
    view: undefined,
    held: undefined,
    refused: true,
    heldReason: undefined,
    schemaRead: undefined,
  });
  return toCallToolResult(bounded ? { ...refusal, content: textContent(modelOutput) } : refusal);
}

/** A finished call's `tool.done`, skill markers and record; returns the text the model sees. */
function recordDone(
  run: ProjectedRun,
  done: {
    id: string;
    call: ToolCall;
    result: ToolResult;
    ms: number;
    view: CallView | undefined;
    held: true | undefined;
    /** The call was refused before it was dispatched. */
    refused: true | undefined;
    heldReason: typeof TOOL_SCHEMA_PENDING | undefined;
    schemaRead: SchemaRead | undefined;
  },
): { modelOutput: string; bounded: boolean } {
  const { opts, records, skills } = run;
  const { id, call, result, ms, view, held, refused, heldReason, schemaRead } = done;
  const { name } = call;
  const resourceUri = viewUri(view);
  const outputText = extractTextForModel(result.content);
  const modelOutput = held
    ? outputText
    : boundToolResultForModel(outputText, { hasUiResource: view !== undefined });
  const bounded = modelOutput !== outputText;
  const resourceLinks = extractResourceLinks(result.content);
  const heldFields = {
    ...(held ? { held: true as const } : {}),
    ...(heldReason ? { heldReason } : {}),
  };

  opts.events.emit({
    type: "tool.done",
    data: buildToolDoneData({
      runId: opts.runId,
      name,
      id,
      finalResult: result,
      ms,
      view,
      outputText,
      bounded,
      modelOutput,
      resourceLinks,
      verdict: { type: "pass" },
      ...heldFields,
      ...(refused ? { refused } : {}),
      ...(schemaRead ? { schemaRead } : {}),
    }),
  });
  recordSkillMarkers(opts, id, result, skills);
  records.push({
    id,
    name,
    input: call.input,
    output: outputText,
    ok: !result.isError,
    ms,
    // The fields the engine's record carries for the run worker: why the
    // call failed, and that it was held rather than run.
    ...(result.isError ? errorReasonField(result) : {}),
    ...heldFields,
    ...(resourceUri ? { resourceUri } : {}),
    ...(resourceLinks.length > 0 ? { resourceLinks } : {}),
  });

  return { modelOutput, bounded };
}

/**
 * A call's checks: for a call through the call tool, whether the model has read
 * the tool's instructions (a call that has not is held, and gets them), then the
 * engine's checks on any call that may run.
 */
async function checkCall(
  run: ProjectedRun,
  offered: OfferedCall,
  resolved: { schema: ToolSchema; unwrapped?: { arguments: Record<string, unknown> | undefined } },
  toolCall: ToolCall,
  signal: AbortSignal,
): Promise<Gated & { schemaRead?: SchemaRead; runs: boolean }> {
  const { schema, unwrapped } = resolved;
  const decision = unwrapped
    ? run.reads.decide(schema, {
        arguments: unwrapped.arguments,
        listed: run.catalog.served(schema.name) !== undefined,
        ...(offered.messageId !== undefined ? { messageId: offered.messageId } : {}),
      })
    : ({ type: "run" } as const);
  if (decision.type === "run") {
    const gated = await gate(run.opts, schema, run.skills, signal, toolCall);
    return { ...gated, runs: !gated.held && !gated.denied };
  }
  if (decision.type === "refused") return { call: toolCall, refusal: decision.result, runs: false };
  return {
    call: toolCall,
    refusal: decision.result,
    held: true,
    heldReason: TOOL_SCHEMA_PENDING,
    runs: false,
    ...(decision.read ? { schemaRead: decision.read } : {}),
  };
}

/**
 * The call's result: the router's answer, or the refusal in its place, bounded.
 * A search that answered with one tool's instructions is a read of that tool. An
 * error from a call through the call tool names the tool it reached first.
 */
async function runCall(
  run: ProjectedRun,
  offered: OfferedCall,
  checked: Gated & { schemaRead?: SchemaRead },
  unwrapped: boolean,
  signal: AbortSignal,
): Promise<{ result: ToolResult; schemaRead?: SchemaRead }> {
  const { opts } = run;
  let result = checked.refusal ?? (await execute(opts.router, checked.call, signal));
  result = enforceMaxToolResultSize(result, opts.maxToolResultSize);
  let { schemaRead } = checked;
  const searched = checked.held ? undefined : await searchedTool(run, result);
  if (searched && "refusal" in searched) result = searched.refusal;
  else if (searched) {
    schemaRead = searched;
    run.reads.searched(searched, offered.messageId);
    run.skills.claimFor(searched.name);
  }
  if (unwrapped) result = namingTool(checked.call.name, result);
  return { result, ...(schemaRead ? { schemaRead } : {}) };
}

/**
 * The read an exact-name search made, checked against what this run may call:
 * the marker says which tool the search described, and the run's own catalog
 * says whether that is a tool it can reach, and the same one.
 */
async function searchedTool(
  run: ProjectedRun,
  result: ToolResult,
): Promise<SchemaRead | { refusal: ToolResult } | undefined> {
  const read = result.isError || !run.catalog.callsUnlisted ? undefined : searchedRead(result);
  if (!read) return undefined;
  let tool = await run.catalog.find(read.name);
  if (!tool) return { refusal: unavailableInner(read.name) };
  if (schemaHash(tool) !== read.hash) {
    await run.catalog.refresh();
    tool = await run.catalog.find(read.name);
  }
  return tool && schemaHash(tool) === read.hash ? read : undefined;
}

/** A checked call: how it runs, or what the agent gets in place of running it. */
interface Gated {
  call: ToolCall;
  refusal?: ToolResult;
  held?: true;
  heldReason?: typeof TOOL_SCHEMA_PENDING;
  denied?: true;
}

/**
 * The engine's checks on a model's call, in its order: coerce and validate the
 * input, hold it for bound guidance the model has not read, then the run's
 * `beforeToolCall` gate, whose rewrite is checked again. A refused call carries
 * the result the agent sees in place of running; `held` and `denied` say why
 * it did not run.
 */
async function gate(
  opts: ToolProjectionOptions,
  schema: ToolSchema,
  skills: SkillDelivery,
  signal: AbortSignal,
  offered: ToolCall,
): Promise<Gated> {
  const checked = coerceAndValidateToolInput(offered.input, schema);
  const call: ToolCall = { ...offered, input: checked.input };
  if (checked.errorResult) return { call, refusal: checked.errorResult };
  // Ahead of the hook, so no person approves a call that is then held.
  const heldResult = await skills.hold(call, {
    readOnly: schema.annotations?.readOnlyHint === true,
    signal,
  });
  if (heldResult) return { call, refusal: heldResult, held: true };
  const beforeToolCall = opts.hooks?.beforeToolCall;
  if (!beforeToolCall) return { call };
  const hooked = await beforeToolCall(call);
  // A hook may rewrite a call's input, not send it to a tool the agent never named.
  if (hooked === null || hooked.name !== call.name) {
    return {
      call,
      refusal: { content: textContent("Tool call was denied by policy."), isError: true },
      denied: true,
    };
  }
  const rechecked = coerceAndValidateToolInput(hooked.input, schema);
  return { call: { ...call, input: rechecked.input }, refusal: rechecked.errorResult };
}

/** The router's answer, or the error it threw as an error result. */
async function execute(
  router: ToolRouter,
  call: ToolCall,
  signal: AbortSignal,
): Promise<ToolResult> {
  try {
    return await router.execute(call, signal);
  } catch (err) {
    return {
      content: textContent(err instanceof Error ? err.message : String(err)),
      isError: true,
    };
  }
}

/**
 * The skill records the engine keeps from a result's host-owned markers: a
 * skill delivered by activation (so a later turn does not deliver it again)
 * and a skill muted for the conversation. Only the platform's own in-process
 * tools can set the markers; a connector's are stripped before they get here.
 * An activation is recorded once, as the engine records it: not again in a run,
 * nor for a skill the conversation already delivered.
 */
function recordSkillMarkers(
  opts: ToolProjectionOptions,
  toolCallId: string,
  result: ToolResult,
  skills: SkillDelivery,
): void {
  const activated = result._meta?.[SKILL_ACTIVATED_META_KEY] as
    | { skillName?: unknown; scope?: unknown; tokens?: unknown }
    | undefined;
  if (activated && typeof activated.skillName === "string" && activated.skillName) {
    const skillName = activated.skillName;
    if (skills.activated(skillName)) {
      opts.events.emit({
        type: "skill.activated",
        data: {
          runId: opts.runId,
          toolCallId,
          skillName,
          scope: typeof activated.scope === "string" ? activated.scope : "org",
          tokens: typeof activated.tokens === "number" ? activated.tokens : 0,
        },
      });
    }
  }
  const suppression = result._meta?.[SKILL_SUPPRESSION_META_KEY] as
    | { skillName?: unknown; suppressed?: unknown }
    | undefined;
  if (suppression && typeof suppression.skillName === "string" && suppression.skillName) {
    opts.events.emit({
      type: "skill.suppression",
      data: {
        runId: opts.runId,
        skillName: suppression.skillName,
        suppressed: suppression.suppressed === true,
      },
    });
  }
}

/**
 * A tool's result as the agent receives it. `_meta` stays behind: its keys are
 * host-owned markers meant for the engine that dispatched the call, and an
 * external agent is not that engine.
 */
function toCallToolResult(result: ToolResult): CallToolResult {
  return {
    content: result.content,
    isError: result.isError,
    ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
  };
}
