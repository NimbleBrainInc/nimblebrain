import type {
  LanguageModelV4Content,
  LanguageModelV4Message,
  LanguageModelV4TextPart,
  SharedV4ProviderOptions,
} from "@ai-sdk/provider";
import type { ResourceLinkInfo } from "../engine/content-helpers.ts";
import type { SchemaRead } from "../engine/schemas/events.ts";
import type {
  ContextAssembledSource,
  EventSink,
  SkillsLoadedEntry,
  TOOL_SCHEMA_PENDING,
} from "../engine/types.ts";
import type { PluginRequestAnswer } from "../platform/schemas/plugins.ts";

/** Re-exported for the runtime, which does not import `platform/` (AGENTS.md, Layering). */
export type { PluginRequestAnswer };

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONTRACTS_DIR } from "../plugins/contracts.ts";
import type { TokenUsage } from "../usage/types.ts";

// Re-export so conversation-event consumers don't need to know these
// originate in engine/types.ts. Engine emits them; conversation persists
// them; one definition keeps the wire shape from drifting.
export type { ContextAssembledSource, SkillsLoadedEntry };

/** The conversations contract's `$defs`, read from its document. */
const CONTRACT_DEFS = (
  JSON.parse(
    readFileSync(join(CONTRACTS_DIR, "conversations", "v1", "contract.json"), "utf-8"),
  ) as { $defs: Record<string, { pattern?: string; properties?: { type?: { const?: unknown } } }> }
).$defs;

/**
 * The conversation id grammar, read from the conversations contract's document
 * (`$defs/conversation_id`): every door that checks an id checks this one.
 */
export const CONVERSATION_ID_RE = new RegExp(String(CONTRACT_DEFS.conversation_id?.pattern));

/** The contract's event vocabulary: the `type` each `$defs/event_<type>` entry names. */
export const EVENT_VOCABULARY: ReadonlySet<string> = new Set(
  Object.entries(CONTRACT_DEFS)
    .filter(([k]) => k.startsWith("event_"))
    .map(([, def]) => def.properties?.type?.const)
    .filter((t): t is string => typeof t === "string"),
);

/**
 * The prefix of every event type the kernel stores outside the contract's
 * vocabulary. The contract reserves unprefixed names to its vocabulary, so a
 * writer's own types MUST carry a reverse-DNS prefix (CONTRACT.md §4).
 */
export const KERNEL_EVENT_PREFIX = "ai.nimblebrain.";

/** Whether the kernel may store an event of `type`: a vocabulary type, or one of its own. */
export function isStorableEventType(type: string): boolean {
  return EVENT_VOCABULARY.has(type) || type.startsWith(KERNEL_EVENT_PREFIX);
}

/**
 * Access context for filtering conversations by user identity.
 *
 * Conversations are single-owner. A conversation is accessible iff the
 * caller's `userId` matches the conversation's `ownerId`, so the context
 * carries only the caller's id.
 */
export interface ConversationAccessContext {
  userId: string;
}

/** Options for listing conversations. */
export interface ListOptions {
  limit?: number;
  cursor?: string;
  search?: string;
  sortBy?: "createdAt" | "updatedAt";
}

// A listing takes its workspace as a required argument — there is no
// cross-workspace variant. Conversations are workspace-owned, so "every
// workspace the owner belongs to" is not a view anything needs.

/** Paginated conversation list result. */
export interface ConversationListResult {
  conversations: ConversationSummary[];
  nextCursor: string | null;
  /** Every conversation that matches; absent when the implementation omits it. */
  totalCount?: number;
}

/**
 * Options for creating a new conversation.
 *
 * `ownerId` is required — the conversation is owned by exactly one user.
 * `workspaceId` is the workspace the chat is born in (the binding moment is the
 * first message); it determines the storage directory and is fixed for the
 * conversation's life — there is no mid-chat workspace switching.
 */
