import { useEffect, useId, useMemo, useState } from "react";
import { Streamdown } from "streamdown";
import type { PluginSkill } from "../../_generated/platform-schemas/plugins";
import { approxTokens } from "../../_generated/skill-tokens";
import {
  type ConnectorOverlaySkill,
  listConnectorSkills,
  type PublishedConnectorSkill,
  readConnectorSkill,
} from "../../api/client";
import { formatTokenCount, pluginSkillLoadsText } from "../../lib/skill-display";
import { linkSafety, rehypePlugins } from "../../lib/streamdown-config";
import { cn } from "../../lib/utils";
import { EmptyState, InlineError, Section } from "./components";

/**
 * One skill a connector contributes, in the shape this section renders: a
 * curated overlay or a skill the server publishes. Both are keyed by server and
 * name, which is how `read_bound_skill` addresses them.
 */
export interface ConnectorSkillRowData {
  server: string;
  name: string;
  description?: string;
  kind: "overlay" | "published";
  /** When it reaches the model, in the reader's words (`pluginSkillLoadsText`). */
  loads: string;
  /** Facts shown under the body: priority, triggers, URI, provenance. */
  details: string[];
  /** An overlay's provenance: `plugin:<address>:<skill>` for one a plugin installed. */
  source?: string;
  /**
   * Set on a skill its plugin lists that the connection holds no copy of. A
   * connection holds one overlay per name, so another plugin's skill of the
   * same name stands in its place. It shows by name, with nothing to read.
   */
  absent?: true;
}

/**
 * The rows for one workspace's connector skills, grouped by server in name
 * order. An overlay is delivered once into the conversation on the first call
 * to a tool it is bound to; a published skill loads as the runtime's own
 * mechanism verdict says. `servers` are the plugin's whose page this is, so
 * its tools are named by their short names.
 */
export function connectorSkillGroups(
  data: {
    overlays: ConnectorOverlaySkill[];
    published: PublishedConnectorSkill[];
  },
  servers: readonly string[],
): Array<{ server: string; skills: ConnectorSkillRowData[] }> {
  const rows: ConnectorSkillRowData[] = [
    ...data.overlays.map(
      (o): ConnectorSkillRowData => ({
        server: o.server,
        name: o.name,
        ...(o.description ? { description: o.description } : {}),
        kind: "overlay",
        loads: pluginSkillLoadsText({ overlay: true, toolAffinity: o.toolAffinity }, servers) ?? "",
        details: ["curated overlay", ...(o.source ? [o.source] : [])],
        ...(o.source ? { source: o.source } : {}),
      }),
    ),
    ...data.published.map(
      (p): ConnectorSkillRowData => ({
        server: p.server,
        name: p.name,
        description: p.description,
        kind: "published",
        loads:
          pluginSkillLoadsText(
            {
              loading: { mechanism: p.mechanism },
              toolAffinity: p.toolAffinity,
              triggers: p.triggers,
            },
            servers,
          ) ?? p.loadingStrategy,
        details: [
          `priority ${p.priority}`,
          ...(p.triggers?.length ? [`triggers ${p.triggers.map((t) => `"${t}"`).join(", ")}`] : []),
          p.uri,
        ],
      }),
    ),
  ];
  const byServer = new Map<string, ConnectorSkillRowData[]>();
  for (const row of rows) {
    const list = byServer.get(row.server) ?? [];
    list.push(row);
    byServer.set(row.server, list);
  }
  return [...byServer.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([server, skills]) => ({
      server,
      skills: skills.sort((a, b) => a.name.localeCompare(b.name)),
    }));
}

type BodyState =
  | { status: "loading" }
  | { status: "ok"; body: string }
  | { status: "error"; message: string };

const rowKey = (row: { server: string; name: string }) => `${row.server}\u0000${row.name}`;

/**
 * A plugin's skills, on its page: the skills the plugin's `servers` put into
 * the agent's context, read-only. They ship with the server, so the only thing
 * to do here is read them. Every read names the workspace it was opened on.
 */
