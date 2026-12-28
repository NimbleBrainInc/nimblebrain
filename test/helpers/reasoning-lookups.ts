/**
 * Every answer the catalog's reasoning lookups give, over a fixed set of model
 * strings: the frozen record `test/unit/catalog-reasoning.test.ts` holds the
 * lookups to.
 */

interface Lookups {
  supportsEnabledThinking(s: string): boolean;
  googleThinkingSupport(
    s: string,
  ):
    | { dialect: "level"; levels: ReadonlySet<string> }
    | { dialect: "budget"; min: number; max: number; canDisable: boolean }
    | undefined;
  openaiSupportedEfforts(s: string): ReadonlySet<string>;
  xaiSupportedEfforts(s: string): ReadonlySet<string> | undefined;
  greenptSupportedEfforts(s: string): ReadonlySet<string> | undefined;
  googleThinkingModelIds(): string[];
  openaiRestrictedEffortModelIds(): string[];
  openaiUnmeasuredReasoningModels(): string[];
  xaiEffortModelIds(): string[];
  xaiUnmeasuredReasoningModels(): string[];
  greenptEffortModelIds(): string[];
  greenptUnmeasuredReasoningModels(): string[];
  GOOGLE_THINKING_LEVELS: readonly string[];
  OPENAI_EFFORTS: readonly string[];
  XAI_EFFORTS: readonly string[];
  GREENPT_EFFORTS: readonly string[];
}

const sorted = (s: ReadonlySet<string> | undefined) => (s ? [...s].sort() : null);

/** One model string's answers, in a plain, comparable shape. */
export function answersFor(l: Lookups, s: string) {
  const g = l.googleThinkingSupport(s);
  return {
    enabled: l.supportsEnabledThinking(s),
    google: !g
      ? null
      : g.dialect === "level"
        ? { dialect: "level", levels: sorted(g.levels) }
        : { dialect: "budget", min: g.min, max: g.max, canDisable: g.canDisable },
    openai: sorted(l.openaiSupportedEfforts(s)),
    xai: sorted(l.xaiSupportedEfforts(s)),
    greenpt: sorted(l.greenptSupportedEfforts(s)),
  };
}

/** The whole-catalog helpers and the ladders. Id lists are compared as sets. */
export function helpersFor(l: Lookups) {
  return {
    googleThinkingModelIds: l.googleThinkingModelIds().sort(),
    openaiRestrictedEffortModelIds: l.openaiRestrictedEffortModelIds().sort(),
    openaiUnmeasuredReasoningModels: l.openaiUnmeasuredReasoningModels(),
    xaiEffortModelIds: l.xaiEffortModelIds().sort(),
    xaiUnmeasuredReasoningModels: l.xaiUnmeasuredReasoningModels(),
    greenptEffortModelIds: l.greenptEffortModelIds().sort(),
    greenptUnmeasuredReasoningModels: l.greenptUnmeasuredReasoningModels(),
    GOOGLE_THINKING_LEVELS: [...l.GOOGLE_THINKING_LEVELS],
    OPENAI_EFFORTS: [...l.OPENAI_EFFORTS],
    XAI_EFFORTS: [...l.XAI_EFFORTS],
    GREENPT_EFFORTS: [...l.GREENPT_EFFORTS],
  };
}

/**
 * The model strings probed: every catalog id under every provider, bare, and
 * under a provider the catalog does not have, plus ids no catalog has.
 */
export function probeStrings(providers: Record<string, string[]>): string[] {
  const ids = new Set(Object.values(providers).flat());
  for (const id of ["not-a-model", "", "claude-opus-4-7-20260101", "gpt-5-pro-2026"]) ids.add(id);
  const prefixes = [...Object.keys(providers), "other"];
  const out: string[] = [];
  for (const id of [...ids].sort()) {
    out.push(id);
    for (const p of prefixes) out.push(`${p}:${id}`);
  }
  return out;
}
