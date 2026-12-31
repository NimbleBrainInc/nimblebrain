/** Words a skill's name spells in lowercase and a reader expects in capitals. */
const INITIALISMS = new Set([
  "ai",
  "api",
  "crm",
  "csat",
  "css",
  "csv",
  "faq",
  "hr",
  "html",
  "json",
  "kb",
  "kpi",
  "mcp",
  "okr",
  "pdf",
  "pr",
  "qa",
  "roi",
  "seo",
  "sla",
  "sql",
  "ui",
  "url",
  "ux",
  "vip",
]);

/**
 * A skill's name as a reader sees it: `meeting-recaps` reads "Meeting recaps",
 * `qa-rubric` "QA rubric".
 *
 * A skill's stored name is an identifier: lowercase words joined by hyphens
 * (`SKILL_NAME_PATTERN`), and it is what links, lookups and tool calls use, so
 * this is for display only. The name a plugin's skill loads under also carries
 * where it came from, as `plugin:<address>:<name>`, `connector:<server>:<name>`
 * or `my_<server>:<name>`; that is said beside it (`PluginLabel`), so only the
 * last part, the skill's own name, is shown. A name in any other form is shown
 * as it is.
 */
export function skillDisplayName(name: string): string {
  const own = name.slice(name.lastIndexOf(":") + 1);
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(own)) return name;
  const words = own.split("-").map((w) => (INITIALISMS.has(w) ? w.toUpperCase() : w));
  const text = words.join(" ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}
