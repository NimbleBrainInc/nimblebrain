/**
 * A model call that failed a turn, in a person's words.
 *
 * The agent reports a failed call's HTTP status and the provider's own reason
 * (`AcpModelFailure`). The provider's reason is its wire body, often JSON, so
 * the chat shows a sentence chosen by the status alone and the reason goes to
 * the log. The runtime reads no provider's protocol (ADR-0088): a failure the
 * status cannot name, such as a context window exceeded with a 400, reads as a
 * refused request until the agent classifies it.
 */

/** The `code` on the chat's error frame, by what the status says happened. */
export type ModelCallErrorCode =
  | "model_rate_limited"
  | "model_overloaded"
  | "model_request_too_large"
  | "model_provider_error"
  | "model_request_refused";

/**
 * A model call the provider failed, with the stream error code the runtime
 * sends to the browser. Its `cause` is the agent's error, raw reason and all.
 */
export class ModelCallError extends Error {
  override readonly name = "ModelCallError";
  readonly code: ModelCallErrorCode;
  /** The failed call's HTTP status, as the agent reported it. */
  readonly status: number;
  /** Whether the same call can succeed later: a rate limit or a provider's own failure. */
  readonly transient: boolean;

  constructor(status: number, options?: ErrorOptions) {
    const { code, message } = describeStatus(status);
    super(message, options);
    this.code = code;
    this.status = status;
    this.transient = code !== "model_request_refused" && code !== "model_request_too_large";
  }
}

/** What a failed call's status says happened, as a code and the sentence the chat shows. */
function describeStatus(status: number): { code: ModelCallErrorCode; message: string } {
  if (status === 429) {
    return {
      code: "model_rate_limited",
      message: "The model provider is rate-limiting requests. Try again in a moment.",
    };
  }
  // 529 is Anthropic's overloaded status; 503 is every provider's.
  if (status === 503 || status === 529) {
    return {
      code: "model_overloaded",
      message: "The model provider is overloaded right now. Try again in a moment.",
    };
  }
  if (status === 413) {
    return {
      code: "model_request_too_large",
      message:
        "This request is too large for the model provider, often because of large attachments or a long conversation. Remove attachments or start a new conversation.",
    };
  }
  if (status >= 500) {
    return {
      code: "model_provider_error",
      message: "The model provider had a problem answering. Try again in a moment.",
    };
  }
  return {
    code: "model_request_refused",
    message: `The model provider refused the request (status ${status}).`,
  };
}
