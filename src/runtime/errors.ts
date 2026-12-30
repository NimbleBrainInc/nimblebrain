/** Thrown when a chat request arrives for a conversation that already has an active run. */
export class RunInProgressError extends Error {
  readonly code = "run_in_progress";
  constructor(public readonly conversationId: string) {
    super(`Conversation ${conversationId} already has an active run`);
    this.name = "RunInProgressError";
  }
}

/**
 * The reason a run the door held to a time limit ends with: a run on a runtime
 * that takes a per-run model credential, with no limit of its own, is held to
 * the installation's longest run, because its credential lasts no longer.
 */
export class RunDeadlineExceededError extends Error {
  readonly code = "run_deadline_exceeded";
  constructor(
    public readonly runtime: string,
    public readonly limitMs: number,
  ) {
    super(
      `The run on agent runtime ${runtime} reached its ${Math.round(limitMs / 1000)}s limit (runs.maxRunDurationMs) and was stopped`,
    );
    this.name = "RunDeadlineExceededError";
  }
}

/**
 * Thrown when a caller attempts to read or write a conversation they
 * don't own. Conversations are single-owner: the conversation's
 * `ownerId` must match the requesting identity.
 *
 * The HTTP handler maps this to `403 conversation_access_denied`.
 * Returning a `404` would be a defensible alternative (don't leak
 * existence), but the caller already supplied an authenticated
 * identity AND a specific conversation id — leaking "exists but not
 * yours" vs. "doesn't exist" is fine in that posture.
 */
export class ConversationAccessDeniedError extends Error {
  readonly code = "conversation_access_denied";
  constructor(
    public readonly conversationId: string,
    public readonly userId: string,
  ) {
    super(`Conversation ${conversationId} cannot be accessed by user ${userId}`);
    this.name = "ConversationAccessDeniedError";
  }
}

/**
 * Thrown when a chat or upload names a conversation that is not one of the
 * caller's conversations in the workspace the request addresses. A request
 * under `/v1/workspaces/<wsId>/` reaches only conversations stored under that
 * workspace (ADR-0037), so a conversation stored in another workspace, one
 * owned by someone else, and one that does not exist are one answer: the
 * caller learns nothing about where, or whether, the id exists.
 *
 * The HTTP handler maps this to `404 conversation_not_found`.
 */
export class ConversationNotFoundError extends Error {
  readonly code = "conversation_not_found";
  constructor(
    public readonly conversationId: string,
    public readonly workspaceId: string,
  ) {
    super(`Conversation ${conversationId} not found in workspace ${workspaceId}`);
    this.name = "ConversationNotFoundError";
  }
}

/**
 * Thrown when a person starts or continues a chat in a workspace where their
 * seat carries no role the kernel knows (ADR-0092). A chat asks for no
 * permission by name, but it spends, so a seat whose role holds nothing starts
 * none. The HTTP layer answers it `403 permission_denied`.
 */
export class ChatRoleRequiredError extends Error {
  readonly code = "permission_denied";
  constructor(
    public readonly userId: string,
    public readonly workspaceId: string,
  ) {
    super("Chatting in this workspace needs a seat with a role the workspace recognises.");
    this.name = "ChatRoleRequiredError";
  }
}

/**
 * Thrown when a chat is asked of an instance that offers none: no plugin
 * implements the conversations contract, so there is nowhere to keep a
 * conversation (ADR-0076, chat is derived from the contract). The HTTP layer
 * answers it `404 chat_disabled`, and every chat route refuses it up front.
 */
export class ChatDisabledError extends Error {
  readonly code = "chat_disabled";
  constructor() {
    super("Chat is turned off on this instance: no plugin implements the conversations contract.");
    this.name = "ChatDisabledError";
  }
}

