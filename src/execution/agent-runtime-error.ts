/**
 * A run an agent runtime could not execute, for a reason a person can act on:
 * its worker does not answer, every worker is at its session cap, or the agent reported why its turn failed (a
 * signed-out CLI, a plan's limit). `code` reaches the chat as the stream
 * error's code and `message` is shown as written, so it names the fix.
 */
export class AgentRuntimeError extends Error {
  override readonly name = "AgentRuntimeError";

  constructor(
    /**
     * `agent_unreachable`, `agent_busy` (every worker stayed at its session
     * cap), `agent_contract_mismatch`, `agent_model_unavailable` (the agent
     * refused the run's model), or `agent_<code>` for a failure the agent
     * classified.
     */
    readonly code: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** What a person reads when every worker stayed at its session cap. */
export const AGENT_BUSY_MESSAGE = "The agents are busy. Try again in a moment.";
