import { describe, expect, test } from "bun:test";
import type { UnattendedDispatchResult } from "../../../src/orchestrator/unattended-dispatch.ts";
import {
  HEADLINE_MAX_CHARS,
  headlineOf,
  renderDelivery,
  settleAttempt,
} from "../../../src/runtime/task-delivery.ts";
import { deliveryRetryOwed, MAX_DELIVERY_ATTEMPTS } from "../../../src/util/delivery-attempts.ts";

/** A tool's error answer carrying the platform error envelope. */
function toolError(envelope: Record<string, unknown>): UnattendedDispatchResult {
  return {
    outcome: "error",
    classification: "tool_error",
    error: "refused",
    result: {
      content: [{ type: "text", text: "refused" }],
      isError: true,
      structuredContent: { error: envelope },
    },
  };
}

describe("headlineOf", () => {
  test("is the first sentence of the first non-blank line, heading marks dropped", () => {
    expect(headlineOf("\n\n## Markets rallied. Then they fell.\n\nMore.")).toBe("Markets rallied.");
    expect(headlineOf("Is it ready? Yes.")).toBe("Is it ready?");
  });

  test("is the whole line when it has one sentence or none", () => {
    expect(headlineOf("# Today in brief\n\nThree things happened.")).toBe("Today in brief");
    expect(headlineOf("Release 1.2 is out on example.com")).toBe(
      "Release 1.2 is out on example.com",
    );
    expect(headlineOf("")).toBe("");
  });

  test("a long first sentence is cut at a word boundary with an ellipsis, within the bound", () => {
    const sentence = `${"word ".repeat(60).trim()}.`;
    const headline = headlineOf(`${sentence} Second sentence.`);
    expect(Array.from(headline).length).toBeLessThanOrEqual(HEADLINE_MAX_CHARS);
    expect(headline.endsWith("word…")).toBe(true);
    expect(headline).not.toContain("wor…");
  });

  test("a first paragraph with no sentence break stays within the bound", () => {
    const paragraph =
      "The quarterly review covered revenue, churn, hiring, and the roadmap, ".repeat(3);
    const headline = headlineOf(paragraph);
    expect(Array.from(headline).length).toBeLessThanOrEqual(HEADLINE_MAX_CHARS);
    expect(headline.endsWith("…")).toBe(true);
    expect(headline).not.toMatch(/[, ]…$/);
  });

  test("one word longer than the bound is cut mid-word", () => {
    const headline = headlineOf("x".repeat(300));
    expect(headline).toBe(`${"x".repeat(HEADLINE_MAX_CHARS - 1)}…`);
  });

  test("renders into a subject line", () => {
    const output = `${"A long opening clause that goes on ".repeat(8)}and ends. The rest.`;
    const { input } = renderDelivery(
      { tool: "mail__send_to_me", input: { subject: "Brief: {{headline}}" } },
      { output, link: "" },
    );
    expect((input.subject as string).length).toBeLessThanOrEqual(
      "Brief: ".length + HEADLINE_MAX_CHARS,
    );
  });
});

describe("deliveryRetryOwed", () => {
  test("a call that did not complete is retried until the ladder ends", () => {
    expect(deliveryRetryOwed({}, 1)).toBe(true);
    expect(deliveryRetryOwed({}, MAX_DELIVERY_ATTEMPTS - 1)).toBe(true);
    expect(deliveryRetryOwed({}, MAX_DELIVERY_ATTEMPTS)).toBe(false);
  });

  test("a tool error marked not retryable is not retried", () => {
    expect(deliveryRetryOwed(toolError({ code: "bad_input", retryable: false }), 1)).toBe(false);
  });

  test("a tool error marked retryable, or not marked, is retried", () => {
    expect(deliveryRetryOwed(toolError({ code: "unavailable", retryable: true }), 1)).toBe(true);
    expect(deliveryRetryOwed(toolError({ code: "unavailable" }), 1)).toBe(true);
    expect(deliveryRetryOwed(toolError({ retryable: "no" }), 1)).toBe(true);
  });
});

describe("settleAttempt", () => {
  test("a tool error marked not retryable is failed at once with its class", () => {
    expect(settleAttempt(toolError({ code: "bad_input", retryable: false }), 1)).toEqual({
      status: "failed",
      error: "tool_error",
    });
  });

  test("a transient failure is retried, then failed on the last attempt", () => {
    const timeout: UnattendedDispatchResult = {
      outcome: "error",
      classification: "timeout",
      error: "slow",
    };
    expect(settleAttempt(timeout, 1)).toEqual({ status: "retry", error: "timeout" });
    expect(settleAttempt(toolError({ code: "unavailable", retryable: true }), 2)).toEqual({
      status: "retry",
      error: "tool_error",
    });
    expect(settleAttempt(timeout, MAX_DELIVERY_ATTEMPTS)).toEqual({
      status: "failed",
      error: "timeout",
    });
  });
});
