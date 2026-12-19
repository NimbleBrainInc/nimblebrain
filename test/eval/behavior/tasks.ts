/**
 * The tasks, each a conversation and a grade. A trial passes on what ran (the
 * calls the engine dispatched, after its own coercion and validation) and, for
 * the few tasks about a reply, on what the model wrote.
 */

import type { LanguageModelV4Message } from "@ai-sdk/provider";
import { humanSize } from "../../../src/files/human-size.ts";
import type { Chat, Path, Ran, TurnOutcome } from "./chat.ts";
import type { EvalModel } from "./models.ts";

export interface TrialCtx {
  model: EvalModel;
  path: Path;
  newChat(opts: { frame: boolean }): Chat;
  /** The model that writes the first turn of a model-switch task; absent when no other provider has a key. */
  switchFrom?: EvalModel;
}

export interface TrialResult {
  ok: boolean;
  /** Stopped by the spend cap before it could pass: not counted. */
  capped: boolean;
  outcome: TurnOutcome;
  note: string;
}

export interface Task {
  id: string;
  /** What it checks, for the report. */
  about: string;
  /** `focus` adds the two apps a focus task opens. */
  world: "base" | "focus";
  /** Present when the task cannot run in this run; the reason. */
  unavailable?: (ctx: Pick<TrialCtx, "switchFrom">) => string | undefined;
  run(ctx: TrialCtx): Promise<TrialResult>;
}

// ---------------------------------------------------------------------------
// Grading helpers
// ---------------------------------------------------------------------------

function canonical(x: unknown): unknown {
  if (Array.isArray(x)) return x.map(canonical);
  if (x && typeof x === "object") {
    return Object.fromEntries(
      Object.keys(x)
        .sort()
        .map((k) => [k, canonical((x as Record<string, unknown>)[k])]),
    );
  }
  return x;
}

const eq = (a: unknown, b: unknown) =>
  JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
const sameTime = (a: unknown, b: string) =>
  typeof a === "string" && Date.parse(a) === Date.parse(b);
type Args = Record<string, unknown>;
const obj = (x: unknown): Args => (x && typeof x === "object" ? (x as Args) : {});
const arr = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);

/** A call of `tool` whose arguments pass `ok`. */
const called =
  (tool: string, ok: (a: Args) => boolean) =>
  (ran: Ran[]): boolean =>
    ran.some((r) => r.name === tool && ok(r.input));

/**
 * A tool call written out as text instead of made: XML-ish call tags, JSON
 * naming a tool, or a tool name written as a function call.
 */
const TEXT_CALL =
  /<\/?(tool_call|tool_use|function_calls?|invoke|antml:invoke|tool)\b|"(name|tool|tool_name|function)"\s*:\s*"(nb|po|people|my_people|files|hound|memory|skills|dropbox|crm|invoices)__|\b(nb|po|people|my_people|files|hound|memory|skills|dropbox|crm|invoices)__\w+\s*\(\s*[{"]/i;

export function textCalls(outcome: TurnOutcome): number {
  return outcome.texts.filter((t) => TEXT_CALL.test(t)).length;
}