export function ConnectorSkillsSection({
  workspaceId,
  servers,
  skills,
  address,
  hideHeading = false,
}: {
  workspaceId: string;
  servers: readonly string[];
  /**
   * The plugin's skills as its listing names them. Given, only these are
   * shown: a connection two plugins share holds each one's skills, and a
   * plugin's page reads its own.
   */
  skills?: readonly Pick<PluginSkill, "name" | "kind" | "serverName">[];
  /**
   * The plugin's address, when a record names it. Given, a listed overlay is
   * read only from the copy whose provenance names this plugin.
   */
  address?: string | undefined;
  /** Omit the redundant "Skills" heading when rendered inside a tab already titled Skills. */
  hideHeading?: boolean;
}) {
  const serverKey = servers.join("\u0000");
  const [groups, setGroups] = useState<ReturnType<typeof connectorSkillGroups> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [bodies, setBodies] = useState<Record<string, BodyState>>({});

  useEffect(() => {
    let cancelled = false;
    listConnectorSkills(workspaceId)
      .then((data) => {
        if (cancelled) return;
        const only = serverKey.split("\u0000");
        setGroups(connectorSkillGroups(data, only).filter((g) => only.includes(g.server)));
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Failed to load connector skills.");
        setGroups([]);
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceId, serverKey]);

  const shown = useMemo(() => {
    if (!groups || !skills || error) return groups;
    const stored = groups.flatMap((g) => g.skills);
    // The store keys an overlay by server and name, so the copy under a listed
    // name is this plugin's only when its provenance names the plugin: the
    // address is what stands between `plugin:` and the last colon.
    const own = (row: ConnectorSkillRowData) => {
      if (row.kind === "published" || !address) return true;
      const skill = row.source?.slice(row.source.lastIndexOf(":") + 1);
      return row.source === `plugin:${address}:${skill}`;
    };
    return serverKey
      .split("\u0000")
      .sort((a, b) => a.localeCompare(b))
      .map((server) => ({
        server,
        skills: skills
          .filter((s) => s.serverName === server && s.kind !== "unbound")
          .map((s): ConnectorSkillRowData => {
            const kind = s.kind === "published" ? "published" : "overlay";
            const copy = stored.find(
              (r) => r.server === server && r.name === s.name && r.kind === kind && own(r),
            );
            return copy ?? { server, name: s.name, kind, loads: "", details: [], absent: true };
          })
          .sort((a, b) => a.name.localeCompare(b.name)),
      }))
      .filter((g) => g.skills.length > 0);
  }, [groups, skills, address, serverKey, error]);

  const openRow = useMemo(
    () => groups?.flatMap((g) => g.skills).find((s) => rowKey(s) === openKey) ?? null,
    [groups, openKey],
  );
  const needsBody = openKey !== null && bodies[openKey]?.status !== "ok";

  // Fetch a body when its row opens and none is loaded yet. A read cut short
  // by closing the row, or one that failed, runs again on the next open; a
  // read that lands after the row closed or the section unmounted is dropped.
  useEffect(() => {
    if (!openRow || !openKey || !needsBody) return;
    let cancelled = false;
    const key = openKey;
    setBodies((prev) => ({ ...prev, [key]: { status: "loading" } }));
    readConnectorSkill(workspaceId, openRow.server, openRow.name)
      .then(({ body }) => {
        if (!cancelled) setBodies((prev) => ({ ...prev, [key]: { status: "ok", body } }));
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const message = err instanceof Error ? err.message : "Failed to read the skill.";
        setBodies((prev) => ({ ...prev, [key]: { status: "error", message } }));
      });
    return () => {
      cancelled = true;
    };
  }, [openKey, openRow, workspaceId, needsBody]);

  const multiServer = (shown?.length ?? 0) > 1;
  const content = (
    <div className="space-y-4">
      {hideHeading && (
        <p className="text-xs text-muted-foreground">
          Read-only guidance this plugin puts into the agent&apos;s context when its tools run.
        </p>
      )}
      {shown === null && <p className="py-2 text-sm text-muted-foreground">Loading…</p>}
      {error && <InlineError message={error} />}
      {shown !== null && !error && shown.length === 0 && (
        <EmptyState message="This plugin brings no skills." />
      )}
      {shown !== null && shown.length > 0 && (
        <div className="space-y-5">
          {shown.map((group) => (
            <div key={group.server}>
              {multiServer && (
                <h4 className="pb-2 font-mono text-2xs font-medium text-muted-foreground">
                  {group.server}
                </h4>
              )}
              <ul className="border-t border-border/60 divide-y divide-border/60">
                {group.skills.map((row) => {
                  const key = rowKey(row);
                  return (
                    <ConnectorSkillRow
                      key={key}
                      row={row}
                      expanded={openKey === key}
                      body={openKey === key ? bodies[key] : undefined}
                      onToggle={() => setOpenKey((prev) => (prev === key ? null : key))}
                    />
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  if (hideHeading) return <section aria-label="Skills">{content}</section>;

  return (
    <Section
      flush
      title="Skills"
      description="Guidance this plugin puts into the agent's context. It ships with the plugin, so it is read-only here."
    >
      {content}
    </Section>
  );
}

function ConnectorSkillRow({
  row,
  expanded,
  body,
  onToggle,
}: {
  row: ConnectorSkillRowData;
  expanded: boolean;
  body: BodyState | undefined;
  onToggle: () => void;
}) {
  const bodyId = useId();
  if (row.absent) {
    return <li className="py-3 text-sm font-medium leading-snug text-foreground">{row.name}</li>;
  }
  return (
    <li>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        aria-controls={bodyId}
        className={cn(
          "group flex w-full min-w-0 items-baseline justify-between gap-4 py-3 text-left transition-colors",
          "focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2",
        )}
      >
        <span className="min-w-0 flex-1 space-y-1">
          <span className="block text-sm font-medium leading-snug text-foreground group-hover:text-primary transition-colors">
            {row.name}
          </span>
          {row.description && (
            <span className="block text-xs leading-relaxed text-muted-foreground">
              {row.description}
            </span>
          )}
          <span
            title={row.loads}
            className="block truncate text-xs text-muted-foreground"
            data-testid="connector-skill-loads"
          >
            {row.loads}
          </span>
        </span>
        <span className="shrink-0 text-xs text-muted-foreground group-hover:text-foreground">
          {expanded ? "Close" : "Read"}
        </span>
      </button>
      {expanded && (
        <div id={bodyId} className="pb-4 pt-1">
          {body?.status === "loading" && <p className="text-xs text-muted-foreground">Loading…</p>}
          {body?.status === "error" && <InlineError message={body.message} />}
          {body?.status === "ok" && (
            <div className="max-w-prose text-sm text-foreground/80">
              <Streamdown
                className="streamdown-container"
                linkSafety={linkSafety}
                rehypePlugins={rehypePlugins}
              >
                {body.body}
              </Streamdown>
            </div>
          )}
          <div className="mt-3 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {body?.status === "ok" && (
              <span>~{formatTokenCount(approxTokens(body.body))} tokens</span>
            )}
            {row.details.map((d) => (
              <span key={d} className={d.includes("://") ? "font-mono" : undefined}>
                {d}
              </span>
            ))}
          </div>
        </div>
      )}
    </li>
  );
}
