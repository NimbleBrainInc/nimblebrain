import { renderBrandName } from "../brand/index.ts";
import type { SkillCatalogEntry } from "../skills/catalog.ts";
import type { LoadedBy } from "../skills/select.ts";
import { approxTokens } from "../skills/tokens.ts";
import type { Skill } from "../skills/types.ts";
import { sanitizeLineField, wrapContained } from "./containment.ts";

const SEPARATOR = "\n\n---\n\n";

/**
 * A single section of the composed system prompt, captured with provenance.
 *
 * The traced compose pipeline (`composeSystemPromptTraced`) emits one
 * `TracedLayer` per section that ends up in the prompt, in the order they
 * appear. Joining `layers.map(l => l.text)` with `SEPARATOR` reconstructs
 * the same string `composeSystemPrompt` returns — the trace is non-lossy.
 *
 * `subItems` is populated for sections that aggregate multiple operator-
 * authored entries (apps, layer3 skills). It lets debug tools render per-
 * item attribution and detect content drift on a per-skill basis without
 * re-parsing the section text; an app entry, and a skill entry rebuilt from a
 * recorded `skills.loaded` event, also carry the connector the `connector`
 * filter matches on.
 */
export interface TracedLayer {
  kind: TracedLayerKind;
  /**
   * Volatility tier. `volatile` layers (task identity, current date,
   * app/focused-app state, matched skill) vary per run or per turn and are
   * evicted from the cached system prefix onto the latest user message;
   * `stable` layers form the cached system prefix. See `composeSystemSegments`.
   */
  segment: "stable" | "volatile";
  /**
   * Stable identifier. Filesystem path for file-backed layers; `nb:<slug>`
   * for runtime-derived layers.
   */
  id: string;
  /** Human-readable origin (display string for the debug tool's row UI). */
  source: string;
  /** The text contribution this layer makes to the composed prompt. */
  text: string;
  /** Approximate tokens for `text`. */
  tokens: number;
  /**
   * Connector attribution of a whole section (the focused-app section). Used
   * by the compose-effective-context tool's `connector` filter.
   */
  connector?: string;
  /**
   * Per-entry breakdown for sections that aggregate multiple operator-
   * authored items. Empty / absent for atomic sections.
   */
  subItems?: TracedSubItem[];
}

export type TracedLayerKind =
  | "default_identity"
  | "task_identity"
  | "core_skill"
  | "user_context_skill"
  | "user_prefs"
  | "current_date"
  | "runtime_context_note"
  | "workspace_context"
  | "layer3_skills"
  | "skill_catalog"
  | "tool_access"
  | "apps"
  | "app_state"
  | "suggested_tools"
  | "focused_app"
  | "matched_skill";

export interface TracedSubItem {
  /** Item kind — finer-grained than the parent layer's kind. */
  kind: "app" | "layer3_skill";
  /** Stable identifier — filesystem path for skills; connector name for apps. */
  id: string;
  /** Human-readable display. */
  source: string;
  /** Connector attribution when known. Drives the `connector` filter. */
  connector?: string;
  /** Free-form metadata appropriate to the kind (skill scope, app UI descriptor, etc.). */
  metadata?: Record<string, unknown>;
}

export interface ComposedPrompt {
  text: string;
  layers: TracedLayer[];
  totalTokens: number;
}

/**
 * Volatility-tiered system composition.
 *
 * `stableSystem` is the cacheable system prefix (identity, scoped skills,
 * apps); it does not depend on the invocation mode, so a task run and a chat in
 * the same workspace with the same inputs share it byte for byte. `volatileHead`
 * is the per-run or per-turn content (task identity, current date,
 * app/focused-app state, matched skill) wrapped in a single `<runtime-context>`
 * block — the runtime prepends it to the latest user message so it does not
 * rewrite the cached system prefix. `volatileHead` is "" when there is no
 * volatile content.
 *
 * `layers` and `totalTokens` mirror `ComposedPrompt` (the full set, both tiers).
 */
export interface ComposedSegments {
  stableSystem: string;
  volatileHead: string;
  layers: TracedLayer[];
  totalTokens: number;
}

/**
 * Layer kinds that vary per turn or per run — evicted from the cached system
 * block. `task_identity` is per-run framing: classed stable, it would make every
 * task's prefix differ from the chat prefix the same workspace already cached.
 */
const VOLATILE_KINDS: ReadonlySet<TracedLayerKind> = new Set([
  "task_identity",
  "current_date",
  "app_state",
  "focused_app",
  "suggested_tools",
  "matched_skill",
]);

/** Skills with priority ≤ this threshold are core context (identity layer). */
export const CORE_PRIORITY_THRESHOLD = 10;

const DEFAULT_IDENTITY_TEMPLATE = `You are a helpful assistant powered by {{brand.name}}.

You have access to tools provided via the API. When a user asks you to do something, use your tools to accomplish it. Do not guess or make up answers when you have tools that can find the real answer. If you're unsure, try using a tool first.

Be concise and direct. Lead with actions, not explanations.

IMPORTANT: Only use tools that are provided to you via the tools parameter. Never fabricate tool calls as XML, JSON, or any other text format.`;

/**
 * The fallback identity when no core-context skill produced content. Rendered
 * with the same `{{brand.name}}` substitution as the vendored `soul.md`, so the
 * two cannot disagree about whose assistant this is.
 */
export function defaultIdentity(): string {
  return renderBrandName(DEFAULT_IDENTITY_TEMPLATE);
}

/**
 * Identity framing for task-mode invocations (e.g. scheduled tasks,
 * eval runs, future webhook-triggered jobs). Composed when the mode is
 * `task`, as the first block of the volatile `<runtime-context>` head that
 * rides the run's user message. The runtime owns this contract; connectors
 * cannot spoof it by wrapping the user message.
 *
 * The contract: artifact production, no follow-up questions, factual
 * gap-handling, markdown by default.
 */
export const TASK_IDENTITY = `You are running as an automated task. The user is not present at this time, so there is nobody available to answer questions or confirm choices — decide and proceed using the tools and context available.

Produce a finished, self-contained deliverable as your final response. Format as markdown unless the task description specifies otherwise. Do not greet, acknowledge ("Sure, let me…"), or close with follow-up questions ("Want me to dig deeper?"). If required data is missing or unavailable, state the gap factually within the deliverable and continue with what you can produce — do not stop and ask.

You still have full access to tools and can call them as many times as the task needs. The deliverable is your final assistant message, not an intermediate one.`;

