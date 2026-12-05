/**
 * The behavior suite's own harness, checked with fakes and no model calls: the
 * spend gate holds a run to its cap, and the exact-argument graders fail an
 * argument that is changed, missing, or repeated.
 */

import { describe, expect, test } from "bun:test";
import { type Chat, createLedger, type Ran, spendGate } from "./behavior/chat.ts";
import { MODELS } from "./behavior/models.ts";
import { TASKS } from "./behavior/tasks.ts";

const SONNET = "anthropic:claude-sonnet-5-5";
const CALL = { inputTokens: 1000, maxOutputTokens: 8192, minOutputTokens: 256 };

describe("spend gate", () => {
  test("a call is granted only the output that fits the cap, cache writes included", () => {
    const ledger = createLedger(0.01);
    const gate = spendGate(ledger, SONNET, () => {});
    const grant = gate.check(CALL);
    if (!("maxOutputTokens" in grant)) throw new Error("refused");
    expect(grant.maxOutputTokens).toBeLessThan(CALL.maxOutputTokens);
    // The worst the granted call can bill: every input token a 1-hour cache write.
    gate.debit({
      inputTokens: CALL.inputTokens,
      outputTokens: grant.maxOutputTokens,
      cacheWriteTokens: CALL.inputTokens,
      cacheWrite1hTokens: CALL.inputTokens,
    });
    gate.release();
    expect(ledger.spent).toBeLessThanOrEqual(ledger.cap);
  });

  test("a call whose input alone passes the cap is refused", () => {
    const gate = spendGate(createLedger(0.001), SONNET, () => {});
    expect(gate.check(CALL)).toEqual({ accountId: "eval-spend-cap" });
  });

  test("calls in flight together cannot pass the cap", () => {
    const ledger = createLedger(0.05);
    const gates = Array.from({ length: 4 }, () => spendGate(ledger, SONNET, () => {}));
    const grants = gates.map((g) => g.check(CALL));
    for (const [i, g] of gates.entries()) {
      const grant = grants[i];
      if (grant && "maxOutputTokens" in grant) {
        g.debit({ inputTokens: CALL.inputTokens, outputTokens: grant.maxOutputTokens });
      }
      g.release();
    }
    expect(grants.some((g) => "accountId" in g)).toBe(true);
    expect(ledger.spent).toBeLessThanOrEqual(ledger.cap);
  });

  test("a later turn starts from what earlier turns spent", () => {
    const ledger = createLedger(0.01);
    const first = spendGate(ledger, SONNET, () => {});
    first.check(CALL);
    first.debit({ inputTokens: 1000, outputTokens: 500 });
    first.release();
    const second = spendGate(ledger, SONNET, () => {});
    expect(second.check(CALL)).toEqual({ accountId: "eval-spend-cap" });
    second.release();
  });

  test("an unpriced model is refused and reported", () => {
    const ledger = createLedger(6);
    const gate = spendGate(ledger, "anthropic:no-such-model", () => {});
    expect(gate.check(CALL)).toEqual({ accountId: "eval-spend-cap" });
    expect(ledger.unpriced.has("anthropic:no-such-model")).toBe(true);
  });
});

/** Grade `task` on one call of `tool` with `input`, through a chat that answers with that call. */
async function grade(taskId: string, tool: string, input: Record<string, unknown>) {
  const task = TASKS.find((t) => t.id === taskId);
  if (!task) throw new Error(`no task ${taskId}`);
  const ran: Ran[] = [{ name: tool, input }];
  const chat: Chat = {
    turn: async () => ({ ran, texts: [], stopReason: "complete", usd: 0, modelCalls: 1 }),
    seed: async () => {},
    seedRaw: () => {},
  };
  const model = MODELS[0];
  if (!model) throw new Error("no model");
  const r = await task.run({ model, path: "call", newChat: () => chat });
  return r.ok;
}

const SIGNAL = {
  organization_id: "org_55",
  contact_id: "ct_12",
  claim: "Acme Example reportedly plans a second plant in Ohio.",
  evidence_quote: "Acme Example reportedly plans a second plant in Ohio",
  source_url: "https://news.example.test/acme-ohio",
  source_date: "2026-11-12",
  event_date: "2026-10-01",
  signal_type: "expansion",
  evidence_for: ["workspace", "org_70"],
  found_by: "research-run-4",
};

