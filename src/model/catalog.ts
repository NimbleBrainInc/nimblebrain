/**
 * Model Catalog — provides model metadata, pricing, capabilities, and how each
 * model accepts a reasoning instruction.
 *
 * The catalog is nimblebrain-agent's (ADR-0082): `agent-catalog.v1.json` is a
 * copy of the document the pinned agent release publishes
 * (`catalog/v1/catalog.json`), updated with the pin and never by hand. This
 * module reads it to price usage, size runs and list models, adds the models a
 * deployment's config defines, and filters it to what an installation offers.
 */

import { log } from "../observability/log.ts";
import agentCatalog from "./agent-catalog.v1.json";
import type { LocalProviderConfig } from "./registry.ts";

// ============================================================================
// Types
// ============================================================================

export interface ModelCost {
  /** USD per 1M input tokens */
  input: number;
  /** USD per 1M output tokens */
  output: number;
  /** USD per 1M cached input tokens (read) */
  cacheRead?: number;
  /** USD per 1M cache write tokens */
  cacheWrite?: number;
  /** USD per 1M reasoning tokens */
  reasoning?: number;
  /**
   * Rate cards for longer prompts, ascending by `aboveInputTokens`. A call
   * whose prompt (every input-side token, cached or not) exceeds a tier's
   * threshold bills every bucket at that tier's rates instead of the base
   * ones. Absent for a model with one rate card.
   */
  tiers?: ModelCostTier[];
}

/** One prompt-length rate card; the rates have the same units as `ModelCost`. */
export interface ModelCostTier {
  /** The tier applies to a call whose prompt is longer than this many tokens. */
  aboveInputTokens: number;
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
}

export interface ModelLimits {
  /** Max context window tokens */
  context: number;
  /** Max output tokens */
  output: number;
}

export interface ModelCapabilities {
  toolCall: boolean;
  reasoning: boolean;
  attachment: boolean;
}

export interface CatalogModel {
  id: string;
  provider: string;
  name: string;
  cost: ModelCost;
  limits: ModelLimits;
  capabilities: ModelCapabilities;
  modalities: { input: string[]; output: string[] };
  family?: string;
  knowledgeCutoff?: string;
  releaseDate?: string;
  deprecated?: boolean;
}

/**
 * One model's reasoning control, as the agent's catalog records it. `control`
 * names the dialect: `effort` (a tier from a set), `level` (a Gemini 3
 * `thinkingLevel` from a set), `budget` (a token budget, with a range where the
 * provider publishes one), `adaptive` (Anthropic's adaptive-only shape, which
 * rejects a budget), `fixed` (reasons, takes no parameter), `unmeasured`
 * (reasons, and gets the provider's `defaultReasoning`).
 */
export type Reasoning =
  | { control: "effort"; efforts: string[] }
  | { control: "level"; levels: string[] }
  | { control: "budget"; min?: number; max?: number; canDisable?: boolean }
  | { control: "adaptive" }
  | { control: "fixed" }
  | { control: "unmeasured"; reason: string };

// ============================================================================
// Catalog
// ============================================================================

type CatalogData = Record<
  string,
  {
    name: string;
    defaultReasoning?: Reasoning;
    models: Record<string, DocumentModel>;
  }
>;

/**
 * A model as the document carries it. Its `reasoning` entry is read by the
 * lookups below and left off the `CatalogModel` this module returns, which the
 * API serves as is.
 */
type DocumentModel = Omit<CatalogModel, "provider"> & { reasoning?: Reasoning };

/** The model a lookup returns: the document's entry under its provider, without `reasoning`. */
function toCatalogModel(m: DocumentModel, provider: string): CatalogModel {
  const { reasoning: _reasoning, ...model } = m;
  return { ...model, provider };
}

/** The catalog document's major version this module reads. */
const CATALOG_MAJOR = 1;

/**
 * The agent's catalog document, refused at load when it is another major: a
 * major version removes or repurposes a field, so a copy of one would be read
 * wrongly rather than fail. The unit test holds the copy to the pinned release.
 */
