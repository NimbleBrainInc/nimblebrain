import { readFileSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { artifactResolutionsTotal } from "../api/metrics.ts";
import { OVERRIDE_WRITABLE_KEYS } from "../config/overrides.ts";
import { structuredContent, textContent } from "../engine/content-helpers.ts";
import type { ThinkingEffort, ToolResult } from "../engine/types.ts";
import {
  type ArtifactListItem,
  type ArtifactListOptions,
  ArtifactNotFoundError,
  ArtifactTooLargeError,
  getArtifactResolver,
  InvalidArtifactUriError,
} from "../host-resources/artifacts/index.ts";
import { updateUserRecord } from "../identity/provider.ts";
import { ORG_ADMIN_ROLES } from "../identity/types.ts";
import type { UserPreferences } from "../identity/user.ts";
import { getAvailableModels, isModelAllowed, isModelInPolicy } from "../model/catalog.ts";
import { unqualifiedModelIdError } from "../model/model-id.ts";
import { isModelSlot, MODEL_SLOTS } from "../model/slots.ts";
import { RunInProgressError } from "../runtime/errors.ts";
import { getRequestContext } from "../runtime/request-context.ts";
import type { Runtime } from "../runtime/runtime.ts";
import { TelemetryLockedError } from "../telemetry/manager.ts";
import { type InProcessTool, READ_ONLY, typedTool } from "./in-process-app.ts";
import { McpSource } from "./mcp-source.ts";
import { createOpenAppTool } from "./open-app.ts";
import { SharedSourceRef } from "./registry.ts";

const pkgPath = resolve(import.meta.dirname ?? __dirname, "../../package.json");
const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as { version: string };
// Prefer the build-time-injected git tag; fall back to package.json for local dev.
const VERSION = process.env.NB_VERSION || pkg.version;

import type {
  BriefingItem,
  BriefingOutput,
  ConversationStartersOutput,
} from "../platform/schemas/home.ts";
import { SetPreferencesInput, SetPreferencesOutput } from "../platform/schemas/preferences.ts";
import { createBriefingCollector } from "../services/briefing-collector.ts";
import { workspaceConversationStarters } from "../services/workspace-conversation-starters.ts";
import {
  applyPreferencesPatch,
  effectivePreferences,
  hasPreferenceFields,
  ownPreferences,
  preferenceDefaults,
  preferencesInputError,
} from "./preferences.ts";
import { WORKSPACE_OPTIONAL_META } from "./workspace-optional.ts";

// --- set_model_config helpers -------------------------------------------------
// The handler is a linear validate → normalize → merge → write pipeline; each
// stage is factored out so no single function carries the whole decision tree.
// Validators return an error message (surfaced as an `isError` tool result) or
// null when the field is absent or valid.

/** Valid `thinkingEffort` values, in ascending depth. Mirrors `ThinkingEffort`. */
const THINKING_EFFORTS = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly ThinkingEffort[];

/**
 * Every scalar field an operator can set, with its on-disk coercion.
 *
 * Driven from a table because they all move together through three stages —
 * validate, persist, patch the live runtime. Written out longhand, a new field
 * has to be remembered in each, and a clear that lands on some stages but not
 * others leaves disk and process disagreeing.
 *
 * Each field takes the patch convention (`src/platform/AGENTS.md` §1.3):
 * omitted leaves it alone, a value sets it, `null` clears it. Every settable
 * field needs that clear, or "unset" becomes a state the operator can leave but
 * never return to: the first save pins a value permanently and the deployment
 * stops tracking the platform default. Model slots are absent from this table
 * because they are nested under `models`; see `mergeModelSlots`.
 */
const CLEARABLE_FIELDS = [
  { key: "thinking", coerce: String },
  { key: "thinkingEffort", coerce: String },
  { key: "thinkingBudgetTokens", coerce: Number },
  { key: "maxIterations", coerce: Number },
  { key: "maxInputTokens", coerce: Number },
  { key: "maxOutputTokens", coerce: Number },
] as const;

/**
 * A nullable tool-input property: `null` is the patch convention's clear
 * (`src/platform/AGENTS.md` §1.3). Written as `anyOf` with a `null` branch
 * rather than a `type` array so constraints such as `enum` stay on the typed
 * branch, the form every provider's tool schema accepts.
 */
function nullable(schema: Record<string, unknown>): { anyOf: Record<string, unknown>[] } {
  return { anyOf: [schema, { type: "null" }] };
}

/** Org-admin gate. */
function checkModelConfigAccess(runtime: Runtime): string | null {
  const identity = runtime.getCurrentIdentity();
  if (!identity) {
    return (
      "set_model_config requires an authenticated identity. " +
      "Calls without a request context (e.g. background jobs) cannot configure platform-wide model settings."
    );
  }
  if (!ORG_ADMIN_ROLES.has(identity.orgRole)) {
    return "Only org admins can change model configuration. The model config affects every workspace.";
  }
  return null;
}

/** Validate a positive-integer field. `max` omitted ⇒ "positive integer" wording. */
function positiveIntFieldError(
  value: unknown,
  label: string,
  min: number,
  max?: number,
): string | null {
  // `null` is the clear, not a value to range-check.
  // `Number(null)` is 0, which would fail every one of these floors.
  if (value == null) return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || (max !== undefined && n > max)) {
    return max !== undefined
      ? `${label} must be an integer between ${min} and ${max}.`
      : `${label} must be a positive integer.`;
  }
  return null;
}

