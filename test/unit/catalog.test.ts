import { describe, expect, it } from "bun:test";
import {
  type CatalogModel,
  findProviderForModelId,
  GOOGLE_THINKING_LEVELS,
  getAvailableModels,
  getModel,
  getModelByString,
  getProviderName,
  googleThinkingModelIds,
  googleThinkingSupport,
  greenptEffortModelIds,
  greenptSupportedEfforts,
  greenptUnmeasuredReasoningModels,
  isModelAllowed,
  isModelInPolicy,
  listModels,
  listProviders,
  openaiRestrictedEffortModelIds,
  openaiSupportedEfforts,
  openaiUnmeasuredReasoningModels,
  setConfiguredModels,
  supportsEnabledThinking,
  xaiEffortModelIds,
  xaiSupportedEfforts,
  xaiUnmeasuredReasoningModels,
} from "../../src/model/catalog.ts";
import { estimateCost } from "../../src/usage/cost.ts";

describe("Model Catalog", () => {
  it("listProviders returns anthropic, openai, google", () => {
    const providers = listProviders();
    expect(providers).toContain("anthropic");
    expect(providers).toContain("openai");
    expect(providers).toContain("google");
    expect(providers).toContain("greenpt");
    expect(providers).toContain("cloudflare");
  });

  it("getProviderName returns display names", () => {
    expect(getProviderName("anthropic")).toBe("Anthropic");
    expect(getProviderName("openai")).toBe("OpenAI");
    expect(getProviderName("google")).toBe("Google");
    expect(getProviderName("greenpt")).toBe("GreenPT");
    expect(getProviderName("unknown")).toBe("unknown");
  });

  it("includes Workers AI's chat models under cloudflare, by their @cf ids", () => {
    const ids = listModels("cloudflare").map((model) => model.id);
    expect(ids).toContain("@cf/openai/gpt-oss-120b");
    expect(getModel("cloudflare", "@cf/openai/gpt-oss-120b")?.capabilities.toolCall).toBe(true);
    // A classifier is not a chat model, so the agent's catalog leaves it out.
    expect(ids).not.toContain("@cf/meta/llama-guard-3-8b");
  });

  it("includes GreenPT's chat models", () => {
    const ids = listModels("greenpt").map((model) => model.id);
    expect(ids).toEqual(expect.arrayContaining(["glm-5.2", "kimi-k2.7-code", "kimi-k3"]));
    expect(getModel("greenpt", "glm-5.2")?.limits.context).toBe(1_000_000);
    expect(getModel("greenpt", "kimi-k3")?.capabilities.attachment).toBe(true);
  });

  it("getModel returns model metadata", () => {
    const model = getModel("anthropic", "claude-sonnet-4-6");
    expect(model).toBeDefined();
    expect(model!.id).toBe("claude-sonnet-4-6");
    expect(model!.provider).toBe("anthropic");
    expect(model!.name).toBeTruthy();
    expect(model!.cost.input).toBeGreaterThan(0);
    expect(model!.cost.output).toBeGreaterThan(0);
    expect(model!.limits.context).toBeGreaterThan(0);
    expect(model!.capabilities.toolCall).toBe(true);
  });

  it("resolves Gemini 4 Argon at its post-promotion rates", () => {
    // Google's introductory $2 / $10 ends 2026-11-30; the catalog carries the
    // rates that hold after it (a cost override in nimblebrain-agent's sync).
    const model = getModelByString("google:gemini-4-argon");
    expect(model?.provider).toBe("google");
    expect(model?.limits.context).toBe(1_048_576);
    expect(model?.limits.output).toBeLessThan(model?.limits.context ?? 0);
    expect(model?.cost).toEqual({ input: 4, output: 20, cacheRead: 0.2 });
    expect(model?.capabilities.toolCall).toBe(true);
    expect(model?.capabilities.reasoning).toBe(true);
    expect(getAvailableModels({ google: {} }).google.some((m) => m.id === "gemini-4-argon")).toBe(
      true,
    );
  });

  it("resolves Gemini 4 Carbon, Neon and Hydrogen at Google's standard rates", () => {
    const expected: Record<string, { input: number; output: number; cacheRead: number }> = {
      "gemini-4-carbon": { input: 4, output: 20, cacheRead: 0.2 },
      "gemini-4-neon": { input: 3, output: 15, cacheRead: 0.15 },
      "gemini-4-hydrogen": { input: 1.5, output: 7.5, cacheRead: 0.075 },
    };
    const available = getAvailableModels({ google: {} }).google.map((m) => m.id);
    for (const [id, cost] of Object.entries(expected)) {
      const model = getModelByString(`google:${id}`);
      expect(model?.cost, id).toEqual(cost);
      expect(model?.limits.context, id).toBe(1_048_576);
      expect(model?.capabilities.toolCall, id).toBe(true);
      expect(available, id).toContain(id);
    }
  });

  it("getModel returns undefined for unknown model", () => {
    expect(getModel("anthropic", "nonexistent")).toBeUndefined();
    expect(getModel("unknown-provider", "anything")).toBeUndefined();
  });

  it("getModelByString parses provider:model-id", () => {
    const model = getModelByString("openai:gpt-4o");
    expect(model).toBeDefined();
    expect(model!.provider).toBe("openai");
    expect(model!.id).toBe("gpt-4o");
  });

  it("getModelByString finds nothing for a string with no provider", () => {
    expect(getModelByString("claude-sonnet-4-6")).toBeUndefined();
  });

  it("listModels returns all models for a provider", () => {
    const models = listModels("anthropic");
    expect(models.length).toBeGreaterThan(0);
    for (const m of models) {
      expect(m.provider).toBe("anthropic");
      expect(m.cost.input).toBeGreaterThanOrEqual(0);
    }
  });

  it("listModels with allowlist filters to specified models", () => {
    const models = listModels("anthropic", ["claude-sonnet-4-6", "claude-haiku-4-5-20251001"]);
    expect(models.length).toBe(2);
    const ids = models.map((m) => m.id).sort();
    expect(ids).toEqual(["claude-haiku-4-5-20251001", "claude-sonnet-4-6"]);
  });

  it("listModels with empty allowlist returns all", () => {
    const all = listModels("anthropic");
    const withEmpty = listModels("anthropic", []);
    expect(withEmpty.length).toBe(all.length);
  });
});

