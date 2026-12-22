import { CALL_TOOL, SEARCH_DESCRIPTION } from "../execution/call-tool.ts";
import { DEFAULT_MAX_DIRECT_TOOLS } from "../limits.ts";
import { isModelVisible, type ToolSchema } from "../run/types.ts";
import type { Skill } from "../skills/types.ts";
import { toolNameMatchesPattern } from "./tool-pattern.ts";

/**
 * Choosing a tool's surface — the three resting places.
 *
 * Two orthogonal axes govern any tool:
 *   - AUTHORITY — who may invoke it (member/admin). Enforced in the
 *     handler and by role visibility; NOT this file's concern.
 *   - DRIVER — what surface decides to call it: the agent *reasoning* about a
 *     capability, or a deterministic *UI affordance* a human clicks. This is
 *     the axis that decides where a tool lands below.
 *
 * By how the agent relates to a tool, it belongs in exactly one of:
 *   1. KERNEL-DIRECT — hot; turns call it often enough that sending it on every
 *      call costs less than finding it when needed. Full schema in the
 *      always-cached prefix. The set is named, not derived: {@link DIRECT_KERNEL_TOOLS}.
 *   2. CALLED THROUGH `nb__call_tool` — the agent needs it only occasionally.
 *      Discovered via `nb__search`, or named at the end of the prompt when a
 *      message makes it likely ({@link suggestedTools}), and called by name
 *      through the call tool, so it stays OUT of the prefix (ADR-0080).
 *   3. APP-ONLY — the agent NEVER legitimately calls it; it's a UI-driven
 *      affordance the web shell or a view invokes by name (settings/admin ops:
 *      `manage_*`, `set_model_config`, `briefing`, `skills__set_status`).
 *      Declare the MCP Apps `_meta.ui.visibility: ["app"]` — stripped from EVERY listing that reaches a
 *      model: the chat tool list ({@link callToolSurface}), `nb__search`, the `/mcp`
 *      `tools/list`, and the invalid-name recovery hint (`ToolRegistry.searchTools`);
 *      the tool projection also refuses a call to it. Only the CALL paths stay open —
 *      `/v1/workspaces/:wsId/tools/call`,
 *      `/v1/tools/call` (a tool that works with no workspace) and `/mcp` `tools/call`
 *      still dispatch by name, which is how the web shell and views
 *      reach it. A connector's tool that declares the same visibility is held to
 *      the same rule. Feature gating (`isToolEnabled`) and role visibility
 *      (`isToolVisibleToRole`) are independent filters layered on top, not
 *      substitutes for this one.
 *
 * Two rules keep this honest:
 *   - A new `nb__*`/identity tool DEFAULTS to called through the call tool. Add it to
 *     {@link DIRECT_KERNEL_TOOLS} only when turns call it often: every direct
 *     schema rides every model call, which is how a surface accretes cost.
 *   - ONE TOOL, ONE AUDIENCE. App-only visibility is honest only when the WHOLE tool is
 *     UI-driven. A tool that straddles agent + UI use is mis-sized: split it,
 *     don't flag the aggregate.
 */
const SYSTEM_TOOL_PREFIX = "nb__";

/** A tool is a system tool if its name starts with `nb__`. */
function isSystemTool(t: ToolSchema): boolean {
  return t.name.startsWith(SYSTEM_TOOL_PREFIX);
}

/**
 * The kernel tools sent in full on every call (ADR-0066). A tool is here because
 * turns call it often, never because of who owns its data: an identity source's
 * tool (`files`/`conversations`/`tasks`) is held to the same test as an `nb__`
 * one. The task tools reach a turn through the task-authoring skill's
 * `allowed-tools` when its triggers match, and `files__read` reaches a
 * conversation once it holds an attachment ({@link FILES_READ}). Every other
 * kernel tool is called through the call tool.
 *
 * `nb__request_plugin` is the one held here for when it is called rather than
 * how often: the model asks in the message that reads an `nb__search` result
 * naming the plugin, and through the call tool its first call would be held
 * for its schema, a round trip before the person sees the question.
 */