function unreachableModelError(model: string, runtime: Runtime, slot?: string): string | null {
  const subject = slot ? `Invalid model "${model}" for slot "${slot}"` : `Invalid model "${model}"`;
  const unqualified = unqualifiedModelIdError(model, slot ? `models.${slot}` : "Model");
  if (unqualified) return unqualified;
  if (!isModelInPolicy(model, runtime.getModelPolicy())) {
    return `${subject}. It is not in this organization's allowed models.`;
  }
  if (isModelAllowed(model, runtime.getProviderConfigs())) return null;
  return `${subject}. Either the provider is not configured or the model is not in the allowlist. Configured providers: ${runtime.getConfiguredProviders().join(", ")}`;
}

function validateModelSlots(input: Record<string, unknown>, runtime: Runtime): string | null {
  if (input.models === undefined || typeof input.models !== "object") return null;
  for (const [slot, value] of Object.entries(input.models as Record<string, unknown>)) {
    if (!isModelSlot(slot)) {
      return `Unknown model slot "${slot}". Valid slots: ${MODEL_SLOTS.join(", ")}.`;
    }
    // `null` clears the slot; there is no model to check the allowlist against.
    if (value === null) continue;
    const model = String(value);
    if (model === "") return `Model slot "${slot}" cannot be empty. Pass null to clear it.`;
    const error = unreachableModelError(model, runtime, slot);
    if (error) return error;
  }
  return null;
}

/**
 * After this write, does every slot still point inside the policy in force?
 *
 * Narrower than it looks: a slot pointed *at* a forbidden model is already
 * refused upstream by `validateModelSlots`, which checks each named value. What
 * reaches here is the case no named value covers — a slot **cleared** with
 * `null`, which falls back to a default the list may not contain.
 */
function policyStrandingError(input: Record<string, unknown>, runtime: Runtime): string | null {
  const effective = runtime.getModelPolicy();
  if (!effective || effective.length === 0) return null;
  return strandedSlotError(input, runtime, effective);
}

/**
 * Would this allowed-list leave a slot pointing outside it once the call lands?
 *
 * Judged on the **post-write** slots, which the runtime computes, so a slot
 * clear is read as a fallback to the default model rather than as a model name.
 *
 * Read from `configuredModelSlots`, not `getDefaultModel`: the latter is tinted
 * by the calling admin's own preference, so an admin whose personal model
 * happens to be in the list would pass a guard every other member fails.
 *
 * Every slot, because a configured slot is never re-tested at read time — this
 * write is the only thing standing between a policy and a turn that resolves to
 * a model the org forbids.
 */
function strandedSlotError(
  input: Record<string, unknown>,
  runtime: Runtime,
  allowed: string[],
): string | null {
  const slots = runtime.configuredModelSlots({
    models: (input.models ?? {}) as Partial<Record<string, string | null>>,
  });

  for (const slot of MODEL_SLOTS) {
    if (!allowed.includes(slots[slot])) {
      return `Cannot exclude "${slots[slot]}", which the ${slot} slot uses. Point that slot at an allowed model first, in this call or before it.`;
    }
  }

  return null;
}

/**
 * A field this tool does not write.
 *
 * The success line is built from the caller's own keys, so an unwritten field
 * was reported as applied — an admin narrowing the allowlist was told it
 * worked while nothing changed. Rejecting is better than filtering the
 * summary: the caller asked for something, and silence about it is the same
 * lie one layer quieter.
 */
function unwritableFieldError(input: Record<string, unknown>): string | null {
  const writable = new Set<string>(OVERRIDE_WRITABLE_KEYS);
  for (const key of Object.keys(input)) {
    if (input[key] === undefined || writable.has(key)) continue;
    if (key === "modelPolicy") {
      return "`modelPolicy` is not set here. It is deployment configuration — set `modelPolicy.allowed` in nimblebrain.json.";
    }
    return `\`${key}\` is not a field this tool writes.`;
  }
  return null;
}

function validateModelConfigLimits(input: Record<string, unknown>): string | null {
  return (
    positiveIntFieldError(input.maxIterations, "maxIterations", 1, 50) ??
    positiveIntFieldError(input.maxInputTokens, "maxInputTokens", 1) ??
    positiveIntFieldError(input.maxOutputTokens, "maxOutputTokens", 1)
  );
}