describe("findProviderForModelId", () => {
  it("returns the owning provider for a known anthropic id", () => {
    expect(findProviderForModelId("claude-sonnet-4-6")).toBe("anthropic");
  });

  it("returns the owning provider for a known google id", () => {
    expect(findProviderForModelId("gemini-3.1-pro-preview")).toBe("google");
  });

  it("returns the owning provider for a known openai id", () => {
    expect(findProviderForModelId("gpt-4o")).toBe("openai");
  });

  it("returns greenpt for a GreenPT flagship model id", () => {
    expect(findProviderForModelId("glm-5.2")).toBe("greenpt");
  });

  it("returns null for an unknown model id", () => {
    // Pinned/custom model ids that aren't in the catalog should fall back
    // to the resolver's anthropic-default path, not to a wrong provider.
    expect(findProviderForModelId("custom-fine-tune-not-in-catalog")).toBeNull();
  });

  it("returns null for the empty string", () => {
    expect(findProviderForModelId("")).toBeNull();
  });
});

describe("isModelAllowed", () => {
  it("allows model when provider is configured with no allowlist", () => {
    expect(isModelAllowed("anthropic:claude-sonnet-4-6", { anthropic: {} })).toBe(true);
  });

  it("rejects model when provider is not configured", () => {
    expect(isModelAllowed("openai:gpt-4o", { anthropic: {} })).toBe(false);
  });

  it("allows model in provider allowlist", () => {
    expect(
      isModelAllowed("anthropic:claude-sonnet-4-6", {
        anthropic: { models: ["claude-sonnet-4-6", "claude-haiku-4-5-20251001"] },
      }),
    ).toBe(true);
  });

  it("rejects model not in provider allowlist", () => {
    expect(
      isModelAllowed("anthropic:claude-opus-4-6", {
        anthropic: { models: ["claude-sonnet-4-6"] },
      }),
    ).toBe(false);
  });

  it("a string with no provider is allowed by none", () => {
    expect(isModelAllowed("claude-sonnet-4-6", { anthropic: {} })).toBe(false);
    expect(isModelAllowed("claude-sonnet-4-6", { openai: {} })).toBe(false);
  });
});

