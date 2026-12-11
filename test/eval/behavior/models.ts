/**
 * The models the behavior suite runs, the key each one needs, and the run's
 * settings read from the environment.
 *
 *   EVAL_MODELS   comma-separated ids from {@link MODELS} (default: all)
 *   EVAL_REPS     trials per task, model and tool path (default 2)
 *   EVAL_MAX_USD  spend cap for the whole run, at catalog prices (default 6)
 *
 * A model whose key is absent is skipped with a note, never failed.
 */

import type { ProvidersConfig } from "../../../src/model/registry.ts";

export type ProviderId = "anthropic" | "openai" | "google" | "nebius";

export interface EvalModel {
  /** Short id used in `EVAL_MODELS`, bars and the report. */
  id: string;
  /** The `provider:model` string the runtime resolves. */
  model: string;
  provider: ProviderId;
  /** The environment variable that holds the provider's key. */
  keyEnv: string;
}

export const MODELS: readonly EvalModel[] = [
  {
    id: "sonnet",
    model: "anthropic:claude-sonnet-5-5",
    provider: "anthropic",
    keyEnv: "ANTHROPIC_API_KEY",
  },
  {
    id: "haiku",
    model: "anthropic:claude-haiku-5-5",
    provider: "anthropic",
    keyEnv: "ANTHROPIC_API_KEY",
  },
  { id: "gpt", model: "openai:gpt-6.1-sol", provider: "openai", keyEnv: "OPENAI_API_KEY" },
  { id: "oss", model: "nebius:openai/gpt-oss-120b", provider: "nebius", keyEnv: "NEBIUS_API_KEY" },
  {
    id: "gemini",
    model: "google:gemini-3.8-flash",
    provider: "google",
    keyEnv: "GEMINI_API_KEY",
  },
  { id: "glm", model: "nebius:zai-org/GLM-5.3", provider: "nebius", keyEnv: "NEBIUS_API_KEY" },
];

export interface RunSettings {
  models: EvalModel[];
  /** Models asked for (or all) that cannot run, with why. */
  skipped: Array<{ id: string; reason: string }>;
  reps: number;
  maxUsd: number;
}

function hasKey(m: EvalModel): boolean {
  return (process.env[m.keyEnv] ?? "").trim() !== "";
}

function positiveNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number`);
  return n;
}

export function readSettings(): RunSettings {
  const asked = (process.env.EVAL_MODELS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const unknown = asked.filter((id) => !MODELS.some((m) => m.id === id));
  if (unknown.length > 0) {
    throw new Error(
      `EVAL_MODELS names unknown models: ${unknown.join(", ")}. Known: ${MODELS.map((m) => m.id).join(", ")}`,
    );
  }
  const wanted = asked.length > 0 ? MODELS.filter((m) => asked.includes(m.id)) : [...MODELS];
  return {
    models: wanted.filter(hasKey),
    skipped: wanted
      .filter((m) => !hasKey(m))
      .map((m) => ({ id: m.id, reason: `${m.keyEnv} is not set` })),
    reps: Math.round(positiveNumber("EVAL_REPS", 2)),
    maxUsd: positiveNumber("EVAL_MAX_USD", 6),
  };
}

/** Every provider whose key is set, for the runtime's model resolver. */
export function providersConfig(): ProvidersConfig {
  const key = (env: string) => process.env[env]?.trim() || undefined;
  const providers: NonNullable<ProvidersConfig["providers"]> = {};
  const anthropic = key("ANTHROPIC_API_KEY");
  const openai = key("OPENAI_API_KEY");
  const google = key("GEMINI_API_KEY");
  const nebius = key("NEBIUS_API_KEY");
  if (anthropic) providers.anthropic = { apiKey: anthropic };
  if (openai) providers.openai = { apiKey: openai };
  if (google) providers.google = { apiKey: google };
  if (nebius) providers.nebius = { apiKey: nebius };
  return { providers };
}

/** Whether a model's key is set, so a task may use it as a second model. */
export function available(m: EvalModel): boolean {
  return hasKey(m);
}
