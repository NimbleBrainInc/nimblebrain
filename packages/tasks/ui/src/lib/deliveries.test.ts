import { describe, expect, test } from "bun:test";
import type { DeliverTarget, DeliveryOffer } from "../types.ts";
import {
  deliveryRows,
  outcomeWords,
  readOffers,
  removeManifest,
  sameTarget,
  toolsCover,
  toolWords,
  turnOnManifest,
} from "./deliveries.ts";

const EMAIL: DeliveryOffer = {
  id: "mail/email-me",
  connector: "Mail",
  label: "Email me the result",
  tool: "mail__send_to_me",
  input: { subject: "{{task}}: {{headline}}", markdown_body: "{{output}}", link: "{{link}}" },
};
const EMAIL_TARGET: DeliverTarget = { tool: EMAIL.tool, input: EMAIL.input };
const AGENT_TARGET: DeliverTarget = { tool: "chat__post", input: { text: "{{headline}}" } };

describe("readOffers", () => {
  test("no list from the host is undefined, not none", () => {
    expect(readOffers(undefined)).toBeUndefined();
    expect(readOffers({})).toBeUndefined();
    expect(readOffers([])).toEqual([]);
  });

  test("keeps well-formed offers and drops the rest", () => {
    expect(readOffers([EMAIL, { id: "x" }, null, "y"])).toEqual([EMAIL]);
  });
});

describe("sameTarget", () => {
  test("is the same tool and input, whatever the key order", () => {
    const reordered = { tool: EMAIL.tool, input: { link: "{{link}}", ...EMAIL.input } };
    expect(sameTarget(EMAIL_TARGET, reordered)).toBe(true);
    expect(sameTarget(EMAIL_TARGET, { tool: EMAIL.tool, input: { subject: "x" } })).toBe(false);
    expect(sameTarget({ tool: "a__b" }, { tool: "a__b", input: {} })).toBe(true);
  });
});

describe("toolsCover", () => {
  test("reads globs the way the host does", () => {
    expect(toolsCover(["*"], "mail__send_to_me")).toBe(true);
    expect(toolsCover(["mail__*"], "mail__send_to_me")).toBe(true);
    expect(toolsCover(["mail__send"], "mail__send_to_me")).toBe(false);
    expect(toolsCover(["files__*"], "mail__send_to_me")).toBe(false);
  });
});

describe("deliveryRows", () => {
  test("an offer is on when the task makes its call; other targets are listed apart", () => {
    const rows = deliveryRows([AGENT_TARGET, EMAIL_TARGET], [EMAIL]);
    expect(rows.offers).toEqual([{ offer: EMAIL, on: true }]);
    expect(rows.others).toEqual([{ target: AGENT_TARGET, index: 0 }]);
  });

  test("a target with the same tool and another input is not the offer", () => {
    const custom = { tool: EMAIL.tool, input: { subject: "Weekly", markdown_body: "{{output}}" } };
    const rows = deliveryRows([custom], [EMAIL]);
    expect(rows.offers[0]?.on).toBe(false);
    expect(rows.others).toEqual([{ target: custom, index: 0 }]);
  });

  test("no deliver and no offers is nothing", () => {
    expect(deliveryRows(undefined, [])).toEqual({ offers: [], others: [] });
  });
});

describe("turning an offer on", () => {
  test("appends its call and adds its tool when nothing covers it", () => {
    expect(turnOnManifest({ deliver: [AGENT_TARGET], allowedTools: ["files__*"] }, EMAIL)).toEqual({
      deliver: [AGENT_TARGET, EMAIL_TARGET],
      allowedTools: ["files__*", "mail__send_to_me"],
    });
  });

  test("states the tools as they are when a glob covers it, so consent is recorded", () => {
    expect(turnOnManifest({ allowedTools: ["mail__*"] }, EMAIL)).toEqual({
      deliver: [EMAIL_TARGET],
      allowedTools: ["mail__*"],
    });
    expect(turnOnManifest({ allowedTools: ["*"] }, EMAIL).allowedTools).toEqual(["*"]);
  });

  test("never adds the same call twice", () => {
    expect(turnOnManifest({ deliver: [EMAIL_TARGET], allowedTools: ["*"] }, EMAIL).deliver).toEqual(
      [EMAIL_TARGET],
    );
  });
});

describe("turning one off", () => {
  test("removes exactly that call and leaves the rest in order", () => {
    expect(removeManifest({ deliver: [AGENT_TARGET, EMAIL_TARGET] }, EMAIL_TARGET)).toEqual({
      deliver: [AGENT_TARGET],
    });
  });

  test("clears deliver once nothing is left, and never touches allowedTools", () => {
    const manifest = removeManifest({ deliver: [EMAIL_TARGET] }, EMAIL_TARGET);
    expect(manifest).toEqual({ deliver: null });
    expect(manifest).not.toHaveProperty("allowedTools");
  });

  test("an agent's target is removed the same way", () => {
    expect(removeManifest({ deliver: [AGENT_TARGET, EMAIL_TARGET] }, AGENT_TARGET)).toEqual({
      deliver: [EMAIL_TARGET],
    });
  });
});

describe("a run's deliveries in words", () => {
  test("each status reads as a word, with why unless delivered", () => {
    expect(outcomeWords({ tool: "t", status: "delivered", attempts: 1 })).toEqual({
      word: "Delivered",
      tone: "success",
    });
    expect(outcomeWords({ tool: "t", status: "failed", attempts: 3, error: "timeout" })).toEqual({
      word: "Failed",
      tone: "danger",
      why: "the tool did not answer in time",
    });
    expect(
      outcomeWords({ tool: "t", status: "denied", attempts: 1, error: "tool_not_consented" }).word,
    ).toBe("Not allowed");
    expect(outcomeWords({ tool: "t", status: "skipped", attempts: 0 }).word).toBe("Skipped");
  });

  test("an unknown status or error class is shown as it is", () => {
    expect(outcomeWords({ tool: "t", status: "parked", attempts: 1, error: "new_class" })).toEqual({
      word: "parked",
      tone: "muted",
      why: "new_class",
    });
  });

  test("a target is named by its offer when one calls its tool, else by the tool", () => {
    expect(toolWords(EMAIL.tool, [EMAIL])).toBe("Email me the result (Mail)");
    expect(toolWords("chat__post", [EMAIL])).toBe("chat__post");
  });
});