function validateModelConfigThinking(input: Record<string, unknown>): string | null {
  if (input.thinking !== undefined && input.thinking !== null) {
    const v = String(input.thinking);
    if (v !== "off" && v !== "adaptive" && v !== "enabled") {
      return 'thinking must be "off", "adaptive", "enabled", or null (clear override).';
    }
  }
  if (input.thinkingEffort !== undefined && input.thinkingEffort !== null) {
    if (!(THINKING_EFFORTS as readonly string[]).includes(String(input.thinkingEffort))) {
      return `thinkingEffort must be one of ${THINKING_EFFORTS.join(", ")}, or null (clear override).`;
    }
  }
  if (input.thinkingBudgetTokens !== undefined && input.thinkingBudgetTokens !== null) {
    const n = Number(input.thinkingBudgetTokens);
    if (!Number.isInteger(n) || n < 1024) {
      return "thinkingBudgetTokens must be a positive integer ≥ 1024 (Anthropic minimum).";
    }
  }
  return null;
}

/** All of set_model_config's input validation, in order. */
function validateModelConfigPatch(input: Record<string, unknown>, runtime: Runtime): string | null {
  return (
    unwritableFieldError(input) ??
    validateModelSlots(input, runtime) ??
    policyStrandingError(input, runtime) ??
    validateModelConfigLimits(input) ??
    validateModelConfigThinking(input)
  );
}

/** Merge only the model slots, key-by-key so an override of one slot leaves the others. */
function mergeModelSlots(existing: Record<string, unknown>, input: Record<string, unknown>): void {
  if (input.models === undefined || typeof input.models !== "object") return;
  if (!existing.models || typeof existing.models !== "object") existing.models = {};
  const existingModels = existing.models as Record<string, unknown>;
  for (const [slot, value] of Object.entries(input.models as Record<string, unknown>)) {
    // `null` clears the slot, mirroring the live-config path in `updateConfig`.
    if (value === null) delete existingModels[slot];
    else existingModels[slot] = String(value);
  }
  // Leave no empty husk behind: `"models": {}` in the override file reads as a
  // section the operator configured.
  if (Object.keys(existingModels).length === 0) delete existing.models;
}

/** Merge the validated patch into the on-disk override object (mutates `existing`). */
function mergeModelConfigOverride(
  existing: Record<string, unknown>,
  input: Record<string, unknown>,
): void {
  mergeModelSlots(existing, input);
  // null = clear the operator override; undefined = leave alone. Fields are
  // independent: clearing the thinking mode does not clear the depth or budget.
  for (const { key, coerce } of CLEARABLE_FIELDS) {
    if (input[key] === null) delete existing[key];
    else if (input[key] !== undefined) existing[key] = coerce(input[key]);
  }
}

/** Build the live-runtime `updateConfig` patch from the validated input. */
function buildModelConfigRuntimePatch(input: Record<string, unknown>): Record<string, unknown> {
  const modelsPatch =
    input.models !== undefined && typeof input.models === "object"
      ? Object.fromEntries(
          Object.entries(input.models as Record<string, unknown>).map(([k, v]) => [
            k,
            v === null ? null : String(v),
          ]),
        )
      : undefined;
  // `null` reaches updateConfig verbatim: it gates on `!== undefined`, so a
  // clear expressed as `undefined` would write to disk and never reach the
  // live process.
  const scalarPatch: Record<string, unknown> = {};
  for (const { key, coerce } of CLEARABLE_FIELDS) {
    if (input[key] === null) scalarPatch[key] = null;
    else if (input[key] !== undefined) scalarPatch[key] = coerce(input[key]);
  }
  return {
    ...(modelsPatch ? { models: modelsPatch } : {}),
    ...scalarPatch,
  };
}

// --- set_preferences helpers --------------------------------------------------

/**
 * Save the display name and the preferences, and return what is now stored, or
 * null for a user with no profile. The name goes first: it is the write the
 * identity provider can refuse, and a refusal must leave the preferences as
 * they were. Takes input `preferencesInputError` has passed.
 */
async function savePreferences(
  runtime: Runtime,
  userId: string,
  input: SetPreferencesInput,
): Promise<{ displayName: string; preferences: UserPreferences } | null> {
  const userStore = runtime.getUserStore();
  const { displayName: name, ...preferencePatch } = input;
  const displayName = name?.trim();
  const user = displayName
    ? await updateUserRecord(runtime.getIdentityProvider(), userStore, userId, { displayName })
    : await userStore.get(userId);
  if (!user) return null;
  if (!hasPreferenceFields(preferencePatch)) {
    return { displayName: user.displayName, preferences: user.preferences };
  }

  const preferences = applyPreferencesPatch(user.preferences, preferencePatch);
  await userStore.update(userId, { preferences });
  // The cached identity carries the old preferences.
  runtime.invalidateUserCache(userId);
  return { displayName: user.displayName, preferences };
}

/**
 * Reject a model choice the deployment does not permit, so a person is told at
 * the point of choosing rather than finding their preference silently ignored
 * on the next turn. `getModelSlots` re-checks on read for the case this cannot
 * cover: an allowlist narrowed after the preference was saved.
 */
