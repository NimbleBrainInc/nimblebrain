// ---------------------------------------------------------------------------
// The events the two SSE streams send to a client, by stream.
//
// `WorkspaceStreamEvents` is `GET /v1/events`; `ConversationStreamEvents` is
// `GET /v1/workspaces/:wsId/conversations/:id/events`. Each maps an
// SSE `event:` name to its `data:` payload.
//
// Each catalog is also the stream's allowlist: a run event reaches a client
// only if its stream's catalog lists it (`SSE_ROUTES` in `src/api/events.ts`,
// `STREAMED_RUN_EVENTS` in `src/runtime/turn-stream.ts`). An event no client
// reads is not listed, so it stays on the server; the system prompt in
// `run.start` and connector skill bodies are the reason that matters.
//
// Like `responses.ts`, this module imports nothing outside this directory, so
// `bun run codegen` emits it into `web/src/_generated/api/` on its own. An
// run event forwarded to a stream is restated here from
// `RunEventPayloads`, and `events-drift-guard.ts` holds each restatement to
// its source: the same keys, and the engine payload assignable to the wire one.
// A field whose type another package owns (an AI SDK content block) is restated
// as loosely as the web needs it.
// ---------------------------------------------------------------------------

import type { ChatResponse, PlacementEntry, TokenUsage, ToolCallResponse } from "./responses.ts";

// ── Shared shapes ───────────────────────────────────────────────────────────

/** Mirrors `ConnectionState` (`src/connectors/runtime/connection.ts`). */
export type ConnectionState =
  | "starting"
  | "running"
  | "crashed"
  | "dead"
  | "stopped"
  | "not_authenticated"
  | "pending_auth"
  | "reauth_required";

/** Mirrors `PlacementDeclaration` (`src/connectors/runtime/types.ts`). */
export type PlacementDeclaration = Omit<PlacementEntry, "serverName" | "priority" | "wsId"> & {
  priority?: number;
};

/** Mirrors `ConnectorUiMeta` (`src/connectors/runtime/types.ts`). */
export interface ConnectorUiMeta {
  placements?: PlacementDeclaration[];
}

/** Mirrors `ResourceLinkInfo` (`src/run/content-helpers.ts`). */
export interface ResourceLinkInfo {
  uri: string;
  name?: string;
  mimeType?: string;
  description?: string;
}

/** Mirrors `SkillsLoadedEntry` (`src/run/events.ts`). */
export interface SkillsLoadedEntry {
  id: string;
  /** The skill's own name. */
  name: string;
  /** The MCP server that published the skill, when one did. */
  connector?: string;
  /** Loading mechanism's layer: 0 = always-on, 3 = tool-affinity, 4 = trigger. */
  layer: 0 | 3 | 4;
  scope: "org" | "workspace" | "user" | "provided";
  version: string;
  tokens: number;
  /** SHA-256 hex of the skill body composed into the prompt. */
  contentHash: string;
  loadedBy: "always" | "tool_affinity" | "trigger";
  reason: string;
}

/** The AI SDK unified finish reason. */
export type FinishReason = "stop" | "length" | "content-filter" | "tool-calls" | "error" | "other";

/** A periodic keepalive. Carries nothing a client needs. */
export interface HeartbeatEvent {
  timestamp: string;
}

// ── GET /v1/events ──────────────────────────────────────────────────────────

/** A connector was installed in a workspace. */
export interface ConnectorInstalledEvent {
  wsId: string;
  serverName: string;
  connectorName: string;
  version: string;
  ui: ConnectorUiMeta | null;
  placements: PlacementDeclaration[] | null;
}

/** A connector was removed from a workspace. */
export interface ConnectorUninstalledEvent {
  serverName: string;
  connectorName: string;
  wsId: string;
}

/** A workspace's UI placements changed outside a connector install or uninstall (a catalog refresh or an installed plugin's record change). */
export interface PlacementsChangedEvent {
  wsId: string;
}

/** A person's own connector or plugin was turned on or off in a workspace. Sent to that person only. */
export interface ConnectorGrantChangedEvent {
  userId: string;
  /** The connector. Absent when `address` names a plugin with no connection. */
  serverName?: string;
  /** The plugin, by its address, when it has no connection to name. */
  address?: string;
  wsId: string;
  granted: boolean;
}

interface ConnectionStateChangedFields {
  serverName: string;
  connectorName: string;
  principalId: string;
  state: ConnectionState;
  authorizationUrl?: string;
  lastError?: string;
}

/**
 * A remote connector's connection changed state for one principal. Names exactly
 * one owner: a workspace (`wsId`), or a person (`userId`) for their own plugin,
 * sent to that person only.
 */
