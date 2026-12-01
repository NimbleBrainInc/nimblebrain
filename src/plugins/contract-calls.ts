/**
 * How the kernel's own contract calls are bounded and observed (`BoundServer.call`).
 *
 * - **Every call has a deadline, never infinite.** The caller names one for the kind of
 *   call it makes ({@link ContractCallOptions.deadlineMs}); with none it is
 *   {@link CONTRACT_CALL_DEADLINE_MS}. A caller's `signal` ends it sooner. Either way the
 *   request is cancelled on the wire (`notifications/cancelled`), so the server can stop
 *   the work, and the call fails with {@link ContractCallTimeoutError} or
 *   {@link ContractCallAbortedError}: plain errors, not a contract answer, so a caller
 *   handles them as a call that may or may not have landed. A signal that aborts because
 *   its caller's own deadline passed ({@link isDeadlineReason}: a scheduled job's
 *   deadline, an `AbortSignal.timeout`) ends the call as a timeout, not a cancel.
 * - **A server that times out repeatedly is restarted.** {@link TIMEOUTS_BEFORE_RESTART}
 *   calls in a row that pass their deadline (theirs or their caller's) on one connection,
 *   with none answered
 *   between them, mean the process is alive and not answering: the kernel closes its
 *   connection, and the supervisor restarts it like any exit, with its backoff.
 * - **Every call is one `contract.call` span and two metrics**, labelled by contract and
 *   tool only ({@link recordContractCall}). Never arguments, answers, owners or
 *   workspaces.
 */

import { SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
import { contractCallDurationSeconds, contractCallsTotal } from "../api/metrics.ts";
import { requestIdentityAttrs, withSpan } from "../observability/index.ts";
import { DeadlineExceededError } from "../scheduling/types.ts";
import { AnswerInvalidError, ContractToolError } from "./contract-answers.ts";

/**
 * The deadline of a kernel contract call whose caller names none: the host's reads and
 * writes of records (a chat turn's conversation, a file's record, an event offer). A
 * local server answers these in milliseconds; past 15 s a person waiting on the turn is
 * better served by a failed call than by a longer wait.
 */
export const CONTRACT_CALL_DEADLINE_MS = 15_000;

/**
 * How many calls in a row may pass their deadline on one connection, with none answered
 * between them, before the kernel restarts the server.
 */
export const TIMEOUTS_BEFORE_RESTART = 3;

/** What a caller says about one contract call. */
export interface ContractCallOptions {
  /**
   * Ends the call early; the request is cancelled on the wire. Aborted with a deadline's
   * reason ({@link isDeadlineReason}) the call fails as a timeout, else as a cancel.
   */
  signal?: AbortSignal;
  /** How long the call may take, in ms. Absent, not finite, or not positive: the default. */
  deadlineMs?: number;
}

/** The deadline a call runs under: the caller's when it is a positive finite number, else the default. */
export function callDeadlineMs(deadlineMs: number | undefined): number {
  return deadlineMs !== undefined && Number.isFinite(deadlineMs) && deadlineMs > 0
    ? deadlineMs
    : CONTRACT_CALL_DEADLINE_MS;
}

/**
 * A contract call that passed its deadline, or its caller's ({@link isDeadlineReason}); the
 * server was told to stop. It may have landed.
 */
export class ContractCallTimeoutError extends Error {
  readonly code = "call_timeout";
  constructor(
    readonly contract: string,
    readonly tool: string,
    readonly deadlineMs: number,
  ) {
    super(`${contract} ${tool} did not answer within ${deadlineMs} ms`);
    this.name = "ContractCallTimeoutError";
  }
}

/**
 * A contract call its caller cancelled (a signal aborted for any reason but a deadline); the
 * server was told to stop. It may have landed.
 */
export class ContractCallAbortedError extends Error {
  readonly code = "call_aborted";
  constructor(
    readonly contract: string,
    readonly tool: string,
  ) {
    super(`${contract} ${tool} was cancelled by its caller`);
    this.name = "ContractCallAbortedError";
  }
}

/**
 * A signal's abort `reason` that says a deadline passed, not that someone cancelled: the
 * scheduler's {@link DeadlineExceededError} at a job's deadline, or the `TimeoutError` of
 * `AbortSignal.timeout`. A stop or a cancel carries any other reason.
 */
export function isDeadlineReason(reason: unknown): boolean {
  return (
    reason instanceof DeadlineExceededError ||
    (reason instanceof DOMException && reason.name === "TimeoutError")
  );
}

/** The SDK's own deadline, which the kernel sets per call. */
export function isRequestTimeout(err: unknown): boolean {
  return err instanceof SdkError && err.code === SdkErrorCode.RequestTimeout;
}

/**
 * What ended a call that failed with `err`: its caller's cancel, its own deadline, its
 * caller's deadline (the signal aborted with {@link isDeadlineReason}), or an error of its
 * own. A deadline of either kind is a timeout.
 */
export function callEndedBy(
  err: unknown,
  signal: AbortSignal | undefined,
): "cancel" | "deadline" | "caller_deadline" | "error" {
  if (signal?.aborted) return isDeadlineReason(signal.reason) ? "caller_deadline" : "cancel";
  return isRequestTimeout(err) ? "deadline" : "error";
}

/** How a contract call ended: a bounded set, the metric's and the span's `outcome`. */
export type ContractCallOutcome =
  | "ok"
  | "tool_error"
  | "answer_invalid"
  | "refused"
  | "timeout"
  | "aborted"
  | "unavailable"
  | "error";

/** The server is not running and could not be started for the call. */
export class ContractServerUnavailableError extends Error {
  readonly code = "server_unavailable";
  constructor(message: string) {
    super(message);
    this.name = "ContractServerUnavailableError";
  }
}

/** The outcome a call's error stands for. */
export function outcomeOf(err: unknown): ContractCallOutcome {
  if (err instanceof ContractCallTimeoutError) return "timeout";
  if (err instanceof ContractCallAbortedError) return "aborted";
  if (err instanceof ContractServerUnavailableError) return "unavailable";
  if (err instanceof AnswerInvalidError) return "answer_invalid";
  if (err instanceof ContractToolError) return err.code === "refused" ? "refused" : "tool_error";
  return "error";
}

/** Count one call and its duration, by contract and tool. */
export function recordContractCall(
  contract: string,
  tool: string,
  outcome: ContractCallOutcome,
  seconds: number,
): void {
  contractCallsTotal.inc({ contract, tool, outcome });
  contractCallDurationSeconds.observe({ contract, tool }, seconds);
}

/**
 * Run one kernel contract call (`run`) as a `contract.call` span parented to the caller's,
 * and count it. A tool error is the server's answer, not a failure of the call, so it
 * leaves the span's status unset; a caller's cancel marks it cancelled.
 */
export async function tracedContractCall<T>(
  contract: string,
  tool: string,
  run: () => Promise<T>,
): Promise<T> {
  const started = performance.now();
  let outcome: ContractCallOutcome = "ok";
  try {
    const settled = await withSpan(
      "contract.call",
      {
        "contract.id": contract,
        "contract.tool": tool,
        "contract.principal": "host",
        ...requestIdentityAttrs(),
      },
      async (span) => {
        try {
          return { value: await run() };
        } catch (err) {
          outcome = outcomeOf(err);
          // The server answered: the call worked, and its caller decides what the answer means.
          if (outcome === "tool_error") return { answered: err };
          throw err;
        } finally {
          span.setAttrs({
            "contract.outcome": outcome,
            "contract.duration_ms": Math.round(performance.now() - started),
          });
        }
      },
      { isExpectedError: (err) => outcomeOf(err) === "aborted" },
    );
    if ("answered" in settled) throw settled.answered;
    return settled.value;
  } finally {
    recordContractCall(contract, tool, outcome, (performance.now() - started) / 1000);
  }
}