function preferredModelError(input: SetPreferencesInput, runtime: Runtime): string | null {
  if (typeof input.model !== "string") return null;
  const chosen = input.model.trim();
  const unqualified = unqualifiedModelIdError(chosen);
  if (unqualified) return unqualified;
  if (runtime.isModelPermitted(chosen)) return null;
  return `Model "${chosen}" is not permitted. Either its provider is not configured or it is not in the allowlist. Configured providers: ${runtime.getConfiguredProviders().join(", ") || "(none)"}`;
}

// --- list_artifacts / read_artifact helpers -----------------------------------

type ArtifactReadResult = Awaited<ReturnType<ReturnType<typeof getArtifactResolver>["read"]>>;

/** Pull the validated list filters (type/cursor/limit) from raw tool input. */
function buildArtifactListOptions(input: Record<string, unknown>): ArtifactListOptions {
  const opts: ArtifactListOptions = {};
  if (typeof input.type === "string" && input.type.trim()) opts.type = input.type.trim();
  if (typeof input.cursor === "string" && input.cursor.trim()) opts.cursor = input.cursor.trim();
  if (typeof input.limit === "number" && Number.isFinite(input.limit)) opts.limit = input.limit;
  return opts;
}

/** Render the human-readable artifact list, with a pagination hint when more remain. */
function renderArtifactListText(items: ArtifactListItem[], nextCursor: string | undefined): string {
  const lines = items.map(
    (a) => `- ${a.title ?? a.artifactId} — ${a.type} (${a.createdAt}) → ${a.uri}`,
  );
  return items.length
    ? `${items.length} artifact(s):\n${lines.join("\n")}${
        nextCursor ? "\n\n(more available — pass cursor to continue)" : ""
      }`
    : "No artifacts found in this workspace.";
}

/** Coerce raw tool input into a canonical artifact:// URI, or null when absent. */
function normalizeArtifactUri(input: Record<string, unknown>): string | null {
  const raw = typeof input.uri === "string" ? input.uri.trim() : "";
  if (!raw) return null;
  return raw.startsWith("artifact://") ? raw : `artifact://${raw}`;
}

/** Flatten resolved artifact contents into text, tagging binary parts. */
function renderArtifactContentText(contents: ArtifactReadResult["contents"]): string {
  return contents
    .map((c) =>
      "text" in c && typeof c.text === "string"
        ? c.text
        : "blob" in c
          ? `[binary artifact, mimeType=${c.mimeType ?? "unknown"}]`
          : "",
    )
    .join("");
}

/**
 * Map a read failure to its metric label + tool error result. Same label
 * granularity as the UI read path (handlers.ts) so
 * `nb_artifact_resolutions_total{result}` means one thing across both resolution
 * sites: a malformed id (client/model input) and an over-cap body are not server
 * errors and must not inflate `error`.
 */
function artifactReadErrorResult(err: unknown, uri: string): ToolResult {
  if (err instanceof InvalidArtifactUriError) {
    artifactResolutionsTotal.inc({ result: "malformed" });
    return { content: textContent(`Malformed artifact URI "${uri}".`), isError: true };
  }
  if (err instanceof ArtifactNotFoundError) {
    artifactResolutionsTotal.inc({ result: "not_found" });
    return {
      content: textContent(
        `Artifact "${uri}" not found in this workspace (it may not exist, or belong to another workspace).`,
      ),
      isError: true,
    };
  }
  if (err instanceof ArtifactTooLargeError) {
    artifactResolutionsTotal.inc({ result: "too_large" });
    return { content: textContent(err.message), isError: true };
  }
  artifactResolutionsTotal.inc({ result: "error" });
  return {
    content: textContent(
      `Failed to read artifact: ${err instanceof Error ? err.message : String(err)}`,
    ),
    isError: true,
  };
}

// --- briefing helpers ---------------------------------------------------------

/** One line per item, for the tool result's `content`. */
function renderBriefingText(items: BriefingItem[]): string {
  if (items.length === 0) return "Nothing is waiting in this workspace's apps.";
  return items
    .map((item) =>
      item.state === "ok"
        ? `${item.count} ${item.label} (${item.app})`
        : `${item.label} (${item.app}): unavailable`,
    )
    .join("\n");
}

/**
 * The workspace's MCP source for a connector, unwrapped from a shared ref, or
 * null when the workspace has none by that name.
 */
function workspaceMcpSource(runtime: Runtime, wsId: string, serverName: string): McpSource | null {
  const source = runtime
    .getRegistryForWorkspace(wsId)
    .getSources()
    .find((s) => s.name === serverName);
  const unwrapped = source instanceof SharedSourceRef ? source.unwrap() : source;
  return unwrapped instanceof McpSource ? unwrapped : null;
}

/**
 * Factory that creates core platform management tool definitions.
 * Each tool is a thin wrapper delegating to Runtime methods.
 * Returns raw InProcessTool[] — caller (the `nb` system source factory)
 * passes them to `defineInProcessApp` to build the in-process MCP server.
 */