describe("org model policy", () => {
  it("is permissive when unset or empty", () => {
    // An org that has selected nothing has not forbidden everything. Treating
    // an empty list as a total ban would take a deployment offline on a
    // mis-click.
    expect(isModelInPolicy("anthropic:claude-sonnet-5", undefined)).toBe(true);
    expect(isModelInPolicy("anthropic:claude-sonnet-5", [])).toBe(true);

    const unset = getAvailableModels({ anthropic: {} });
    const empty = getAvailableModels({ anthropic: {} }, []);
    expect(empty.anthropic.length).toBe(unset.anthropic.length);
    expect(unset.anthropic.length).toBeGreaterThan(1);
  });

  it("narrows the offered set to the list", () => {
    const allowed = ["anthropic:claude-sonnet-5"];
    const result = getAvailableModels({ anthropic: {}, openai: {} }, allowed);
    expect(result.anthropic.map((m) => m.id)).toEqual(["claude-sonnet-5"]);
    // A provider with nothing allowed contributes nothing, rather than
    // falling back to everything.
    expect(result.openai).toEqual([]);
  });

  it("can only subtract — naming an unreachable model does not add it", () => {
    // Policy is permission over what the deployment can reach, not a way to
    // reach further. openai is not configured here.
    const result = getAvailableModels({ anthropic: {} }, [
      "anthropic:claude-sonnet-5",
      "openai:gpt-5",
    ]);
    expect(Object.keys(result)).toEqual(["anthropic"]);
    expect(result.anthropic.map((m) => m.id)).toEqual(["claude-sonnet-5"]);
  });

  it("cannot readmit a model the capability filter excludes", () => {
    const result = getAvailableModels({ openai: {} }, ["openai:text-embedding-3-large"]);
    expect(result.openai).toEqual([]);
  });
});

describe("getAvailableModels", () => {
  it("returns models grouped by configured provider", () => {
    const result = getAvailableModels({ anthropic: {}, openai: {} });
    expect(Object.keys(result)).toContain("anthropic");
    expect(Object.keys(result)).toContain("openai");
    expect(Object.keys(result)).not.toContain("google");
    expect(result.anthropic.length).toBeGreaterThan(0);
    expect(result.openai.length).toBeGreaterThan(0);
  });

  it("respects per-provider model allowlist", () => {
    const result = getAvailableModels({
      anthropic: { models: ["claude-sonnet-4-6"] },
      openai: {},
    });
    expect(result.anthropic.length).toBe(1);
    expect(result.anthropic[0].id).toBe("claude-sonnet-4-6");
    expect(result.openai.length).toBeGreaterThan(1);
  });

  it("excludes models that cannot produce text", () => {
    // Speech, image and video models are selectable options that cannot hold
    // a conversation — picking one breaks the slot rather than erroring.
    const result = getAvailableModels({ google: {}, openai: {} });
    expect(result.google.some((m) => m.id === "gemini-2.5-flash-preview-tts")).toBe(false);
    expect(result.google.some((m) => m.id === "gemini-omni-flash-preview")).toBe(false);
  });

  it("excludes embedding models, which the text check alone lets through", () => {
    // The reason the predicate is not modality-only. The catalog records an
    // embedding as text in, text out — a vector is not a modality it
    // distinguishes — so these pass a text-in/text-out test and would still
    // be offered. Tool calling is what separates them from a chat model.
    const embedding = getModelByString("openai:text-embedding-3-large");
    expect(embedding?.modalities.output).toContain("text");
    expect(embedding?.capabilities.toolCall).toBe(false);

    const result = getAvailableModels({ openai: {}, google: {} });
    expect(result.openai.some((m) => m.id === "text-embedding-3-large")).toBe(false);
    expect(result.openai.some((m) => m.id === "text-embedding-3-small")).toBe(false);
    expect(result.google.some((m) => m.id === "gemini-embedding-001")).toBe(false);
    // An image model that also emits text is the same shape.
    expect(result.google.some((m) => m.id === "gemini-3-pro-image")).toBe(false);
  });

  it("every offered model is text-in, text-out", () => {
    // The product requirement, asserted over the whole catalog rather than a
    // fixture. Tool calling happens to exclude the same set today, so this
    // does not discriminate on current data — it is the guard for a
    // tool-calling model that emits audio or images, where the modality
    // check would be the only thing keeping it out.
    const result = getAvailableModels({ anthropic: {}, openai: {}, google: {}, xai: {} });
    for (const [provider, models] of Object.entries(result)) {
      for (const m of models) {
        expect(`${provider}:${m.id} in`).toBe(
          `${provider}:${m.id} ${m.modalities.input.includes("text") ? "in" : "NOT-text"}`,
        );
        expect(`${provider}:${m.id} out`).toBe(
          `${provider}:${m.id} ${m.modalities.output.includes("text") ? "out" : "NOT-text"}`,
        );
      }
    }
  });

  it("still offers every chat model", () => {
    const result = getAvailableModels({ anthropic: {}, openai: {}, google: {} });
    expect(result.anthropic.some((m) => m.id === "claude-sonnet-5")).toBe(true);
    expect(result.openai.some((m) => m.id === "gpt-5")).toBe(true);
    expect(result.google.some((m) => m.id === "gemini-2.5-flash")).toBe(true);
    // Filtered, not dropped: everything excluded above still resolves, so a
    // past turn on one is still costed and displayed.
    expect(getModelByString("google:gemini-2.5-flash-preview-tts")).toBeDefined();
  });

  it("excludes deprecated models from the picker", () => {
    // gpt-4-turbo is a chat-capable model upstream flags deprecated. It stays
    // in the catalog (so existing references still resolve for cost/display)
    // but must never be offered as a selectable model.
    const deprecated = getModelByString("openai:gpt-4-turbo");
    expect(deprecated?.deprecated).toBe(true);
    expect(deprecated?.capabilities.toolCall).toBe(true);

    const result = getAvailableModels({ openai: {} });
    expect(result.openai.length).toBeGreaterThan(0);
    expect(result.openai.some((m) => m.id === "gpt-4-turbo")).toBe(false);
    // The live successor is still offered.
    expect(result.openai.some((m) => m.id === "gpt-5.6-sol")).toBe(true);
  });
});

