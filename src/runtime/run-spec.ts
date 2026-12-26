/**
 * The shape of an agent run, as the run-start door reads it.
 *
 * A run is one pass of the agentic loop on behalf of one principal, walled to
 * one workspace. Every way of starting one — a person typing in chat, the
 * run worker running a task's due occurrence, an operator pressing Run now —
 * describes itself as a {@link RunSpec} and hands it to `Runtime.startRun`,
 * which establishes the run and returns a {@link RunHandle}.
 *
 * The point of the type is that WHO asked is a parameter ({@link RunTrigger},
 * {@link RunPrincipal}) while HOW a run is established is not: the membership
 * gate, the tool set, the prompt, the budget, the sinks, and the engine are
 * resolved once, in one place, for every trigger. A new way to wake the agent
 * adds a `trigger` value and a caller that fills this in — not a second copy of
 * the establishment sequence.
 */

import type {
  Conversation,
  ConversationEventStore,
  PluginRequestAnswer,
} from "../conversation/types.ts";
import type { FileReference } from "../files/types.ts";
import type { UserIdentity } from "../identity/provider.ts";
import type {
  ConnectorSkillCandidate,
  EventSink,
  ThinkingEffort,
  ToolSchema,
  WrapUpLimit,
} from "../run/types.ts";
import type { SkillMatch } from "../skills/matcher.ts";
import type { Skill } from "../skills/types.ts";
import type { RunToolUsage } from "../usage/types.ts";
import type { RunLabels } from "./labels.ts";
import type { RequestContext } from "./request-context.ts";
import type { SpendAccount } from "./spend.ts";
import type { AppContext, ChatResult, TurnUsage } from "./types.ts";

/**
 * A user-message text content block. `attached` marks text the host added for
 * an attachment (its extracted text, or a note naming it), which the model
 * reads and the person does not: a conversation's display shows the person's
 * own text and the attachment as a chip. The model boundary
 * (`rehydrateUserResources`) sends only `type` and `text`.
 */
export type UserTextPart = { type: "text"; text: string; attached?: true };

/** A user-message MCP `resource_link` attachment block. */
export type UserResourceLinkPart = {
  type: "resource_link";
  uri: string;
  mimeType: string;
  name: string;
};

/**
 * What woke the agent. Exactly today's callers, no more:
 *
 *  - `chat`     — a person in a conversation (`/v1/workspaces/:wsId/chat*`, `startTurn`).
 *  - `schedule` — a task's scheduled occurrence (the run worker).
 *  - `manual`   — an operator pressing Run now (`tasks__run`).
 *  - `event`    — a notification a workspace admin routed to a task.
 *  - `api`      — a caller driving the runtime directly (embedded, CLI, evals).
 *
 * The value is descriptive, not a policy switch: nothing branches on a
 * *specific* trigger, and `chat` is distinguished from the rest only where the
 * distinction is real — an attended run has a person in the loop, so it keeps
 * the authoring tools an unattended one must not reach. `event` is on the
 * unattended side of that line for the same reason `schedule` is, and gets it
 * from being anything other than `chat` rather than from a rule of its own.
 */
export type RunTrigger = "chat" | "schedule" | "manual" | "event" | "api";

/** Who a run acts as. */
export interface RunPrincipal {
  /**
   * The identity the run acts as — the caller's, under every identity
   * provider. Drives prompt preferences and role-based tool visibility.
   */
  identity: UserIdentity;
  /**
   * The resolved owner id (`resolveRequestOwnerId`): the privacy partition for
   * the conversation store, the file store, and the membership gate.
   */
  ownerId: string;
}

/** The conversation a run belongs to, for runs that have one. */
export interface RunConversationBinding {
  /** The conversation's own workspace event store. */
  store: ConversationEventStore;
  /** The conversation record, already resolved (or created) by the door. */
  conversation: Conversation;
  /**
   * True when the run continues a conversation that already existed, false
   * when this run is the one that created it. It decides whether the workspace
   * membership behind the conversation is re-checked (see `Runtime.startRun`),
   * and whether the client is told a new conversation appeared.
   */
  resumed: boolean;
}

