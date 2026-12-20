import { NoopEventSink } from "../adapters/noop-events.ts";
import { browseCatalog } from "../catalogs/browse.ts";
import { isToolEnabled, type ResolvedFeatures } from "../config/features.ts";
import type { CatalogListing } from "../connectors/catalog/types.ts";
import { SEARCH_GUIDANCE, searchedInstructions, searchedRead } from "../execution/call-tool.ts";
import { ORG_ADMIN_ROLES } from "../identity/types.ts";
import { MAX_TOOL_RESULT_CHARS } from "../limits.ts";
import { log } from "../observability/log.ts";
import { createUseSkillToolDef } from "../platform/skills/source.ts";
import { textContent } from "../run/content-helpers.ts";
import type { EventSink, ToolPromotionControls, ToolResult, ToolSchema } from "../run/types.ts";
import { isModelVisible, NON_ADVANCING_META_KEY } from "../run/types.ts";
import { getRequestContext } from "../runtime/request-context.ts";
import type { Runtime } from "../runtime/runtime.ts";
import { formatJobs, reportJobs } from "../scheduling/report.ts";
import { hydrateSkill } from "../skills/connector-skills.ts";
import { approxTokens } from "../skills/tokens.ts";
import type { Skill } from "../skills/types.ts";
import { createManageConnectorsTool, type ManageConnectorsContext } from "./connector-tools.ts";
import { createCoreToolDefs } from "./core-source.ts";
import { isHostDocumentSource } from "./host-document-sources.ts";
import { defineInProcessApp, type InProcessTool, READ_ONLY } from "./in-process-app.ts";
import { createManageToolsToolDefs } from "./manage-tools.ts";
import { McpSource } from "./mcp-source.ts";
import {
  createRequestPluginToolDef,
  describeUngrantedPlugins,
  discoverUngrantedPlugins,
  ungrantedPluginGuidance,
} from "./plugin-request.ts";
import type { ToolRegistry } from "./registry.ts";
import { READ_RESOURCE_SCHEMES_PROSE } from "./resource-schemes.ts";
import { rankToolSearchResults } from "./search-ranking.ts";
import { createManageUsersTool, type ManageUsersContext } from "./user-tools.ts";
import {
  createManageWorkspacesTool,
  type ManageWorkspacesContext,
} from "./workspace-mgmt-tools.ts";

export type ToolPromotionContext = ToolPromotionControls;

export interface ToolEligibilityContext {
  isToolEligible(tool: ToolSchema): boolean;
}

/** Callback that returns the current loaded skills from the runtime. */
export type GetSkillsFn = () => { context: Skill[]; matchable: Skill[] };

/** What `createSystemTools` builds the `nb` source from. Each absent field drops the tools that need it. */
export interface SystemToolsOptions {
  getSkills?: GetSkillsFn;
  eventSink?: EventSink;
  features?: ResolvedFeatures;
  runtime?: Runtime;
  manageUsersCtx?: ManageUsersContext;
  manageWorkspacesCtx?: ManageWorkspacesContext;
  toolPromotionCtx?: ToolPromotionContext;
  toolEligibilityCtx?: ToolEligibilityContext;
}

/**
 * Factory that creates the `nb` system source as an in-process MCP server.
 * Merges core platform tools (get_config, briefing, etc.) with system tools
 * (search, status, etc.) into a single "nb" source.
 *
 * Returns a started, ready-to-use source. Async because the underlying
 * `McpSource.start()` runs the SDK initialize handshake over the linked
 * `InMemoryTransport` pair before the source can serve tool calls.
 */
