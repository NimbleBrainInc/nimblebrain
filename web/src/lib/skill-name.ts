/** Words a skill's name spells in lowercase and a reader expects in capitals. */
const INITIALISMS = new Set([
  "ai",
  "api",
  "crm",
  "csat",
  "css",
  "csv",
  "db",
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
 * Product names a skill's name spells in lowercase, as their owners write them.
 * Only those that a capital first letter does not already get right.
 */
const PRODUCT_NAMES = new Map([
  ["github", "GitHub"],
  ["googlecalendar", "Google Calendar"],
  ["googledocs", "Google Docs"],
  ["googledrive", "Google Drive"],
  ["googlesheets", "Google Sheets"],
  ["googleslides", "Google Slides"],
  ["heyreach", "HeyReach"],
  ["hubspot", "HubSpot"],
  ["linkedin", "LinkedIn"],
  ["paypal", "PayPal"],
  ["posthog", "PostHog"],
  ["quickbooks", "QuickBooks"],
  ["whatsapp", "WhatsApp"],
]);

/**
 * A skill's name as a reader sees it: `meeting-recaps` reads "Meeting recaps",
 * `qa-rubric` "QA rubric", `github-direct` "GitHub direct".
 *
 * A skill's stored name is an identifier: lowercase words joined by hyphens
 * (`SKILL_NAME_PATTERN`), and it is what links, lookups and tool calls use, so
 * this is for display only. The name a plugin's skill loads under also carries
 * where it came from, as `plugin:<address>:<name>`, `connector:<server>:<name>`
 * or `my_<server>:<name>`; that is said beside it (`PluginLabel`), so only the
 * last part, the skill's own name, is shown. A server may publish skills at
 * paths (`billing/usage`), and the path is what tells two apart, so it stays:
 * "Billing / Usage". A name in any other form is shown as it is.
 */
export function skillDisplayName(name: string): string {
  const own = name.replace(/^(?:(?:plugin|connector):|my_)[^:]+:/, "");
  const parts = own.split("/");
  if (!parts.every((p) => /^[a-z0-9]+(-[a-z0-9]+)*$/.test(p))) return name;
  return parts.map(asWords).join(" / ");
}

function asWords(name: string): string {
  const words = name
    .split("-")
    .map((w) => PRODUCT_NAMES.get(w) ?? (INITIALISMS.has(w) ? w.toUpperCase() : w));
  const text = words.join(" ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * What a skill's author wrote about it, or undefined when that only repeats its
 * name: a skill created with no description stores its name as one.
 */
export function ownDescription(skill: { name: string; description?: string }): string | undefined {
  const text = skill.description?.trim();
  if (!text || text === skill.name || text === skillDisplayName(skill.name)) return undefined;
  return text;
}

/**
 * The plugin that brought a skill, as a reader sees it, from the name the skill
 * loads under when it is bound to none of its plugin's servers
 * (`plugin:<plugin>@<catalog>:<name>`), or undefined for any other name. A
 * recorded name keeps it after the plugin is removed. A listed plugin has a
 * better name, its own (`PluginLabel`).
 */
export function pluginNameInSkillName(name: string): string | undefined {
  const plugin = /^plugin:([^@:]+)@[^:]+:.+$/.exec(name)?.[1];
  return plugin ? skillDisplayName(plugin) : undefined;
}
