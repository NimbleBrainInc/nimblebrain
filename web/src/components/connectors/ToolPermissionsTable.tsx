import { useEffect, useId, useState } from "react";
import {
  type ConnectorTool,
  listConnectorToolsWithPermissions,
  type PermissionScope,
  setConnectorPermissions,
  type ToolPolicy,
} from "../../api/client";

/** Human-readable message for a thrown value, whether or not it is an Error. */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Per-tool permission table for an installed connector. Reads every
 * tool the connector exposes (live `tools/list`) and pairs each with
 * a binary Allow / Disallow control. Bulk "Allow all" / "Disallow
 * all" sit in the section header for the I-just-want-everything-on /
 * everything-off cases.
 *
 * **`collapsible` starts it as one summary line** ("27 tools · all allowed").
 * A connector can expose dozens of tools, and listed in full they bury
 * everything after them on a page of sections; the summary says what matters
 * at a glance, and the list opens on demand. The bulk controls appear with it.
 * A host that is already a disclosure (a panel opened to show the tools)
 * leaves it off, so opening the panel shows the list.
 *
 * Defaults: tools without a recorded policy are treated as Allow.
 * The runtime gate at `ToolRegistry.execute` honors the same default,
 * so an empty permissions.json means "everything works." Trust-by-
 * default; users tighten when needed.
 *
 * Visual treatment is intentionally light — no surrounding box, just
 * row dividers — because this table is the longest scroll context on
 * a Configure page with 10+ tools. A heavy border made the page feel
 * walled off; lighter chrome lets it sit alongside the other sections.
 */