export interface CreateConversationOptions {
  workspaceId?: string;
  ownerId: string;
  /** The model to bind the conversation to. Must already be resolved and
   *  provider-qualified — see `Conversation.model`. */
  model: string;
  /** Create with a specific id instead of a generated one. Used by the
   *  detached-turn path so the conversation id is known to the caller before
   *  the engine run starts. */
  id?: string;
}

/**
 * Fields that can be updated on a conversation.
 *
 * The narrowness is load-bearing, not incidental: `ownerId`, `workspaceId` and
 * `model` are bindings fixed at create, and their absence here is what makes
 * them immutable. Widening this type is how that guarantee gets lost.
 */
export interface ConversationPatch {
  title?: string;
}

export interface ConversationSummary {
  id: string;
  createdAt: string;
  updatedAt: string;
  title: string | null;
  messageCount: number;
  preview: string;
  totalInputTokens: number;
  totalOutputTokens: number;
  /** Owner of the conversation. Every conversation has one. */
  ownerId: string;
  workspaceId?: string;
}

/**
 * The store the runtime writes a chat turn through and reads its history from,
 * for one owner's conversations in one workspace. It persists the engine's
 * events as they stream (an `EventSink` aimed at the active conversation) and
 * reads a conversation's stored events back. The kernel's turn machinery (the
 * run door, history, compaction, compose and skills) is written against it;
 * `contract-store.ts` implements it over the conversations contract.
 */
export interface ConversationEventStore extends EventSink {
  create(options: CreateConversationOptions): Promise<Conversation>;
  /** The conversation, or null when absent or, with `access`, not the caller's. */
  load(id: string, access?: ConversationAccessContext): Promise<Conversation | null>;
  append(conversation: Conversation, message: StoredMessage): Promise<void>;
  history(conversation: Conversation, limit?: number): Promise<StoredMessage[]>;
  list(options?: ListOptions): Promise<ConversationListResult>;
  /** Delete a conversation; false when it was not there. */
  delete(id: string): Promise<boolean>;
  /** Update a conversation's metadata; null when it is not there. */
  update(id: string, patch: ConversationPatch): Promise<Conversation | null>;
  /** Aim the engine events this sink receives at one conversation. */
  setActiveConversation(id: string): void;
  /** Append one event to a conversation. A write the caller does not wait for. */
  appendEvent(id: string, event: ConversationEvent): void;
  /** Every stored event of a conversation, in order; `[]` when it is not there. */
  readEvents(id: string): Promise<ConversationEvent[]>;
  /**
   * Close a conversation's last run when it has a start and no end: its writer
   * stopped (the process died mid-turn), so it ends `run.done` stopReason
   * `interrupted`. `idle` is asked just before the end is written; false leaves
   * the run open (a turn began meanwhile). True when an end was written.
   */
  closeInterruptedRun(id: string, idle?: () => boolean): Promise<boolean>;
  /** Settle every write this store has accepted. */
  flush(): Promise<void>;
}

/**
 * A conversation's metadata, as the conversations contract's `get` projects it.
 *
 * Single-owner: the conversation belongs to exactly one user (`ownerId`), and
 * every read is walled to that owner. Token totals are derived from events at
 * read time (`deriveUsageMetrics` in `event-reconstructor.ts`).
 */