export async function createSystemTools(
  getRegistry: () => ToolRegistry,
  opts: SystemToolsOptions = {},
): Promise<McpSource> {
  const {
    getSkills,
    eventSink,
    features,
    runtime,
    manageUsersCtx,
    manageWorkspacesCtx,
    toolPromotionCtx,
    toolEligibilityCtx,
  } = opts;
  // Core tools (always available, not feature-gated)
  const coreToolDefs: InProcessTool[] = runtime ? createCoreToolDefs(runtime) : [];
  // The caller and workspace of the call in flight: a plugin request and its
  // discovery are always the caller's own, in the run's workspace.
  const pluginCtx: ManageConnectorsContext | undefined = runtime
    ? {
        runtime,
        getIdentity: () => getRequestContext()?.identity ?? null,
        getWorkspaceId: () => getRequestContext()?.workspaceId ?? null,
      }
    : undefined;
  const manageToolsToolDefs: InProcessTool[] = createManageToolsToolDefs(
    toolPromotionCtx,
    pluginCtx ? (toolName) => ungrantedPluginGuidance(pluginCtx, toolName) : undefined,
  );

  const systemToolDefs: InProcessTool[] = [
    {
      name: "search",
      annotations: READ_ONLY,
      description:
        "Search installed tools by keyword (scope: tools) or the connector catalog for servers to install (scope: catalog). Returns matches as a list; to call a matched tool that is not already in your tool list, activate it first with nb__manage_tools.",
      inputSchema: {
        type: "object",
        properties: {
          scope: {
            type: "string",
            enum: ["tools", "catalog"],
            description: "Search installed tools or the connector catalog for new servers.",
          },
          query: {
            type: "string",
            description:
              "Search query (natural-language terms over name + description). Optional — omit to list everything in scope.",
          },
        },
        required: ["scope"],
      },
      handler: async (input): Promise<ToolResult> => {
        const scope = String(input.scope ?? "tools");
        const query = String(input.query ?? "");

        // Runtime feature flag checks (tool is always registered, scope is gated)
        const gateError = checkSearchScopeGate(scope, features);
        if (gateError) return gateError;

        if (scope === "catalog") {
          return searchCatalog(runtime, query);
        }
        // scope === "tools" (default)
        return searchTools(runtime, getRegistry, toolEligibilityCtx, query, pluginCtx);
      },
    },
    createReadResourceTool(getRegistry),
    createStatusTool(getRegistry, getSkills, runtime, pluginCtx),
  ];

  // Catalog activation. Defined on the skills source's file (it shares that
  // module's resolution/delivery machinery) but registered HERE so it is
  // kernel-direct — the catalog it reads reaches every turn, so the move to
  // act on it has to as well. See `createUseSkillToolDef`.
  if (runtime) {
    systemToolDefs.push(createUseSkillToolDef(runtime));
  }

  // Asking the person for one of their own plugins (ADR-0070). Its own tool so
  // that a runtime holding back `nb__manage_tools` still serves it.
  if (pluginCtx) {
    systemToolDefs.push(createRequestPluginToolDef(pluginCtx));
  }

  if (manageUsersCtx) {
    systemToolDefs.push(createManageUsersTool(manageUsersCtx));
  }

  if (manageWorkspacesCtx) {
    systemToolDefs.push(createManageWorkspacesTool(manageWorkspacesCtx));
  }

  // Connectors tool. Single surface for all connectors — the install
  // destination is the request's active workspace (personal or shared),
  // and disconnects look up the binding workspace from the installed ref.
  if (runtime && manageWorkspacesCtx) {
    systemToolDefs.push(
      createManageConnectorsTool({
        runtime,
        getIdentity: manageWorkspacesCtx.getIdentity,
        // Workspace id is per-call — pull from the runtime's current
        // workspace context to know which workspace's connectors[] to mutate.
        getWorkspaceId: () => runtime.getCurrentWorkspaceId(),
      }),
    );
  }

  // Filter out system tools whose feature flag is disabled.
  // Tools not in FEATURE_TOOL_MAP always pass.
  // Core tools are never feature-gated — they are always available.
  const filteredSystemDefs = features
    ? systemToolDefs.filter((t) => isToolEnabled(t.name, features))
    : systemToolDefs;

  const source = defineInProcessApp(
    {
      name: "nb",
      version: "1.0.0",
      tools: [...coreToolDefs, ...manageToolsToolDefs, ...filteredSystemDefs],
    },
    eventSink ?? new NoopEventSink(),
  );
  await source.start();
  return source;
}

// ---------------------------------------------------------------------------
// status tool (universal read across connectors, skills, and runtime config)
// ---------------------------------------------------------------------------

/** Core skills ship with the package under src/skills/core/. */
const CORE_SKILL_MARKER = "/skills/core/";

/**
 * Most characters a `skill://` read returns. Matches the focused-app skill
 * budget: a skill is guidance loaded alongside other context, and one larger
 * than this is a skill to split, not one to load whole.
 */
const SKILL_READ_MAX_CHARS = 12_000;

/**
 * Room left under {@link MAX_TOOL_RESULT_CHARS} for the truncation note, so a
 * cut read stays under the engine's own bound and is never cut a second time
 * under a note that says the rest is on the user's screen.
 */
const TRUNCATION_NOTE_RESERVE = 400;

/**
 * Most characters any other read returns: a connector's record (a contact with
 * a long dossier, say) is read whole up to the limit every tool result has.
 */
export const RECORD_READ_MAX_CHARS = MAX_TOOL_RESULT_CHARS - TRUNCATION_NOTE_RESERVE;

/**
 * The agent's own resource read, by its qualified name. A run whose tool limit
 * does not allow it reads no connector's resources, directly or through a
 * tool's resource arguments.
 */
export const READ_RESOURCE_TOOL = "nb__read_resource";

/** The read limit for `uri`: the skill budget for `skill://`, the tool-result limit otherwise. */
function readLimitFor(uri: string): number {
  return uri.toLowerCase().startsWith("skill:") ? SKILL_READ_MAX_CHARS : RECORD_READ_MAX_CHARS;
}

/**
 * Creates the nb__read_resource system tool.
 *
 * Walks every `McpSource` in the current workspace registry and returns the
 * first one that resolves the URI. This lets the LLM consume `skill://` and
 * `ui://` URIs referenced in an app's `<app-instructions>` block, which reaches
 * the model with the app's first tool call. After the
 * platform unified on MCP-everywhere (issue #90), every source is an
 * `McpSource` with a uniform `readResource(uri): Promise<ResourceData|null>`
 * — no shape divergence, no type-guard duck-typing.
 */
