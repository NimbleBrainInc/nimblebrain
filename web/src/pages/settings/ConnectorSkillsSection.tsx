import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Streamdown } from "streamdown";
import { approxTokens } from "../../_generated/skill-tokens";
import {
  type ConnectorOverlaySkill,
  listConnectorSkills,
  type PublishedConnectorSkill,
  readConnectorSkill,
} from "../../api/client";
import { formatTokenCount, pluginSkillLoadsText } from "../../lib/skill-display";
import { skillDisplayName } from "../../lib/skill-name";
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

/** A skill's body as read, and how far past the delivery limit it runs when it does. */
export interface SkillBody {
  body: string;
  /**
   * Set when the body is longer than the platform delivers: the characters
   * past the limit. Its last sections are cut when the skill loads.
   */
  overLimitBy?: number;
}

type BodyState =
  | { status: "loading" }
  | ({ status: "ok" } & SkillBody)
  | { status: "error"; message: string };

const rowKey = (row: { server: string; name: string }) => `${row.server}\u0000${row.name}`;

/**
 * One open row among `rows` and its body, read when the row opens. A body is
 * good only for the listing it was read under: when `rows` is replaced (a
 * refresh after an update, which may have replaced the skill), the open row is
 * read again, and a closed one on its next open. The earlier body stays up
 * until the new one lands, so a refresh that changed nothing shows no gap. A
 * read cut short by closing the row, or one that failed, runs again on the
 * next open; a read that lands after the row closed or the list unmounted is
 * dropped.
 */
export function useSkillBodies<R>(
  rows: readonly R[] | null,
  keyOf: (row: R) => string,
  read: (row: R) => Promise<SkillBody>,
): { openKey: string | null; body: BodyState | undefined; toggle: (key: string) => void } {
  const [openKey, setOpenKey] = useState<string | null>(null);
  // Each body with the listing it was read under. A Map, since a key is a
  // skill's name and a plain object would answer `constructor` with its own.
  const [bodies, setBodies] = useState<
    ReadonlyMap<string, { state: BodyState; readFor: readonly R[] | null }>
  >(new Map());
  // The caller's functions are new each render; the read uses the latest.
  const fns = useRef({ keyOf, read });
  fns.current = { keyOf, read };

  const openRow = useMemo(
    () => rows?.find((r) => fns.current.keyOf(r) === openKey) ?? null,
    [rows, openKey],
  );
  const held = openKey ? bodies.get(openKey) : undefined;
  const current = held?.state.status === "ok" && held.readFor === rows;

  useEffect(() => {
    if (!openRow || !openKey || current) return;
    let cancelled = false;
    const key = openKey;
    const settle = (state: BodyState) => {
      if (!cancelled) setBodies((prev) => new Map(prev).set(key, { state, readFor: rows }));
    };
    setBodies((prev) =>
      prev.get(key)?.state.status === "ok"
        ? prev
        : new Map(prev).set(key, { state: { status: "loading" }, readFor: rows }),
    );
    fns.current
      .read(openRow)
      .then((body) => settle({ status: "ok", ...body }))
      .catch((err: unknown) =>
        settle({
          status: "error",
          message: err instanceof Error ? err.message : "Failed to read the skill.",
        }),
      );
    return () => {
      cancelled = true;
    };
  }, [openKey, openRow, current, rows]);

  return {
    openKey,
    body: held?.state,
    toggle: (key) => setOpenKey((prev) => (prev === key ? null : key)),
  };
}

/**
 * A plugin's skills, on its page: every skill the plugin's `servers` put into
 * the agent's context, read-only. They ship with the server, so the only thing
 * to do here is read them. Every read names the workspace it was opened on.
 */
export function ConnectorSkillsSection({
  workspaceId,
  servers,
  hideHeading = false,
}: {
  workspaceId: string;
  servers: readonly string[];
  /** Omit the redundant "Skills" heading when rendered inside a tab already titled Skills. */
  hideHeading?: boolean;
}) {
  const serverKey = servers.join("\u0000");
  const [groups, setGroups] = useState<ReturnType<typeof connectorSkillGroups> | null>(null);
  const [error, setError] = useState<string | null>(null);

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

  const rows = useMemo(() => groups?.flatMap((g) => g.skills) ?? null, [groups]);
  const { openKey, body, toggle } = useSkillBodies(rows, rowKey, (row) =>
    readConnectorSkill(workspaceId, row.server, row.name).then((read) => ({ body: read.body })),
  );

  const multiServer = (groups?.length ?? 0) > 1;
  const content = (
    <div className="space-y-4">
      {hideHeading && (
        <p className="text-xs text-muted-foreground">
          Read-only guidance this plugin puts into the agent&apos;s context when its tools run.
        </p>
      )}
      {groups === null && <p className="py-2 text-sm text-muted-foreground">Loading…</p>}
      {error && <InlineError message={error} />}
      {groups !== null && !error && groups.length === 0 && (
        <EmptyState message="This plugin brings no skills." />
      )}
      {groups !== null && groups.length > 0 && (
        <div className="space-y-5">
          {groups.map((group) => (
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
                    <SkillReadRow
                      key={key}
                      row={row}
                      expanded={openKey === key}
                      body={openKey === key ? body : undefined}
                      onToggle={() => toggle(key)}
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

/**
 * One read-only skill: its name, description and when it loads, opening to its
 * body with its token cost and `details`. A body longer than the platform
 * delivers says so in place of a cost, since its last sections never load.
 */
export function SkillReadRow({
  row,
  expanded,
  body,
  onToggle,
  testId,
}: {
  row: Pick<ConnectorSkillRowData, "name" | "description" | "loads" | "details">;
  expanded: boolean;
  body: BodyState | undefined;
  onToggle: () => void;
  testId?: string;
}) {
  const bodyId = useId();
  return (
    <li data-testid={testId} data-skill-name={row.name}>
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
            {skillDisplayName(row.name)}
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
            {body?.status === "ok" &&
              (body.overLimitBy ? (
                <span data-testid="skill-over-limit">
                  {body.overLimitBy.toLocaleString()} characters past the limit: its last sections
                  are cut when it loads
                </span>
              ) : (
                <span>~{formatTokenCount(approxTokens(body.body))} tokens</span>
              ))}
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