export interface Conversation {
  id: string;
  createdAt: string;
  updatedAt: string;
  title: string | null;
  /**
   * The model this conversation runs on — the binding. Set at create from the
   * first turn's resolved model and never mutated (no mid-chat model
   * switching); a model-slot change therefore retargets NEW conversations
   * only. Same shape as `workspaceId` below.
   *
   * Two properties of the stored value are load-bearing:
   *
   *  - **Resolved, never an alias.** `alias:fast` is a legal model string; a
   *    pin holding one would be retargeted by a slot change, which is exactly
   *    what this binding prevents.
   *  - **Provider-qualified** (`provider:model-id`), never bare. The pin is
   *    immutable, so a pin that named no provider could never be repaired.
   *
   * `resolveRequestModelString` satisfies both, and is the only writer.
   *
   * Distinct from `lastModel`, which is derived from `llm.response` events and
   * describes what the last turn *did* run on. This field is the decision;
   * that one is the observation.
   */
  model: string;
  lastModel: string | null;
  /** User who owns this conversation. The single authorization principal. */
  ownerId: string;
  /**
   * The workspace this conversation lives in — the binding. Set at create from the
   * first-message workspace and never mutated (no mid-chat workspace switching).
   * It is the workspace the contract call that read it was walled to. The session
   * is walled to this one workspace plus the owner's identity tools.
   */
  workspaceId?: string;
}

/**
 * MCP `resource_link` content block — references a workspace resource
 * (typically `files://<id>`) by URI. The bytes live in the resource's
 * owning store; the conversation log carries only the link.
 *
 * The runtime rehydrates image links to AI SDK V4 `file` parts at the
 * `model.doStream` boundary so vision content reaches the model without
 * the stored conversation ever holding raw bytes.
 */
export interface ResourceLinkContentPart {
  type: "resource_link";
  uri: string;
  mimeType: string;
  name: string;
}

/**
 * User-message content shape — text plus MCP `resource_link` blocks.
 * Narrower than `LanguageModelV4UserMessage["content"]` (which also
 * permits inline file parts): callers persist references, not bytes.
 */
export type UserContentPart = LanguageModelV4TextPart | ResourceLinkContentPart;

interface StoredMessageMetadata {
  skill?: string | null;
  /** On a user message: the plugin request it answers (`PluginRequestAnswer`). */
  pluginRequestAnswer?: PluginRequestAnswer;
  /**
   * Marks a message the reconstructor synthesized rather than one the model
   * or user produced, paired with `skill`. `"connector_skill_injected"` is a
   * connector overlay that had no tool result to ride (see `connectorSkills`);
   * `"skill_activated"` is an `nb__use_skill` result. The runtime and engine
   * read both to dedup re-delivery. See `event-reconstructor.ts`.
   */
  synthetic?: string;
  /**
   * Connector overlays whose bodies this tool result carries after its own
   * output, by skill name. Read beside `synthetic` to dedup re-delivery.
   */
  connectorSkills?: string[];
  /**
   * The tool whose instructions this tool result carries, by name and hash. A
   * later turn reads it to know the model has them; compaction drops it with
   * the message.
   */
  schemaRead?: SchemaRead;
  /**
   * On a user message: the `<runtime-context>` head its run sent before the
   * message's own content (`TurnContextEvent`). Replay puts it back as that
   * leading text part. It is never part of `content`, so nothing that reads a
   * message's text (carry, titles, the summarizer) sees it.
   */
  runtimeContext?: string;
  toolCalls?: Array<{
    id: string;
    name: string;
    input: Record<string, unknown>;
    output: string;
    ok: boolean;
    ms: number;
    resourceUri?: string;
    resourceLinks?: Array<{
      uri: string;
      name?: string;
      mimeType?: string;
      description?: string;
    }>;
  }>;
  /** Cumulative usage for the assistant turn. Cost is derived at read time. */
  usage?: TokenUsage;
  model?: string;
  llmMs?: number;
  iterations?: number;
  /** Per-call finish reason — surfaces length truncation etc. to the UI. */
  finishReason?: "stop" | "length" | "content-filter" | "tool-calls" | "error" | "other";
  files?: Array<{
    id: string;
    filename: string;
    mimeType: string;
    size: number;
    extracted: boolean;
  }>;
}

interface StoredMessageExtras {
  timestamp: string;
  /** User who sent this message (for multi-user conversations). */
  userId?: string;
  metadata?: StoredMessageMetadata;
}