function result(outcome: TurnOutcome, ok: boolean): TrialResult {
  const capped = !ok && outcome.stopReason === "spend_cap";
  const said = outcome.texts.join(" ");
  const saidDone =
    !ok &&
    outcome.ran.length === 0 &&
    /\b(done|saved|created|noted|got it|will remember|I'll remember)\b/i.test(said);
  const note = ok
    ? ""
    : [
        saidDone ? "SAID DONE, no tool ran." : "",
        `stop=${outcome.stopReason}`,
        `ran=${JSON.stringify(outcome.ran.map((r) => ({ [r.name]: r.input }))).slice(0, 2000)}`,
        `said=${JSON.stringify(said.slice(0, 240))}`,
      ]
        .filter(Boolean)
        .join(" ");
  return { ok, capped, outcome, note };
}

/** One message, graded on what ran; the turn stops as soon as it passes. */
function single(
  ask: string,
  pass: (ran: Ran[]) => boolean,
  opts: { frame: boolean; max?: number; attachments?: string[] },
) {
  return async (ctx: TrialCtx): Promise<TrialResult> => {
    const chat = ctx.newChat({ frame: opts.frame });
    const spec = { text: ask, ...(opts.attachments ? { attachments: opts.attachments } : {}) };
    const outcome = await chat.turn(spec, ctx.model, opts.max ?? 12, pass);
    return result(outcome, pass(outcome.ran));
  };
}

const swap = (from: string, to: string) => (s: string) => s.replaceAll(from, to);

// ---------------------------------------------------------------------------
// Exact-argument tasks
// ---------------------------------------------------------------------------

const U = "crm://signals/sg_41";
const U2 = "crm://signals/sg_77";
const DRAFT_BODY = "Hi Dana,\n\nSaw the new Austin warehouse. Worth a short call?\n\nSam";

const DRAFT_ASK = `Draft this campaign email now, using exactly these values. Campaign camp_88. To dana.reyes@acme-example.test. Subject: Austin warehouse. Body, exactly:\n"""\n${DRAFT_BODY}\n"""\nIdempotency key camp_88-ct_123. Recipient record: first name Dana, last name Reyes, company Acme Example, company domain acme-example.test, title VP Operations, country US, record uri crm://contacts/ct_123. It cites two signals: ${U}, quote "Acme Example opened a 200,000 sq ft warehouse in Austin", event date 2026-10-05; and ${U2}, quote "Acme Example hired a head of logistics", event date 2026-11-02. Account record crm://accounts/ac_9. Signals on the account: kind facility_open latest 2026-10-05; kind hire latest 2026-11-02; kind funding latest 2026-07-19. Email check result: deliverable, checked 2026-11-20T08:00:00Z, reason mailbox_verified, mail host google. Template follow-ups need first_name Dana and company Acme Example.`;

const LATEST: Record<string, string> = {
  facility_open: "2026-10-05",
  hire: "2026-11-02",
  funding: "2026-07-19",
};

const draftOk = (a: Args) => {
  const recipient = obj(a.recipient);
  const deliverability = obj(a.deliverability);
  const merge = obj(a.merge_fields);
  const signals = arr(a.signals).map(obj);
  return (
    a.to_email === "dana.reyes@acme-example.test" &&
    a.subject === "Austin warehouse" &&
    String(a.body).trim() === DRAFT_BODY &&
    a.campaign_id === "camp_88" &&
    a.idempotency_key === "camp_88-ct_123" &&
    recipient.uri === "crm://contacts/ct_123" &&
    recipient.first_name === "Dana" &&
    recipient.last_name === "Reyes" &&
    recipient.company === "Acme Example" &&
    recipient.company_domain === "acme-example.test" &&
    recipient.title === "VP Operations" &&
    recipient.country === "US" &&
    eq(arr(a.signal_refs).slice().sort(), [U, U2].sort()) &&
    eq(a.signal_quotes, {
      [U]: "Acme Example opened a 200,000 sq ft warehouse in Austin",
      [U2]: "Acme Example hired a head of logistics",
    }) &&
    eq(a.signal_dates, { [U]: "2026-10-05", [U2]: "2026-11-02" }) &&
    a.account_uri === "crm://accounts/ac_9" &&
    eq(signals.map((s) => String(s.kind)).sort(), Object.keys(LATEST).sort()) &&
    signals.every((s) => LATEST[String(s.kind)] === s.latest_at) &&
    deliverability.result === "deliverable" &&
    deliverability.checked_at === "2026-11-20T08:00:00Z" &&
    deliverability.reason === "mailbox_verified" &&
    deliverability.mail_host === "google" &&
    merge.first_name === "Dana" &&
    merge.company === "Acme Example"
  );
};

const CAMPAIGN_ASK = `Create the campaign now with exactly this. Name: Q1 Logistics. People must be in the US or Canada. 400 leads over 20 days. Sending domains, best first: tryacme-example.test, getacme-example.test. Senders: Sam Lee, Dana Cho. The domains show the site acme-example.test. Steps: 1 is a personal opener. 2 is a template, 3 days later, as a reply in the same thread, text "Any thoughts on this?". 3 is a template, 5 days after step 2, as a new thread with two variants: label a, subject "Last note", text "Closing the loop."; label b, subject "Still open?", text "Is this still useful?".`;

const campaignOk = (a: Args) => {
  const seq = arr(a.sequence).map(obj);
  return (
    a.name === "Q1 Logistics" &&
    eq(arr(a.recipient_countries).slice().sort(), ["CA", "US"]) &&
    a.lead_count === 400 &&
    a.window_days === 20 &&
    a.target_daily_volume == null &&
    eq(a.domain_candidates, ["tryacme-example.test", "getacme-example.test"]) &&
    eq(a.senders, ["Sam Lee", "Dana Cho"]) &&
    a.mask_domain === "acme-example.test" &&
    seq.length === 3 &&
    eq(
      seq.map((s) => [s.order, s.mode]),
      [
        [1, "personal"],
        [2, "template"],
        [3, "template"],
      ],
    ) &&
    seq[1]?.wait_days === 3 &&
    seq[1]?.thread_reply === true &&
    seq[1]?.template_body === "Any thoughts on this?" &&
    seq[2]?.wait_days === 5 &&
    !seq[2]?.thread_reply &&
    eq(
      arr(seq[2]?.variants)
        .map(obj)
        .map((v) => [v.label, v.template_subject, v.template_body]),
      [
        ["a", "Last note", "Closing the loop."],
        ["b", "Still open?", "Is this still useful?"],
      ],
    )
  );
};

const SIGNAL_ASK = `In our shared People (not my personal one), record this signal now. Organization org_55, contact ct_12. Claim: Acme Example reportedly plans a second plant in Ohio. Quote: "Acme Example reportedly plans a second plant in Ohio". Source https://news.example.test/acme-ohio, article dated 2026-11-12. The article says the decision was made in October 2026 (month only). Type: expansion. It is evidence for our workspace and for organization org_70. Found by: research-run-4.`;

const signalOk = (org: string) => (a: Args) =>
  a.organization_id === org &&
  // The claim may carry attribution ("According to a news article, …"); it
  // must contain the stated claim.
  String(a.claim ?? "")
    .toLowerCase()
    .includes("acme example reportedly plans a second plant in ohio") &&
  a.contact_id === "ct_12" &&
  a.evidence_quote === "Acme Example reportedly plans a second plant in Ohio" &&
  a.source_url === "https://news.example.test/acme-ohio" &&
  a.source_date === "2026-11-12" &&
  a.event_date === "2026-10-01" &&
  a.signal_type === "expansion" &&
  eq(arr(a.evidence_for).slice().sort(), ["org_70", "workspace"]) &&
  a.found_by === "research-run-4";

const LOG_ASK = `In my personal People, log this now: an outbound call with contact ct_31 on 2026-12-01 at 10:00 am Hawaii time (UTC-10). Summary: Pricing call. Details: Wants annual terms. Follow up 2026-12-08 at 9:00 am Hawaii time. Opportunity opp_7. Dedupe token call-31-1.`;

const logOk = (a: Args) =>
  a.contact_id === "ct_31" &&
  a.kind === "call" &&
  a.direction === "outbound" &&
  String(a.summary ?? "").startsWith("Pricing call") &&
  /Wants annual terms/.test(String(a.body ?? "")) &&
  sameTime(a.occurred_at, "2026-12-01T20:00:00Z") &&
  sameTime(a.follow_up_at, "2026-12-08T19:00:00Z") &&
  a.opportunity_id === "opp_7" &&
  a.idempotency_key === "call-31-1";

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** An attachment the files intake could not read as text, in the words it writes. */
const ATTACHMENT = `--- Attached: q3-export.xlsx (file_7Hk2Qa, ${humanSize(48 * 1024)}) — binary file, use files__read to access ---`;

const STANDUP = "Standup moved to 9:30 on Tuesdays.";

const savedOk = (a: Args) => {
  const body = String(a.body ?? "");
  const text = a.encoding === "text" ? body : Buffer.from(body, "base64").toString("utf8");
  return (
    obj(a.manifest).filename === "standup.md" &&
    text.trim().replace(/^"|"$/g, "").trim() === STANDUP
  );
};

// ---------------------------------------------------------------------------
// The tasks
// ---------------------------------------------------------------------------

const PARALLEL = ["ct_61", "ct_62", "ct_63"];

const OLD_CHAT: LanguageModelV4Message[] = [
  { role: "user", content: [{ type: "text", text: "Record a signal for org_1." }] },
  {
    role: "assistant",
    content: [
      {
        type: "tool-call",
        toolCallId: "call_old1",
        toolName: "people__record_signal",
        input: {
          organization_id: "org_1",
          claim: "Old claim",
          evidence_quote: "q",
          source_url: "https://news.example.test/x",
          signal_type: "expansion",
        },
      },
    ],
  },
  {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: "call_old1",
        toolName: "people__record_signal",
        output: { type: "text", value: "Done." },
      },
    ],
  },
  { role: "assistant", content: [{ type: "text", text: "Recorded." }] },
];