/** What the run is asked to do. */
export interface RunInput {
  /**
   * The user message that opens the run. For a run with a conversation it is
   * appended to the log and the engine reads the whole history back; for a run
   * without one it is the entire input.
   */
  content: Array<UserTextPart | UserResourceLinkPart>;
  /**
   * The author stamped on that message. Absent leaves the message unattributed.
   */
  userId?: string;
  /** File references persisted alongside the message. */
  fileRefs?: FileReference[];
  /** The plugin request this message answers, persisted alongside it. Chat only. */
  pluginRequestAnswer?: PluginRequestAnswer;
  /**
   * Text matched against skill triggers. Present for a chat (the user's raw
   * message); absent for an unattended run, which matches no trigger — its
   * prompt is a task description, not a phrase a skill should claim.
   */
  matchOn?: string;
  /**
   * Glob patterns narrowing the run's tools (`nb__*` always pass). A chat's set
   * only the turn-start tools; an unattended run's also bound what it can
   * activate and call.
   */
  allowedTools?: string[];
  /**
   * Glob patterns the run's owner consented to; an unattended run reaches only tools that
   * match these as well as `allowedTools`. Unattended only.
   */
  consentedTools?: string[];
  /**
   * Skills, by catalog name, delivered in full ahead of the run's opening
   * message, so the run never depends on the model choosing to load them.
   * Unattended only.
   */
  skills?: string[];
  /** Scopes the run to one app's briefing and tool surface. Chat only. */
  appContext?: AppContext;
}

/** The ceilings a run may not exceed. */
export interface RunBudget {
  /** Per-request iteration cap; falls back to the configured default. */
  maxIterations?: number;
  /** Input tokens the whole run may spend across every model call. Absent = no cap. */
  maxRunInputTokens?: number;
  /**
   * The run's wall-clock limit, enforced by the caller that set it (the tasks
   * executor ends a task run at its cap). A model credential the door mints for
   * the run expires at it plus the gateway's leeway. Absent = the run has no
   * limit of its own (a chat turn); the door then holds a run that carries a
   * model credential to the installation's ceiling itself.
   */
  maxRunDurationMs?: number;
  /**
   * The spend accounts the run draws on (`src/runtime/spend.ts`). Each model
   * call's output is clamped to what they allow and its worst case reserved
   * against them, then debited after it; the run ends with stopReason
   * `spend_limit` before a call they cannot pay for. Absent or empty = no
   * account, which is every chat.
   */
  spendAccounts?: SpendAccount[];
}

/**
 * How the door wants an aborted run reported.
 *
 *  - `throw`   — propagate the abort. The caller distinguishes cancel from
 *                error from the signal it owns, and the work done so far is
 *                already durable in the conversation log.
 *  - `partial` — return what the run accomplished, tagged
 *                `stopReason: "aborted"`. A run with nothing persisting its
 *                events has no other way to report the work it did, and silent
 *                abandonment is the worst failure mode.
 */
export type RunAbortDisposition = "throw" | "partial";

/** One agent run, fully described. */
export interface RunSpec {
  trigger: RunTrigger;
  principal: RunPrincipal;
  /**
   * The ONE workspace this run is walled to: its tools, its skills, its
   * connector overlays, its file partition, and its model slots. Membership of
   * it is re-checked at the door.
   */
  workspaceId: string;
  /**
   * The workspace the prompt NARRATES — installed apps,
   * the "## Workspace" block, the workspace persona. Equal to `workspaceId` for
   * a run focused on its workspace; absent for a run merely *housed* in a
   * workspace (an unfocused task), which is walled to that workspace without
   * being about it.
   */
  briefingWorkspaceId?: string;
  /** Present when the run belongs to a persisted conversation. */
  conversation?: RunConversationBinding;
  input: RunInput;
  budget: RunBudget;
  /**
   * What the run is about, as the source that starts it names it: at most 8
   * opaque key-value pairs within the bounds in `src/runtime/labels.ts`, which
   * the door checks before the run starts. The kernel stamps them on every
   * usage ledger line the run produces and never interprets them. Absent for
   * a chat.
   */
  labels?: RunLabels;
  /**
   * The run's model, already resolved and qualified. The door resolves it
   * because only the door knows whether a binding outranks the request — a
   * conversation runs on the model it was born with for its whole life.
   */
  model: string;
  /**
   * Reasoning depth for this run, in place of the configured
   * `thinkingEffort`. It stands where that tier does in `resolveThinking`, so
   * an operator's `thinking` of `off` or `adaptive` still wins and a model
   * that does not reason gets none. Absent = the configured depth.
   */
  thinkingEffort?: ThinkingEffort;
  /** Cancellation, threaded into the engine and down to every tool call. */
  signal?: AbortSignal;
  /** The run's id, when the caller minted it ahead of the run; absent, the door mints one. */
  runId?: string;
  /** Per-request event sink (SSE stream, executor tap) joined to the defaults. */
  sink?: EventSink;
  onAbort: RunAbortDisposition;
  /**
   * Called once, inside the run's own request context, when the run is
   * established: past the gate, its opening message recorded, before any
   * model call. For work the caller starts beside the run (a chat's first
   * title), so it is attributed and scoped as the run is. It must not throw
   * or block: the run does not wait for it.
   */
  onEstablished?: () => void;
}