export type ConnectionStateChangedEvent =
  | (ConnectionStateChangedFields & { wsId: string })
  | (ConnectionStateChangedFields & { userId: string });

interface ServerNotificationFields {
  /** The bare server name, an iframe's `data-app`. */
  server: string;
  /** One of the host's relayed notification methods. */
  method: string;
  params?: Record<string, unknown>;
}

/** An app server's notification, for that server's views. Names exactly one owner. */
export type ServerNotificationEvent =
  | (ServerNotificationFields & { workspaceId: string })
  | (ServerNotificationFields & { userId: string });

/** A conversation got its title. Sent to its owner only. */
export interface ConversationTitleEvent {
  conversationId: string;
  title: string;
  ownerId: string;
}

/** Configuration or preferences changed; `fields` names what. */
export interface ConfigChangedEvent {
  fields: string[];
}

/** A notification reached a workspace's inbox. */
export interface NotificationCreatedEvent {
  workspaceId: string;
  /** `<source>:<eventId>`, the notification's wire id. */
  id: string;
  /** Position in the workspace's inbox; the `?after=` cursor. */
  seq: number;
  source: string;
  name: string;
  level: "info" | "attention" | "urgent";
  title: string;
  subject?: string;
  receivedAt: string;
  /** Items unread in this workspace's inbox once this one landed. */
  unread: number;
}

/** Items in a workspace's inbox were marked read. */
export interface NotificationReadEvent {
  workspaceId: string;
  /** The wire ids this mark changed. */
  ids: string[];
  /** Items unread in this workspace's inbox after the mark. */
  unread: number;
}

/** A notification route target delivered. */
export interface NotificationDeliveredEvent {
  workspaceId: string;
  id: string;
  seq: number;
  routeId: string;
  target: string;
  attempts: number;
}

/** A notification route target reached a terminal outcome other than delivery. */
export interface NotificationDeliveryFailedEvent extends NotificationDeliveredEvent {
  outcome: "pending" | "denied" | "skipped" | "failed";
  classification?: string;
  error?: string;
}

/** Every event `GET /v1/events` sends, by SSE event name. */
export interface WorkspaceStreamEvents {
  heartbeat: HeartbeatEvent;
  "connector.installed": ConnectorInstalledEvent;
  "connector.uninstalled": ConnectorUninstalledEvent;
  "placements.changed": PlacementsChangedEvent;
  "connector.grant_changed": ConnectorGrantChangedEvent;
  "connection.state_changed": ConnectionStateChangedEvent;
  "server.notification": ServerNotificationEvent;
  "conversation.title": ConversationTitleEvent;
  "config.changed": ConfigChangedEvent;
  "notification.created": NotificationCreatedEvent;
  "notification.read": NotificationReadEvent;
  "notification.delivered": NotificationDeliveredEvent;
  "notification.delivery_failed": NotificationDeliveryFailedEvent;
}

// ── GET /v1/workspaces/:wsId/conversations/:id/events ────────────────────────

/** The first frame of every subscription. */
export interface SubscribedEvent {
  /** Whether a turn is in flight. */
  isActive: boolean;
  /** The in-flight turn's latest sequence number. */
  activeSeq: number;
}

/** The user's message that started a turn. */
export interface UserMessageEvent {
  content: string;
  userId?: string;
  /**
   * Set when the message answers a plugin request card: the shape of
   * `PluginRequestAnswer` (`src/platform/schemas/plugins.ts`), restated
   * because these wire types import nothing outside this folder.
   */
  pluginRequestAnswer?: { serverName: string; answer: "use" | "not_now" };
  /** Set on a frame a peer tab broadcast; absent from a turn's own replay. */
  displayName?: string;
  timestamp: string;
}

/** The turn was stopped. */
export type CancelledEvent = Record<string, never>;

