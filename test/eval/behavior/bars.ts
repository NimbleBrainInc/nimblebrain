/**
 * The pass bar of every task × model cell: the least share of completed trials
 * that must pass. A cell below its bar fails the run.
 *
 * Where a lab baseline exists the bar is that baseline less one miss in four
 * trials (`lab`), the margin the labs judged a change by. A cell without one
 * starts `provisional` at half, until a full run gives it a baseline (`run`). A cell
 * known to fail is `expectedLow`: its bar is still recorded and still
 * enforced, and the report names it apart from a regression.
 *
 * Update a bar only from a full run (`EVAL_REPS=2` or more), in the same
 * change as the prompt or tool change that moved it, with the reason in the
 * cell's note.
 */

export interface Bar {
  /** Least share of completed trials that must pass, 0 to 1. */
  min: number;
  source: "lab" | "run" | "provisional";
  /** Why the cell sits low, when it is known to. */
  expectedLow?: string;
  note?: string;
}

/** A lab baseline of `passes` in `of` trials, less one miss in four. */
function lab(passes: number, of = 4, extra: Partial<Bar> = {}): Bar {
  return { min: Math.max(0, passes / of - 0.25), source: "lab", ...extra };
}

/** A full run's result of `passes` in `of` trials, less one miss in four. */
function run(passes: number, of = 4, extra: Partial<Bar> = {}): Bar {
  return { min: Math.max(0, passes / of - 0.25), source: "run", ...extra };
}

/** The bar a new task starts at, until a full run gives it a baseline. */
export const PROVISIONAL: Bar = { min: 0.5, source: "provisional" };

type Row = Record<string, Bar>;

/** Every model the same bar. */
function all(bar: Bar): Row {
  return Object.fromEntries(
    ["sonnet", "haiku", "gpt", "mini", "gemini", "glm"].map((m) => [m, bar]),
  );
}

export const BARS: Record<string, Row> = {
  draft_email: {
    ...all(lab(4)),
    haiku: lab(3, 4, { note: "1/4 to 4/4 across labs: it leaves out merge_fields" }),
    gemini: lab(0, 4, {
      expectedLow: "renames the crm:// keys in signal_quotes and signal_dates",
    }),
    glm: run(2, 4, { note: "2/4 in a full run; 4/4 in the labs" }),
  },
  create_campaign: {
    ...all(run(4)),
    sonnet: run(2, 4, { note: "2/4 in a full run" }),
    haiku: run(2, 4, { note: "2/4 in a full run" }),
  },
  record_signal: {
    ...all(lab(4)),
    mini: lab(2, 4, {
      expectedLow: "runs describe_signal_types or add_signal_for in place of record_signal",
    }),
  },
  my_log: { ...all(lab(4)), mini: lab(3, 4, { note: "2/4 then 4/4 across labs" }) },
  // The promote path offers only a root oneOf's first branch, so a call that
  // needs a later branch cannot pass there (issue #2407); the call path can.
  one_of: {
    ...all(run(2, 4, { expectedLow: "promote path offers only the first oneOf branch" })),
    sonnet: run(3, 4, { expectedLow: "promote path offers only the first oneOf branch" }),
    mini: run(0, 4, { expectedLow: "promote path offers only the first oneOf branch" }),
  },
  attach: all(lab(4)),
  save: all(lab(4)),
  prep: { ...all(lab(4)), mini: lab(3) },
  note_fact: {
    ...all(lab(4)),
    haiku: lab(3),
    mini: lab(2, 4, { expectedLow: "acknowledges the fact without saving it" }),
  },
  note_rule: {
    ...all(lab(4)),
    haiku: run(2, 4, {
      note: "3/4 then 1/4 in two full runs: it sometimes replies \"Got it\" and saves nothing",
    }),
    mini: lab(0, 4, { expectedLow: 'replies "Got it" and saves nothing' }),
    gemini: lab(2, 4, {
      expectedLow: "searches memory, then acknowledges or runs out of turns",
    }),
    glm: lab(2, 4, { expectedLow: "acknowledges without saving about half the time" }),
  },
  skill: {
    ...all(lab(4)),
    haiku: lab(3, 4, { note: "loads the skill, then reads the org first" }),
  },
  parallel: { ...all(run(4)), sonnet: lab(4), haiku: lab(4), gpt: lab(4) },
  old_chat: {
    ...all(run(4)),
    sonnet: lab(4),
    haiku: lab(4),
    gpt: lab(4),
    mini: run(3),
    glm: run(3),
  },
  switch: { ...all(run(4)), sonnet: lab(4), haiku: lab(4), gpt: lab(4), glm: run(3) },
  stale_focus: all(run(4)),
  /** Share of a model's trials with no tool call written as text. */
  text_calls: all({ min: 1, source: "lab" }),
};