/** A skill an unattended run declared, resolved to its body. */
export interface DeclaredSkill {
  name: string;
  /** Storage tier, or `connector` for a curated overlay. */
  scope: string;
  body: string;
}

/**
 * One skill reaching (or missing) the model during a run, for a caller with no
 * conversation log to read it from. `loadedBy` is the load ledger's vocabulary
 * for the runtime's own channels, plus `declared`: given in the system prompt
 * because the run named it. `status` marks a bound skill that did NOT arrive.
 */
export interface SkillDelivery {
  name: string;
  loadedBy: "declared" | "before_call" | "tool_use" | "activation";
  status?: "fetch_failed" | "capped" | "renamed_unheld";
}

/** A started (and completed) run. */
export interface RunHandle {
  /** The run's correlation id. */
  runId: string;
  /** The conversation the run belongs to, or `null` for a one-shot run. */
  conversationId: string | null;
  /**
   * The request context the run executed under. Exposed so a caller can spend
   * on the run's behalf after it returns — chat's auto-title does — and have
   * that spend attributed to the same conversation and workspace slots.
   */
  context: RequestContext;
  /** Everything the agent wrote, every message joined. See `RunResult.output`. */
  output: string;
  /** The agent's final message alone. See `RunResult.finalText`. */
  finalText: string;
  /** The skill a trigger phrase matched, if any. */
  skillName: string | null;
  toolCalls: ChatResult["toolCalls"];
  stopReason: string;
  /** The last model call's unified finish reason. See `RunResult.finishReason`. */
  finishReason?: string;
  /** The last model call's provider-native stop reason. See `RunResult.finishReasonRaw`. */
  finishReasonRaw?: string;
  /**
   * The account that stopped the run, when `stopReason` is `spend_limit`. With
   * `max_input_tokens`, `MODEL_GATEWAY_BUDGET_ACCOUNT` when the model gateway
   * held the cap and refused the run's next call; absent when the engine did.
   */
  spendAccountId?: string;
  /**
   * With a stop by one of the run's own spend accounts: `reserved` when other
   * runs' reservations held what the run needed and the balance alone would
   * have paid, else `exhausted` (`SpendHold.stopOf`).
   */
  spendStop?: "exhausted" | "reserved";
  /** See `RunResult.wrapUpLimit`. */
  wrapUpLimit?: WrapUpLimit;
  usage: TurnUsage;
  /** The run's cost in USD; see `ChatResult.costUsd`. */
  costUsd: number;
  /**
   * Model calls at a model the catalog has no rates for, present only when
   * non-zero. Their cost is not in `costUsd`, so the cost is incomplete.
   */
  unpricedCalls?: number;
  /**
   * What the run's tool calls reported using, one row per (server, meter, unit,
   * cost currency), present only when a call reported any. Its cost is the
   * servers', never in `costUsd`.
   */
  toolUsage?: RunToolUsage[];
  /** Every skill the run was given, or that missed it, in order. */
  skillsDelivered: SkillDelivery[];
}

/**
 * The prompt a run reasons with, and the tool surface it reasons over.
 *
 * One value because the two are resolved together and cannot be resolved apart:
 * the matched skill composes into the prompt, and its `allowed-tools` decides
 * the surfaced set.
 */
export interface RunComposition {
  /** The ACTIVE tool set the model sees. */
  tools: ToolSchema[];
  /** The skill a trigger phrase matched, composed into the prompt. */
  skill: Skill | null;
  /** The match itself, which also carries the phrase, for load telemetry. */
  skillMatch: SkillMatch | null;
  /** The always-on context channel — every tier's `always` skills + persona. */
  alwaysOnSkills: Skill[];
  /** Overlays the engine may surface once into history mid-run. */
  connectorSkillCandidates: ConnectorSkillCandidate[];
  /** The skills the run declared, with the bodies its system prompt carries. */
  declaredSkills: DeclaredSkill[];
  /** The focused app's guide skill, when `<app-guide>` carries its body this turn. */
  guideSkill: string | null;
  /** The cached system prefix. */
  stableSystem: string;
  /** The per-run head that rides the latest user message instead of the prefix. */
  volatileHead: string;
  /** Both segments folded, for budgeting and telemetry size counts. */
  systemPrompt: string;
}