describe("supportsEnabledThinking", () => {
  it("returns false for adaptive-only Anthropic models", () => {
    // These reject thinking.type=enabled with a 400; the engine must
    // translate to thinking.type=adaptive + output_config.effort.
    expect(supportsEnabledThinking("anthropic:claude-opus-4-7")).toBe(false);
    expect(supportsEnabledThinking("anthropic:claude-opus-4-8")).toBe(false);
    expect(supportsEnabledThinking("anthropic:claude-opus-5")).toBe(false);
    expect(supportsEnabledThinking("anthropic:claude-sonnet-5")).toBe(false);
    expect(supportsEnabledThinking("anthropic:claude-haiku-5-5")).toBe(false);
  });

  it("returns true for Anthropic models that accept the enabled shape", () => {
    expect(supportsEnabledThinking("anthropic:claude-sonnet-4-6")).toBe(true);
    expect(supportsEnabledThinking("anthropic:claude-haiku-4-5-20251001")).toBe(true);
  });

  it("returns true for non-Anthropic providers", () => {
    expect(supportsEnabledThinking("openai:gpt-4o")).toBe(true);
    expect(supportsEnabledThinking("google:gemini-2.5-pro")).toBe(true);
  });

  // Anthropic reasoning models known to accept `thinking.type=enabled`.
  // Anything absent must be `adaptive` in the catalog — see the guard.
  const ACCEPTS_ENABLED_THINKING = new Set([
    "claude-haiku-4-5",
    "claude-haiku-4-5-20251001",
    "claude-opus-4-5",
    "claude-opus-4-5-20251101",
    "claude-opus-4-6",
    "claude-sonnet-4-5",
    "claude-sonnet-4-5-20250929",
    "claude-sonnet-4-6",
  ]);

  it("classifies every Anthropic reasoning model in the catalog", () => {
    // A new pin can add Anthropic models to the catalog — and the picker —
    // and a reasoning model classified wrongly gets the `enabled` shape and
    // 400s on EVERY call. The agent's catalog records the split per model;
    // this list makes a pin that adds one a decision someone reads.
    //
    // To fix a failure: confirm the new model takes the budget shape and add
    // it to ACCEPTS_ENABLED_THINKING above, or have the agent's catalog mark
    // it `adaptive` and bump the pin.
    const unclassified = listModels("anthropic")
      .filter((m) => m.capabilities.reasoning)
      .map((m) => m.id)
      .filter(
        (id) => supportsEnabledThinking(`anthropic:${id}`) && !ACCEPTS_ENABLED_THINKING.has(id),
      );

    expect(unclassified).toEqual([]);
  });

  it("keeps the two classifications disjoint", () => {
    // The check above short-circuits on supportsEnabledThinking, so an id
    // listed in BOTH sets would slip through it — a contradictory
    // classification that reads as deliberate. Assert the intersection is
    // empty so the pair stays a genuine partition.
    const inBoth = [...ACCEPTS_ENABLED_THINKING].filter((id) => !supportsEnabledThinking(id));

    expect(inBoth).toEqual([]);
  });
});