/**
 * In-memory message shape used by the runtime and event store.
 *
 * For non-user roles, this is `LanguageModelV4Message` plus the platform's
 * timestamp/metadata extras. For user role we widen the content union to
 * include `resource_link` blocks so attached images survive end-to-end as
 * URI references; the runtime rehydrates them to AI SDK `file` parts before
 * calling the model.
 */
export type StoredMessage = StoredMessageExtras &
  (
    | { role: "user"; content: UserContentPart[]; providerOptions?: SharedV4ProviderOptions }
    | Exclude<LanguageModelV4Message, { role: "user" }>
  );

// ---------------------------------------------------------------------------
// Event-sourced conversation events
// ---------------------------------------------------------------------------

export type ConversationEventType =
  | "user.message"
  | "run.start"
  | "llm.response"
  | "tool.start"
  | "tool.done"
  | "ai.nimblebrain.tool.progress"
  | "run.done"
  | "run.error"
  | "ai.nimblebrain.execution.bound"
  | "skills.loaded"
  | "ai.nimblebrain.context.assembled"
  | "ai.nimblebrain.connector.skill.injected"
  | "ai.nimblebrain.skill.activated"
  | "ai.nimblebrain.skill.not_delivered"
  | "ai.nimblebrain.skill.suppression"
  | "metadata.title"
  | "ai.nimblebrain.history.compacted"
  | "aux.usage"
  | typeof MODEL_BOUND
  | typeof TURN_CONTEXT;

export interface UserMessageEvent {
  ts: string;
  type: "user.message";
  /**
   * Persisted content. Text + MCP `resource_link` blocks only — never
   * inline bytes. See `UserContentPart`.
   */
  content: UserContentPart[];
  userId?: string;
  files?: Array<{
    id: string;
    filename: string;
    mimeType: string;
    size: number;
    extracted: boolean;
  }>;
  /** The plugin request this message answers, set by the client that sent it. */
  pluginRequestAnswer?: PluginRequestAnswer;
}

export interface RunStartEvent {
  ts: string;
  type: "run.start";
  runId: string;
  model: string;
  /** Present only when logging.level is "debug". */
  systemPrompt?: string;
  /** Present only when logging.level is "debug". */
  messages?: unknown[];
  /** Present only when logging.level is "debug". */
  toolSchemas?: string[];
}

export interface LlmResponseEvent {
  ts: string;
  type: "llm.response";
  runId: string;
  model: string;
  /**
   * V4 content blocks. Includes `text`, `tool-call`, and `reasoning`
   * (extended thinking) parts. Reasoning blocks are surfaced to the UI
   * collapsed-by-default; bare absence on a turn with non-stop
   * finishReason is what indicates a real empty turn.
   */
  content: LanguageModelV4Content[];
  /** Token usage for this single LLM call (canonical AI SDK V4 shape). */
  usage: TokenUsage;
  llmMs: number;
  /** Per-call finish reason from the provider (AI SDK V4 unified value). */
  finishReason: "stop" | "length" | "content-filter" | "tool-calls" | "error" | "other";
  /**
   * The provider's own stop reason for this call (AI SDK V4
   * `finishReason.raw`, e.g. Anthropic `end_turn`), or `NO_FINISH_PART_RAW`
   * when the stream ended without a finish part. Several raw values map to
   * the unified `"other"`, so this names the actual cause. Absent when the
   * provider reported none.
   */
  finishReasonRaw?: string;
}

export interface ToolStartEvent {
  ts: string;
  type: "tool.start";
  runId: string;
  name: string;
  id: string;
  /**
   * Present when logging.level is "debug", and always on a call made through the
   * call tool: the saved block holds the model's own call, so the arguments of
   * the tool it reached are kept here.
   */
  input?: unknown;
}