export function createCoreToolDefs(runtime: Runtime): InProcessTool[] {
  // One collector per runtime: its listing and count caches are keyed by
  // workspace, server and facet, never by the member who asked.
  const briefingCollector = createBriefingCollector({
    resolveSource: (wsId, serverName) => workspaceMcpSource(runtime, wsId, serverName),
    connectorTitles: (wsId) => runtime.connectorTitles({ kind: "workspace", wsId }),
  });

  const toolDefs: InProcessTool[] = [
    {
      name: "get_config",
      description:
        "Get current runtime configuration: default model, configured providers, and limits.",
      meta: { ui: { visibility: ["app"] }, ...WORKSPACE_OPTIONAL_META },
      inputSchema: {
        type: "object",
        properties: {},
      },
      handler: async (): Promise<ToolResult> => {
        try {
          const identity = runtime.getCurrentIdentity();
          return {
            content: textContent("Current runtime configuration."),
            structuredContent: {
              // Two groups, and the split is the contract: everything at the
              // top level is what the operator actually set and is safe to
              // send back to `set_model_config`. Everything under `resolved`
              // is the effective value after defaults — display only. Writing
              // a resolved value back turns a default nobody chose into an
              // override that outlives every future change to it.
              ...runtime.getOperatorConfig(),
              // What THIS caller's next conversation will be created with —
              // their preference when they have a permitted one, the
              // configured default otherwise. Published because the precedence
              // is the runtime's to decide: a client deriving it from the two
              // fields below would be keeping a second copy of the rule.
              newConversationModel: runtime.getDefaultModel(),
              resolved: {
                // Untinted by the caller's own profile and workspace. This
                // feeds the settings tab, which posts back on Save, and it
                // labels what "use the default" means — publishing the
                // caller's own view would let an admin persist their personal
                // model as everyone's default.
                models: runtime.configuredModelSlots(),
                maxIterations: runtime.getMaxIterations(),
                maxInputTokens: runtime.getMaxInputTokens(),
                maxOutputTokens: runtime.getMaxOutputTokens(),
              },
              configuredProviders: runtime.getConfiguredProviders(),
              availableModels: getAvailableModels(
                runtime.getProviderConfigs(),
                runtime.getModelPolicy(),
              ),
              // What the person set, each field absent when unset, beside what
              // an unset one falls back to, so a client shows the person's own
              // value or the default and never mistakes one for the other.
              // Theme matters most: the shell applies any theme it is given.
              preferences: {
                displayName: identity?.displayName ?? "",
                ...ownPreferences(identity?.preferences),
              },
              preferenceDefaults: preferenceDefaults(runtime),
            },
            isError: false,
          };
        } catch (err) {
          return {
            content: textContent(
              `Failed to get config: ${err instanceof Error ? err.message : String(err)}`,
            ),
            isError: true,
          };
        }
      },
    },
    {
      // Atomic write (temp + rename) but NOT lock-protected against
      // concurrent calls: two parallel set_model_config invocations both
      // read the override file, both apply their patch to the read state,
      // both write — last writer wins, first writer's patch is silently
      // lost. Admin-only and rare in practice; documenting here so the
      // next caller doesn't assume it's safe to fire many in parallel.
      // If concurrency becomes a real concern, gate writes on a per-path
      // mutex via async-mutex or similar.
      name: "set_model_config",
      description:
        "Update model selection and runtime limits. A patch: omit a field to leave it unchanged, pass a value to set it, or pass null to clear the override and revert to the default. Writes atomically to nimblebrain.overrides.json (preserved across deploys). Does not allow changing API keys or secrets.",
      meta: { ui: { visibility: ["app"] }, ...WORKSPACE_OPTIONAL_META },
      inputSchema: {
        type: "object",
        properties: {
          models: {
            type: "object",
            description: "Role-based model slots. Each slot maps to a provider:model-id string.",
            properties: {
              default: {
                ...nullable({ type: "string" }),
                description:
                  "Primary model for chat, as provider:model-id (e.g. anthropic:claude-sonnet-5-5). null clears the slot.",
              },
              fast: {
                ...nullable({ type: "string" }),
                description:
                  "Cheap/fast model for auxiliary tasks, as provider:model-id. null clears the slot (falls back to the built-in default model).",
              },
            },
          },
          maxIterations: {
            ...nullable({ type: "number" }),
            description:
              "Max agentic iterations per request (1-25). null reverts to the platform default.",
          },
          maxInputTokens: {
            ...nullable({ type: "number" }),
            description:
              "Max input tokens per request (must be > 0). null reverts to the platform default.",
          },
          maxOutputTokens: {
            ...nullable({ type: "number" }),
            description:
              "Max output tokens per LLM call (must be > 0). null reverts to the model-derived default.",
          },
          thinking: {
            ...nullable({ type: "string", enum: ["off", "adaptive", "enabled"] }),
            description:
              "Extended-thinking mode for reasoning-capable models. " +
              "off: never reason. adaptive: model decides per call. " +
              "enabled: always reason, at thinkingEffort. " +
              "null reverts to the platform default.",
          },
          thinkingEffort: {
            ...nullable({ type: "string", enum: [...THINKING_EFFORTS] }),
            description:
              "How hard to think when reasoning is on. The portable control — every " +
              "reasoning-capable provider can express a depth. Applies to thinking=enabled " +
              "and to the platform default. null reverts to the default depth.",
          },
          thinkingBudgetTokens: {
            ...nullable({ type: "number" }),
            description:
              "Explicit token budget for thinking, for metering in tokens rather than " +
              "naming a depth. Only honored by providers that meter thinking in tokens " +
              "(Anthropic up to 4.6, Gemini 2.5); elsewhere thinkingEffort applies — " +
              "Gemini 3 takes a level, not a budget. " +
              "Counts toward maxOutputTokens. Anthropic requires a minimum of 1,024. " +
              "null clears the budget.",
          },
        },
      },
      handler: async (input): Promise<ToolResult> => {
        try {
          // Org-admin gate: `set_model_config` writes platform-wide config, so
          // the tool (not just the UI) is the security boundary — any caller
          // (agent, external MCP client) is role-checked here.
          const accessError = checkModelConfigAccess(runtime);
          if (accessError) return { content: textContent(accessError), isError: true };

          // Writes go to the override file, NOT the Helm-managed seed.
          // The init container overwrites the seed on every deploy, so any
          // value written here would last only until the next rollout. The
          // override file is a sibling on the PVC that the init container
          // leaves alone, so user changes survive deploys. The runtime
          // loader merges seed → override at startup; override values win.
          const configOverridePath = runtime.getConfigOverridePath();
          if (!configOverridePath) {
            return {
              content: textContent("No config override path available. Cannot persist changes."),
              isError: true,
            };
          }

          const validationError = validateModelConfigPatch(input, runtime);
          if (validationError) return { content: textContent(validationError), isError: true };

          // Read current override file (the one we'll patch and write back).
          // The seed file is read separately by the runtime loader; we only
          // touch overrides here.
          let existing: Record<string, unknown> = {};
          try {
            const raw = await readFile(configOverridePath, "utf-8");
            existing = JSON.parse(raw);
          } catch {
            // Override file doesn't exist yet (fresh deploy / first call) —
            // start with empty overrides.
          }

          mergeModelConfigOverride(existing, input);

          // Atomic write of the override file: write to temp file, then rename.
          const tmpPath = `${configOverridePath}.tmp.${Date.now()}`;
          await writeFile(tmpPath, `${JSON.stringify(existing, null, 2)}\n`, "utf-8");
          await rename(tmpPath, configOverridePath);

          // Apply the same patch to the live runtime config.
          runtime.updateConfig(buildModelConfigRuntimePatch(input));

          // Emit config.changed event
          const eventSink = runtime.getEventSink();
          eventSink.emit({
            type: "config.changed",
            data: {
              fields: Object.keys(input).filter((k) => input[k] !== undefined),
            },
          });

          const updatedFields = Object.keys(input).filter((k) => input[k] !== undefined);
          return {
            content: textContent(`Configuration updated: ${updatedFields.join(", ")}.`),
            structuredContent: { success: true, updated: existing },
            isError: false,
          };
        } catch (err) {
          return {
            content: textContent(
              `Failed to update config: ${err instanceof Error ? err.message : String(err)}`,
            ),
            isError: true,
          };
        }
      },
    },
    typedTool({
      name: "set_preferences",
      description:
        "Set user preferences: display name, timezone, locale, theme, or the model this user's new conversations run on. Use this when the user says their name, asks to change timezone/language/theme, or asks to use a particular model. A patch: omit a field to leave it, pass a value to set it, or pass null to clear it so the deployment's default applies again (when the user asks to go back to the default). The display name has no default, so null is refused for it. The result reports each preference in force and whether it is the user's own or the default.",
      meta: { ...WORKSPACE_OPTIONAL_META },
      inputSchema: SetPreferencesInput,
      outputSchema: SetPreferencesOutput,
      handler: async (input) => {
        try {
          const identity = runtime.getCurrentIdentity();
          if (!identity) {
            return { content: textContent("No authenticated user."), isError: true };
          }
          if (!hasPreferenceFields(input)) {
            return { content: textContent("No preference fields provided."), isError: true };
          }
          const inputError = preferencesInputError(input) ?? preferredModelError(input, runtime);
          if (inputError) return { content: textContent(inputError), isError: true };

          const saved = await savePreferences(runtime, identity.id, input);
          if (!saved) {
            return { content: textContent("User profile not found."), isError: true };
          }
          const { displayName, preferences } = saved;

          // Emit event so the web client can refresh
          runtime.getEventSink().emit({
            type: "config.changed",
            data: { fields: ["preferences"] },
          });

          const effective = effectivePreferences(preferences, preferenceDefaults(runtime), (m) =>
            runtime.isModelPermitted(m),
          );
          const changed = Object.keys(input).filter(
            (k) => input[k as keyof SetPreferencesInput] !== undefined,
          );
          const inForce = Object.entries(effective)
            .map(([k, e]) => `${k}: ${e.value}${e.source === "default" ? " (default)" : ""}`)
            .join("; ");
          return {
            content: textContent(`Preferences updated: ${changed.join(", ")}. Now ${inForce}.`),
            structuredContent: {
              success: true as const,
              displayName,
              preferences: ownPreferences(preferences),
              effective,
            },
            isError: false,
          };
        } catch (err) {
          return {
            content: textContent(
              `Failed to set preferences: ${err instanceof Error ? err.message : String(err)}`,
            ),
            isError: true,
          };
        }
      },
    }),
    {
      name: "workspace_info",
      description:
        "Get workspace metadata: platform version, telemetry status, and install ID. Used by the web client on startup.",
      meta: { ui: { visibility: ["app"] }, ...WORKSPACE_OPTIONAL_META },
      inputSchema: {
        type: "object",
        properties: {},
      },
      handler: async (): Promise<ToolResult> => {
        const tm = runtime.getTelemetryManager();
        return {
          content: textContent(
            `Workspace v${VERSION}, telemetry ${tm.isEnabled() ? "enabled" : "disabled"}.`,
          ),
          structuredContent: {
            version: VERSION,
            telemetryEnabled: tm.isEnabled(),
            installId: tm.getAnonymousId(),
            telemetry: tm.status(),
            // The web client names the signed-in person only when the
            // deployment identifies; the tenant is the group it joins.
            telemetryIdentify: tm.isEnabled() && tm.isIdentified(),
            ...(tm.getTenantId() ? { tenantId: tm.getTenantId() } : {}),
          },
          isError: false,
        };
      },
    },
    {
      name: "set_telemetry",
      description:
        "Record a person's answer to whether this install sends anonymous usage telemetry. Org admins only. Fails when the deployment's configuration decides it.",
      // The person answers; the model never decides this for them.
      meta: { ui: { visibility: ["app"] }, ...WORKSPACE_OPTIONAL_META },
      inputSchema: {
        type: "object",
        properties: {
          consent: { type: "string", enum: ["on", "off"] },
        },
        required: ["consent"],
        additionalProperties: false,
      },
      handler: async (input): Promise<ToolResult> => {
        const identity = runtime.getCurrentIdentity();
        if (!identity || !ORG_ADMIN_ROLES.has(identity.orgRole)) {
          return {
            content: textContent(
              "Only an org admin can decide whether this install sends telemetry.",
            ),
            isError: true,
          };
        }
        const consent = (input as { consent?: unknown }).consent;
        if (consent !== "on" && consent !== "off") {
          return { content: textContent('consent must be "on" or "off".'), isError: true };
        }
        try {
          const status = runtime.getTelemetryManager().setConsent(consent);
          return {
            content: textContent(`Telemetry is ${status.consent}.`),
            structuredContent: { telemetry: status },
            isError: false,
          };
        } catch (err) {
          if (err instanceof TelemetryLockedError) {
            return {
              content: textContent(err.message),
              structuredContent: { telemetry: runtime.getTelemetryManager().status() },
              isError: true,
            };
          }
          throw err;
        }
      },
    },
    {
      name: "list_artifacts",
      annotations: READ_ONLY,
      description:
        "List stored artifacts in this workspace (anything a capability has saved to the artifact store), newest first. Optionally filter by `type`. Returns each artifact's id, title, type, and created_at; read one's content with read_artifact. Workspace-scoped — only this workspace's artifacts are returned.",
      inputSchema: {
        type: "object",
        properties: {
          type: {
            type: "string",
            description: "Filter by artifact type (the producing capability's semantic type).",
          },
          cursor: {
            type: "string",
            description: "Pagination cursor from a prior call's next_cursor.",
          },
          limit: { type: "number", description: "Max rows to return (data-plane-capped)." },
        },
      },
      handler: async (input): Promise<ToolResult> => {
        try {
          const wsId = runtime.requireWorkspaceId();
          const { items, nextCursor } = await getArtifactResolver().list(
            wsId,
            buildArtifactListOptions(input),
          );
          return {
            content: textContent(renderArtifactListText(items, nextCursor)),
            structuredContent: { artifacts: items, ...(nextCursor ? { nextCursor } : {}) },
            isError: false,
          };
        } catch (err) {
          return {
            content: textContent(
              `Failed to list artifacts: ${err instanceof Error ? err.message : String(err)}`,
            ),
            isError: true,
          };
        }
      },
    },
    {
      name: "read_artifact",
      annotations: READ_ONLY,
      description:
        "Read a stored artifact's content by its `artifact://` URI (or bare id), scoped to this workspace. Use this to retrieve an artifact referenced in this or a past conversation (a tool result's resource link), or an id from list_artifacts. Returns the artifact text.",
      inputSchema: {
        type: "object",
        properties: {
          uri: {
            type: "string",
            description: "The artifact URI (artifact://art_...) or bare artifact id.",
          },
        },
        required: ["uri"],
      },
      handler: async (input): Promise<ToolResult> => {
        const uri = normalizeArtifactUri(input);
        if (!uri) {
          return { content: textContent("uri is required"), isError: true };
        }
        try {
          const wsId = runtime.requireWorkspaceId();
          const result = await getArtifactResolver().read(uri, wsId);
          const text = renderArtifactContentText(result.contents);
          artifactResolutionsTotal.inc({ result: "ok" });
          return { content: textContent(text || "[empty artifact]"), isError: false };
        } catch (err) {
          return artifactReadErrorResult(err, uri);
        }
      },
    },
    // --- Briefing tool: the workspace's open counts, read from its apps ---
    {
      name: "briefing",
      description:
        "List what is waiting in this workspace's apps: one item per facet an app's server reports through the ai.nimblebrain/facets extension, with its count and the app to open. The same for every member.",
      meta: { ui: { visibility: ["app"] } },
      inputSchema: {
        type: "object",
        properties: {
          force_refresh: {
            type: "boolean",
            description: "Re-read every facet instead of serving cached counts. Default: false.",
          },
        },
      },
      handler: async (input): Promise<ToolResult> => {
        try {
          const wsId = runtime.requireWorkspaceId();
          const items = await briefingCollector.collect(
            wsId,
            runtime.getConnectorInstancesForWorkspace(wsId),
            { force: input.force_refresh === true },
          );
          const output: BriefingOutput = { items, generated_at: new Date().toISOString() };
          return {
            content: textContent(renderBriefingText(items)),
            structuredContent: structuredContent(output),
            isError: false,
          };
        } catch (err) {
          return {
            content: textContent(
              `Failed to collect the briefing: ${err instanceof Error ? err.message : String(err)}`,
            ),
            isError: true,
          };
        }
      },
    },
    // --- Conversation starters: what the workspace's plugins offer to try ---
    {
      name: "conversation_starters",
      description:
        "List conversation starters for this workspace: a few for each installed plugin, as its install recorded them, each a short title and the text to send. The same for every member. Empty when no installed plugin has any.",
      meta: { ui: { visibility: ["app"] } },
      annotations: READ_ONLY,
      inputSchema: { type: "object", properties: {} },
      handler: async (): Promise<ToolResult> => {
        const wsId = runtime.requireWorkspaceId();
        const conversationStarters = await workspaceConversationStarters(wsId, {
          connectors: async (id) => (await runtime.getWorkspaceStore().get(id))?.connectors ?? [],
          records: (id) => runtime.getPluginRecords().list({ kind: "workspace", wsId: id }),
        });
        const output: ConversationStartersOutput = { conversationStarters };
        return {
          content: textContent(
            conversationStarters.length === 0
              ? "No conversation starters for this workspace's plugins."
              : conversationStarters.map((s) => `${s.title} (${s.plugin})`).join("\n"),
          ),
          structuredContent: structuredContent(output),
          isError: false,
        };
      },
    },
    // --- Tool approval (ADR-0079): a person's decision on a held call ---
    {
      name: "decide_tool_call",
      description:
        "Approve or decline a tool call that waits for your approval in one of your conversations. An approval sends the call once; the answer says what it came to.",
      meta: { ui: { visibility: ["app"] } },
      inputSchema: {
        type: "object",
        properties: {
          conversation_id: { type: "string", description: "The conversation the call waits in." },
          request_id: { type: "string", description: "The held call's request id." },
          decision: { type: "string", enum: ["approve", "decline"] },
        },
        required: ["conversation_id", "request_id", "decision"],
        additionalProperties: false,
      },
      handler: (input) => decideToolCallTool(runtime, input),
    },
    createOpenAppTool(runtime),
  ];

  return toolDefs;
}