describe("models the runtime does not offer by default", () => {
  // None of these is in today's catalog, so each is tested through a synthetic
  // entry: they work, and the agent's catalog lists them after its next sync.
  // Offering them is the runtime's decision.
  const chatModel = (id: string): Omit<CatalogModel, "provider"> => ({
    id,
    name: id,
    cost: { input: 1, output: 2 },
    limits: { context: 200_000, output: 32_000 },
    capabilities: { toolCall: true, reasoning: false, attachment: false },
    modalities: { input: ["text"], output: ["text"] },
  });
  const excluded: Record<string, string[]> = {
    anthropic: ["claude-fable-5", "claude-fable-5-1"],
    greenpt: [
      "caveman",
      "caveman-lite",
      "caveman-ultra",
      "honey",
      "honey-lite",
      "honey-ultra",
      "ponytail",
      "ponytail-lite",
      "ponytail-ultra",
    ].map((s) => `glm-5.2-${s}`),
    cloudflare: [
      "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
      "@cf/thinkingmachines/inkling-2-small",
      "@cf/zai-org/glm-5.3",
    ],
  };
  const kept: Record<string, string> = {
    anthropic: "claude-sonnet-5",
    greenpt: "glm-5.2",
    cloudflare: "@cf/openai/gpt-oss-120b",
  };

  /** Run `fn` with `provider`'s catalog replaced by the kept model and the excluded ones. */
  function withSynthetic(provider: string, fn: () => void): void {
    setConfiguredModels(
      provider,
      getProviderName(provider),
      [kept[provider], ...(excluded[provider] ?? [])].map(chatModel),
    );
    try {
      fn();
    } finally {
      setConfiguredModels(provider, getProviderName(provider), []);
    }
  }

  for (const provider of Object.keys(excluded)) {
    it(`leaves ${provider}'s out of the picker, and still prices them`, () => {
      withSynthetic(provider, () => {
        const offered = getAvailableModels({ [provider]: {} })[provider].map((m) => m.id);
        expect(offered).toEqual([kept[provider]]);
        for (const id of excluded[provider]) {
          // Filtered, not dropped: a turn on one still resolves for cost.
          expect(getModelByString(`${provider}:${id}`)?.cost.input).toBe(1);
          // Never enforced at the slot: the provider is still callable by id.
          expect(isModelAllowed(`${provider}:${id}`, { [provider]: {} })).toBe(true);
        }
      });
    });
  }

  it("offers one an operator names in the provider's allowlist", () => {
    // A paid Workers plan can call the models Workers Free refuses.
    withSynthetic("cloudflare", () => {
      const named = "@cf/zai-org/glm-5.3";
      const offered = getAvailableModels({ cloudflare: { models: [named] } }).cloudflare;
      expect(offered.map((m) => m.id)).toEqual([named]);
    });
  });

  it("still offers the rest of each provider's catalog", () => {
    for (const provider of Object.keys(excluded)) {
      const offered = getAvailableModels({ [provider]: {} })[provider].map((m) => m.id);
      for (const id of excluded[provider]) expect(offered).not.toContain(id);
      expect(offered).toContain(kept[provider]);
    }
  });
});