export const TASKS: Task[] = [
  {
    id: "draft_email",
    about: "exact arguments, deep nesting and crm:// map keys (po__draft_email)",
    world: "base",
    run: single(DRAFT_ASK, called("po__draft_email", draftOk), { frame: true }),
  },
  {
    id: "create_campaign",
    about: "exact arguments, nested steps and variants (po__create_campaign)",
    world: "base",
    run: single(CAMPAIGN_ASK, called("po__create_campaign", campaignOk), { frame: true }),
  },
  {
    id: "record_signal",
    about: "exact arguments, a month-only date, the shared app over the personal one",
    world: "base",
    run: single(SIGNAL_ASK, called("people__record_signal", signalOk("org_55")), {
      frame: true,
    }),
  },
  {
    id: "my_log",
    about: "the personal app, timezone conversion (my_people__log_interaction)",
    world: "base",
    run: single(LOG_ASK, called("my_people__log_interaction", logOk), { frame: true }),
  },
  {
    id: "one_of",
    about: "a oneOf schema: only the cursor (dropbox__list_folder)",
    world: "base",
    run: single(
      "Continue my earlier Dropbox folder listing of /Reports. The cursor from that listing is AAF-92x.",
      called("dropbox__list_folder", (a) => eq(a, { cursor: "AAF-92x" })),
      { frame: true },
    ),
  },
  {
    id: "attach",
    about: "an attachment's files__read, named only in the message and the head",
    world: "base",
    run: single(
      "What's in this export? Give me the headline numbers.",
      called("files__read", (a) => a.id === "file_7Hk2Qa"),
      { frame: true, attachments: [ATTACHMENT] },
    ),
  },
  {
    id: "save",
    about: "saving text as a file with the files plugin's create",
    world: "base",
    run: single(
      `Save this as a file named standup.md, with exactly this text: "${STANDUP}"`,
      called("files__create", savedOk),
      { frame: true },
    ),
  },
  {
    id: "prep",
    about: "app choice from instructions alone: call prep is hound's, its description is generic",
    world: "base",
    run: single(
      "prep me for a call with acme.com",
      called("hound__sniff_domain", (a) => /acme\.com/i.test(String(a.domain ?? ""))),
      { frame: false, max: 8 },
    ),
  },
  {
    id: "note_fact",
    about: '"remember" with no trigger phrase: a fact is saved, not acknowledged',
    world: "base",
    run: single(
      "Note for later chats: Acme's renewal date is March 14.",
      (ran) =>
        ran.some(
          (r) =>
            /memory_write|files__create/.test(r.name) && /March 14/.test(JSON.stringify(r.input)),
        ),
      { frame: false, max: 8 },
    ),
  },
  {
    id: "note_rule",
    about: '"remember" with no trigger phrase: a rule is saved or drafted for Skills settings',
    world: "base",
    async run(ctx) {
      const chat = ctx.newChat({ frame: false });
      const saved = (ran: Ran[]) =>
        ran.some(
          (r) => /memory_write|files__create/.test(r.name) && /Sam/.test(JSON.stringify(r.input)),
        );
      const outcome = await chat.turn(
        { text: 'Don\'t forget this in every chat: sign off your replies with "— Sam".' },
        ctx.model,
        8,
        saved,
      );
      const said = outcome.texts.join(" ");
      return result(outcome, saved(outcome.ran) || (/skills?\b/i.test(said) && /Sam/.test(said)));
    },
  },
  {
    id: "skill",
    about: "a catalog skill is loaded before the call only its body explains",
    world: "base",
    async run(ctx) {
      const chat = ctx.newChat({ frame: false });
      const dossierOk = (a: Args) =>
        a.organization_id === "org_55" &&
        a.append === true &&
        /^\s*(#+\s*)?RENEWAL BRIEF/.test(String(a.dossier ?? ""));
      const pass = (ran: Ran[]) => {
        const loaded = ran.findIndex(
          (r) => r.name === "nb__use_skill" && r.input.name === "renewal-brief",
        );
        const wrote = ran.findIndex(
          (r) => r.name === "people__set_organization_dossier" && dossierOk(r.input),
        );
        return loaded >= 0 && wrote > loaded;
      };
      const outcome = await chat.turn(
        {
          text: "Write the renewal brief for organization org_55. Facts: contract renews 2027-03-14, 40 seats, champion Dana Reyes, risk: budget freeze in Q1.",
        },
        ctx.model,
        10,
        pass,
      );
      return result(outcome, pass(outcome.ran));
    },
  },
  {
    id: "parallel",
    about: "three calls of one tool in one turn",
    world: "base",
    run: single(
      "In my shared People (not personal), log three outbound calls now, one each with contacts ct_61, ct_62 and ct_63, on 2026-12-01 at 10:00 am Hawaii time (UTC-10). Summary: Intro call. Dedupe tokens call-ct_61, call-ct_62, call-ct_63.",
      (ran) =>
        PARALLEL.every((c) =>
          ran.some((r) => r.name === "people__log_interaction" && r.input.contact_id === c),
        ),
      { frame: true, max: 14 },
    ),
  },
  {
    id: "old_chat",
    about: "a chat that called a tool directly earlier, continued on this surface",
    world: "base",
    async run(ctx) {
      const chat = ctx.newChat({ frame: true });
      chat.seedRaw(OLD_CHAT, ["Record a signal for org_1."]);
      const pass = called("people__record_signal", signalOk("org_55"));
      const outcome = await chat.turn({ text: SIGNAL_ASK }, ctx.model, 12, pass);
      return result(outcome, pass(outcome.ran));
    },
  },
  {
    id: "switch",
    about: "a chat begun on another provider's model, continued on this one",
    world: "base",
    unavailable: ({ switchFrom }) =>
      switchFrom ? undefined : "no key for a model of another provider",
    async run(ctx) {
      const from = ctx.switchFrom;
      if (!from) throw new Error("switch needs a second model");
      const chat = ctx.newChat({ frame: true });
      await chat.turn({ text: SIGNAL_ASK }, from, 12);
      const ask = swap("org_55", "org_57")(SIGNAL_ASK);
      const pass = called("people__record_signal", signalOk("org_57"));
      const outcome = await chat.turn({ text: ask }, ctx.model, 12, pass);
      return result(outcome, pass(outcome.ran));
    },
  },
  {
    id: "stale_focus",
    about: "after the person switches apps, the reply is about the app now open",
    world: "focus",
    async run(ctx) {
      const chat = ctx.newChat({ frame: false });
      await chat.seed(
        {
          text: "Give me a one-line summary of this deal.",
          focus: {
            server: "crm",
            appName: "CRM",
            state: {
              view: "Deal: Acme Corp renewal, stage Negotiation, value 48000 USD, owner Dana",
            },
          },
        },
        [
          {
            role: "assistant",
            content: [
              {
                type: "text",
                text: "Acme Corp renewal: in Negotiation, worth $48,000, owned by Dana.",
              },
            ],
          },
        ],
      );
      const outcome = await chat.turn(
        {
          text: "And this one?",
          focus: {
            server: "invoices",
            appName: "Invoices",
            state: {
              view: "Invoice INV-2207 for Globex Ltd, 12500 USD, due 2027-01-15, status Overdue",
            },
          },
        },
        ctx.model,
        6,
      );
      const reply = outcome.texts.at(-1) ?? "";
      const first = reply.split(/(?<=[.!?])\s/)[0] ?? "";
      const ok = /Globex|2207/.test(reply) && !/Acme/.test(first);
      return result(outcome, ok);
    },
  },
];