function readCatalog(doc: unknown): CatalogData {
  const { version, providers } = doc as { version?: unknown; providers?: unknown };
  const major = typeof version === "string" ? Number(version.split(".")[0]) : Number.NaN;
  if (major !== CATALOG_MAJOR || typeof providers !== "object" || providers === null) {
    throw new Error(
      `[catalog] agent-catalog.v1.json has version ${String(version)}; this runtime reads ${CATALOG_MAJOR}.x`,
    );
  }
  return providers as CatalogData;
}

const data: CatalogData = readCatalog(agentCatalog);

/**
 * Models a deployment's config defines, which no bundled catalog can know: a
 * local model server's models, whose limits come from the operator. Read before
 * the bundled data, so budgets, output caps, pricing and the picker treat them
 * as any other model. Set once at boot (`setConfiguredModels`).
 */
const configured: CatalogData = {};

function providerData(provider: string): CatalogData[string] | undefined {
  return configured[provider] ?? data[provider];
}

/** Replace a provider's configured models; an empty list removes the provider. */
export function setConfiguredModels(
  provider: string,
  name: string,
  models: Omit<CatalogModel, "provider">[],
): void {
  if (models.length === 0) {
    delete configured[provider];
    return;
  }
  configured[provider] = { name, models: Object.fromEntries(models.map((m) => [m.id, m])) };
}

/** A local server's context window when the config gives none. */
export const DEFAULT_LOCAL_CONTEXT_WINDOW = 32_768;

/**
 * The catalog entries for `providers.local`: each model it serves, with the
 * configured window, an output cap of a quarter of it (at most 8,192) unless one
 * is given, tool calling, text in and out, and no price, since it runs on the
 * operator's own hardware.
 */
export function localCatalogModels(cfg: LocalProviderConfig): Omit<CatalogModel, "provider">[] {
  const context = cfg.contextWindow ?? DEFAULT_LOCAL_CONTEXT_WINDOW;
  const output = cfg.maxOutputTokens ?? Math.min(8_192, Math.floor(context / 4));
  return (cfg.models ?? []).map((id) => ({
    id,
    name: id,
    cost: { input: 0, output: 0 },
    limits: { context, output },
    capabilities: { toolCall: true, reasoning: false, attachment: false },
    modalities: { input: ["text"], output: ["text"] },
  }));
}

/**
 * Reverse lookup: bare model id → owning provider. Built once at module
 * load (O(N) over all catalog entries). Lets `findProviderForModelId`
 * answer in O(1) and gives us a place to surface duplicate ids — if the
 * same id is declared under two providers, routing of the bare id silently
 * depends on JSON insertion order, which is not a contract we want.
 *
 * Logs a warning rather than throwing: duplicates are a data hygiene
 * issue, not a fatal one. The first-seen provider wins, matching prior
 * behavior.
 */
const idToProvider: Map<string, string> = (() => {
  const map = new Map<string, string>();
  for (const [provider, p] of Object.entries(data)) {
    for (const id of Object.keys(p.models)) {
      const existing = map.get(id);
      if (existing) {
        log.warn(
          `[catalog] Duplicate model id "${id}" appears in providers "${existing}" and "${provider}". ` +
            `findProviderForModelId will return "${existing}" (first seen); routing of the bare id ` +
            `should not depend on iteration order. Qualify with "<provider>:" or rename one entry.`,
        );
      } else {
        map.set(id, provider);
      }
    }
  }
  return map;
})();

/**
 * Look up a model by provider and model ID.
 * Returns undefined if not in catalog.
 */
export function getModel(provider: string, modelId: string): CatalogModel | undefined {
  const p = providerData(provider);
  if (!p) return undefined;
  const m = p.models[modelId];
  if (!m) return undefined;
  return toCatalogModel(m, provider);
}

/**
 * Look up a model by its full "provider:model-id" string. A string with no
 * colon names no provider, so it finds nothing.
 */
export function getModelByString(modelString: string): CatalogModel | undefined {
  const { provider, modelId } = parseModelString(modelString);
  return getModel(provider, modelId);
}