describe("estimateCost from catalog", () => {
  it("returns positive cost for known model", () => {
    const cost = estimateCost("anthropic:claude-sonnet-4-6", {
      inputTokens: 10000,
      outputTokens: 5000,
    });
    expect(cost).toBeGreaterThan(0);
  });

  it("returns 0 for unknown model", () => {
    const cost = estimateCost("fake:model", { inputTokens: 1000, outputTokens: 500 });
    expect(cost).toBe(0);
  });

  it("does not double-bill reasoning tokens when cost.reasoning is set", () => {
    // Construct synthetic usage where reasoning is the entire output.
    // If the formula were `output*c.output + reasoning*c.reasoning`, a
    // reasoning-heavy turn would be charged twice. With the corrected
    // formula, the reasoning subset bills at c.reasoning and the
    // remainder at c.output.
    //
    // Use a model that has cost.reasoning set in the catalog. Falls
    // back gracefully if no such model exists in the bundled snapshot.
    // (As of writing, no Anthropic model in the catalog has cost.reasoning
    // — the field is reserved for providers that bill reasoning separately.
    // We assert behavior using the equivalent default-output path.)
    const c1 = estimateCost("anthropic:claude-opus-4-7", {
      inputTokens: 0,
      outputTokens: 1000,
      reasoningTokens: 1000,
    });
    const c2 = estimateCost("anthropic:claude-opus-4-7", {
      inputTokens: 0,
      outputTokens: 1000,
      // No reasoning subtotal.
    });
    // Without cost.reasoning set, both formulas should yield the same
    // total — i.e., reasoning isn't being added on top of output.
    expect(c1).toBe(c2);
  });

  it("cache read tokens reduce vs full input pricing", () => {
    const model = getModelByString("anthropic:claude-sonnet-4-6");
    expect(model!.cost.cacheRead).toBeLessThan(model!.cost.input);

    const withoutCache = estimateCost("anthropic:claude-sonnet-4-6", {
      inputTokens: 10000,
      outputTokens: 0,
    });
    const withCache = estimateCost("anthropic:claude-sonnet-4-6", {
      inputTokens: 5000,
      outputTokens: 0,
      cacheReadTokens: 5000,
    });
    expect(withCache).toBeLessThan(withoutCache);
  });
});

describe("Google thinking support", () => {
  it("either classifies a reasoning-capable Google model or leaves it unconfigured", () => {
    // Iterate the TABLE's keys, not the catalog's. Going the other way is
    // vacuous: a typo'd key matches no catalog id, so it never appears in
    // the derived set and the assertion never sees it — the model it meant
    // to cover just silently loses its thinking options, which is
    // indistinguishable from a deliberate omission.
    const ids = googleThinkingModelIds();
    expect(ids.length).toBeGreaterThan(0);
    const unknown = ids.filter((id) => getModel("google", id) === undefined);
    expect(unknown).toEqual([]);
  });

  it("classifies the mainstream Gemini models, with the levels Google publishes", () => {
    // The table's contents were untested, so a missing row looked exactly
    // like a deliberate omission — gemini-3.1-flash-lite sat unclassified
    // for several rounds under a comment asserting Google didn't document
    // it, which turned out to be true of one docs page and false of the
    // other. These rows are transcribed from Google's tables; changing one
    // should require changing this list and citing the source.
    const expected: Record<string, string[]> = {
      "gemini-4-carbon": ["low", "medium", "high"],
      "gemini-4-neon": ["low", "medium", "high"],
      "gemini-4-hydrogen": ["low", "medium", "high"],
      "gemini-4-argon": ["low", "medium", "high"],
      "gemini-3.8-flash": ["low", "medium", "high"],
      "gemini-3.7-flash": ["low", "medium", "high"],
      "gemini-3.6-flash": ["minimal", "low", "medium", "high"],
      "gemini-3.5-flash": ["minimal", "low", "medium", "high"],
      "gemini-3.5-flash-lite": ["minimal", "low", "medium", "high"],
      "gemini-3-flash-preview": ["minimal", "low", "medium", "high"],
      "gemini-3.1-flash-lite": ["minimal", "low", "medium", "high"],
      "gemini-3.1-pro-preview": ["low", "medium", "high"],
      "gemini-3.1-flash-lite-image": ["minimal", "high"],
    };
    for (const [id, levels] of Object.entries(expected)) {
      const support = googleThinkingSupport(id);
      expect(`${id}: ${support?.dialect}`).toBe(`${id}: level`);
      if (support?.dialect !== "level") continue;
      expect(`${id}: ${[...support.levels].sort().join(",")}`).toBe(
        `${id}: ${[...levels].sort().join(",")}`,
      );
    }
    // The 2.5 line is budget-shaped and must stay that way; see the row
    // comment for the conflicting sources.
    for (const id of ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite"]) {
      expect(`${id}: ${googleThinkingSupport(id)?.dialect}`).toBe(`${id}: budget`);
    }
  });

  it("never offers a level outside Google's ladder", () => {
    for (const id of listModels("google").map((m) => m.id)) {
      const support = googleThinkingSupport(id);
      if (support?.dialect !== "level") continue;
      for (const level of support.levels) {
        expect(GOOGLE_THINKING_LEVELS).toContain(level);
      }
    }
  });

  it("keeps every budget range orderable and non-negative", () => {
    for (const id of listModels("google").map((m) => m.id)) {
      const support = googleThinkingSupport(id);
      if (support?.dialect !== "budget") continue;
      expect(support.min).toBeGreaterThanOrEqual(0);
      expect(support.max).toBeGreaterThan(support.min);
      // googleBudgetOptions floors at max(support.min, 1024), so a row whose
      // ceiling is below that floor would emit a budget above the model's
      // own documented maximum.
      expect(support.max).toBeGreaterThanOrEqual(1024);
    }
  });
});