function createReadResourceTool(getRegistry: () => ToolRegistry): InProcessTool {
  return {
    name: "read_resource",
    annotations: READ_ONLY,
    description:
      "Read a resource published by an installed app or by the platform. Use this when an app's instructions tell you to load a specific resource, when you need to inspect platform-published context, or to read one of an app's records whole: the URI shapes an app serves arrive in an `app-resource-templates` block with that app's instructions, and its tool results often carry a record's `uri`. Supported URI schemes include " +
      `${READ_RESOURCE_SCHEMES_PROSE}, and any connector-published scheme matching the connector's source name. ` +
      "Pass the full URI; the content comes back as text in the tool result.",
    inputSchema: {
      type: "object",
      properties: {
        uri: {
          type: "string",
          description:
            "The full URI to read, scheme included (e.g. skill://myapp/SKILL.md, <connector>://instructions).",
        },
      },
      required: ["uri"],
    },
    handler: async (input): Promise<ToolResult> => {
      const uri = typeof input.uri === "string" ? input.uri.trim() : "";
      if (!uri) {
        return { content: textContent("uri is required"), isError: true };
      }

      const registry = getRegistry();
      const errors: string[] = [];
      for (const source of registry.getSources()) {
        if (!(source instanceof McpSource)) continue;
        const found = await readResourceFromSource(source, uri, errors);
        if (found) return found;
      }

      const detail = errors.length ? ` Errors: ${errors.join("; ")}` : "";
      return {
        content: textContent(`Resource "${uri}" not found in any installed app.${detail}`),
        isError: true,
      };
    },
  };
}

/**
 * Read `uri` from one McpSource. Returns the formatted result when the source
 * resolves it, or null to keep scanning (unresolved, or a fetch error recorded
 * into `errors`).
 */