/** Invocation mode. `chat` is the conversational surface; `task` is the
 *  unattended artifact-production surface (tasks, evals, etc.). */
export type ComposeMode = "chat" | "task";

/** Lightweight app descriptor for system prompt injection. */
export interface PromptAppInfo {
  name: string;
  description?: string;
  /**
   * Optional per-connector guidance from the MCP server's `initialize.instructions`
   * field. The apps section shows only its leading sentences; the whole text
   * reaches the model once per conversation, the first time it uses one of the
   * app's tools ({@link appInstructionsBody}).
   */
  instructions?: string;
  /**
   * URI shapes of the records this connector serves (its
   * `resources/templates/list`, already filtered and bounded by
   * `readableRecordTemplates`). Delivered with the instructions, inside
   * `<app-resource-templates>`, so the model knows `nb__read_resource` reads them.
   */
  resourceTemplates?: Array<{ uriTemplate: string; name: string }>;
  ui: { name: string } | null;
}

/**
 * A skill composed into the Layer 3 section: one an unattended run declared
 * (`TaskRequest.skills`), cached with the system prompt.
 *
 * The compose layer renders the body inside a `<layer3-skill>` containment
 * tag with a provenance heading naming the source path so a debug reader
 * can attribute each block to its origin. Empty `body` skips the entry
 * (no marker tag emitted).
 */
export interface Layer3SkillEntry {
  name: string;
  body: string;
  /** Storage tier (`org` / `workspace` / `user`), `provided`, or `connector` for a curated overlay. */
  scope: string;
  sourcePath?: string;
  /**
   * The loading mechanism, for the provenance annotation (display only).
   * `declared` is a skill the run's task named.
   */
  loadedBy: LoadedBy | "declared";
  reason: string;
}

/** Descriptor for the app the user is currently viewing alongside the chat. */
export interface FocusedAppInfo {
  name: string;
  tools: Array<{ name: string; description: string }>;
  skillResource?: string;
  /** URI of a reference resource with detailed tool catalog / error recovery.
   *  When set, a hint is appended after the app guide telling the agent where to find it. */
  referenceResourceUri?: string;
  /** The app's guide is an always-on skill, so it is in the system prompt already. */
  guideInSystemPrompt?: true;
}

/**
 * The run reaches tools it was not sent through the call tool. Present, the
 * prompt says so wherever it speaks of calling one; absent, it speaks of
 * promoting them.
 */
export interface CallToolInfo {
  /** Tools this message makes likely, named at the end of the prompt. */
  suggested: string[];
}

/** Most suggested tools named in one prompt. */
const MAX_SUGGESTED_TOOLS = 40;

/** App state a live app view pushed via `ui/update-model-context` (the web bridge's `getAppState`). */
export interface AppStateInfo {
  state: Record<string, unknown>;
  summary?: string;
  updatedAt: string;
}

/** User preferences injected into the system prompt so the agent knows
 *  the user's identity without needing a tool call. */
export interface UserPrefs {
  displayName: string;
  timezone: string;
  locale: string;
}

/** Workspace context injected into the system prompt so the agent knows
 *  which workspace the conversation belongs to. */
export interface WorkspaceContext {
  id: string;
  name?: string;
}

/**
 * Compose the system prompt from context skills and an optional matched skill.
 *
 * Context skills are sorted by priority (caller's responsibility).
 * If no context skills are provided, `defaultIdentity()` is used as fallback.
 * The matched skill body is appended last.
 * If apps are provided and non-empty, an "## Installed Apps" section is injected.
 */
export function composeSystemPrompt(
  contextSkills: Skill[],
  matchedSkill?: Skill | null,
  apps?: PromptAppInfo[],
  focusedApp?: FocusedAppInfo,
  appState?: AppStateInfo,
  userPrefs?: UserPrefs,
  hasProxiedTools?: boolean,
  workspaceContext?: WorkspaceContext,
  layer3Skills?: Layer3SkillEntry[],
  mode?: ComposeMode,
  skillCatalog?: SkillCatalogEntry[],
  callTool?: CallToolInfo,
): string {
  return composeSystemPromptTraced(
    contextSkills,
    matchedSkill,
    apps,
    focusedApp,
    appState,
    userPrefs,
    hasProxiedTools,
    workspaceContext,
    layer3Skills,
    mode,
    skillCatalog,
    callTool,
  ).text;
}

/**
 * Traced variant of `composeSystemPrompt` — same composition logic,
 * returns a per-section breakdown alongside the joined text.
 *
 * Joining `layers.map(l => l.text)` with `SEPARATOR` reproduces the
 * string `composeSystemPrompt` returns. The trace is non-lossy by
 * construction: this function is the single source of truth for layer
 * order; the string variant is derived by joining `.text`.
 *
 * Used by the `compose_effective_context` debug tool. No additional
 * filesystem access vs. the string variant — works over the same
 * already-resolved inputs the runtime gathers for `runtime.chat()`.
 */