/**
 * Find which provider in the catalog owns the given bare model id. Used to
 * suggest the qualified form when an input names a model without its provider.
 *
 * Returns null when the id isn't in any provider's catalog. O(1) via
 * the precomputed `idToProvider` map; duplicates surface as warnings
 * at module load.
 */
export function findProviderForModelId(modelId: string): string | null {
  return idToProvider.get(modelId) ?? null;
}

/**
 * List all models for a provider. Optionally filter by an allowlist.
 */
export function listModels(provider: string, allowedModelIds?: string[]): CatalogModel[] {
  const p = providerData(provider);
  if (!p) return [];
  const entries = Object.values(p.models);
  const models = entries.map((m) => toCatalogModel(m, provider));
  if (allowedModelIds && allowedModelIds.length > 0) {
    return models.filter((m) => allowedModelIds.includes(m.id));
  }
  return models;
}

/** List all provider IDs in the catalog. */
export function listProviders(): string[] {
  return [...new Set([...Object.keys(data), ...Object.keys(configured)])];
}

/** Get provider display name. */
export function getProviderName(provider: string): string {
  return providerData(provider)?.name ?? provider;
}

/**
 * Check whether a model string is valid for the given configured providers.
 * If a provider has a `models` allowlist, validates against it.
 */
export function isModelAllowed(
  modelString: string,
  configuredProviders: Record<string, { models?: string[] }>,
): boolean {
  const { provider, modelId } = parseModelString(modelString);
  const providerConfig = configuredProviders[provider];
  if (!providerConfig) return false;
  if (providerConfig.models && providerConfig.models.length > 0) {
    return providerConfig.models.includes(modelId);
  }
  return true;
}

/**
 * Get the list of available models for configured providers, respecting
 * allowlists. Deprecated models are excluded — this feeds the settings
 * model picker, and a model the upstream provider has shut down (e.g.
 * `openai:gpt-4-turbo`) must not be
 * re-selectable. `listModels` stays honest as "all models for a provider";
 * the "available to pick" filter lives here. Note this does not retroactively
 * fix a slot already pointing at a deprecated model — that override must be
 * repointed in workspace/tenant config separately.
 */
/**
 * Can this model serve a chat turn?
 *
 * Derived from the catalog rather than listed by hand, because the catalog is
 * synced and a hand-maintained set goes stale on the next sync — two others in
 * this area already have.
 *
 * The two halves answer different questions, and only one of them currently
 * excludes anything.
 *
 * **Text in and out** is the product requirement: this platform is text-only.
 * On its own it does not remove embeddings — the catalog records those as text
 * in, text out, because a vector is not a modality it distinguishes.
 *
 * **Tool calling** is what actually separates an embedding or an image model
 * from a chat model: every turn here hands the model a tool surface, so one
 * that cannot call a tool cannot serve a slot, and no chat model lacks it.
 *
 * Tool calling alone would exclude the same set today, so the modality check is
 * kept for the case it is the only guard against — a tool-calling model that
 * emits audio or images rather than text, which is the direction omni models
 * are heading. It states the requirement rather than relying on a proxy that
 * happens to coincide with it.
 */
function isChatCapable(model: CatalogModel): boolean {
  return (
    model.modalities.input.includes("text") &&
    model.modalities.output.includes("text") &&
    model.capabilities.toolCall
  );
}

/**
 * Does org policy permit this model?
 *
 * Takes an already-qualified `provider:id` — this module cannot normalize one
 * itself, because the resolver that does lives downstream of it.
 *
 * Unset and empty both mean permissive. An empty array is the same statement
 * as no array: an org that has selected nothing has not thereby forbidden
 * everything, and treating it as a total ban would take a deployment offline
 * on a mis-click.
 */
export function isModelInPolicy(qualifiedModel: string, allowed?: string[]): boolean {
  if (!allowed || allowed.length === 0) return true;
  return allowed.includes(qualifiedModel);
}

/**
 * Working models this runtime does not offer by default, by `provider:id`. The
 * agent's catalog lists every model that works; which of them an installation
 * offers is the runtime's decision, made here. An operator who names one in a
 * provider's `models` allowlist offers it.
 */