/**
 * Decide a held call in one of the caller's own conversations. Only the shell
 * decides: a view reaches only its own server, and an agent cannot call an
 * app-only tool, so a decision is always a person's.
 */
async function decideToolCallTool(
  runtime: Runtime,
  input: Record<string, unknown>,
): Promise<ToolResult> {
  const ctx = getRequestContext();
  const identity = ctx?.identity;
  if (!identity || ctx?.shellCall !== true) {
    return { content: textContent("Only you can decide this, from the chat."), isError: true };
  }
  const decision = input.decision;
  if (decision !== "approve" && decision !== "decline") {
    return { content: textContent('decision must be "approve" or "decline".'), isError: true };
  }
  const scope = { workspaceId: runtime.requireWorkspaceId(), ownerId: identity.id };
  try {
    const decided = await runtime.decideToolApproval(scope, identity, {
      conversationId: String(input.conversation_id),
      requestId: String(input.request_id),
      decision,
    });
    const state = decided.outcome === "sent" ? decided.result.state : undefined;
    return {
      content: textContent(state ? `${decided.outcome}: ${state}` : decided.outcome),
      structuredContent: { outcome: decided.outcome, ...(state ? { state } : {}) },
      isError: false,
    };
  } catch (err) {
    if (err instanceof RunInProgressError) {
      return {
        content: textContent(
          "A reply is still being written in this chat. Try again when it ends.",
        ),
        structuredContent: { error: "run_in_progress" },
        isError: true,
      };
    }
    throw err;
  }
}