export function ToolPermissionsTable({
  serverName,
  scope,
  canManage,
  collapsible = false,
}: {
  serverName: string;
  /** Which connector's policy this table shows: the active workspace's install,
   *  or the viewer's personal connector (policy owned by their identity). */
  scope: PermissionScope;
  /** Whether the viewer may change policy. A workspace install's policy
   *  decides what the agent may call for every member, so the server
   *  admin-gates the write; read stays open, so a member can see what their
   *  agent is allowed to do. A personal connector's policy is the viewer's own. */
  canManage: boolean;
  /** Start as a summary line with a Show tools toggle, for a page where the
   *  list sits among other sections. */
  collapsible?: boolean;
}) {
  const [tools, setTools] = useState<ConnectorTool[]>([]);
  const [policies, setPolicies] = useState<Record<string, ToolPolicy>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [savingTool, setSavingTool] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [filter, setFilter] = useState("");
  const listId = useId();
  const open = !collapsible || expanded;

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        setLoading(true);
        setError(null);
        // One combined call fetches tools and permissions together; the
        // server runs the two reads in parallel, halving the table's
        // page-load REST traffic.
        const res = await listConnectorToolsWithPermissions(serverName, scope);
        if (cancelled) return;
        setTools(res.tools);
        setPolicies(res.permissions);
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        setError(errorMessage(err));
        setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [serverName, scope]);

  const policyFor = (toolName: string): ToolPolicy =>
    policies[toolName] === "disallow" ? "disallow" : "allow";

  const updatePolicy = async (toolName: string, next: ToolPolicy) => {
    setSavingTool(toolName);
    setError(null);
    const prev = policyFor(toolName);
    setPolicies((p) => ({ ...p, [toolName]: next }));
    try {
      await setConnectorPermissions(serverName, scope, { [toolName]: next });
    } catch (err) {
      setPolicies((p) => ({ ...p, [toolName]: prev }));
      setError(errorMessage(err));
    } finally {
      setSavingTool(null);
    }
  };

  const updateAll = async (next: ToolPolicy) => {
    setError(null);
    const all: Record<string, ToolPolicy> = {};
    for (const t of tools) all[t.name] = next;
    const prev = { ...policies };
    setPolicies(all);
    try {
      await setConnectorPermissions(serverName, scope, all);
    } catch (err) {
      setPolicies(prev);
      setError(errorMessage(err));
    }
  };

  // Stable header — present before / during / after load — so the
  // section heading doesn't pop in late and shift layout.
  const header = (
    <div className="flex items-start justify-between gap-3 flex-wrap">
      <div>
        <h2 className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">
          Tool permissions
        </h2>
        <p className="text-xs text-muted-foreground mt-1">
          {canManage
            ? "Choose which tools the agent can call."
            : "Which tools the agent can call. Workspace admins choose."}
        </p>
      </div>
      {tools.length > 0 && canManage && open && (
        <div className="flex items-center gap-3 text-xs text-muted-foreground">
          <button
            type="button"
            onClick={() => updateAll("allow")}
            className="hover:text-foreground hover:underline underline-offset-4"
          >
            Allow all
          </button>
          <span aria-hidden>·</span>
          <button
            type="button"
            onClick={() => updateAll("disallow")}
            className="hover:text-foreground hover:underline underline-offset-4"
          >
            Disallow all
          </button>
        </div>
      )}
    </div>
  );

  // Don't render the section when there are no tools to show. A
  // connector in `not_authenticated` (or any state without an
  // active source) returns empty tools — the hero already conveys
  // the "Not signed in / Configure" prompt; an empty Tool
  // permissions section adds noise. Same for genuine zero-tool
  // connectors (rare). After load, only render with content. A personal
  // connector has no hero, and its table opens on request, so it says why
  // the section is empty instead of vanishing.
  if (!loading && !error && tools.length === 0) {
    if (scope !== "identity") return null;
    return (
      <section className="space-y-3">
        {header}
        <p className="text-sm text-muted-foreground">
          No tools to show right now. If this connector should have tools, sign out and connect it
          again.
        </p>
      </section>
    );
  }

  if (loading) {
    return (
      <section className="space-y-3">
        {header}
        <p className="text-sm text-muted-foreground">Loading tools…</p>
      </section>
    );
  }

  if (error) {
    return (
      <section className="space-y-3">
        {header}
        <p className="text-sm text-destructive">Failed to load tools: {error}</p>
      </section>
    );
  }

  const blocked = tools.filter((t) => policyFor(t.name) === "disallow").length;
  const q = filter.trim().toLowerCase();
  const visibleTools = q
    ? tools.filter(
        (t) => t.name.toLowerCase().includes(q) || (t.description ?? "").toLowerCase().includes(q),
      )
    : tools;

  return (
    <section className="space-y-3">
      {header}
      {collapsible && (
        <div className="flex items-center justify-between gap-3">
          <p className="text-sm">{permissionSummary(tools.length, blocked)}</p>
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={listId}
            onClick={() => setExpanded((v) => !v)}
            className="text-xs text-muted-foreground hover:text-foreground hover:underline underline-offset-4"
          >
            {expanded ? "Hide tools" : "Show tools"}
          </button>
        </div>
      )}
      {open && (
        <>
          {tools.length > 8 && (
            <input
              type="search"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter tools"
              aria-label="Filter tools"
              className="h-8 w-full max-w-xs rounded-sm border border-border bg-transparent px-2.5 text-xs outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
            />
          )}
          <ul id={listId} className="border-t border-border/60">
            {visibleTools.map((tool) => (
              <ToolPermissionRow
                key={tool.name}
                tool={tool}
                policy={policyFor(tool.name)}
                saving={savingTool === tool.name}
                canManage={canManage}
                onSetPolicy={updatePolicy}
              />
            ))}
          </ul>
          {visibleTools.length === 0 && q && (
            <p className="py-3 text-xs text-muted-foreground">
              No tools match &ldquo;{filter}&rdquo;.
            </p>
          )}
        </>
      )}
    </section>
  );
}

/** "27 tools · all allowed", "27 tools · 3 disallowed", "1 tool · none allowed". */
export function permissionSummary(total: number, blocked: number): string {
  const count = `${total} ${total === 1 ? "tool" : "tools"}`;
  if (blocked === 0) return `${count} · all allowed`;
  if (blocked === total) return `${count} · none allowed`;
  return `${count} · ${blocked} disallowed`;
}

/**
 * One tool row: name, transient saving hint, a one-line summary, and the
 * Allow/Disallow toggle. Lives at module scope so its per-row conditionals
 * stay out of the table component's complexity budget.
 */