/**
 * Thrown when the owner of a conversation tries to RESUME it but is no longer a
 * member of the workspace the conversation lives in. A conversation is sealed to
 * its workspace (its tools/skills/apps resolve there), so resuming it as a
 * non-member would hand someone offboarded from that workspace its tools —
 * ambient authority into a workspace they were removed from. Ownership is
 * necessary but not sufficient on resume: continued membership is also required.
 *
 * Reads stay owner-gated (a removed member can still READ their own authored
 * conversation); this gates only the active/resume path. Subclasses
 * `ConversationAccessDeniedError` so it inherits the same
 * `403 conversation_access_denied` HTTP mapping (the caller learns only "no
 * access"), while staying a distinct type so logs/telemetry/tests can tell an
 * offboarding denial from an ownership denial.
 */
export class ConversationWorkspaceAccessDeniedError extends ConversationAccessDeniedError {
  constructor(
    conversationId: string,
    userId: string,
    public readonly conversationWorkspaceId: string,
  ) {
    super(conversationId, userId);
    this.name = "ConversationWorkspaceAccessDeniedError";
  }
}

/**
 * Thrown by `executeTask` when a task fires but its owner is no longer an
 * active member of the task's provenance workspace: removed from it, or
 * deactivated. A task runs *as its owner*, walled to the workspace it was
 * created in — so such an owner must not keep acting in that workspace (the
 * tasks analog of the conversation resume gate). The run worker reports it as
 * `not_started` with `membership_revoked`, which the tasks contract answers by
 * disabling the definition until a grant-marked call re-enables it.
 */
export class WorkspaceMembershipRevokedError extends Error {
  readonly code = "workspace_membership_revoked";
  constructor(
    public readonly userId: string,
    public readonly workspaceId: string,
  ) {
    super(`User ${userId} is not an active member of workspace ${workspaceId}`);
    this.name = "WorkspaceMembershipRevokedError";
  }
}

/**
 * Thrown when an unattended run's `allowedTools` names tools that nothing the
 * run can reach matches: their connector is missing, disconnected, or not
 * running. The owner declared those tools as the run's job, so the run cannot
 * do it, and it is refused before its first model call. The run worker reports
 * it as `not_started` with `tools_unavailable`, a failure, which a run that
 * never attempted the tool would otherwise not be (it ends normally and reads
 * Succeeded).
 */
export class DeclaredToolsUnavailableError extends Error {
  readonly code = "declared_tools_unavailable";
  constructor(public readonly tools: readonly string[]) {
    super(
      `Declared tool${tools.length === 1 ? "" : "s"} unavailable: ${tools.join(", ")}. ` +
        `Nothing this run can reach matches ${tools.length === 1 ? "it" : "them"}: the ` +
        `connector is missing, disconnected, or not running in this workspace, so the run ` +
        `did not start.`,
    );
    this.name = "DeclaredToolsUnavailableError";
  }
}

/**
 * Thrown before an unattended run's first model call when a skill it declares
 * (`TaskRequest.skills`) is not one its workspace offers: unknown, disabled, or
 * published by a connector that is gone. Left to run, it would do its job
 * without the guidance the owner named for it.
 */
export class DeclaredSkillsUnavailableError extends Error {
  readonly code = "declared_skills_unavailable";
  constructor(public readonly skills: readonly string[]) {
    super(
      `Declared skill${skills.length === 1 ? "" : "s"} unavailable: ${skills.join(", ")}. ` +
        `The task's workspace offers no skill by ${skills.length === 1 ? "that name" : "those names"}, ` +
        `so the run did not start.`,
    );
    this.name = "DeclaredSkillsUnavailableError";
  }
}

/**
 * Thrown when the conversations plugin holds a conversation it cannot read
 * (the contract's `conversation_corrupted`). The HTTP layer answers it
 * `422 conversation_corrupted`: the request is well-formed, but the stored
 * conversation cannot serve it until its storage is repaired or it is deleted.
 */