/** The turn failed. */
export interface StreamErrorEvent {
  /**
   * Machine-readable error code: `model_auth_failed` when the agent called one
   * of the installation's model providers and its API key was rejected, or no
   * provider is configured (retrying cannot succeed), `model_unavailable` when
   * the conversation's model cannot run: its provider is not configured or
   * answered 404, so a new conversation on another model can go on, a model
   * call the provider failed by what its status says: `model_rate_limited`
   * (429), `model_overloaded` (503, 529), `model_request_too_large` (413,
   * retrying cannot fix it), `model_provider_error` (any other 5xx) or
   * `model_request_refused` (any other status), each with a plain
   * message and never the provider's body, `buffer_overflow` when the turn hit
   * the per-run event cap, `agent_unreachable` when the runtime's agent worker did not
   * answer, `agent_busy` when every agent worker stayed at its session cap
   * (retrying in a moment can succeed), `agent_model_unavailable` when the
   * agent refuses the conversation's model (retrying cannot fix it),
   * `agent_<code>` for a failure the agent classified (such as
   * `agent_signed_out`, which retrying cannot fix), `budget_needs_gateway`
   * when the run has a spend budget and the installation has no model gateway
   * to hold it (retrying cannot fix it), `budget_needs_grants` when it has one
   * and the installation's model gateway does not hold the run to a grant
   * (retrying cannot fix it), `agent_connection_lost` when the agent worker went
   * away mid-turn, `run_deadline_exceeded` when the run reached its time limit,
   * `engine_error` otherwise, whose message is any error the runtime caught.
   */
  error: string;
  message: string;
}

/** A turn's conversation is resolved and its run is about to start. */
export interface ChatStartEvent {
  conversationId: string;
  /** The model the conversation is bound to. */
  model: string;
}

/** Streamed model text (`text.delta`) or reasoning (`reasoning.delta`). */
export interface TextDeltaEvent {
  runId: string;
  text: string;
}

/** A tool call is about to execute, with the input as the model sent it. */
export interface ToolStartEvent {
  runId: string;
  name: string;
  id: string;
  /** The tool's inline `ui://` binding, when it has one. */
  resourceUri?: string;
  input: Record<string, unknown>;
  /** The model called it through `nb__call_tool`; `name` and `input` are the tool it called. */
  unwrapped?: true;
}

/** A tool's raw result, sent when the tool has an inline UI binding. */
export interface ToolResultPayload extends ToolCallResponse {
  _meta?: Record<string, unknown>;
}

/** A tool call finished. */
export interface ToolDoneEvent {
  runId: string;
  name: string;
  id: string;
  ok: boolean;
  ms: number;
  resourceUri?: string;
  /** The full output text. */
  output: string;
  result?: ToolResultPayload;
  /** The bounded text the model saw, when it differs from `output`. */
  modelOutput?: string;
  resourceLinks?: ResourceLinkInfo[];
  supervisorTripped?: true;
  trippedTool?: string;
  consecutiveRepeats?: number;
  /** The call did not run; it waits for guidance or instructions the model has not read yet. */
  held?: true;
  /** The host refused the call before dispatching it; no tool ran. */
  refused?: true;
  /** Why it was held; absent when it waits for skill guidance. */
  heldReason?: "tool_schema_pending";
  /** The tool whose instructions the result carries, and their hash. */
  schemaRead?: { name: string; hash: string };
  /** What the call used, as the server reported it: one entry per meter. */
  usage?: ToolUsageItem[];
  /** The workspace the call ran in. */
  workspaceId?: string;
}

/** One entry of a tool call's usage report. Every number is a decimal string. */
export interface ToolUsageItem {
  meter: string;
  quantity: string;
  unit: "request" | "result" | "page" | "token" | "check" | "second" | "byte";
  status: "final" | "estimated";
  cost?: { amount: string; unit: string };
}

/** A provider call completed. */
export interface LlmDoneEvent {
  runId: string;
  model: string;
  /** AI SDK content blocks. */
  content: unknown[];
  usage: TokenUsage;
  llmMs: number;
  finishReason: FinishReason;
  finishReasonRaw?: string;
  /** Content an external agent's turn produced, recorded for replay: not a model call. */
  transcriptOnly?: boolean;
}

/** The skills composed into this turn's prompt. */
export interface SkillsLoadedEvent {
  runId: string;
  skills: SkillsLoadedEntry[];
  totalTokens: number;
}

/** The frames the runtime builds for a turn itself; every other run frame is a forwarded run event. */
export type TurnFrame = "user.message" | "done" | "cancelled" | "error";

/** The stream's control frames, which carry no turn content. */
export type ControlFrame = "subscribed" | "heartbeat";

/** Every event `GET /v1/workspaces/:wsId/conversations/:id/events` sends, by SSE event name. */
export interface ConversationStreamEvents {
  subscribed: SubscribedEvent;
  heartbeat: HeartbeatEvent;
  "user.message": UserMessageEvent;
  done: ChatResponse;
  cancelled: CancelledEvent;
  error: StreamErrorEvent;
  "chat.start": ChatStartEvent;
  "text.delta": TextDeltaEvent;
  "reasoning.delta": TextDeltaEvent;
  "tool.start": ToolStartEvent;
  "tool.done": ToolDoneEvent;
  "llm.done": LlmDoneEvent;
  "skills.loaded": SkillsLoadedEvent;
}
