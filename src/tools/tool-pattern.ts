/**
 * The single site where a tool-name glob is matched.
 *
 * `skill.allowedTools`, `request.allowedTools` (`surfacing.ts`) and
 * `skill.toolAffinity` (`select.ts`) read the same on-disk skill manifest
 * against the same tool names, so they share one matcher: two matchers over one
 * manifest drift, and the drift silently stops a skill from loading.
 *
 * The `my_` personal-connector marker is part of the name and is matched
 * literally. It is the only thing separating the caller's own account from a
 * same-named workspace source, so `gmail__*` does not reach `my_gmail__send`.
 */
import { CALL_TOOL_NAME } from "../execution/call-tool.ts";

/**
 * Whether `toolName` matches `pattern`.
 *
 * Supports `*` (everything), a `<source>__*` prefix glob, a `*__<suffix>` suffix
 * glob, embedded `*`, and exact match. Anything else falls through to exact
 * match, so an unsupported shape selects only its literal self rather than
 * silently widening.
 */
export function toolNameMatchesPattern(toolName: string, pattern: string): boolean {
  if (pattern === "") return false;

  if (pattern === "*") return true;
  if (!pattern.includes("*")) return toolName === pattern;

  // Glob → anchored regex. Escape everything with meaning in a regex except the
  // `*` we are implementing, so a pattern containing e.g. `.` matches literally.
  const regex = new RegExp(
    `^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`,
  );
  return regex.test(toolName);
}

/**
 * The tools a run limited to `allowedTools` reaches whatever its list says:
 * search, activation and the call tool, which are how it finds and reaches the
 * tools it is allowed (the tool named inside a call is still held to the list), and the skill catalog's loader, which only reads guidance the
 * workspace already offers every run. Every other `nb__` tool reads or changes
 * something beyond those (a connector's resources, the owner's preferences), so
 * it passes only when the list names it.
 */
const RUN_DISCOVERY_TOOLS: ReadonlySet<string> = new Set([
  "nb__search",
  "nb__manage_tools",
  CALL_TOOL_NAME,
  "nb__use_skill",
]);

/** Whether a run limited to `allowedTools` may reach `toolName`. */
export function isToolAllowedForRun(toolName: string, allowedTools: string[]): boolean {
  if (RUN_DISCOVERY_TOOLS.has(toolName)) return true;
  return allowedTools.some((pattern) => toolNameMatchesPattern(toolName, pattern));
}

/**
 * What an unattended run may reach by its lists: a tool matching a glob in `allowedTools` (the
 * work's) and one in `consentedTools` (its owner's run consent), of each list that is present;
 * undefined when neither is, which narrows nothing. So the work narrows what its owner
 * consented to and never widens it, whatever either list's globs look like.
 */
export function runToolFilter(input: {
  allowedTools?: string[];
  consentedTools?: string[];
}): ((toolName: string) => boolean) | undefined {
  const lists = [input.allowedTools, input.consentedTools].filter(
    (list): list is string[] => list !== undefined,
  );
  if (lists.length === 0) return undefined;
  return (toolName) => lists.every((list) => isToolAllowedForRun(toolName, list));
}

/**
 * The `allowedTools` entries that match none of `toolNames`, in list order. An
 * entry naming a discovery tool always matches, since a run reaches those
 * whatever its list says.
 */
export function unmatchedAllowedTools(
  allowedTools: readonly string[],
  toolNames: readonly string[],
): string[] {
  return allowedTools.filter(
    (pattern) =>
      !RUN_DISCOVERY_TOOLS.has(pattern) &&
      !toolNames.some((name) => toolNameMatchesPattern(name, pattern)),
  );
}