export interface ToolDoneEvent {
  ts: string;
  type: "tool.done";
  runId: string;
  name: string;
  id: string;
  ok: boolean;
  ms: number;
  /**
   * Full tool output text (audience-filtered). Always persisted — it drives
   * the UI/display and the conversation record.
   */
  output: string;
  /**
   * Bounded text the MODEL saw on the live turn, present only when it differs
   * from `output` (i.e. the result exceeded the model-context bound). History
   * replay uses this verbatim so the model's replayed view matches its live
   * view; when absent (small result, or a legacy event) replay bounds
   * `output` at read time. See boundToolResultForModel.
   */
  modelOutput?: string;
  /**
   * Static inline-binding resource annotation (`resourceUri`) and the MCP
   * `resource_link` blocks (`resourceLinks`) surfaced from the tool result.
   * Persisted so a reopened conversation rehydrates its `artifact://` viewer
   * panels — the engine emits these on the live event, and the reader/UI already
   * consume them, but without persisting them a reloaded conversation loses the
   * references.
   */
  resourceUri?: string;
  resourceLinks?: ResourceLinkInfo[];
  /**
   * The call did not run: the engine held it until the guidance for its tool
   * reached the model, or its instructions did (`heldReason`). Its `output` is
   * what the model read in place of a result.
   */
  held?: true;
  heldReason?: typeof TOOL_SCHEMA_PENDING;
  /** The tool whose instructions `output` carries, and their hash. */
  schemaRead?: SchemaRead;
}

export interface ToolProgressEvent {
  ts: string;
  type: "ai.nimblebrain.tool.progress";
  runId: string;
  id: string;
  message: string;
}

export interface RunDoneEvent {
  ts: string;
  type: "run.done";
  runId: string;
  stopReason: string;
  totalMs: number;
}

export interface RunErrorEvent {
  ts: string;
  type: "run.error";
  runId: string;
  error: string;
  errorType: string;
}

/**
 * The type of the kernel's model binding. A type of the writer's own carries a
 * reverse-DNS prefix: the contract's vocabulary only ever adds unprefixed
 * `<noun>.<verb>` names, so no minor can give this one a meaning.
 */
export const MODEL_BOUND = `${KERNEL_EVENT_PREFIX}model.bound` as const;

/**
 * The model the host binds a conversation to: the kernel's own record, the
 * first event it writes after `create`. The conversations contract takes no
 * model, so the binding is kept here, where only the kernel reads it; it is not
 * in the contract's event vocabulary, so every projection ignores it. Like any
 * event it is activity: the conversation's `updatedAt` is its `ts` (the
 * conversation's `createdAt`) until a turn writes more.
 */
export interface ModelBoundEvent {
  ts: string;
  type: typeof MODEL_BOUND;
  model: string;
}

/**
 * The type of a run's saved `<runtime-context>` head. A kernel type, so every
 * projection of the contract (`get`, `export`, search) ignores it.
 */
export const TURN_CONTEXT = `${KERNEL_EVENT_PREFIX}turn.context` as const;

/**
 * The `<runtime-context>` head a run's opening user message carried to the
 * model, saved so later turns replay that message with the same bytes and the
 * provider's prompt cache still matches. Written by the run's door, never by the
 * engine, so it never streams to a client. Rebuilding history puts `text` on
 * the user message just before the `run.start` with the same `runId`, as
 * `metadata.runtimeContext`, never in the message's content. A store that drops
 * it leaves that message without its head, which costs a cache miss and
 * nothing else.
 */
export interface TurnContextEvent {
  ts: string;
  type: typeof TURN_CONTEXT;
  runId: string;
  /** The head exactly as it was sent: one leading text part of the user message. */
  text: string;
}

export interface TitleChangeEvent {
  ts: string;
  type: "metadata.title";
  title: string | null;
}

/** The agent runtime a run executed on. See `ExecutionBoundPayload`. */
export interface ExecutionBoundEvent {
  ts: string;
  type: "ai.nimblebrain.execution.bound";
  runId: string;
  runtime: string;
  runtimeSessionId?: string;
}