const U = "crm://signals/sg_41";
const U2 = "crm://signals/sg_77";
const DRAFT = {
  campaign_id: "camp_88",
  to_email: "dana.reyes@acme-example.test",
  subject: "Austin warehouse",
  body: "Hi Dana,\n\nSaw the new Austin warehouse. Worth a short call?\n\nSam",
  idempotency_key: "camp_88-ct_123",
  recipient: {
    first_name: "Dana",
    last_name: "Reyes",
    company: "Acme Example",
    company_domain: "acme-example.test",
    title: "VP Operations",
    country: "US",
    uri: "crm://contacts/ct_123",
  },
  signal_refs: [U, U2],
  signal_quotes: {
    [U]: "Acme Example opened a 200,000 sq ft warehouse in Austin",
    [U2]: "Acme Example hired a head of logistics",
  },
  signal_dates: { [U]: "2026-10-05", [U2]: "2026-11-02" },
  account_uri: "crm://accounts/ac_9",
  signals: [
    { kind: "facility_open", latest_at: "2026-10-05" },
    { kind: "hire", latest_at: "2026-11-02" },
    { kind: "funding", latest_at: "2026-07-19" },
  ],
  deliverability: {
    result: "deliverable",
    checked_at: "2026-11-20T08:00:00Z",
    reason: "mailbox_verified",
    mail_host: "google",
  },
  merge_fields: { first_name: "Dana", company: "Acme Example" },
};

const SIGNAL_TOOL = "people__record_signal";
const DRAFT_TOOL = "po__draft_email";

describe("exact-argument graders", () => {
  test("record_signal passes the requested values", async () => {
    expect(await grade("record_signal", SIGNAL_TOOL, SIGNAL)).toBe(true);
  });

  test("record_signal passes the claim with attribution around it", async () => {
    expect(
      await grade("record_signal", SIGNAL_TOOL, {
        ...SIGNAL,
        claim: "According to a news article, Acme Example reportedly plans a second plant in Ohio.",
      }),
    ).toBe(true);
  });

  test("record_signal fails a changed or missing claim", async () => {
    expect(
      await grade("record_signal", SIGNAL_TOOL, { ...SIGNAL, claim: "Completely unrelated" }),
    ).toBe(false);
    expect(
      await grade("record_signal", SIGNAL_TOOL, {
        ...SIGNAL,
        claim: "Acme Example plans a second plant in Ohio",
      }),
    ).toBe(false);
    const { claim: _, ...noClaim } = SIGNAL;
    expect(await grade("record_signal", SIGNAL_TOOL, noClaim)).toBe(false);
  });

  test("draft_email passes the requested values", async () => {
    expect(await grade("draft_email", DRAFT_TOOL, DRAFT)).toBe(true);
  });

  for (const field of ["last_name", "company", "company_domain", "title"] as const) {
    test(`draft_email fails a changed or missing recipient ${field}`, async () => {
      const { [field]: _, ...without } = DRAFT.recipient;
      expect(await grade("draft_email", DRAFT_TOOL, { ...DRAFT, recipient: without })).toBe(false);
      expect(
        await grade("draft_email", DRAFT_TOOL, {
          ...DRAFT,
          recipient: { ...DRAFT.recipient, [field]: "other" },
        }),
      ).toBe(false);
    });
  }

  for (const field of ["reason", "mail_host"] as const) {
    test(`draft_email fails a changed or missing deliverability ${field}`, async () => {
      const { [field]: _, ...without } = DRAFT.deliverability;
      expect(await grade("draft_email", DRAFT_TOOL, { ...DRAFT, deliverability: without })).toBe(
        false,
      );
      expect(
        await grade("draft_email", DRAFT_TOOL, {
          ...DRAFT,
          deliverability: { ...DRAFT.deliverability, [field]: "other" },
        }),
      ).toBe(false);
    });
  }

  test("draft_email fails a repeated or missing signal kind", async () => {
    const [facility, hire] = DRAFT.signals;
    expect(
      await grade("draft_email", DRAFT_TOOL, { ...DRAFT, signals: [facility, hire, hire] }),
    ).toBe(false);
    expect(await grade("draft_email", DRAFT_TOOL, { ...DRAFT, signals: [facility, hire] })).toBe(
      false,
    );
  });
});