export class ConversationCorruptedError extends Error {
  readonly code = "conversation_corrupted";
  constructor(
    public readonly conversationId: string,
    detail: string,
  ) {
    super(`Conversation ${conversationId} cannot be read: ${detail}`);
    this.name = "ConversationCorruptedError";
  }
}

/**
 * Thrown when a chat request names a model the deployment does not permit.
 *
 * Only a caller-supplied concrete model reaches this. An omitted model and a
 * slot name both resolve to operator config, which is governed where it is
 * written (`set_model_config` validates, and the seed is the operator's own
 * file) — checking it here would refuse to start a deployment whose config
 * predates its allowlist.
 *
 * Rejecting rather than substituting a permitted model is deliberate: the
 * resolved value is written to `Conversation.model` at create and is immutable
 * for the conversation's life, so a silent substitution would pin the caller
 * to a model they did not ask for, permanently and without a signal.
 *
 * The HTTP handler maps this to `400 model_not_allowed`.
 */
export class ModelNotAllowedError extends Error {
  readonly code = "model_not_allowed";
  constructor(
    public readonly model: string,
    public readonly configuredProviders: string[],
    /** Why, and what to do, when the default reason does not say it. */
    message?: string,
  ) {
    super(
      message ??
        `Model "${model}" is not permitted. Either its provider is not configured or it is not in the allowlist. ` +
          `Configured providers: ${configuredProviders.join(", ") || "(none)"}`,
    );
    this.name = "ModelNotAllowedError";
  }
}

/** A run term only the model gateway's grant can hold. */
export type BudgetTerm = "spend_accounts" | "max_run_input_tokens";

function budgetOf(term: BudgetTerm): string {
  return term === "spend_accounts" ? "spend accounts" : "an input-token cap";
}

/**
 * Thrown at the door, before a run starts, when the run has a spend budget
 * (spend accounts or an input-token cap) and the installation has no model
 * gateway to hold the run to its grant (ADR-0086, ADR-0088). Retrying cannot fix it: the installation needs a
 * gateway, or the run must drop its budget. `code` reaches the chat as the
 * stream error's code, so the chat states the fix and offers no retry.
 */
export class BudgetNeedsGatewayError extends Error {
  readonly code = "budget_needs_gateway";
  constructor(public readonly term: BudgetTerm) {
    super(
      `This run has a spend budget (${budgetOf(term)}), and this installation has no model gateway to hold it. Configure execution.modelGateway, or remove the budget.`,
    );
    this.name = "BudgetNeedsGatewayError";
  }
}

/**
 * Thrown at the door, before a run starts, when the run has a spend budget and
 * the installation has a model gateway that does not hold the default agent
 * runtime's runs to a grant: the gateway has not said it enforces grants (its
 * `GET /providers` answer carries no `"grants": true`), or the runtime takes no
 * model credential from the door (ADR-0063, ADR-0088). Configuring a gateway is
 * not the fix, so the message says what is. `transient` when a later run may
 * be held: the default takes the run's model credential and the gateway has not
 * yet said whether it enforces grants.
 */
export class BudgetNeedsGrantsError extends Error {
  readonly code = "budget_needs_grants";
  constructor(
    public readonly term: BudgetTerm,
    public readonly transient: boolean,
  ) {
    super(
      `This run has a spend budget (${budgetOf(term)}), and the model gateway does not hold the default agent runtime's runs to a grant. Run a model gateway that enforces grants, with an agent runtime that takes the run's model credential, or remove the budget.`,
    );
    this.name = "BudgetNeedsGrantsError";
  }
}

/**
 * Thrown at the door, before a run starts, when its description names labels
 * out of bounds (`checkRunLabels`, `src/runtime/labels.ts`). The source chose
 * them, so retrying the same description cannot fix it.
 */
export class RunLabelsInvalidError extends Error {
  readonly code = "run_labels_invalid";
  constructor(public readonly reason: string) {
    super(`The run's labels are out of bounds: ${reason}, so the run did not start.`);
    this.name = "RunLabelsInvalidError";
  }
}