export function composeSystemPromptTraced(
  contextSkills: Skill[],
  matchedSkill?: Skill | null,
  apps?: PromptAppInfo[],
  focusedApp?: FocusedAppInfo,
  appState?: AppStateInfo,
  userPrefs?: UserPrefs,
  hasProxiedTools?: boolean,
  workspaceContext?: WorkspaceContext,
  layer3Skills?: Layer3SkillEntry[],
  mode: ComposeMode = "chat",
  skillCatalog?: SkillCatalogEntry[],
  callTool?: CallToolInfo,
): ComposedPrompt {
  const layers: PendingLayer[] = [];

  // Layer 0a (task mode, volatile) then Layer 0 (core identity, stable). The
  // default-identity fallback depends on the core skills alone, never on the
  // mode: the stable segment is the same for a task and a chat, and the default
  // identity is the vendored `soul.md` text that a task run carries beside
  // TASK_IDENTITY whenever core skills load.
  layers.push(...taskIdentityLayers(mode));
  const { core, user } = partitionContextSkills(contextSkills);
  const coreLayers = coreContextLayers(core, callTool !== undefined);
  layers.push(...(coreLayers.length > 0 ? coreLayers : [defaultIdentityLayer()]));

  // Layer 1: tenant-authored user context (priority > threshold).
  layers.push(...userContextLayers(user));

  // Layer 1.5a: stable user identity. Layer 1.5b: always-emitted volatile date.
  layers.push(...userIdentityLayers(userPrefs));
  layers.push(...currentDateLayers(userPrefs));
  layers.push(runtimeContextNoteLayer());

  // No participants section: a conversation has exactly one owner.

  // Layers 1.7 → 4, in prompt order: workspace context, Layer 3 skills,
  // installed apps, app state, focused app, matched skill.
  layers.push(...workspaceContextLayers(workspaceContext));
  layers.push(...layer3SkillsLayers(layer3Skills));
  layers.push(...skillCatalogLayers(skillCatalog));
  layers.push(...toolAccessLayers(callTool));
  layers.push(...appsLayers(apps, hasProxiedTools, callTool !== undefined));
  layers.push(...appStateLayers(appState));
  layers.push(...focusedAppLayers(focusedApp, callTool !== undefined));
  layers.push(...suggestedToolsLayers(callTool));
  layers.push(...matchedSkillLayers(matchedSkill, layer3Skills));

  // Stamp the volatility tier from the layer kind (single source of truth for
  // the stable/volatile classification — see `composeSystemSegments`).
  const tagged: TracedLayer[] = layers.map((l) => ({
    ...l,
    segment: VOLATILE_KINDS.has(l.kind) ? "volatile" : "stable",
  }));
  const text = tagged.map((l) => l.text).join(SEPARATOR);
  const totalTokens = tagged.reduce((sum, l) => sum + l.tokens, 0);
  return { text, layers: tagged, totalTokens };
}

/** A composed layer before its volatility `segment` is stamped in the final pass. */
type PendingLayer = Omit<TracedLayer, "segment">;

/**
 * Layer 0a (task mode only): the TASK_IDENTITY contract. Volatile, so it leads
 * the `<runtime-context>` head on the run's user message rather than the cached
 * system prefix; the prefix stays the one a chat in the same workspace writes.
 * The runtime owns this layer — connectors cannot remove or override it by
 * wrapping the user message. Workspace `soul.md` and similar core skills stay in
 * the system prompt; their domain identity composes with, not against, the task
 * contract.
 */
function taskIdentityLayers(mode: ComposeMode): PendingLayer[] {
  if (mode !== "task") return [];
  return [
    {
      kind: "task_identity",
      id: "nb:task-identity",
      source: "platform task-mode contract",
      text: TASK_IDENTITY,
      tokens: approxTokens(TASK_IDENTITY),
    },
  ];
}

/**
 * Split context skills into core (priority ≤ threshold, rendered RAW in Layer 0)
 * and user (priority > threshold, wrapped in `<context-skill>` containment).
 *
 * Third-party `connector`-scoped skills are ALWAYS placed in the `user` bucket
 * regardless of priority: they carry server-authored content, which must never
 * render as raw trusted identity in Layer 0 (that would be a prompt-injection
 * vector). This is the same install-time-not-per-prompt trust posture as the
 * other connector-authored containment tags (`<app-guide>`, `<app-state>`,
 * `<layer3-skill>`) — the defense is XML containment, so a server that declares
 * `loading-strategy: always` with a low priority still gets contained, not
 * promoted into the identity layer.
 *
 * The vendored core skills (soul, capabilities) are the exception. They carry
 * `provenance.origin: "vendored"`, stamped at load by `markVendored` on the
 * platform's own source-tree dirs — a signal a third party cannot forge
 * (`synthesizeConnectorSkill` builds connector manifests from scratch and never sets
 * provenance). `stampDerivedScope` also labels them `scope: "provided"` for the
 * mutation UI (they're immutable), but trust follows provenance, not that
 * mutability label: a vendored skill is first-party identity, so it renders raw
 * in Layer 0 like it's meant to, never inside `<context-skill>`.
 */
function partitionContextSkills(contextSkills: Skill[]): { core: Skill[]; user: Skill[] } {
  const core: Skill[] = [];
  const user: Skill[] = [];
  for (const ctx of contextSkills) {
    const isVendored = ctx.manifest.provenance?.origin === "vendored";
    const isConnectorAuthored = ctx.manifest.scope === "provided" && !isVendored;
    if (!isConnectorAuthored && ctx.manifest.priority <= CORE_PRIORITY_THRESHOLD) {
      core.push(ctx);
    } else {
      user.push(ctx);
    }
  }
  return { core, user };
}

/**
 * Layer 0: core context bodies (identity layer). One row per skill so a debug
 * reader can attribute identity content to the file it came from (soul.md,
 * capabilities.md, etc.).
 */
function coreContextLayers(coreContext: Skill[], callsUnlisted: boolean): PendingLayer[] {
  const layers: PendingLayer[] = [];
  for (const ctx of coreContext) {
    if (!ctx.body) continue;
    // `{{brand.name}}` and the `{{#tools.…}}` blocks are first-party templating:
    // only the platform's own vendored skills are rendered. A tenant's core skill
    // reaches the model exactly as its author wrote it.
    const text =
      ctx.manifest.provenance?.origin === "vendored"
        ? renderBrandName(renderToolBlocks(ctx.body, callsUnlisted ? "call" : "promote"))
        : ctx.body;
    layers.push({
      kind: "core_skill",
      id: ctx.sourcePath || `core:${ctx.manifest.name}`,
      source: ctx.sourcePath || `core skill "${ctx.manifest.name}"`,
      text,
      tokens: approxTokens(text),
    });
  }
  return layers;
}