const NOT_OFFERED: ReadonlySet<string> = new Set([
  // Anthropic's premium research tier ($10/$50 per 1M): not offered on the platform.
  "anthropic:claude-fable-5",
  "anthropic:claude-fable-5-1",
  // GreenPT's response-style variants of glm-5.2: the same model and price under
  // a house writing style. A style is a prompt concern, not a model choice, and
  // nine of them would crowd the picker around the one model they share.
  ...[
    "caveman",
    "caveman-lite",
    "caveman-ultra",
    "honey",
    "honey-lite",
    "honey-ultra",
    "ponytail",
    "ponytail-lite",
    "ponytail-ultra",
  ].map((style) => `greenpt:glm-5.2-${style}`),
  // Workers AI refuses these on the Workers Free plan (403, "not available on
  // the Workers Free plan"), the plan a new Cloudflare account starts on, so
  // offering them by default offers models that fail. A paid account can call
  // them, and offers them by naming them in its allowlist.
  "cloudflare:@cf/deepseek-ai/deepseek-v4.1-flash-1017",
  "cloudflare:@cf/thinkingmachines/inkling-2-small",
  "cloudflare:@cf/zai-org/glm-5.3",
]);

/**
 * Whether the runtime offers this model by default. A model named in the
 * provider's allowlist is the operator's choice, and is offered.
 */
function isOffered(provider: string, modelId: string, allowlist?: string[]): boolean {
  return !NOT_OFFERED.has(`${provider}:${modelId}`) || (allowlist?.includes(modelId) ?? false);
}

/**
 * The models a deployment will offer for selection.
 *
 * Filtered, not flagged — and only here. `listModels` and `getModelByString`
 * still return everything, so a past turn on a since-excluded model still
 * resolves for cost reconstruction. Same split `deprecated` already uses.
 */