function ToolPermissionRow({
  tool,
  policy,
  saving,
  canManage,
  onSetPolicy,
}: {
  tool: ConnectorTool;
  policy: ToolPolicy;
  saving: boolean;
  canManage: boolean;
  onSetPolicy: (toolName: string, next: ToolPolicy) => void;
}) {
  const summary = summarizeToolDescription(tool.description);
  return (
    <li className="flex items-center justify-between gap-4 py-2.5 border-b border-border/60">
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          <span className="text-sm font-mono">{tool.name}</span>
          {saving && <span className="text-3xs text-muted-foreground">saving…</span>}
        </div>
        {summary && (
          <p className="text-xs text-muted-foreground mt-0.5 truncate" title={tool.description}>
            {summary}
          </p>
        )}
      </div>
      <PolicyToggle
        policy={policy}
        canManage={canManage}
        onAllow={() => onSetPolicy(tool.name, "allow")}
        onDisallow={() => onSetPolicy(tool.name, "disallow")}
      />
    </li>
  );
}

/**
 * Two icon buttons — Allow (✓) and Disallow (⊘) — with the active one
 * filled. Replaces the previous Allow/Disallow word buttons; on a
 * Configure page with 10+ tools the word version dominated the
 * right edge and made every row scream "interactive." Icons are quiet
 * by default and pop only when active.
 */
function PolicyToggle({
  policy,
  canManage,
  onAllow,
  onDisallow,
}: {
  policy: ToolPolicy;
  canManage: boolean;
  onAllow: () => void;
  onDisallow: () => void;
}) {
  return (
    <div className="flex items-center gap-1 shrink-0">
      <PolicyButton
        active={policy === "allow"}
        disabled={!canManage}
        onClick={onAllow}
        ariaLabel="Allow"
        variant="allow"
      />
      <PolicyButton
        active={policy === "disallow"}
        disabled={!canManage}
        onClick={onDisallow}
        ariaLabel="Disallow"
        variant="disallow"
      />
    </div>
  );
}

function PolicyButton({
  active,
  disabled,
  onClick,
  ariaLabel,
  variant,
}: {
  active: boolean;
  disabled: boolean;
  onClick: () => void;
  ariaLabel: string;
  variant: "allow" | "disallow";
}) {
  // Active states use the brand / destructive tints at low alpha so
  // they read as "selected" without screaming. Inactive is a quiet
  // outlined square that hovers to a muted fill — enough hint that
  // it's clickable.
  const activeCls =
    variant === "allow"
      ? "border-emerald-500/60 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
      : "border-rose-500/60 bg-rose-500/10 text-rose-600 dark:text-rose-400";
  const inactiveCls = "border-border text-muted-foreground hover:bg-muted hover:text-foreground";
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={disabled ? `${ariaLabel} — workspace admin required` : ariaLabel}
      aria-pressed={active}
      title={disabled ? "Workspace admin required" : ariaLabel}
      className={`h-7 w-7 flex items-center justify-center rounded border transition-colors ${
        active ? activeCls : inactiveCls
      } ${disabled ? "cursor-default opacity-70 hover:bg-transparent" : ""}`}
    >
      {variant === "allow" ? <CheckIcon /> : <DenyIcon />}
    </button>
  );
}

function CheckIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      <path
        d="M2.5 6.5L5 9L9.5 3.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
    </svg>
  );
}

function DenyIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      <circle cx="6" cy="6" r="4.5" stroke="currentColor" strokeWidth="1.4" fill="none" />
      <path d="M3 9L9 3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

/**
 * MCP tool descriptions are written for the LLM, not for humans —
 * many run hundreds of words with embedded `<example>` blocks, JSON
 * schemas, and bullet lists. For the Configure UI, render only the
 * first sentence (or first line), strip XML-ish tags, and let the
 * full description live in the row's `title` tooltip.
 */
function summarizeToolDescription(raw: string | undefined): string {
  if (!raw) return "";
  // Take the first paragraph (first blank line / first newline run).
  const firstChunk = raw.split(/\n{2,}|\r\n\r\n/)[0]?.split(/\n/)[0] ?? "";
  // Drop XML-ish tags so things like <example>...</example> don't leak.
  const stripped = firstChunk
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // First sentence — fall back to truncated chunk if no sentence break.
  const sentenceMatch = stripped.match(/^.+?[.!?](?:\s|$)/);
  const sentence = sentenceMatch ? sentenceMatch[0].trim() : stripped;
  return sentence.length > 140 ? `${sentence.slice(0, 140).trimEnd()}…` : sentence;
}