const DIRECT_KERNEL_TOOLS: ReadonlySet<string> = new Set([
  "nb__use_skill",
  "nb__status",
  "nb__search",
  "nb__request_plugin",
  // Showing something is the host's core verb, and a model that has not been
  // sent this tool answers "I can't open that" instead of searching for it.
  "nb__open_app",
]);

/**
 * The tool an attachment's text names for reading the rest of a file. A
 * conversation that holds an attachment keeps it within reach from then on,
 * named in the per-turn head.
 */
export const FILES_READ = "files__read";

/** A tool is a KERNEL tool, surfaced DIRECT, when it is in {@link DIRECT_KERNEL_TOOLS}. */
function isKernelTool(t: ToolSchema): boolean {
  return DIRECT_KERNEL_TOOLS.has(t.name);
}

/**
 * The list of a run, which reaches its other tools through the call tool: the
 * direct kernel tools and the call tool, sorted by name. It depends on nothing a message changes (the app in focus, a matched
 * skill, the tools already called), so the front of the prompt stays the same
 * for the life of a conversation (ADR-0080).
 *
 * A run that declares its own `allowedTools` (a task) also gets the tools that
 * list names, when they fit the direct-tool budget
 * ({@link DEFAULT_MAX_DIRECT_TOOLS}). The declaration is fixed for the whole run, so the list still is.
 */
export function callToolSurface(
  allTools: ToolSchema[],
  config: { requestAllowedTools?: string[]; maxDirectTools?: number } = {},
): ToolSchema[] {
  const patterns = config.requestAllowedTools;
  const allowed = (t: ToolSchema) =>
    !patterns || isSystemTool(t) || patterns.some((p) => matchToolPattern(t.name, p));
  const listable = (t: ToolSchema) => isModelVisible(t) && allowed(t);
  const kernel = allTools.filter((t) => isKernelTool(t) && listable(t));
  const named = patterns
    ? allTools.filter(
        (t) =>
          !isKernelTool(t) &&
          !isSystemTool(t) &&
          listable(t) &&
          patterns.some((p) => matchToolPattern(t.name, p)),
      )
    : [];
  const budget = config.maxDirectTools ?? DEFAULT_MAX_DIRECT_TOOLS;
  const direct = kernel.length + named.length <= budget ? [...kernel, ...named] : kernel;
  return [...direct, CALL_TOOL]
    .map((t) => (t.name === "nb__search" ? { ...t, description: SEARCH_DESCRIPTION } : t))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * The tools a message makes likely and the run's list does not hold: those of
 * the app in focus, then those a matched skill allows, then `carried`, the ones
 * the conversation keeps within reach (`files__read` once it holds an
 * attachment). Their names go at the end of the prompt, where they change
 * nothing before them.
 */
export function suggestedTools(
  allTools: ToolSchema[],
  matchedSkill: Skill | null,
  focusedServerName: string | undefined,
  served: readonly ToolSchema[],
  carried: readonly string[] = [],
): string[] {
  const listed = new Set(served.map((t) => t.name));
  const candidates = allTools.filter((t) => isModelVisible(t) && !listed.has(t.name));
  const focused = focusedServerName
    ? candidates.filter((t) => t.name.startsWith(`${focusedServerName}__`))
    : [];
  const globs = matchedSkill?.manifest.allowedTools ?? [];
  const matched = candidates.filter((t) => globs.some((glob) => matchToolPattern(t.name, glob)));
  const kept = candidates.filter((t) => carried.includes(t.name));
  return [...new Set([...focused, ...matched, ...kept].map((t) => t.name))];
}

/**
 * Filter tools by allowed-tools patterns from a skill.
 * Supports exact match and glob patterns (e.g., "leadgen__*").
 */
export function filterTools(tools: ToolSchema[], patterns: string[]): ToolSchema[] {
  if (patterns.length === 0) return tools;
  return tools.filter((tool) => patterns.some((pattern) => matchToolPattern(tool.name, pattern)));
}

function matchToolPattern(toolName: string, pattern: string): boolean {
  return toolNameMatchesPattern(toolName, pattern);
}