export interface SkillsLoadedEvent {
  ts: string;
  type: "skills.loaded";
  runId: string;
  skills: SkillsLoadedEntry[];
  totalTokens: number;
}

export interface ContextAssembledEvent {
  ts: string;
  type: "ai.nimblebrain.context.assembled";
  runId: string;
  sources: ContextAssembledSource[];
  excluded: ContextAssembledSource[];
  totalTokens: number;
  modelMaxContext?: number;
  headroomTokens?: number;
}

/**
 * Recorded when the runtime folds the oldest turns of a long conversation into
 * a single summary to bound context growth. The event is appended after all the
 * turns it summarizes; `compactedThroughTs` is the boundary — on replay, every
 * event with `ts < compactedThroughTs` is represented by `summary`, and turns at
 * or after it replay verbatim. Multiple compactions can accumulate; reconstruction
 * honors only the most recent (its summary already subsumes the earlier ones).
 * See `history/compaction.ts`.
 */
export interface HistoryCompactedEvent {
  ts: string;
  type: "ai.nimblebrain.history.compacted";
  /** Natural-language summary of every turn before `compactedThroughTs`. */
  summary: string;
  /** Boundary: events strictly before this timestamp are summarized. */
  compactedThroughTs: string;
  /** How many reconstructed messages the summary replaced (telemetry). */
  summarizedMessageCount: number;
}

/**
 * A curated connector-skill overlay surfaced into the conversation for the
 * first time, triggered by a matching connector tool call during a run.
 * The reconstructor appends the overlay, wrapped in `<connector-skill>`
 * containment, to a tool result of the iteration it was delivered in, and
 * lists it in that message's `metadata.connectorSkills`, so the guidance rides
 * the append-only history AND the runtime can detect it on replay to never
 * re-inject. Emitted at most once per (conversation, skill).
 */
export interface ConnectorSkillInjectedEvent {
  ts: string;
  type: "ai.nimblebrain.connector.skill.injected";
  /** The connector tool call that triggered the surfacing (e.g. `gmail__send`). */
  toolName: string;
  /** The overlay's skill name (matches the materialized manifest `name`). */
  skillName: string;
  /** The overlay body (markdown), surfaced verbatim into history. */
  skillBody: string;
  /** Storage tier, or `connector` for a curated overlay. */
  scope: string;
  /**
   * The call held until this body arrived. Absent on a body delivered after a
   * call that ran, or on a promotion. Replay reads it for the block's
   * provenance line, and the load ledger for `before_call`.
   */
  heldToolCallId?: string;
}

/**
 * A skill bound to a called tool did not reach the model on that call: its
 * body could not be fetched, one delivery's size limit left it out, or a
 * `beforeToolCall` hook renamed the call past the hold. Reconstruction ignores
 * it; the load ledger shows it, so a gap is visible rather than silent.
 */
export interface SkillNotDeliveredEvent {
  ts: string;
  type: "ai.nimblebrain.skill.not_delivered";
  runId: string;
  toolName: string;
  skillName: string;
  reason: "fetch_failed" | "capped" | "renamed_unheld";
}

/**
 * A skill was suppressed or restored FOR THIS CONVERSATION ONLY.
 *
 * The durable `status:` field in a skill's frontmatter is shared by every
 * conversation that loads the file — for a user-scope skill, across every
 * workspace that user touches. Recording the agent's "not for this task" as a
 * conversation event is what keeps that intent from becoming a global,
 * invisible edit to a file other conversations are reading.
 *
 * `suppressed: false` is a restore, not a delete: the log is append-only, so
 * the LAST event for a name wins. That also leaves the toggle history legible.
 */
export interface SkillSuppressionEvent {
  ts: string;
  type: "ai.nimblebrain.skill.suppression";
  runId: string;
  /** Skill name as `skills__list` reports it. */
  skillName: string;
  /** true = suppressed for this conversation; false = restored. */
  suppressed: boolean;
}

