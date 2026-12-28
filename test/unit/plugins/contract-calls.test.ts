/**
 * The kernel's contract calls are bounded and observed (`src/plugins/contract-calls.ts`):
 * a deadline is never infinite, each error stands for one outcome, and each call is one
 * `contract.call` span and two metrics labelled by contract and tool, with no argument,
 * answer, owner or workspace on them.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { contractCallDurationSeconds, contractCallsTotal } from "../../../src/api/metrics.ts";
import { AnswerInvalidError, ContractToolError } from "../../../src/plugins/contract-answers.ts";
import {
  CONTRACT_CALL_DEADLINE_MS,
  ContractCallAbortedError,
  ContractCallTimeoutError,
  ContractServerUnavailableError,
  callDeadlineMs,
  isDeadlineReason,
  outcomeOf,
  tracedContractCall,
} from "../../../src/plugins/contract-calls.ts";
import {
  DeadlineExceededError,
  JobCancelledError,
  SchedulerStoppedError,
} from "../../../src/scheduling/types.ts";
import { spanExporter } from "../../helpers/span-exporter.ts";

const CONTRACT = "ai.nimblebrain.conversations";

async function callsOf(tool: string, outcome: string): Promise<number> {
  const { values } = await contractCallsTotal.get();
  return (
    values.find(
      (v) =>
        v.labels.contract === CONTRACT && v.labels.tool === tool && v.labels.outcome === outcome,
    )?.value ?? 0
  );
}

async function durationsOf(tool: string): Promise<number> {
  const { values } = await contractCallDurationSeconds.get();
  return (
    values.find(
      (v) =>
        v.metricName === "nb_contract_call_duration_seconds_count" &&
        v.labels.contract === CONTRACT &&
        v.labels.tool === tool,
    )?.value ?? 0
  );
}

beforeEach(() => spanExporter.reset());

describe("a call's deadline", () => {
  test("is the caller's when positive and finite, else the default; never infinite", () => {
    expect(callDeadlineMs(500)).toBe(500);
    expect(callDeadlineMs(undefined)).toBe(CONTRACT_CALL_DEADLINE_MS);
    expect(callDeadlineMs(0)).toBe(CONTRACT_CALL_DEADLINE_MS);
    expect(callDeadlineMs(-1)).toBe(CONTRACT_CALL_DEADLINE_MS);
    expect(callDeadlineMs(Number.POSITIVE_INFINITY)).toBe(CONTRACT_CALL_DEADLINE_MS);
    expect(callDeadlineMs(Number.NaN)).toBe(CONTRACT_CALL_DEADLINE_MS);
  });

  test("a timeout and a cancel are plain errors, never a contract answer", () => {
    for (const err of [
      new ContractCallTimeoutError(CONTRACT, "events", 10),
      new ContractCallAbortedError(CONTRACT, "events"),
    ]) {
      expect(err).not.toBeInstanceOf(ContractToolError);
    }
  });

  test("a caller's signal aborted by a deadline is a deadline passed; a stop or a cancel is not", () => {
    expect(isDeadlineReason(new DeadlineExceededError("tasks.due", 60_000))).toBe(true);
    expect(isDeadlineReason(new DOMException("timed out", "TimeoutError"))).toBe(true);
    expect(isDeadlineReason(new SchedulerStoppedError())).toBe(false);
    expect(isDeadlineReason(new JobCancelledError("tasks.due"))).toBe(false);
    expect(isDeadlineReason(new DOMException("aborted", "AbortError"))).toBe(false);
    expect(isDeadlineReason(undefined)).toBe(false);
  });
});

describe("outcomeOf", () => {
  test("names each error's outcome", () => {
    expect(outcomeOf(new ContractCallTimeoutError(CONTRACT, "t", 1))).toBe("timeout");
    expect(outcomeOf(new ContractCallAbortedError(CONTRACT, "t"))).toBe("aborted");
    expect(outcomeOf(new ContractServerUnavailableError("down"))).toBe("unavailable");
    expect(outcomeOf(new AnswerInvalidError(CONTRACT, "t", "why", {}))).toBe("answer_invalid");
    expect(outcomeOf(new ContractToolError("refused", "no"))).toBe("refused");
    expect(outcomeOf(new ContractToolError("conversation_not_found", "no"))).toBe("tool_error");
    expect(outcomeOf(new Error("closed"))).toBe("error");
  });
});

describe("tracedContractCall", () => {
  test("one contract.call span with the contract, tool, principal, outcome and duration, and no payload", async () => {
    const before = await callsOf("append_events", "ok");
    const durations = await durationsOf("append_events");
    const answer = await tracedContractCall(CONTRACT, "append_events", async () => ({
      lastSeq: 7,
      secret: "an answer",
    }));
    expect(answer.lastSeq).toBe(7);
    const [span] = spanExporter.getFinishedSpans().filter((s) => s.name === "contract.call");
    expect(span?.attributes["contract.id"]).toBe(CONTRACT);
    expect(span?.attributes["contract.tool"]).toBe("append_events");
    expect(span?.attributes["contract.principal"]).toBe("host");
    expect(span?.attributes["contract.outcome"]).toBe("ok");
    expect(typeof span?.attributes["contract.duration_ms"]).toBe("number");
    // Nothing the call carried or answered.
    expect(JSON.stringify(span?.attributes)).not.toContain("an answer");
    expect(Object.keys(span?.attributes ?? {}).some((k) => /owner|args|result/.test(k))).toBe(
      false,
    );
    expect(await callsOf("append_events", "ok")).toBe(before + 1);
    expect(await durationsOf("append_events")).toBe(durations + 1);
  });

  test("a timeout is counted and fails the span; the error reaches the caller as it was", async () => {
    const before = await callsOf("events", "timeout");
    const err = new ContractCallTimeoutError(CONTRACT, "events", 10);
    await expect(
      tracedContractCall(CONTRACT, "events", async () => {
        throw err;
      }),
    ).rejects.toBe(err);
    const [span] = spanExporter.getFinishedSpans();
    expect(span?.attributes["contract.outcome"]).toBe("timeout");
    expect(span?.status.code).toBe(2);
    expect(await callsOf("events", "timeout")).toBe(before + 1);
  });

  test("a tool error is the server's answer: rethrown, the span not failed", async () => {
    const err = new ContractToolError("conversation_not_found", "absent");
    await expect(
      tracedContractCall(CONTRACT, "get", async () => {
        throw err;
      }),
    ).rejects.toBe(err);
    const [span] = spanExporter.getFinishedSpans();
    expect(span?.attributes["contract.outcome"]).toBe("tool_error");
    expect(span?.status.code).toBe(0);
  });

  test("a caller's cancel marks the span cancelled, not failed", async () => {
    await expect(
      tracedContractCall(CONTRACT, "events", async () => {
        throw new ContractCallAbortedError(CONTRACT, "events");
      }),
    ).rejects.toBeInstanceOf(ContractCallAbortedError);
    const [span] = spanExporter.getFinishedSpans();
    expect(span?.attributes["contract.outcome"]).toBe("aborted");
    expect(span?.attributes.cancelled).toBe(true);
    expect(span?.status.code).toBe(0);
  });

  test("the span is a child of the caller's", async () => {
    const { withSpan } = await import("../../../src/observability/index.ts");
    await withSpan("agent.turn", {}, () => tracedContractCall(CONTRACT, "get", async () => ({})));
    const spans = spanExporter.getFinishedSpans();
    const parent = spans.find((s) => s.name === "agent.turn");
    const child = spans.find((s) => s.name === "contract.call");
    expect(child?.parentSpanContext?.spanId).toBe(parent?.spanContext().spanId);
  });
});