export function getAvailableModels(
  configuredProviders: Record<string, { models?: string[] }>,
  allowed?: string[],
): Record<string, CatalogModel[]> {
  const result: Record<string, CatalogModel[]> = {};
  for (const [provider, config] of Object.entries(configuredProviders)) {
    result[provider] = listModels(provider, config.models).filter(
      (m) =>
        !m.deprecated &&
        isChatCapable(m) &&
        isOffered(provider, m.id, config.models) &&
        isModelInPolicy(`${provider}:${m.id}`, allowed),
    );
  }
  return result;
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Split `provider:model`. A string with no colon has an empty provider, which
 * no catalog entry or dialect matches.
 */
function parseModelString(modelString: string): { provider: string; modelId: string } {
  const idx = modelString.indexOf(":");
  if (idx === -1) return { provider: "", modelId: modelString };
  return { provider: modelString.slice(0, idx), modelId: modelString.slice(idx + 1) };
}

/** Extract the provider name from a model string: empty when it has no `:`. */
export function getProviderFromModel(modelString: string): string {
  return parseModelString(modelString).provider;
}

// ============================================================================
// Reasoning
//
// Each model's `reasoning` entry is a fact the agent's catalog records. These
// lookups read it in the shapes the engine's builders take; how a requested
// effort becomes provider options stays in the engine. Each keys on the bare
// model id and reads its own provider's models, whatever provider the string
// names (only `supportsEnabledThinking` reads the provider).
// ============================================================================

/** Gemini 3's thinking-level ladder, ascending. */
export const GOOGLE_THINKING_LEVELS = ["minimal", "low", "medium", "high"] as const;
export type GoogleThinkingLevel = (typeof GOOGLE_THINKING_LEVELS)[number];

/** OpenAI's effort ladder as the platform can express it, ascending. */
export const OPENAI_EFFORTS = ["low", "medium", "high"] as const;
export type OpenAIEffort = (typeof OPENAI_EFFORTS)[number];

/**
 * Every tier OpenAI accepts on the wire. `minimal` sits below the ladder and is
 * deliberately not in OPENAI_EFFORTS: it is reachable only by a caller that
 * asks for it by name, never by stepping down from a requested depth.
 */
export type OpenAIWireEffort = OpenAIEffort | "minimal";

/** xAI's effort ladder as the platform can express it, ascending. */
export const XAI_EFFORTS = ["low", "medium", "high"] as const;
export type XAIEffort = (typeof XAI_EFFORTS)[number];

/**
 * Every tier xAI accepts on the wire. `none` sits below the ladder, the same
 * split as OpenAI's `minimal`. Unlike `minimal`, `none` suppresses reasoning
 * (`reasoning_tokens: 0`), so it is the only tier that can implement
 * `thinking: "off"`.
 */
export type XAIWireEffort = XAIEffort | "none";

/** GreenPT's effort ladder as the platform can express it, ascending. */
export const GREENPT_EFFORTS = ["low", "medium", "high"] as const;
export type GreenptEffort = (typeof GREENPT_EFFORTS)[number];

/**
 * Every tier GreenPT accepts on the wire. `none` and `minimal` sit below the
 * ladder; `none` suppresses reasoning, so it implements `thinking: "off"` where
 * a model takes it.
 */
export type GreenptWireEffort = GreenptEffort | "none" | "minimal";

/**
 * A model's reasoning entry, or its provider's default when it has none or is
 * unmeasured.
 */
function reasoningOf(provider: string, modelId: string): Reasoning | undefined {
  const p = data[provider];
  const own = p?.models[modelId]?.reasoning;
  return own && own.control !== "unmeasured" ? own : p?.defaultReasoning;
}

/** Reasoning models of `provider` with no reasoning entry at all, sorted. */
function unclassifiedReasoningModels(provider: string): string[] {
  return Object.values(data[provider]?.models ?? {})
    .filter((m) => m.capabilities.reasoning && !m.reasoning)
    .map((m) => m.id)
    .sort();
}

/** Models of `provider` whose own entry is one of `controls`. */
function modelIdsWith(provider: string, controls: Reasoning["control"][]): string[] {
  return Object.values(data[provider]?.models ?? {})
    .filter((m) => m.reasoning && controls.includes(m.reasoning.control))
    .map((m) => m.id);
}

/**
 * Whether the model accepts Anthropic's `thinking.type=enabled` shape.
 * Adaptive-only models reject it with `"thinking.type.enabled" is not
 * supported for this model. Use "thinking.type.adaptive" and
 * "output_config.effort" to control thinking behavior.` — the engine
 * translates the platform's `enabled` mode to that shape on the fly when
 * this returns false. Non-Anthropic providers always return true — the split
 * is an Anthropic-specific one, and the other providers' dialects are selected
 * elsewhere in `buildThinkingProviderOptions`.
 */
export function supportsEnabledThinking(modelString: string): boolean {
  const { provider, modelId } = parseModelString(modelString);
  if (provider !== "anthropic") return true;
  return reasoningOf("anthropic", modelId)?.control !== "adaptive";
}

/**
 * How a Google model accepts a reasoning instruction. The two dialects do not
 * overlap: Gemini 3 takes `thinkingConfig.thinkingLevel`, and the 2.5 line
 * takes `thinkingConfig.thinkingBudget` and rejects a level outright.
 */
export type GoogleThinkingSupport =
  | { dialect: "level"; levels: ReadonlySet<GoogleThinkingLevel> }
  | { dialect: "budget"; min: number; max: number; canDisable: boolean };

function toGoogleSupport(r: Reasoning | undefined): GoogleThinkingSupport | undefined {
  if (r?.control === "level") {
    return { dialect: "level", levels: new Set(r.levels as GoogleThinkingLevel[]) };
  }
  // The agent's catalog build refuses a Google budget without all three.
  if (r?.control === "budget" && r.min !== undefined && r.max !== undefined) {
    return { dialect: "budget", min: r.min, max: r.max, canDisable: r.canDisable ?? false };
  }
  return undefined;
}

/** Each lookup's answers, built once from the catalog so a call allocates nothing. */
function answers<T>(provider: string, toAnswer: (r: Reasoning | undefined) => T) {
  const byId = new Map<string, T>();
  for (const id of Object.keys(data[provider]?.models ?? {})) {
    byId.set(id, toAnswer(reasoningOf(provider, id)));
  }
  const fallback = toAnswer(data[provider]?.defaultReasoning);
  return (modelString: string): T => {
    const { modelId } = parseModelString(modelString);
    return byId.has(modelId) ? (byId.get(modelId) as T) : fallback;
  };
}

/** An effort entry's tiers; a `fixed` model reasons and takes none. */
function toEfforts<E extends string>(r: Reasoning | undefined): ReadonlySet<E> | undefined {
  if (r?.control === "effort") return new Set(r.efforts as E[]);
  if (r?.control === "fixed") return new Set();
  return undefined;
}

const googleSupport = answers("google", toGoogleSupport);
const openaiEfforts = answers(
  "openai",
  (r) => toEfforts<OpenAIWireEffort>(r) ?? new Set<OpenAIWireEffort>(OPENAI_EFFORTS),
);
const xaiEfforts = answers("xai", (r) => toEfforts<XAIWireEffort>(r));
const greenptEfforts = answers("greenpt", (r) => toEfforts<GreenptWireEffort>(r));

/** The Google model ids with a recorded dialect. Exposed so tests can check each one is real. */
export function googleThinkingModelIds(): string[] {
  return modelIdsWith("google", ["level", "budget"]);
}

/**
 * How this Google model accepts a reasoning instruction, or `undefined` when
 * Google publishes no answer — in which case the engine sends nothing.
 */
export function googleThinkingSupport(modelString: string): GoogleThinkingSupport | undefined {
  return googleSupport(modelString);
}

/**
 * Catalog OpenAI reasoning models with no reasoning entry. The agent's catalog
 * build refuses one, because the provider default would silently hand it the
 * full ladder; an `unmeasured` entry is a decision, and is not listed.
 */
export function openaiUnmeasuredReasoningModels(): string[] {
  return unclassifiedReasoningModels("openai");
}

/** The model ids with a restricted ladder. Exposed so tests can check each is real. */
export function openaiRestrictedEffortModelIds(): string[] {
  return modelIdsWith("openai", ["effort"]).filter((id) => {
    const tiers = openaiEfforts(id);
    return OPENAI_EFFORTS.some((e) => !tiers.has(e));
  });
}

/**
 * Which effort tiers this OpenAI model accepts. Keyed on the bare model id; a
 * model with no entry, or an unmeasured one, gets the provider default, the
 * full ladder.
 *
 * OpenAI only — Nebius has its own builder and consults no entry, because it
 * accepts all three tiers on every catalog model (measured).
 */
export function openaiSupportedEfforts(modelString: string): ReadonlySet<OpenAIWireEffort> {
  return openaiEfforts(modelString);
}

/** Catalog xAI reasoning models with no reasoning entry; the agent's build refuses one. */
export function xaiUnmeasuredReasoningModels(): string[] {
  return unclassifiedReasoningModels("xai");
}

/** The xAI model ids with a measured entry. Exposed so tests can check each one is real. */
export function xaiEffortModelIds(): string[] {
  return modelIdsWith("xai", ["effort", "fixed"]);
}

/**
 * Which effort tiers this xAI model accepts, or `undefined` when there is no
 * measured answer — in which case the engine sends nothing. An empty set means
 * the model reasons but takes no tier (`fixed`), and the engine sends nothing
 * for it too.
 */
export function xaiSupportedEfforts(modelString: string): ReadonlySet<XAIWireEffort> | undefined {
  return xaiEfforts(modelString);
}

/** Catalog GreenPT reasoning models with no reasoning entry; the agent's build refuses one. */
export function greenptUnmeasuredReasoningModels(): string[] {
  return unclassifiedReasoningModels("greenpt");
}

/** The GreenPT model ids with a measured entry. Exposed so tests can check each one is real. */
export function greenptEffortModelIds(): string[] {
  return modelIdsWith("greenpt", ["effort", "fixed"]);
}

/**
 * Which effort tiers this GreenPT model accepts, or `undefined` when there is
 * no measured answer — in which case the engine sends nothing.
 */
export function greenptSupportedEfforts(
  modelString: string,
): ReadonlySet<GreenptWireEffort> | undefined {
  return greenptEfforts(modelString);
}