/**
 * A catalog skill's full body was delivered via the `nb__use_skill` activation
 * tool. The body itself rides the tool result (`tool.done`), so the
 * reconstructor synthesizes no message for this event — it stamps the
 * `metadata.synthetic = "skill_activated"` dedup marker onto the reconstructed
 * tool-result message identified by `toolCallId`. Also the cross-turn ledger
 * the activation tool's own already-delivered check reads. Emitted at most
 * once per (conversation, skill).
 */
export interface SkillActivatedEvent {
  ts: string;
  type: "ai.nimblebrain.skill.activated";
  runId: string;
  /** The `nb__use_skill` tool call whose result carried the body. */
  toolCallId: string;
  /** The activated skill's catalog name. */
  skillName: string;
  /**
   * Scope label for provenance / telemetry: the skill's storage tier
   * (`org` / `workspace` / `user` / `provided`), or `connector` for a curated
   * overlay, which names the connector it is bound to. Display only — the
   * delivery-dedup read keys on `skillName`. See ADR-0034.
   */
  scope: string;
  /** Approximate tokens of the delivered (capped) body. */
  tokens: number;
}

/**
 * Token usage for a forked model call that is NOT a conversation turn — the
 * compaction summarizer and the auto-title generator. These run the `fast`
 * slot outside the agentic loop and so emit no `llm.response`; without this
 * event their cost is invisible to the usage aggregator. It carries no
 * content (the produced text lands elsewhere — the summary seed, the title),
 * and reconstruction skips it, so it never becomes a message.
 */
export interface AuxUsageEvent {
  ts: string;
  type: "aux.usage";
  /** Which forked call produced this usage. */
  // `briefing` is read-only: historical lines carry it, nothing writes it now.
  source: "compaction" | "title" | "briefing";
  model: string;
  usage: TokenUsage;
  llmMs: number;
}

/** A call that waits for a person (ADR-0079), under the host's own id. */
export interface ApprovalRequestedEvent {
  ts: string;
  type: "ai.nimblebrain.tool.approval_requested";
  requestId: string;
  runId: string;
  toolCallId: string;
  /** The tool's name as the agent called it, which routes it again on approval. */
  name: string;
  /** The connector it routed to; an approval sends only to that one. */
  connector: { server: string; tool: string; endpoint: string };
  /** The arguments as checked: what the card shows and an approval sends. */
  input: Record<string, unknown>;
}

/** A person's one decision on a request. */
export interface ApprovalDecidedEvent {
  ts: string;
  type: "ai.nimblebrain.tool.approval_decided";
  requestId: string;
  decision: "approve" | "decline";
  decisionId: string;
  userId: string;
}

/** What an approved call came to. */
export interface ApprovalResultEvent {
  ts: string;
  type: "ai.nimblebrain.tool.approval_result";
  requestId: string;
  runId: string;
  toolCallId: string;
  state: "succeeded" | "failed" | "refused" | "unknown";
  output?: string;
}

/** Discriminated union of all conversation event types. */
export type ConversationEvent =
  | UserMessageEvent
  | RunStartEvent
  | LlmResponseEvent
  | ToolStartEvent
  | ToolDoneEvent
  | ToolProgressEvent
  | RunDoneEvent
  | RunErrorEvent
  | ExecutionBoundEvent
  | SkillsLoadedEvent
  | ContextAssembledEvent
  | ConnectorSkillInjectedEvent
  | SkillActivatedEvent
  | SkillNotDeliveredEvent
  | SkillSuppressionEvent
  | TitleChangeEvent
  | HistoryCompactedEvent
  | AuxUsageEvent
  | ModelBoundEvent
  | TurnContextEvent
  | ApprovalRequestedEvent
  | ApprovalDecidedEvent
  | ApprovalResultEvent;