async function readResourceFromSource(
  source: McpSource,
  uri: string,
  errors: string[],
): Promise<ToolResult | null> {
  try {
    const data = await source.readResource(uri);
    if (data == null) return null;
    if (typeof data.text === "string") {
      return formatResourceText(data.text, readLimitFor(uri));
    }
    if (data.blob) {
      return {
        content: textContent(
          `[binary resource, ${data.blob.length} bytes, mimeType=${data.mimeType ?? "unknown"}]`,
        ),
        isError: false,
      };
    }
    return null;
  } catch (err) {
    errors.push(`${source.name}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/**
 * Format a text resource body, cutting it at `limit`. The note says what the
 * model holds and where the rest is: this tool returns no more of the
 * resource, and nothing else put the remainder in front of the user.
 */
function formatResourceText(full: string, limit: number): ToolResult {
  if (full.length <= limit) return { content: textContent(full), isError: false };
  const body =
    `${full.slice(0, limit)}\n\n[truncated: showing the first ${limit} of ${full.length} chars. ` +
    "read_resource returns no more of this resource; the rest is held only by the app that " +
    "published it. For a field past this point, use that app's own tools.]";
  return { content: textContent(body), isError: false };
}

/**
 * Creates the unified nb__status tool. Aggregates data from the registry,
 * skills, and runtime config into one read-only tool.
 */
function createStatusTool(
  getRegistry: () => ToolRegistry,
  getSkills?: GetSkillsFn,
  runtime?: Runtime,
  pluginCtx?: ManageConnectorsContext,
): InProcessTool {
  return {
    name: "status",
    annotations: READ_ONLY,
    description:
      "Get platform status, by `scope`: 'overview' (default), 'connectors' for each connector's health, 'skills' for loaded skills, 'config' for models and limits, or 'jobs' (org admins only) for the runtime's periodic jobs. Pass `name` for one connector or skill.",
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          enum: ["overview", "connectors", "skills", "config", "jobs"],
        },
        name: { type: "string" },
      },
    },
    handler: async (input): Promise<ToolResult> => {
      const scope = String(input.scope ?? "overview");
      const nameQuery = input.name ? String(input.name) : null;

      try {
        return await resolveStatusScope(
          scope,
          nameQuery,
          getRegistry,
          getSkills,
          runtime,
          pluginCtx,
        );
      } catch (err) {
        return {
          content: textContent(
            `Failed to get status: ${err instanceof Error ? err.message : String(err)}`,
          ),
          isError: true,
        };
      }
    },
  };
}

/** Dispatch a `status` call to the handler for its scope (default: overview). */
async function resolveStatusScope(
  scope: string,
  nameQuery: string | null,
  getRegistry: () => ToolRegistry,
  getSkills: GetSkillsFn | undefined,
  runtime: Runtime | undefined,
  pluginCtx: ManageConnectorsContext | undefined,
): Promise<ToolResult> {
  if (scope === "connectors") {
    return handleConnectorStatus(getRegistry, nameQuery, pluginCtx);
  }
  if (scope === "skills") {
    const wsId = runtime?.requireWorkspaceId();
    if (!runtime || !wsId) {
      return { content: textContent("Skill status not available."), isError: false };
    }
    return handleSkillStatus(runtime, getSkills, nameQuery, wsId);
  }
  if (scope === "config") {
    return handleConfigStatus(runtime);
  }
  if (scope === "jobs") {
    return handleJobsStatus(runtime);
  }
  return handleOverviewStatus(getRegistry, getSkills, runtime);
}

/**
 * `status` scope=connectors: each installed connector's health, then the
 * caller's own plugins that are off here, named as `nb__search` names them, so
 * a model looking for a missing connector learns it can ask for one.
 */
async function handleConnectorStatus(
  getRegistry: () => ToolRegistry,
  nameQuery: string | null,
  pluginCtx: ManageConnectorsContext | undefined,
): Promise<ToolResult> {
  const query = nameQuery?.toLowerCase() ?? null;
  const sources = getRegistry().getSources();
  const entries: string[] = [];

  for (const source of sources) {
    const entry = await buildConnectorStatusEntry(source, query);
    if (entry) entries.push(entry);
  }

  if (entries.length === 0) {
    entries.push(
      query ? `No installed app matches "${query}".` : "No apps are currently installed.",
    );
  }
  const offHere = pluginCtx ? await discoverUngrantedPlugins(pluginCtx, query ?? "") : [];
  if (offHere.length > 0) entries.push(describeUngrantedPlugins(offHere));
  return { content: textContent(entries.join("\n\n")), isError: false };
}

/**
 * Best-effort tool count for a status entry. Per-source error containment —
 * the same guard `registry.availableTools` applies. A source in `starting` /
 * `pending_auth` / `dead` state has `client === null` and throws
 * `"<name>" not started` from `tools()`. A status call is exactly where a down
 * connector must be REPORTED, not where it aborts the whole report: without
 * this guard one dead source's throw rejects `nb__status(scope="connectors")` for
 * every connector (the tool's top-level catch then replaces the entire report
 * with that one error). Returns null when the count is unknowable so the caller
 * omits the Tools line rather than fabricating `Tools: 0` for a live-but-down
 * connector; the `Status: down` line (via `isAlive()`) carries the real signal.
 */
async function safeToolCount(
  source: ReturnType<ToolRegistry["getSources"]>[number],
): Promise<number | null> {
  try {
    return (await source.tools()).length;
  } catch (err) {
    log.warn(
      `[status] could not enumerate tools for "${source.name}" — ` +
        `${err instanceof Error ? err.message : String(err)}. Reporting it as down.`,
    );
    return null;
  }
}

/** Format one connector's status block, or null when the source is filtered out. */
async function buildConnectorStatusEntry(
  source: ReturnType<ToolRegistry["getSources"]>[number],
  query: string | null,
): Promise<string | null> {
  const serverName = source.name;
  // A host document source is not an app: it is never listed, by name or not.
  if (isHostDocumentSource(serverName)) return null;
  if (!query && !(source instanceof McpSource)) return null;
  if (query && !serverName.toLowerCase().includes(query)) return null;

  const toolCount = await safeToolCount(source);

  const lines: string[] = [`**${serverName}**`];
  // Omit the Tools line when enumeration failed — a dead source's true tool
  // count is unknowable here (the memo is cleared on teardown), and rendering
  // `Tools: 0` would read as "empty connector" rather than "down".
  if (toolCount !== null) lines.push(`  Tools: ${toolCount}`);

  if (source instanceof McpSource) {
    const alive = source.isAlive();
    const uptime = source.uptime();
    lines.push(`  Status: ${alive ? "healthy" : "down"}`);
    if (uptime !== null) lines.push(`  Uptime: ${formatUptime(uptime)}`);
  }

  return lines.join("\n");
}

async function handleSkillStatus(
  runtime: Runtime,
  getSkills: GetSkillsFn | undefined,
  nameQuery: string | null,
  wsId: string,
): Promise<ToolResult> {
  // Report through the SAME per-request loaders `chat` composes with
  // (`describeRequestSkills`), so workspace- and user-tier skills appear here:
  // a boot-time cache would report only platform/core skills.
  const { context, bound } = await runtime.describeRequestSkills(wsId);
  // Trigger-matched skills come from the boot matcher cache.
  const matchable = getSkills?.().matchable ?? [];
  const boundNames = new Set(bound.map((s) => s.manifest.name));

  // Single skill detail view
  if (nameQuery) {
    return await skillDetailResult(context, bound, matchable, nameQuery);
  }

  // Overview: categorize all skills
  const coreContext = context.filter((s) => s.sourcePath.includes(CORE_SKILL_MARKER));
  const coreNames = new Set(coreContext.map((s) => s.manifest.name));
  // Non-core boot context skills, minus any that ALSO surface in the bound
  // set below — otherwise the same skill lists twice.
  const userContext = context.filter(
    (s) => !s.sourcePath.includes(CORE_SKILL_MARKER) && !boundNames.has(s.manifest.name),
  );
  // A skill already shown under "Core Skills (immutable)" is not repeated in
  // the bound section — Core is authoritative. Deduped BY NAME (not by a
  // `/skills/core/` path marker), so a non-core skill that merely lives under
  // a `core/` subfolder keeps its own name and is never wrongly hidden. A bound
  // skill is not in the prompt: it reaches the model before the first call to
  // a tool it names (ADR-0053).
  const boundSkills = bound.filter((s) => !coreNames.has(s.manifest.name));

  const sections = [
    formatAlwaysOnCost(context),
    buildSkillSection("## Core Skills (immutable)", coreContext, formatSkillSummary),
    buildSkillSection("## User Context Skills (always active)", userContext, formatSkillSummary),
    buildSkillSection(
      "## Bound Skills (delivered before their tool's first call)",
      boundSkills,
      formatBoundSummary,
    ),
    buildSkillSection("## Matchable Skills (triggered)", matchable, formatMatchableSummary),
  ].filter((s): s is string => s !== null);

  if (sections.length === 0) {
    return { content: textContent("No skills loaded."), isError: false };
  }
  return { content: textContent(sections.join("\n\n")), isError: false };
}

/**
 * What the always-on channel costs this workspace, per tier.
 *
 * Every skill here is paid on EVERY turn, and nothing aggregated that per
 * tier: the per-skill figures live in a conversation's recorded run events
 * (`compose__assembled_context`), which needs a turn to have happened and
 * returns a list rather than a rollup. That is how a workspace ended up
 * carrying 13k tokens of one operator's personal doctrine without anyone
 * noticing: user-tier skills follow their author into every workspace by
 * design, so a skill authored at the wrong tier is invisible rather than
 * wrong — it just quietly bills every turn, everywhere.
 *
 * Reporting the tiers separately is the whole fix. A workspace whose own
 * contribution is a fraction of its always-on cost is the signal that a skill
 * belongs at a different scope, and moving one is already `read` → `create` at
 * the new scope → `delete`.
 *
 * Vendored core skills are counted under `core`, not under the `connector` scope
 * the loader stamps them with. That stamp answers whether a skill is mutable;
 * this report answers which tier is worth moving something out of, and a row
 * the reader can never act on does not belong beside the rows they can.
 */
function formatAlwaysOnCost(context: readonly Skill[]): string | null {
  if (context.length === 0) return null;
  const byScope = new Map<string, { count: number; tokens: number }>();
  for (const s of context) {
    const scope = s.sourcePath.includes(CORE_SKILL_MARKER) ? "core" : (s.manifest.scope ?? "org");
    const row = byScope.get(scope) ?? { count: 0, tokens: 0 };
    row.count += 1;
    row.tokens += approxTokens(s.body);
    byScope.set(scope, row);
  }
  const total = [...byScope.values()].reduce((n, r) => n + r.tokens, 0);
  const lines = [...byScope.entries()]
    .sort((a, b) => b[1].tokens - a[1].tokens)
    .map(
      ([scope, r]) =>
        `- ${scope}: ${r.count} skill(s), ~${r.tokens.toLocaleString("en-US")} tokens`,
    );
  return [
    "## Always-On Cost (every turn)",
    "",
    ...lines,
    "",
    `Total ~${total.toLocaleString("en-US")} tokens per turn.`,
  ].join("\n");
}

/**
 * Single-skill detail view for status(scope="skills", name=...). A server
 * skill's body is fetched here, the one place status prints it.
 */
async function skillDetailResult(
  context: readonly Skill[],
  bound: readonly Skill[],
  matchable: readonly Skill[],
  nameQuery: string,
): Promise<ToolResult> {
  const all = [...context, ...bound, ...matchable];
  const found = all.find((s) => s.manifest.name.toLowerCase() === nameQuery.toLowerCase());
  if (!found) {
    return {
      content: textContent(
        `No skill found with name "${nameQuery}". Use status with scope "skills" to list all.`,
      ),
      isError: true,
    };
  }
  const skill = await hydrateSkill(found);
  if (!skill) {
    return {
      content: textContent(
        `Skill "${found.manifest.name}" is listed, but its body could not be fetched.`,
      ),
      isError: true,
    };
  }
  return { content: textContent(formatSkillDetail(skill)), isError: false };
}

/** Build a "## Heading" + formatted-line section, or null when there's nothing to show. */
function buildSkillSection<T>(
  heading: string,
  items: T[],
  format: (item: T) => string,
): string | null {
  if (items.length === 0) return null;
  const lines = [heading];
  for (const item of items) lines.push(format(item));
  return lines.join("\n");
}

/**
 * `status` scope=jobs: the scheduler's job list, for an org admin only. It
 * names every workspace a keyed job serves, which only someone who governs the
 * whole organization may see.
 */
function handleJobsStatus(runtime?: Runtime): ToolResult {
  const identity = runtime?.getCurrentIdentity();
  if (!runtime || !identity || !ORG_ADMIN_ROLES.has(identity.orgRole)) {
    return {
      content: textContent("Only an org admin can see the runtime's jobs."),
      isError: true,
    };
  }
  const jobs = reportJobs(runtime.getScheduler().status());
  return { content: textContent(formatJobs(jobs)), structuredContent: { jobs }, isError: false };
}

function handleConfigStatus(runtime?: Runtime): ToolResult {
  if (!runtime) {
    return { content: textContent("Config status not available."), isError: false };
  }
  const models = runtime.getModelSlots();
  const defaultModel = runtime.getDefaultModel();
  const configuredProviders = runtime.getConfiguredProviders();
  const maxIterations = runtime.getMaxIterations();
  const maxInputTokens = runtime.getMaxInputTokens();
  const running = getRequestContext()?.model;
  // Against the running model, not the default slot: the ceiling is derived
  // from the model's own limits, so a turn on a pinned model that differs from
  // the default would otherwise be told a cap the engine never applied.
  const maxOutputTokens = runtime.getMaxOutputTokens(running);

  // What this turn runs on is a different question from what the config
  // defaults to, and they diverge exactly when someone changes their model and
  // asks: a conversation keeps the model it was born with. Reported first and
  // named separately so the configured default cannot be read as the answer.
  const lines = [
    ...(running
      ? [
          "## This turn",
          `Running on: ${running}`,
          // True of every run, not just a chat: a conversation's model is
          // pinned at create, a sub-agent's comes from its profile, and a
          // task's is resolved at start. In all three the model is
          // settled before the turn begins and the config below cannot move it.
          "Fixed for this turn — changing the configuration below does not affect it.",
          "",
        ]
      : []),
    "## Configuration",
    // No per-turn claim on this block. Two attempts at one were both wrong in
    // different directions — the limits are not create-scoped, and they are
    // not what the turn got either: a run can be handed its own, bounded by the
    // engine's hard cap rather than by these, and the input figure is a ceiling
    // the message budget shrinks against the model's context window. Each line
    // says what it is instead, and the only turn-scoped statement in the tool
    // is the one above.
    "Configured values. A run can be given different limits than these, and the input",
    "figure is a cap — the budget is bounded further by the model's context window.",
    `Default model (what a new conversation starts on): ${defaultModel}`,
    `Fast model (titles, compaction): ${models.fast}`,
    `Providers: ${configuredProviders.join(", ")}`,
    `Max iterations: ${maxIterations}`,
    `Max input tokens: ${maxInputTokens.toLocaleString()}`,
    `Max output tokens (ceiling for the running model): ${maxOutputTokens.toLocaleString()}`,
  ];
  return { content: textContent(lines.join("\n")), isError: false };
}

async function handleOverviewStatus(
  getRegistry: () => ToolRegistry,
  getSkills?: GetSkillsFn,
  runtime?: Runtime,
): Promise<ToolResult> {
  const lines: string[] = ["## Platform Status"];

  // Version
  if (runtime) {
    const running = getRequestContext()?.model;
    lines.push(running ? `Model: ${running}` : `Default model: ${runtime.getDefaultModel()}`);
    lines.push(`Max iterations: ${runtime.getMaxIterations()}`);
  }

  // App count
  const sources = getRegistry().getSources();
  const appSources = sources.filter((s) => s instanceof McpSource && !isHostDocumentSource(s.name));
  const platformSources = sources.filter((s) => !(s instanceof McpSource) && s.name !== "nb");
  if (appSources.length > 0 || platformSources.length > 0) {
    const healthy = appSources.filter((s) => (s as McpSource).isAlive()).length;
    const parts: string[] = [];
    if (platformSources.length > 0) parts.push(`${platformSources.length} platform`);
    if (appSources.length > 0) parts.push(`${appSources.length} external (${healthy} healthy)`);
    lines.push(`Apps: ${parts.join(", ")}`);
  } else {
    lines.push("Apps: none installed");
  }

  // Skill count
  if (getSkills) {
    const { context, matchable } = getSkills();
    lines.push(`Skills: ${context.length} context, ${matchable.length} matchable`);
  }

  return { content: textContent(lines.join("\n")), isError: false };
}

function formatSkillSummary(skill: Skill): string {
  const m = skill.manifest;
  return `- ${m.name} (${m.loadingStrategy}, priority ${m.priority}) — ${m.description || "(no description)"}`;
}

/** Summary line for a bound skill, with the tool patterns that deliver it. */
function formatBoundSummary(skill: Skill): string {
  const m = skill.manifest;
  const scope = m.scope ?? "org";
  return `- ${m.name} (${scope}, priority ${m.priority}) — ${m.description || "(no description)"}\n  Bound to: ${(m.toolAffinity ?? []).join(", ")}`;
}

function formatMatchableSummary(skill: Skill): string {
  const m = skill.manifest;
  const lines = [
    `- ${m.name} (${m.loadingStrategy}, priority ${m.priority}) — ${m.description || "(no description)"}`,
  ];
  const triggers = m.triggers ?? [];
  if (triggers.length > 0) {
    lines.push(`  Triggers: ${triggers.map((t) => `"${t}"`).join(", ")}`);
  }
  return lines.join("\n");
}

function formatSkillDetail(skill: Skill): string {
  const m = skill.manifest;
  const isCore = skill.sourcePath.includes(CORE_SKILL_MARKER);
  const lines = [
    `**${m.name}** (${m.loadingStrategy}${isCore ? ", core — immutable" : ""})`,
    `Description: ${m.description || "(none)"}`,
    `Priority: ${m.priority}`,
    `Source: ${skill.sourcePath}`,
  ];
  if (m.version) lines.push(`Version: ${m.version}`);
  if (m.allowedTools && m.allowedTools.length > 0)
    lines.push(`Allowed tools: ${m.allowedTools.join(", ")}`);
  if (m.toolAffinity && m.toolAffinity.length > 0)
    lines.push(`Tool affinity: ${m.toolAffinity.join(", ")}`);
  if (m.triggers && m.triggers.length > 0)
    lines.push(`Triggers: ${m.triggers.map((t) => `"${t}"`).join(", ")}`);

  lines.push("", "---", "", skill.body);

  return lines.join("\n");
}

function formatUptime(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

/**
 * Keyword match over the projected catalog for agent catalog search.
 * Empty query returns everything; otherwise every whitespace-separated term
 * must appear (case-insensitive) in the id, name, description, category, or a tag.
 *
 * Matches over `CatalogListing`, not the raw `ServerDetail`, because that is
 * the set a caller can act on: the projection is what drops an entry this
 * runtime cannot install. Matching pre-projection would let the agent find —
 * and try to install — a server the catalog already refused, and would match
 * it on a package identifier that names code nothing here downloads.
 *
 * NOTE: this is DELIBERATELY a different matcher from the web Browse search
 * box, not a port of it. Browse OR-matches the whole query as one literal
 * substring across name/description/tags; this AND-matches each term across
 * more fields — better precision for an agent narrowing to a specific
 * connector. They are not meant to return identical sets, only to run over
 * the same underlying entries. No shared backend matcher exists.
 */
function matchEntriesByQuery(entries: CatalogListing[], query: string): CatalogListing[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return entries;
  return entries.filter((e) => {
    const hay = [e.id, e.name, e.description, e.category ?? "", ...(e.tags ?? [])]
      .join(" ")
      .toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}

function groupToolsBySource(all: Array<{ name: string; description: string }>): ToolResult {
  const groups = new Map<string, string[]>();
  for (const tool of all) {
    const prefix = tool.name.split("__")[0] ?? "unknown";
    const names = groups.get(prefix) ?? [];
    names.push(tool.name);
    groups.set(prefix, names);
  }
  const lines = ["Available tools:\n"];
  for (const [source, names] of groups) {
    lines.push(`**${source}** (${names.length} tools): ${names.join(", ")}`);
  }
  return {
    content: textContent(lines.join("\n")),
    structuredContent: { tools: all.map((t) => ({ name: t.name })) },
    isError: false,
  };
}

/** Feature-flag gate for `search`: an error result when tool discovery is disabled, else null. */
function checkSearchScopeGate(scope: string, features?: ResolvedFeatures): ToolResult | null {
  if (scope === "tools" && features && !features.toolDiscovery) {
    return { content: textContent("Tool discovery is disabled."), isError: true };
  }
  return null;
}

/**
 * What a catalog result says about adding a match: the user adds it on the
 * Plugins page, and one already installed for the job is reconfigured, not
 * doubled.
 */
const CATALOG_GUIDANCE =
  "\nThe user adds a plugin on the Plugins page. If an installed one already does this job, suggest reconfiguring it instead of adding another.";

/** `search` scope=catalog — keyword-match installable entries from the connector catalog. */
async function searchCatalog(runtime: Runtime | undefined, query: string): Promise<ToolResult> {
  try {
    // Route agent discovery through the SAME function Browse uses —
    // `browseCatalog`. One read path, not two, so the sets cannot drift, and
    // it is what drops an entry this runtime cannot install, so the agent is
    // never shown a connector whose install would be refused downstream. Each
    // result names the catalog item's address, which is what install takes.
    //
    // No runtime (non-agent/test paths) ⇒ no catalog ⇒ no results;
    // the production agent always has one.
    const aggregated = runtime
      ? await browseCatalog({
          listings: runtime.getCatalogListings(),
          brokers: runtime.getManagedConnectorRegistry(),
        })
      : null;
    // Match every row first: each catalog's row carries its own searchable
    // text, so a server matches when any catalog's description of it does.
    const matched = matchEntriesByQuery(aggregated?.entries ?? [], query);
    const results = [...new Map(matched.map((e) => [e.address ?? e.id, e])).values()];
    if (results.length === 0) {
      // Distinguish "the catalog could not be read" from "no such server".
      // Browse collects a read failure into `errors` instead of
      // throwing, so an unreadable catalog yields zero entries silently. If
      // a file errored and we got nothing back at all, surface a failure
      // rather than telling the agent the server doesn't exist. When one
      // file of several is broken and the rest loaded, this reports "no
      // servers found" — matching Browse's partial-results semantics.
      if ((aggregated?.entries ?? []).length === 0 && (aggregated?.errors ?? []).length > 0) {
        return {
          content: textContent(`Failed to search the connector catalog for "${query}".`),
          isError: true,
        };
      }
      return {
        content: textContent(`No servers found for "${query}".`),
        isError: false,
      };
    }
    const lines = [`Found ${results.length} result(s) for "${query}":\n`];
    for (const r of results) {
      const at = r.address ? `, ${r.address}` : "";
      lines.push(`- **${r.id}** (${r.name}${at}): ${r.description ?? ""}`);
    }
    lines.push(CATALOG_GUIDANCE);
    return { content: textContent(lines.join("\n")), isError: false };
  } catch {
    return {
      content: textContent(`Failed to search the connector catalog for "${query}".`),
      isError: true,
    };
  }
}

/**
 * `search` scope=tools — rank installed tools by keyword over the identity's
 * full cross-workspace union. Returns matches as DATA only; never mutates the
 * active tool set.
 */
async function searchTools(
  runtime: Runtime | undefined,
  getRegistry: () => ToolRegistry,
  toolEligibilityCtx: ToolEligibilityContext | undefined,
  query: string,
  pluginCtx?: ManageConnectorsContext,
): Promise<ToolResult> {
  const found = await rankInstalledTools(runtime, getRegistry, toolEligibilityCtx, query);
  // A tool's instructions are one tool's whole answer: nothing is added to them.
  if (searchedRead(found) || found.isError) return found;
  // The caller's own plugins that are off here: named, never their tools, so
  // the model can ask for one (`src/tools/plugin-request.ts`).
  const offHere = pluginCtx ? await discoverUngrantedPlugins(pluginCtx, query) : [];
  if (offHere.length === 0) return found;
  // An empty tool search that names a plugin has found something, so it is
  // not marked non-advancing.
  const toolsText = found.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
  return {
    content: textContent(`${toolsText}\n\n${describeUngrantedPlugins(offHere)}`),
    structuredContent: {
      ...(found.structuredContent ?? {}),
      pluginsOffHere: offHere.map((p) => ({ name: p.serverName, displayName: p.displayName })),
    },
    isError: false,
  };
}

/**
 * How to call a match, told for the loop the search runs in. A runtime that
 * promotes tools (`promotesTools`) installs its promotion controls on the
 * request context for the length of its run (`EngineConfig.toolPromotion`), and
 * only there can `nb__manage_tools` promote. A run on any other runtime calls
 * it through the call tool. Outside
 * both (a client outside a run) a match is called directly.
 */
function callGuidance(): string {
  if (getRequestContext()?.callsUnlistedTools) return SEARCH_GUIDANCE;
  if (getRequestContext()?.toolPromotion === undefined) {
    return "\nCall a match directly by its name: every tool you may use is already offered to you.";
  }
  return "\nA match already in your tool list can be called directly. To call one that is not, activate it with nb__manage_tools first. Its schema reaches you on your next message, so promote and call in separate messages, never in the same one.";
}

/** The installed tools matching `query`, as `search` scope=tools reports them. */
async function rankInstalledTools(
  runtime: Runtime | undefined,
  getRegistry: () => ToolRegistry,
  toolEligibilityCtx: ToolEligibilityContext | undefined,
  query: string,
): Promise<ToolResult> {
  const q = query.toLowerCase().trim();
  // Identity-level discovery: search the identity's full
  // cross-workspace tool union (the aggregator), not just the
  // calling workspace. The aggregator namespaces nb__search per
  // workspace, so the model may invoke any workspace's copy — all
  // must see everything the identity can reach, else a tool
  // installed in another workspace (e.g. a CRM in a team workspace) is
  // invisible to this copy. Falls back to the current workspace
  // when there's no identity in scope (non-identity-bound paths).
  const discoverable = runtime
    ? await runtime.listDiscoverableTools()
    : await getRegistry().availableTools();
  const all = discoverable.filter(
    (t) => toolEligibilityCtx?.isToolEligible(t) ?? isModelVisible(t),
  );
  if (!q) return groupToolsBySource(all);
  if (getRequestContext()?.callsUnlistedTools) {
    const exact = all.find((t) => t.name === query.trim());
    if (exact) return searchedInstructions(exact, undefined);
  }
  const matches = rankToolSearchResults(all, q);
  if (matches.length === 0)
    // Mark non-advancing (out-of-band, via `_meta`) so repeated empty
    // searches trip the loop supervisor even as the model varies the
    // query each call — which otherwise yields a fresh fingerprint every
    // time and never trips.
    return {
      content: textContent(`No tools matched "${query}".`),
      isError: false,
      _meta: { [NON_ADVANCING_META_KEY]: true },
    };
  const shown = matches.slice(0, 10);
  // Return matches as DATA only — search never mutates the active tool
  // set. Tool definitions are wire position 0 (before system and
  // history), so adding one rewrites the whole cached prefix on the next
  // call. Promoting speculatively pays that rewrite for tools the model
  // may never call; instead the model activates a tool it commits to
  // using via nb__manage_tools — one append-only round-trip (reads the
  // warm prefix, writes a small delta) in place of a speculative
  // full-prefix rewrite. This result rides the message tail, the
  // cache-safe channel.
  const suffix = matches.length > shown.length ? ` (showing top ${shown.length})` : "";
  const lines = [`Found ${matches.length} tool(s) for "${query}"${suffix}:\n`];
  // One terse line per match — first line of the description, capped. The full
  // schema is surfaced only when the model activates a tool via
  // nb__manage_tools, so carrying full descriptions for every match here just
  // bloats each subsequent turn's context for tools the model won't call.
  for (const t of shown) {
    // First non-empty line, so a description that opens with a blank line
    // still renders text (not just the tool name). `find` can return
    // undefined, so the fallback is load-bearing.
    const desc = ((t.description ?? "").split("\n").find((l) => l.trim()) ?? "").trim();
    lines.push(`- **${t.name}**: ${desc.length > 100 ? `${desc.slice(0, 100)}…` : desc}`);
  }
  lines.push(callGuidance());
  return {
    content: textContent(lines.join("\n")),
    structuredContent: { tools: shown.map((t) => ({ name: t.name })) },
    isError: false,
  };
}