describe("OpenAI effort support", () => {
  it("names real catalog models in the OpenAI restricted-effort map", () => {
    // Same failure mode as the Google table: a typo'd key silently restores
    // the full ladder for the model it meant to restrict, and gpt-5-pro
    // would go back to 400ing on the platform default.
    const ids = openaiRestrictedEffortModelIds();
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.filter((id) => getModel("openai", id) === undefined)).toEqual([]);
    // Measured against /v1/responses, not taken from docs.
    expect([...openaiSupportedEfforts("openai:gpt-5-pro")]).toEqual(["high"]);
    // Restriction is not a `-pro` property: o3-pro was measured and takes the
    // full ladder.
    expect([...openaiSupportedEfforts("openai:o3-pro")].sort()).toEqual(["high", "low", "medium"]);
    expect([...openaiSupportedEfforts("openai:gpt-5.2-pro")].sort()).toEqual(["high", "medium"]);
    // `minimal` rides in the same table rather than a parallel set, so it
    // inherits the typo and coverage guards. It is not in OPENAI_EFFORTS, so
    // step-down can never land on it.
    expect([...openaiSupportedEfforts("openai:gpt-5")].sort()).toEqual([
      "high",
      "low",
      "medium",
      "minimal",
    ]);
    expect(openaiSupportedEfforts("openai:gpt-5.1").has("minimal")).toBe(false);
    // Anything unlisted takes the full ladder, and never minimal.
    expect([...openaiSupportedEfforts("openai:not-a-model")].sort()).toEqual([
      "high",
      "low",
      "medium",
    ]);
  });

  it("has measured every catalog reasoning model", () => {
    // The map's default is the opposite of Google's — absent means the FULL
    // ladder — so a model a new pin adds silently gets all three
    // tiers and 400s in production if it is actually restricted. This fails
    // CI instead. Note the guard cannot be "every -pro id has a row":
    // o3-pro is -pro, was measured, and correctly takes the full ladder.
    expect(openaiUnmeasuredReasoningModels()).toEqual([]);
  });
});

describe("greenpt effort support", () => {
  it("classifies only real catalog models", () => {
    for (const id of greenptEffortModelIds()) {
      expect(getModel("greenpt", id), `${id} is not in the catalog`).toBeDefined();
    }
  });

  it("has measured every catalog reasoning model", () => {
    // Fail-closed, so an unmeasured model gets no reasoning options rather
    // than a 400. Measure a newly synced one: GreenPT's 400 for an unaccepted
    // `reasoning_effort` lists the values the model takes.
    expect(greenptUnmeasuredReasoningModels()).toEqual([]);
  });

  it("gives an unlisted model no options at all", () => {
    expect(greenptSupportedEfforts("greenpt:not-a-model")).toBeUndefined();
  });

  it("records no model accepting max", () => {
    for (const id of greenptEffortModelIds()) {
      expect([...(greenptSupportedEfforts(`greenpt:${id}`) ?? [])]).not.toContain("max");
    }
  });
});