const TOOL_BLOCK = /^\{\{#tools\.(promote|call)\}\}\n([\s\S]*?)^\{\{\/tools\}\}\n?/gm;

/**
 * Keep the `{{#tools.promote}}` or the `{{#tools.call}}` blocks of first-party
 * text, by how the run reaches a tool it was not sent, and drop the others. Each
 * tag is a line of its own.
 */
function renderToolBlocks(text: string, access: "promote" | "call"): string {
  return text.replace(TOOL_BLOCK, (_match, kind: string, body: string) =>
    kind === access ? body : "",
  );
}

/** Platform default identity — the fallback when no core-context skill produced content. */
function defaultIdentityLayer(): PendingLayer {
  const identity = defaultIdentity();
  return {
    kind: "default_identity",
    id: "nb:default-identity",
    source: "platform default (no core context skills loaded)",
    text: identity,
    tokens: approxTokens(identity),
  };
}

/**
 * Layer 1: user context bodies (priority > 10, loading-strategy: always). These
 * are tenant-authored — org/workspace/user "rules" from the settings UI — so each
 * body is wrapped in <context-skill> containment with its closing tag escaped, the
 * same prompt-injection discipline as <layer3-skill> and <app-*>. (Core identity
 * skills, priority ≤ threshold, are vendored and render raw in Layer 0.)
 */
function userContextLayers(userContext: Skill[]): PendingLayer[] {
  const layers: PendingLayer[] = [];
  for (const ctx of userContext) {
    if (!ctx.body) continue;
    const text = wrapContained("context-skill", ctx.body);
    layers.push({
      kind: "user_context_skill",
      id: ctx.sourcePath || `nb:user-context:${ctx.manifest.name}`,
      source: ctx.sourcePath || `user context skill "${ctx.manifest.name}"`,
      text,
      tokens: approxTokens(text),
    });
  }
  return layers;
}

/**
 * Layer 1.5a: user identity (name, timezone, locale) — STABLE, stays in the
 * cached system prefix. Empty when no identity fields are set (no empty `## User`
 * heading).
 */
function userIdentityLayers(userPrefs?: UserPrefs): PendingLayer[] {
  const identityText = formatUserIdentity(userPrefs);
  if (!identityText) return [];
  return [
    {
      kind: "user_prefs",
      id: "nb:user-prefs",
      source: "runtime — user identity",
      text: identityText,
      tokens: approxTokens(identityText),
    },
  ];
}

/**
 * Layer 1.5b: current date — VOLATILE (changes every turn). Its own layer so it
 * rides the latest user message instead of busting the 1h-cached system block.
 * Always emitted so the model knows "today".
 */
function currentDateLayers(userPrefs?: UserPrefs): PendingLayer[] {
  const dateText = formatCurrentDate(userPrefs);
  return [
    {
      kind: "current_date",
      id: "nb:current-date",
      source: "runtime — current date",
      text: dateText,
      tokens: approxTokens(dateText),
    },
  ];
}

/**
 * The model's guide to the `<runtime-context>` heads: STABLE, so it costs one
 * cached sentence. Each user message keeps the head it was sent with, so earlier
 * heads stay in history unchanged and this line says which one is current.
 */
export const RUNTIME_CONTEXT_NOTE =
  "A user message may open with a runtime-context block. Only the one on the latest message is current; earlier ones record past turns.";

function runtimeContextNoteLayer(): PendingLayer {
  return {
    kind: "runtime_context_note",
    id: "nb:runtime-context-note",
    source: "runtime — which runtime-context block is current",
    text: RUNTIME_CONTEXT_NOTE,
    tokens: approxTokens(RUNTIME_CONTEXT_NOTE),
  };
}

/**
 * Layer 1.7: workspace context. Either the focused workspace, or — at the
 * identity-level home (no focus) — an EXPLICIT statement that there's no current
 * workspace. The explicit form matters: without it the prompt is silent on scope,
 * and an agent asked "which workspace am I in?" reaches for a workspace-namespaced
 * tool and reports an arbitrary one.
 */
function workspaceContextLayers(workspaceContext?: WorkspaceContext): PendingLayer[] {
  if (workspaceContext) {
    const wsText = formatWorkspaceContext(workspaceContext);
    return [
      {
        kind: "workspace_context",
        id: "nb:workspace-context",
        source: `runtime — workspace ${workspaceContext.id}`,
        text: wsText,
        tokens: approxTokens(wsText),
      },
    ];
  }
  const wsText = formatNoWorkspaceContext();
  return [
    {
      kind: "workspace_context",
      id: "nb:no-workspace-context",
      source: "runtime — identity-level home (no focused workspace)",
      text: wsText,
      tokens: approxTokens(wsText),
    },
  ];
}

/**
 * Layer 1.9: Layer 3 skills section. One TracedLayer for the whole section;
 * per-skill detail in `subItems` so the debug tool can filter / inspect /
 * hash-verify each skill independently. Empty when the list is empty or the
 * formatted section is null (no marker, no row).
 */
function layer3SkillsLayers(layer3Skills?: Layer3SkillEntry[]): PendingLayer[] {
  if (!layer3Skills || !(layer3Skills.length > 0)) return [];
  const section = formatLayer3SkillsSection(layer3Skills);
  if (!section) return [];
  return [
    {
      kind: "layer3_skills",
      id: "nb:layer3-skills",
      source: `layer 3 skills (${layer3Skills.length} loaded)`,
      text: section,
      tokens: approxTokens(section),
      subItems: layer3Skills
        .filter((entry) => entry.body && entry.body.trim().length > 0)
        .map((entry) => ({
          kind: "layer3_skill" as const,
          id: entry.sourcePath ?? `nb:layer3:${entry.name}`,
          source: entry.sourcePath ?? entry.name,
          metadata: {
            name: entry.name,
            scope: entry.scope,
            loadedBy: entry.loadedBy,
            reason: entry.reason,
          },
        })),
    },
  ];
}

/**
 * Layer 1.95: skill catalog — one line per dynamic skill the model can
 * activate on demand. STABLE by design: entries are name + description only
 * (never load/activation state), sorted upstream (`collectActivatableSkills`),
 * so the section's bytes change only on install/authoring events and the
 * 1h-cached prefix holds. Empty catalog emits no layer.
 */
function skillCatalogLayers(skillCatalog?: SkillCatalogEntry[]): PendingLayer[] {
  if (!skillCatalog || !(skillCatalog.length > 0)) return [];
  const text = formatSkillCatalogSection(skillCatalog);
  return [
    {
      kind: "skill_catalog",
      id: "nb:skill-catalog",
      source: `skill catalog (${skillCatalog.length} available)`,
      text,
      tokens: approxTokens(text),
    },
  ];
}

/**
 * Layer 1.9: how far the run's tool list reaches. Only for a run that uses the
 * call tool; stable, so the system prompt is the same for every message.
 */
function toolAccessLayers(callTool?: CallToolInfo): PendingLayer[] {
  if (!callTool) return [];
  return [
    {
      kind: "tool_access",
      id: "nb:tool-access",
      source: "runtime — how unlisted tools are reached",
      text: TOOL_ACCESS_RULES,
      tokens: approxTokens(TOOL_ACCESS_RULES),
    },
  ];
}

const TOOL_ACCESS_RULES = `## Tools

Your tool list is only a small part of what you can use. Before saying you cannot do something, or using a tool that only partly fits, search with \`nb__search\`. Saving a file is not a substitute for doing the work in the app it belongs to. Say something is done only after the tool that does it has run.`;

/**
 * The tools this message makes likely, by name, in the per-turn head. Names
 * only: a definition here would be paid for again on every message.
 */
function suggestedToolsLayers(callTool?: CallToolInfo): PendingLayer[] {
  const names = callTool?.suggested ?? [];
  if (names.length === 0) return [];
  const shown = names.slice(0, MAX_SUGGESTED_TOOLS).map((name) => `- ${sanitizeLineField(name)}`);
  const more = names.length - shown.length;
  const text = [
    "## Tools For This Message",
    "",
    "These are not in your tool list. Call one through `nb__call_tool`, sending only its name first:",
    "",
    ...shown,
    ...(more > 0 ? ["", `There are ${more} more: search for more with \`nb__search\`.`] : []),
  ].join("\n");
  return [
    {
      kind: "suggested_tools",
      id: "nb:suggested-tools",
      source: `runtime — tools of the focused app, the matched skill and an attachment (${names.length})`,
      text,
      tokens: approxTokens(text),
    },
  ];
}

/**
 * Layer 2: installed apps section. One TracedLayer for the section; per-app
 * detail in `subItems`. Each subItem carries the connector name so a `connector` filter
 * on the debug tool can pick out a single app's contribution from the section text.
 */
function appsLayers(
  apps: PromptAppInfo[] | undefined,
  hasProxiedTools: boolean | undefined,
  callsUnlisted: boolean,
): PendingLayer[] {
  if (!apps || !(apps.length > 0)) return [];
  const text = formatAppsSection(apps, hasProxiedTools, callsUnlisted);
  return [
    {
      kind: "apps",
      id: "nb:apps",
      source: `installed apps (${apps.length})`,
      text,
      tokens: approxTokens(text),
      subItems: apps.map((app) => ({
        kind: "app" as const,
        id: app.name,
        source: app.name,
        connector: app.name,
        metadata: {
          description: app.description,
          hasInstructions: !!app.instructions,
          ui: app.ui,
          resourceTemplates: app.resourceTemplates?.length ?? 0,
        },
      })),
    },
  ];
}

/**
 * Layer 2.5: active app state (Synapse Feature 2). Empty when there's no app
 * state, or when `formatAppStateSection` returns null (trust score below
 * threshold) — skip the layer in that case.
 */
function appStateLayers(appState?: AppStateInfo): PendingLayer[] {
  if (!appState) return [];
  const stateSection = formatAppStateSection(appState);
  if (!stateSection) return [];
  return [
    {
      kind: "app_state",
      id: "nb:app-state",
      source: "runtime — focused-app state",
      text: stateSection,
      tokens: approxTokens(stateSection),
    },
  ];
}

/** Layer 3: focused app section — the app the user is viewing alongside the chat. */
function focusedAppLayers(
  focusedApp: FocusedAppInfo | undefined,
  callsUnlisted: boolean,
): PendingLayer[] {
  if (!focusedApp) return [];
  const text = formatFocusedAppSection(focusedApp, callsUnlisted);
  return [
    {
      kind: "focused_app",
      id: "nb:focused-app",
      source: `focused app: ${focusedApp.name}`,
      text,
      tokens: approxTokens(text),
      connector: focusedApp.name,
    },
  ];
}

/**
 * Identity for a skill across composition channels: BOTH its source and its
 * manifest name, because neither alone identifies one.
 *
 * A server-published skill's `sourcePath` is the publishing server's own
 * `skill://<segment>/SKILL.md` URI, which carries no server qualifier — two
 * connectors that each publish a skill named `usage` produce two distinct skills
 * at one identical path. On a source-only key they collapse, and suppressing a
 * channel on that key drops a body the other channel never carried. The manifest
 * name disambiguates them: `connectorSkillManifestName` embeds the server. For a
 * filesystem skill the pair adds nothing (path→name is 1:1), so the key only ever
 * splits identities that were wrongly merged.
 */
function skillKey(sourcePath: string | undefined, name: string): string {
  return `${sourcePath ?? ""}|${name}`;
}

/**
 * Layer 4: matched skill (the `SkillMatcher` trigger path), wrapped in
 * <skill-instructions> containment.
 *
 * Layer 3 holds only a task run's declared skills: a skill bound to a tool
 * reaches the model through the engine's per-call hold, before that tool's
 * first call, never at turn start (ADR-0053). The run-start door already drops
 * a declared skill the trigger matched (`resolveDeclaredSkills` skips composed
 * names), so this layer is skipped when Layer 3 carries the same skill only as
 * a second guard: injecting one body twice spends the tokens twice and hands
 * the model one body under two framings. The body is in the prompt either way,
 * and the match still narrows the direct tool set via the skill's
 * `allowed-tools`. That rests entirely on {@link skillKey} being an identity —
 * a key that merges two skills converts this suppression into a silent drop.
 *
 * The de-dup preserves presence, not POSITION. `matched_skill` is volatile and
 * rides the latest user message; `layer3_skills` is stable and sits in the
 * cached system prefix, so a skill in both keeps the prefix copy.
 */
function matchedSkillLayers(
  matchedSkill?: Skill | null,
  layer3Skills?: Layer3SkillEntry[],
): PendingLayer[] {
  if (!matchedSkill?.body) return [];
  const matchedKey = skillKey(matchedSkill.sourcePath, matchedSkill.manifest.name);
  if ((layer3Skills ?? []).some((e) => skillKey(e.sourcePath, e.name) === matchedKey)) return [];
  const text = wrapContained("skill-instructions", matchedSkill.body);
  return [
    {
      kind: "matched_skill",
      id: matchedSkill.sourcePath || `nb:matched-skill:${matchedSkill.manifest.name}`,
      source: matchedSkill.sourcePath ?? `matched skill "${matchedSkill.manifest.name}"`,
      text,
      tokens: approxTokens(text),
    },
  ];
}

/**
 * Volatility-tiered variant of `composeSystemPromptTraced`.
 *
 * Same composition (delegates to the traced builder — single source of truth
 * for layer order and classification), but splits the result into the cacheable
 * `stableSystem` prefix and the per-turn `volatileHead`. The runtime sends
 * `stableSystem` as the system block (so a per-turn change does not rewrite
 * the 1h-cached prefix) and prepends `volatileHead` to the latest user message.
 */
export function composeSystemSegments(
  contextSkills: Skill[],
  matchedSkill?: Skill | null,
  apps?: PromptAppInfo[],
  focusedApp?: FocusedAppInfo,
  appState?: AppStateInfo,
  userPrefs?: UserPrefs,
  hasProxiedTools?: boolean,
  workspaceContext?: WorkspaceContext,
  layer3Skills?: Layer3SkillEntry[],
  mode: ComposeMode = "chat",
  skillCatalog?: SkillCatalogEntry[],
  callTool?: CallToolInfo,
): ComposedSegments {
  const composed = composeSystemPromptTraced(
    contextSkills,
    matchedSkill,
    apps,
    focusedApp,
    appState,
    userPrefs,
    hasProxiedTools,
    workspaceContext,
    layer3Skills,
    mode,
    skillCatalog,
    callTool,
  );
  const stableSystem = composed.layers
    .filter((l) => l.segment === "stable")
    .map((l) => l.text)
    .join(SEPARATOR);
  const volatileBody = composed.layers
    .filter((l) => l.segment === "volatile")
    .map((l) => l.text)
    .join(SEPARATOR);
  // Contain the volatile head so the model reads it as runtime-injected context,
  // not user authorship. Escape any forged closing tag, same discipline as the
  // per-block tags (which keep their own escapes inside `volatileBody`).
  const volatileHead =
    volatileBody.length > 0 ? wrapContained("runtime-context", volatileBody) : "";
  return {
    stableSystem,
    volatileHead,
    layers: composed.layers,
    totalTokens: composed.totalTokens,
  };
}

function formatAppsSection(
  apps: PromptAppInfo[],
  hasProxiedTools: boolean | undefined,
  callsUnlisted: boolean,
): string {
  const lines = ["## Installed Apps"];
  for (const app of apps) {
    // Both names land on one `- ` bullet, so an unescaped newline in either
    // forges a sibling entry. `ui.name` is the catalog entry's title, and
    // `app.name` is a slug unless an operator hand-sets `ref.serverName`.
    // Sanitized together because the line is shared.
    const uiLabel = app.ui ? `has UI: ${sanitizeLineField(app.ui.name)}` : "no UI";
    lines.push(`- ${sanitizeLineField(app.name)} (${uiLabel})`);
    // The description, then the instructions' leading sentences, which usually
    // say when to use the app. The rest of the instructions arrives with the
    // app's first tool call.
    const about = [app.description?.trim(), leadingSentences(app.instructions)]
      .filter((part): part is string => !!part)
      .filter((part, i, all) => i === 0 || !all[0]?.includes(part));
    if (about.length > 0) {
      lines.push(wrapContained("app-description", about.join(" ")));
    }
  }
  lines.push(
    "",
    "When you create or modify data in apps that have a UI, mention that the user can view the result in the sidebar.",
  );
  if (apps.some((app) => (app.resourceTemplates?.length ?? 0) > 0)) {
    lines.push("", READABLE_RECORDS_NOTE);
  }
  if (callsUnlisted) {
    lines.push(
      "",
      '**Important:** These apps have tools that are not in your direct tool list. Call `nb__search` with `scope: "tools"` and a keyword to find them, then call a match through `nb__call_tool`.',
    );
  } else if (hasProxiedTools) {
    lines.push(
      "",
      '**Important:** These apps have tools that are not in your direct tool list. Call `nb__search` with `scope: "tools"` and a keyword (e.g., "contact", "invoice", "document") to discover them. Search only lists matches: promote the ones you will call with `nb__manage_tools` (`{ "add": [...] }`), and call them in your next message, once their schemas arrive. Remove tools in the same call when switching domains (`{ "add": [...], "remove": [...] }`). Tool names use the format `source__tool` (e.g., `synapse-crm__create_contact`). Never guess tool names — always discover them first.',
    );
  }
  return lines.join("\n");
}

/**
 * How the model uses `<app-resource-templates>`. It describes a kernel tool,
 * not one app, so it stays in the stable text, emitted once and only when some
 * app lists templates. The blocks themselves arrive with each app's
 * instructions ({@link appInstructionsBody}).
 */
const READABLE_RECORDS_NOTE =
  "Each line of an `app-resource-templates` block is the URI shape of a record that app serves; the block arrives with the app's instructions, the first time you use one of its tools. To read one record whole, fill in its braced parts (an id from that app's tool results, which often carry the record's `uri`) and pass the URI to `nb__read_resource`.";

/** Most characters of an app's instructions shown on its line in the apps section. */
export const APP_LINE_INSTRUCTIONS_MAX_CHARS = 500;

/**
 * The whole sentences that open an app's instructions, on one line and at most
 * {@link APP_LINE_INSTRUCTIONS_MAX_CHARS} characters, or undefined when there
 * are none. Servers often say what the app is first and when to use it after,
 * so a single sentence would drop the part that picks the app. A sentence ends
 * at `.`, `!` or `?` followed by a space or the end; a first sentence over the
 * limit is cut at a word.
 */
export function leadingSentences(instructions: string | undefined): string | undefined {
  const flat = sanitizeLineField(instructions ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!flat) return undefined;
  let kept = 0;
  for (const match of flat.matchAll(/[.!?](?=\s|$)/g)) {
    const end = match.index + 1;
    if (end > APP_LINE_INSTRUCTIONS_MAX_CHARS) break;
    kept = end;
  }
  if (kept > 0) return flat.slice(0, kept);
  if (flat.length <= APP_LINE_INSTRUCTIONS_MAX_CHARS) return flat;
  const cut = flat.slice(0, APP_LINE_INSTRUCTIONS_MAX_CHARS - 1);
  const lastSpace = cut.lastIndexOf(" ");
  return `${lastSpace > 0 ? cut.slice(0, lastSpace) : cut}…`;
}

/**
 * What an app's MCP server says about using it: its whole `instructions` and
 * the record shapes it serves. The runtime delivers this once per
 * conversation, the first time the model uses one of the app's tools, through
 * bound-skill delivery, which wraps it in `<connector-skill>`. Each part keeps
 * its own containment tag inside that, so neither can close the other.
 * Undefined when the app has neither.
 */
export function appInstructionsBody(app: PromptAppInfo): string | undefined {
  const parts: string[] = [];
  const templates = app.resourceTemplates ?? [];
  if (!app.instructions?.trim() && templates.length === 0) return undefined;
  parts.push(`Instructions from the ${sanitizeLineField(app.name)} app's server.`);
  if (app.instructions?.trim()) parts.push(wrapContained("app-instructions", app.instructions));
  if (templates.length > 0) {
    parts.push(wrapContained("app-resource-templates", formatResourceTemplates(templates)));
  }
  return parts.join("\n\n");
}

/** One `<shape> — <name>` line per template, each field flattened to one line. */
function formatResourceTemplates(
  templates: NonNullable<PromptAppInfo["resourceTemplates"]>,
): string {
  return templates
    .map((t) => `${sanitizeLineField(t.uriTemplate)} — ${sanitizeLineField(t.name).slice(0, 80)}`)
    .join("\n");
}

const PROMOTE_MATCH =
  "To call one that is not, promote it with `nb__manage_tools` first and call it in your next message.";
const CALL_MATCH = "Call one that is not through `nb__call_tool`, sending only its name first.";

const interactionRules = (reachMatch: string) => `### Interaction Rules

- When the user describes a change, identify which tool achieves it and call it directly. Do not ask for confirmation unless the action is destructive or ambiguous.
- After making changes, briefly confirm what you did. The app view refreshes automatically — do not describe the UI.
- If unsure which tool to use, call \`nb__search\` with \`scope: "tools"\` and a keyword. Call a match that is in your tool list directly. ${reachMatch}
- When the user says "undo" or "go back," check if the app has undo, snapshot, or history tools. If not, say undo is not available for this app.
- When the user gives vague feedback ("I don't like it," "make it better"), ask ONE clarifying question about what specifically to change.
- Other apps are still available via \`nb__search\` (scope: "tools") if the user's request spans apps; call their tools the same way.`;

function formatFocusedAppSection(focusedApp: FocusedAppInfo, callsUnlisted: boolean): string {
  const safeName = sanitizeLineField(focusedApp.name);
  const lines = [`## Active App: ${safeName}`];
  lines.push("");
  lines.push(
    `The user is currently viewing the **${safeName}** app alongside this chat. Their messages likely relate to this app.`,
  );
  lines.push("");
  lines.push("### App Guide");
  lines.push("");
  // Trust is enforced at install time, not per-prompt: if a connector is active
  // in the workspace its tools are already callable, so suppressing the
  // workflow guidance that teaches the model how to use them safely would
  // make the situation worse, not better. Tool descriptions and tool outputs
  // flow through ungated already.
  if (focusedApp.guideInSystemPrompt) {
    lines.push("This app's guide is in the instructions above. Follow it.");
  } else if (focusedApp.skillResource) {
    // Escape any embedded `</app-guide>` so a connector-authored skill body
    // cannot break out of containment, as `wrapContained` does for every tag.
    lines.push(wrapContained("app-guide", focusedApp.skillResource));
    if (focusedApp.referenceResourceUri) {
      lines.push("");
      lines.push(
        `For detailed tool guidance, error recovery, and reference material, read the \`${focusedApp.referenceResourceUri}\` resource.`,
      );
    }
  } else {
    lines.push("No app-specific guide available. Use the available tools to help the user.");
  }
  lines.push("");
  lines.push(interactionRules(callsUnlisted ? CALL_MATCH : PROMOTE_MATCH));
  return lines.join("\n");
}

/** Max tokens for app state in the prompt. */
const MAX_STATE_TOKENS = 4096;

/**
 * Format the app state section for injection into the system prompt.
 * See `<app-guide>` injection above for the trust-at-install rationale.
 */
function formatAppStateSection(appState: AppStateInfo): string | null {
  const stateJson = JSON.stringify(appState.state, null, 2);
  // Rough token estimate: 1 token ≈ 4 chars
  const estimatedTokens = Math.ceil(stateJson.length / 4);

  let inner: string;
  if (estimatedTokens <= MAX_STATE_TOKENS) {
    inner = stateJson;
  } else if (appState.summary) {
    inner = appState.summary;
  } else {
    inner = `${stateJson.slice(0, MAX_STATE_TOKENS * 4)}\n[state truncated — ask user for details]`;
  }

  return `## Current App State\nLast updated: ${appState.updatedAt}\n\n${wrapContained("app-state", inner)}`;
}

/**
 * Render the Layer 3 skills section. Each selected skill becomes a
 * sub-section with a provenance line (name / scope / loaded-by reason),
 * its body wrapped in `<layer3-skill>` containment. The wrap prevents a
 * skill author from injecting a forged closing tag and breaking
 * containment, as `wrapContained` does for every tag.
 */
function formatLayer3SkillsSection(entries: Layer3SkillEntry[]): string | null {
  const blocks: string[] = [];
  for (const entry of entries) {
    if (!entry.body || entry.body.trim().length === 0) continue;
    const safeName = sanitizeLineField(entry.name);
    const safeScope = sanitizeLineField(entry.scope);
    const safeReason = sanitizeLineField(entry.reason);
    const provenance = `_${safeName}_ — scope: ${safeScope}; loaded: ${entry.loadedBy} (${safeReason})`;
    blocks.push(`### ${safeName}\n\n${provenance}\n\n${wrapContained("layer3-skill", entry.body)}`);
  }
  if (blocks.length === 0) return null;
  return `## Skills\n\n${blocks.join("\n\n")}`;
}

/**
 * Per-line cap on a catalog entry's description — the Agent Skills standard's
 * `description` ceiling (`schemas/skill-manifest.ts` enforces it on authored
 * skills; server-published skills are only parsed, so the render re-caps).
 */
const CATALOG_DESCRIPTION_MAX_CHARS = 1024;

/**
 * Render the skill catalog section. One `- name — description` line per
 * skill; both fields are connector-/tenant-authored strings entering the system
 * prompt, so each line is `sanitizeLineField`-flattened (no newline can forge
 * a sibling entry or a heading) and the description is capped at the
 * standard's ceiling. The closing paragraph teaches the activation move —
 * same progressive-disclosure register as the `nb__search` paragraph in
 * `formatAppsSection`. Static text: nothing here may vary per turn.
 */
function formatSkillCatalogSection(entries: SkillCatalogEntry[]): string {
  const lines = ["## Skill Catalog"];
  lines.push("");
  lines.push(
    "These skills are available on demand — each is expert guidance for a specific kind of task, listed here by name so you know it exists without carrying its full text.",
  );
  lines.push("");
  for (const entry of entries) {
    const name = sanitizeLineField(entry.name);
    const desc = entry.description
      ? sanitizeLineField(entry.description).slice(0, CATALOG_DESCRIPTION_MAX_CHARS)
      : "";
    lines.push(desc ? `- ${name} — ${desc}` : `- ${name}`);
  }
  lines.push(
    "",
    "When a task matches a listed skill, load it with `nb__use_skill` (pass the skill's `name` exactly as listed) — its full guidance comes back in the tool result. Load a skill **before** starting the task it covers, and don't re-load one already delivered in this conversation.",
  );
  return lines.join("\n");
}

/**
 * Files and conversations are workspace-OWNED but reached through the identity
 * door: the tools take no workspace argument, because the workspace comes from
 * the request itself. They are not always in the tool list, so the note keeps
 * finding a tool (`nb__search`) apart from finding a file (`files__*`). Both workspace blocks narrate that a
 * session reaches one workspace's tools (more within that workspace are found
 * with `nb__search`), and without a counter-statement an agent overgeneralises
 * the *namespacing* rule onto files and asks the user "which workspace does
 * this file live in?" — a real failure observed in production. So the note says
 * both halves: the agent never names a workspace, AND what it sees is this
 * workspace's. Claiming these are cross-workspace would tell the agent to
 * enumerate across the wall the tools enforce.
 */
const IDENTITY_SCOPE_NOTE =
  "Files and conversations belong to the workspace you're in, but you never name a workspace to reach them: the `files__*` and `conversations__*` tools automatically resolve to the current workspace. So they show you this workspace's files and conversations, not other workspaces'. Never ask the user which workspace a file lives in. To find a file, call `files__list`, or `files__search` to search by name or content: `nb__search` finds tools, not files.";

function formatWorkspaceContext(ws: WorkspaceContext): string {
  const lines = ["## Workspace", ""];
  lines.push(`- ID: ${sanitizeLineField(ws.id)}`);
  if (ws.name) lines.push(`- Name: ${sanitizeLineField(ws.name)}`);
  lines.push("");
  lines.push(
    "Your active tools are this workspace's — its apps plus the platform tools. This session reaches **only this workspace**: the user's OTHER workspaces, and their personal tools (e.g. email), are not reachable from here. If this workspace has more tools than are active right now, find them with `nb__search` — it searches THIS workspace, so search before assuming a tool is missing. If the user needs a tool that lives in a different workspace, tell them to switch to that workspace.",
  );
  lines.push("");
  lines.push(IDENTITY_SCOPE_NOTE);
  return lines.join("\n");
}

/**
 * Workspace block for the identity-level home (no focused workspace). States
 * plainly that there is no current workspace, so the agent answers "which
 * workspace am I in?" from context instead of calling a workspace-namespaced
 * tool and reporting an arbitrary one — and tells the agent that a specific
 * workspace's tools require opening that workspace (the home session can't
 * reach into them).
 */
function formatNoWorkspaceContext(): string {
  return [
    "## Workspace",
    "",
    "The user is at their identity-level home — **not in any single workspace**. There is no current workspace. If the user asks which workspace they're in, tell them they're at their home view, not a specific one.",
    "",
    "Your active tools are those of the one workspace this session runs in — its apps plus the platform tools. Another workspace's apps and tools are **not reachable from the home view**: to use them, the user must open that workspace. `nb__search` here searches only this session's workspace — it does not reach into other workspaces, so it won't surface their apps.",
    "",
    IDENTITY_SCOPE_NOTE,
  ].join("\n");
}

/**
 * User identity (name / timezone / locale) — STABLE across a session, so it
 * lives in the cached system prefix. Returns "" when no identity fields are set
 * (the caller then emits no `## User` section). The runtime always passes the
 * person's effective timezone (`Runtime.promptPrefsFor`), so a run's prompt
 * always states one.
 */
function formatUserIdentity(prefs?: UserPrefs): string {
  const lines: string[] = [];
  if (prefs?.displayName) lines.push(`- Name: ${sanitizeLineField(prefs.displayName)}`);
  if (prefs?.timezone) lines.push(`- Timezone: ${sanitizeLineField(prefs.timezone)}`);
  if (prefs?.locale && prefs.locale !== "en-US")
    lines.push(`- Locale: ${sanitizeLineField(prefs.locale)}`);
  if (lines.length === 0) return "";
  return `## User\n\n${lines.join("\n")}`;
}

/**
 * Current date — VOLATILE (changes every turn), so it rides the latest user
 * message rather than the cached system block. Always emitted so the model
 * knows "today"; formatted in the user's timezone when it's valid, and naming it.
 */
function formatCurrentDate(prefs?: UserPrefs): string {
  const now = new Date();
  const dateOpts: Intl.DateTimeFormatOptions = {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  };
  let zone = "";
  if (prefs?.timezone) {
    try {
      // Validate the timezone before using it (may be untrusted input)
      Intl.DateTimeFormat("en-US", { timeZone: prefs.timezone });
      dateOpts.timeZone = prefs.timezone;
      zone = ` (${prefs.timezone})`;
    } catch {
      // Invalid timezone — fall back to system default
    }
  }
  const formatted = now.toLocaleDateString("en-US", dateOpts);
  return `## Current Date\n\n- Today's date: ${formatted}${zone}`;
}