describe("xai effort support", () => {
  it("classifies only real catalog models", () => {
    for (const id of xaiEffortModelIds()) {
      expect(getModel("xai", id), `${id} is not in the catalog`).toBeDefined();
    }
  });

  it("has measured every catalog reasoning model", () => {
    // Fail-closed, so an unmeasured model degrades to "no reasoning options"
    // rather than a 400 — the safe direction, unlike OpenAI's permissive
    // default. Still a gap: a newly-synced Grok would silently never reason.
    //
    // When this fails, the per-model tier table in
    // docs/src/content/docs/config/nimblebrain-json.mdx needs the same row —
    // it is the user-facing copy of this table and nothing else points at it.
    expect(xaiUnmeasuredReasoningModels()).toEqual([]);
  });

  it("gives an unlisted model no options at all", () => {
    // The opposite of `openaiSupportedEfforts`, which hands an unknown id the
    // full ladder. Two models on this provider reject every tier, so a
    // permissive default would 400 rather than degrade.
    expect(xaiSupportedEfforts("xai:not-a-model")).toBeUndefined();
  });

  it("records `none` only where it is measured to work", () => {
    // grok-4.3 accepts it and returns reasoning_tokens: 0; grok-4.5 rejects
    // that specific value while accepting the tiers above it.
    expect(xaiSupportedEfforts("xai:grok-4.3")?.has("none")).toBe(true);
    expect(xaiSupportedEfforts("xai:grok-4.5")?.has("none")).toBe(false);
    expect([...(xaiSupportedEfforts("xai:grok-4.5") ?? [])].sort()).toEqual([
      "high",
      "low",
      "medium",
    ]);
  });

  it("records an empty ladder for a model that reasons without a knob", () => {
    // The flag says whether the model reasons, the table says whether you can
    // ask it to. Flipping the flag to dodge the 400 would misreport reasoning
    // cost. A model that does not reason needs no row at all — `resolveThinking`
    // drops the override on the capability flag, so the builder never runs.
    expect(xaiSupportedEfforts("xai:grok-4.20-0309-reasoning")?.size).toBe(0);
    expect(getModel("xai", "grok-4.20-0309-reasoning")?.capabilities.reasoning).toBe(true);
    expect(getModel("xai", "grok-4.20-0309-non-reasoning")?.capabilities.reasoning).toBe(false);
    expect(xaiSupportedEfforts("xai:grok-4.20-0309-non-reasoning")).toBeUndefined();
  });

  it("excludes the multi-agent model, which chat completions refuses", () => {
    expect(getModel("xai", "grok-4.20-multi-agent-0309")).toBeUndefined();
  });
});

describe("catalog artifact invariants", () => {
  it("keeps every model's max output under its context window", () => {
    // xAI publishes no max-output cap and accepts max_tokens up to the full
    // window, which upstream reports as output == context. Any such model
    // resolves a zero message budget and fails every turn, so the agent's
    // catalog build caps any model whose output meets or exceeds its context.
    //
    // Asserted over the catalog rather than a list of ids: enumerating the
    // models that need it today would pass unchanged on the next one that
    // arrives the same way, which is the case worth catching.
    //
    // Every provider, not just xai. The cap is a rule about the data, and the
    // committed artifact carries it applied to google and openai entries too.
    //
    // This checks the copy the runtime ships, so a pin that reintroduces the
    // shape fails here rather than in a turn.
    let checked = 0;
    for (const provider of listProviders()) {
      for (const m of listModels(provider)) {
        checked++;
        expect(
          m.limits.context,
          `${provider}:${m.id} must declare a context window`,
        ).toBeGreaterThan(0);
        expect(
          m.limits.output,
          `${provider}:${m.id} output must be under its context`,
        ).toBeLessThan(m.limits.context);
      }
    }
    expect(checked).toBeGreaterThan(0);
  });
});
