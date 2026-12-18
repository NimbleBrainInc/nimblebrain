import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type {
  UsageBreakdownEntry,
  UsageToolCalls,
  UsageToolEntry,
} from "../../_generated/platform-schemas/usage";
import { callToolWithoutWorkspace } from "../../api/client";
import { parseToolResult } from "../../api/tool-result";
import {
  type ChartSeries,
  CostChart,
  type DayData,
  OVERFLOW_COLOR,
} from "../../components/charts/CostChart";
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import { Select } from "../../components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../../components/ui/table";
import { formatTokens, formatUsd } from "../../lib/format";
import { Section, SettingsDashboardPage } from "./components";
import type { DeletedWorkspace } from "./OrgDeletedWorkspacesTab";
import {
  addDecimalStrings,
  type DateRange,
  DIMENSION_OPTIONS,
  dimensionName,
  formatCurrencyAmount,
  formatNumber,
  formatQuantity,
  type LabelDimension,
  labelKeyOf,
  ORIGIN_LABELS,
  RANGE_OPTIONS,
  type RangePreset,
  resolveRangePreset,
  shortModel,
  TOOL_DIMENSION_OPTIONS,
  type ToolDimension,
  totalTokenCount,
  UNLABELLED,
  type UsageDimension,
  type UsageReport,
  UsageTotalsCards,
  withLabelOptions,
} from "./usage-shared";

// ── Org usage / audit ────────────────────────────────────────────────
//
// Usage is per-call and tenant-wide: the ledger line carries the user and the
// workspace it was spent under, so the org surface can slice by either. One
// usage read per filter change asks the backend for the chosen dimension, the
// day series split by that dimension (for the stacked chart), and the origin
// split (for the chat / task cards) in one scan.
//
// The report returns ids. The user and workspace rosters resolve them to
// names here. A deleted workspace keeps its name until it is purged; an id no list
// knows (a deleted user, or a purged workspace) is shown raw
// so the row stays auditable.

interface UserRow {
  id: string;
  email: string;
  displayName: string;
}

interface WorkspaceRow {
  id: string;
  name: string;
}

/** Everything the page needs to turn a breakdown key into a label. */
export interface UsageLabels {
  users: Map<string, UserRow>;
  workspaces: Map<string, WorkspaceRow>;
  /** Deleted workspaces' names, by id, until they are purged. */
  deletedWorkspaces: Map<string, string>;
}

/** The filter bar's state. `"all"` means the filter is not applied. */
export interface UsageFilterState {
  workspaceId: string;
  userId: string;
  model: string;
  range: RangePreset;
  custom: DateRange;
  groupBy: UsageDimension;
  /** How the tool usage table is grouped. Set from the tool section, not the filter bar. */
  toolGroupBy: ToolDimension;
}

const ALL = "all";

/** Series drawn in their own colour; the rest fold into "Other". Matches the chart palette. */
const MAX_SERIES = 5;

/** A breakdown key as a person reads it, with a secondary line when there is one. */
export function labelFor(
  dimension: UsageDimension,
  key: string,
  labels: UsageLabels,
): { name: string; detail: string | null } {
  // A label row is its value; lines without the label share the row keyed "".
  if (labelKeyOf(dimension) !== undefined) {
    return { name: key === "" ? UNLABELLED : key, detail: null };
  }
  switch (dimension) {
    case "user": {
      const u = labels.users.get(key);
      return u ? { name: u.displayName, detail: u.email } : { name: key, detail: null };
    }
    case "workspace": {
      const w = labels.workspaces.get(key);
      if (w) return { name: w.name, detail: null };
      return { name: labels.deletedWorkspaces.get(key) ?? key, detail: "Deleted workspace" };
    }
    case "origin":
      return { name: ORIGIN_LABELS[key] ?? key, detail: null };
    case "model":
      return { name: shortModel(key), detail: null };
    default:
      return { name: key, detail: null };
  }
}

/** The dimension the report is asked for: a label dimension is `label`, with its key beside it. */
function reportDimension<D extends string>(dimension: D): Exclude<D, LabelDimension> | "label" {
  return labelKeyOf(dimension as UsageDimension) !== undefined
    ? "label"
    : (dimension as Exclude<D, LabelDimension>);
}

/** The effective window for the current filters, or null while a custom range is invalid. */
export function rangeFor(filters: UsageFilterState, now?: Date): DateRange | null {
  if (filters.range !== "custom") return resolveRangePreset(filters.range, now);
  const { from, to } = filters.custom;
  return from && to && from <= to ? { from, to } : null;
}

/** The `usage__report` arguments for a filter state and window. */
export function reportArgs(filters: UsageFilterState, range: DateRange) {
  const groupBy = reportDimension(filters.groupBy);
  const labelKey = labelKeyOf(filters.groupBy);
  const toolLabelKey = labelKeyOf(filters.toolGroupBy);
  return {
    scope: "org" as const,
    from: range.from,
    to: range.to,
    groupBy: [...new Set<typeof groupBy | "day">([groupBy, "day", "origin"])],
    stackBy: groupBy,
    ...(labelKey !== undefined ? { labelKey } : {}),
    toolGroupBy: reportDimension(filters.toolGroupBy),
    ...(toolLabelKey !== undefined ? { toolLabelKey } : {}),
    ...(filters.workspaceId !== ALL ? { workspaceId: filters.workspaceId } : {}),
    ...(filters.userId !== ALL ? { userId: filters.userId } : {}),
    ...(filters.model !== ALL ? { model: filters.model } : {}),
  };
}

export function OrgUsageTab() {
  const [filters, setFilters] = useState<UsageFilterState>(() => ({
    workspaceId: ALL,
    userId: ALL,
    model: ALL,
    range: "mtd",
    custom: resolveRangePreset("custom"),
    groupBy: "model",
    toolGroupBy: "server",
  }));
  const [report, setReport] = useState<UsageReport | null>(null);
  // The dimension `report` was fetched for. The body renders by this, not by
  // the filter: a refetch keeps the last report on screen, and its breakdowns
  // and day stacks are keyed by the dimension it was asked for.
  const [reportGroupBy, setReportGroupBy] = useState<UsageDimension>("model");
  const [reportToolGroupBy, setReportToolGroupBy] = useState<ToolDimension>("server");
  const [labels, setLabels] = useState<UsageLabels>({
    users: new Map(),
    workspaces: new Map(),
    deletedWorkspaces: new Map(),
  });
  // The model list the filter offers. Taken from a report with no model
  // filter, so choosing a model does not shrink the list to that one model.
  const [models, setModels] = useState<string[]>([]);
  // The run label keys the pickers offer, from the latest report.
  const [labelKeys, setLabelKeys] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestSeq = useRef(0);

  const range = rangeFor(filters);

  // The rosters do not depend on the filters, so they load once.
  useEffect(() => {
    let cancelled = false;
    Promise.all([
      callToolWithoutWorkspace("nb", "manage_users", { action: "list" }).catch(() => null),
      callToolWithoutWorkspace("nb", "manage_workspaces", { action: "list" }).catch(() => null),
      callToolWithoutWorkspace("nb", "manage_workspaces", { action: "list_deleted" }).catch(
        () => null,
      ),
    ]).then(([usersRes, workspacesRes, deletedRes]) => {
      if (cancelled) return;
      const users = usersRes ? (parseToolResult<{ users: UserRow[] }>(usersRes).users ?? []) : [];
      const workspaces = workspacesRes
        ? (parseToolResult<{ workspaces: WorkspaceRow[] }>(workspacesRes).workspaces ?? [])
        : [];
      const deleted = deletedRes
        ? (parseToolResult<{ deleted: DeletedWorkspace[] }>(deletedRes).deleted ?? [])
        : [];
      setLabels({
        users: new Map(users.map((u) => [u.id, u])),
        workspaces: new Map(workspaces.map((w) => [w.id, w])),
        deletedWorkspaces: new Map(
          deleted.flatMap((a) =>
            a.workspaceId && a.workspaceName ? [[a.workspaceId, a.workspaceName] as const] : [],
          ),
        ),
      });
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // The page's own dimensions ride with the arguments: a label dimension is
  // sent as `label`, and the body renders by the key it names.
  const argsKey = range
    ? JSON.stringify({
        args: reportArgs(filters, range),
        groupBy: filters.groupBy,
        toolGroupBy: filters.toolGroupBy,
      })
    : null;

  useEffect(() => {
    if (!argsKey) return;
    // Only the latest request may land: a slow response for an old filter
    // must not overwrite the report for the current one.
    const seq = ++requestSeq.current;
    const { args, groupBy, toolGroupBy } = JSON.parse(argsKey) as {
      args: ReturnType<typeof reportArgs>;
      groupBy: UsageDimension;
      toolGroupBy: ToolDimension;
    };
    setLoading(true);
    setError(null);
    callToolWithoutWorkspace("usage", "report", args)
      .then((res) => {
        if (seq !== requestSeq.current) return;
        const next = parseToolResult<UsageReport>(res);
        setReport(next);
        setReportGroupBy(groupBy);
        setReportToolGroupBy(toolGroupBy);
        setLabelKeys(next.labelKeys);
        if (args.model === undefined) setModels(next.models.map((m) => m.model));
      })
      .catch((err: unknown) => {
        if (seq !== requestSeq.current) return;
        setError(err instanceof Error ? err.message : "Failed to load usage data.");
        setReport(null);
      })
      .finally(() => {
        if (seq === requestSeq.current) setLoading(false);
      });
  }, [argsKey]);

  return (
    <SettingsDashboardPage
      title="Usage"
      description="Token consumption and cost across the organization. All dates are UTC."
      controls={
        <UsageFilterBar
          filters={filters}
          onChange={setFilters}
          labels={labels}
          models={models}
          labelKeys={labelKeys}
        />
      }
      // Only the first load blanks the page; a refetch keeps the last report
      // on screen so changing a filter does not flash the whole body.
      loading={loading && !report}
      loadingMessage="Loading usage data..."
      loadError={error}
    >
      {report ? (
        <OrgUsageBody
          report={report}
          labels={labels}
          groupBy={reportGroupBy}
          toolGroupBy={reportToolGroupBy}
          selectedToolGroupBy={filters.toolGroupBy}
          labelKeys={labelKeys}
          onToolGroupByChange={(toolGroupBy) => setFilters((f) => ({ ...f, toolGroupBy }))}
        />
      ) : null}
    </SettingsDashboardPage>
  );
}

/** Exported for the render test in web/src/__tests__/usage-totals-cards.test.tsx. */
export function UsageFilterBar({
  filters,
  onChange,
  labels,
  models,
  labelKeys = [],
}: {
  filters: UsageFilterState;
  onChange: (next: UsageFilterState) => void;
  labels: UsageLabels;
  models: string[];
  /** The run label keys in the report, each offered as a dimension. */
  labelKeys?: readonly string[];
}) {
  const set = <K extends keyof UsageFilterState>(key: K, value: UsageFilterState[K]) =>
    onChange({ ...filters, [key]: value });

  const workspaces = [...labels.workspaces.values()].sort((a, b) => a.name.localeCompare(b.name));
  const users = [...labels.users.values()].sort((a, b) =>
    a.displayName.localeCompare(b.displayName),
  );
  // The selected model stays offered even when the remembered list lacks it.
  const modelOptions =
    filters.model !== ALL && !models.includes(filters.model) ? [filters.model, ...models] : models;
  const customInvalid =
    filters.range === "custom" && rangeFor(filters) === null
      ? "The start date must be on or before the end date."
      : null;

  return (
    <div className="@container">
      <div className="grid grid-cols-2 gap-3 @3xl:grid-cols-5">
        <FilterField label="Workspace" id="usage-filter-workspace">
          <Select
            id="usage-filter-workspace"
            value={filters.workspaceId}
            onChange={(e) => set("workspaceId", e.target.value)}
          >
            <option value={ALL}>All workspaces</option>
            {workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </Select>
        </FilterField>
        <FilterField label="Range" id="usage-filter-range">
          <Select
            id="usage-filter-range"
            value={filters.range}
            onChange={(e) => set("range", e.target.value as RangePreset)}
          >
            {RANGE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </Select>
        </FilterField>
        <FilterField label="User" id="usage-filter-user">
          <Select
            id="usage-filter-user"
            value={filters.userId}
            onChange={(e) => set("userId", e.target.value)}
          >
            <option value={ALL}>All users</option>
            {users.map((u) => (
              <option key={u.id} value={u.id}>
                {u.displayName}
              </option>
            ))}
          </Select>
        </FilterField>
        <FilterField label="Model" id="usage-filter-model">
          <Select
            id="usage-filter-model"
            value={filters.model}
            onChange={(e) => set("model", e.target.value)}
          >
            <option value={ALL}>All models</option>
            {modelOptions.map((m) => (
              <option key={m} value={m}>
                {shortModel(m)}
              </option>
            ))}
          </Select>
        </FilterField>
        <FilterField label="Group by" id="usage-filter-group">
          <Select
            id="usage-filter-group"
            value={filters.groupBy}
            onChange={(e) => set("groupBy", e.target.value as UsageDimension)}
          >
            {withLabelOptions(DIMENSION_OPTIONS, labelKeys, filters.groupBy).map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </Select>
        </FilterField>
      </div>
      {filters.range === "custom" ? (
        <div className="mt-3 grid grid-cols-2 gap-3 @3xl:grid-cols-5">
          <FilterField label="From (UTC)" id="usage-filter-from">
            <Input
              id="usage-filter-from"
              type="date"
              value={filters.custom.from}
              max={filters.custom.to || undefined}
              aria-invalid={customInvalid ? true : undefined}
              onChange={(e) => set("custom", { ...filters.custom, from: e.target.value })}
            />
          </FilterField>
          <FilterField label="To (UTC)" id="usage-filter-to">
            <Input
              id="usage-filter-to"
              type="date"
              value={filters.custom.to}
              min={filters.custom.from || undefined}
              aria-invalid={customInvalid ? true : undefined}
              onChange={(e) => set("custom", { ...filters.custom, to: e.target.value })}
            />
          </FilterField>
          {customInvalid ? (
            <p role="alert" className="col-span-2 self-end text-xs text-destructive">
              {customInvalid}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function FilterField({ label, id, children }: { label: string; id: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id} className="text-xs text-muted-foreground">
        {label}
      </Label>
      {children}
    </div>
  );
}

/**
 * The chart's series for a dimension: the costliest keys each get a colour.
 * Past {@link MAX_SERIES} keys, the top `MAX_SERIES - 1` keep theirs and the
 * rest fold into one muted "Other", so the legend stays readable and no spend
 * drops out of the bars. Exported for the test in
 * web/src/__tests__/usage-totals-cards.test.tsx.
 */
export function seriesFor(
  dimension: UsageDimension,
  rows: UsageBreakdownEntry[],
  labels: UsageLabels,
): ChartSeries[] {
  const ranked = rows.filter((r) => r.cost.total > 0).sort((a, b) => b.cost.total - a.cost.total);
  const named = ranked.length > MAX_SERIES ? ranked.slice(0, MAX_SERIES - 1) : ranked;
  const namedKeys = new Set(named.map((r) => r.key));
  const series: ChartSeries[] = named.map((r) => ({
    key: r.key,
    label: labelFor(dimension, r.key, labels).name,
    value: (d: DayData) => d.stack?.[r.key] ?? 0,
  }));
  if (named.length < ranked.length) {
    series.push({
      key: "__other__",
      label: "Other",
      color: OVERFLOW_COLOR,
      value: (d: DayData) =>
        Object.entries(d.stack ?? {})
          .filter(([k]) => !namedKeys.has(k))
          .reduce((sum, [, v]) => sum + v, 0),
    });
  }
  return series;
}

/** Exported for the render test in web/src/__tests__/usage-totals-cards.test.tsx. */
export function OrgUsageBody({
  report,
  labels,
  groupBy,
  toolGroupBy = "server",
  selectedToolGroupBy = toolGroupBy,
  labelKeys = [],
  onToolGroupByChange = () => {},
}: {
  report: UsageReport;
  labels: UsageLabels;
  groupBy: UsageDimension;
  /** The tool dimension `report` was fetched for, which its `tools` rows are keyed by. */
  toolGroupBy?: ToolDimension;
  /** The tool dimension the picker shows, ahead of a refetch landing. */
  selectedToolGroupBy?: ToolDimension;
  /** The run label keys the tool picker offers. */
  labelKeys?: readonly string[];
  onToolGroupByChange?: (next: ToolDimension) => void;
}) {
  const hasActivity = report.totals.llmCalls > 0;
  const rows = report.breakdowns[reportDimension(groupBy)] ?? [];
  const dayBreakdown = report.breakdowns.day ?? [];
  const dimensionLabel = dimensionName(groupBy, DIMENSION_OPTIONS);
  const series = useMemo(() => seriesFor(groupBy, rows, labels), [groupBy, rows, labels]);

  // Sorted by cost descending — the audit question is "where is the money going."
  const tableRows = [...rows].sort((a, b) => b.cost.total - a.cost.total);
  const truncated = report.truncatedBreakdowns?.[reportDimension(groupBy)];

  return (
    <div className="space-y-6">
      <UsageTotalsCards totals={report.totals} byOrigin={report.breakdowns.origin} />

      {hasActivity ? (
        <Section title={`Daily cost by ${dimensionLabel.toLowerCase()}`} flush>
          <CostChart data={dayBreakdown} series={series} />
        </Section>
      ) : null}

      <Section title={`By ${dimensionLabel.toLowerCase()}`}>
        {!hasActivity ? (
          <p className="text-sm text-muted-foreground">No usage data for this period.</p>
        ) : (
          <>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{dimensionLabel}</TableHead>
                  <TableHead className="text-right">Tokens</TableHead>
                  <TableHead className="text-right">Cost</TableHead>
                  <TableHead className="text-right">LLM Calls</TableHead>
                  <TableHead className="text-right">
                    {(report.totals.runs ?? 0) > 0 ? "Sessions" : "Conversations"}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {tableRows.map((row) => {
                  const { name, detail } = labelFor(groupBy, row.key, labels);
                  return (
                    <TableRow key={row.key}>
                      <TableCell>
                        <div className={groupBy === "model" ? "font-mono text-xs" : "font-medium"}>
                          {name}
                        </div>
                        {detail ? (
                          <div className="text-xs text-muted-foreground">{detail}</div>
                        ) : null}
                      </TableCell>
                      <TableCell className="text-right">
                        {formatTokens(totalTokenCount(row.tokens))}
                      </TableCell>
                      {/*
                        Marked, not silently zeroed: an all-unpriced row reads
                        $0.00 otherwise, which is the same "spend looks free"
                        failure the totals card exists to prevent, one row down.
                      */}
                      <TableCell className="text-right">
                        {formatUsd(row.cost.total)}
                        {(row.unpricedCalls ?? 0) > 0 ? (
                          <span className="ml-1 text-xs text-muted-foreground">
                            +{formatNumber(row.unpricedCalls ?? 0)} unpriced
                          </span>
                        ) : null}
                      </TableCell>
                      <TableCell className="text-right">{formatNumber(row.llmCalls)}</TableCell>
                      {/*
                        Chats plus task runs. The aggregator keeps them
                        apart on the row for the same reason the totals do — a
                        run is not a conversation — and the column sums them so
                        it stops under-reporting a row whose spend is mostly
                        tasks.
                      */}
                      <TableCell className="text-right">
                        {formatNumber(row.conversations + (row.runs ?? 0))}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
            {truncated ? (
              <p className="mt-2 text-xs text-muted-foreground">
                Showing the {formatNumber(truncated.returned)} costliest of{" "}
                {formatNumber(truncated.total)}.
              </p>
            ) : null}
          </>
        )}
      </Section>

      <ToolUsageSection
        calls={report.calls}
        tools={report.tools}
        servers={report.servers}
        labels={labels}
        groupBy={toolGroupBy}
        selected={selectedToolGroupBy}
        labelKeys={labelKeys}
        onGroupByChange={onToolGroupByChange}
      />
    </div>
  );
}

// ── Tool usage (ADR-0084) ────────────────────────────────────────────
//
// Every connector call, whether or not its server reports usage, then what the
// calls reported using, as the servers reported it. Quantities are in each
// meter's own unit, so nothing here adds quantities across rows: only reported
// costs are totalled, per currency, beside how many entries had none.

/** Whether a calls row's usage is known: every call reported, some did, or none did. */
export function usageReportedLabel(row: Pick<UsageToolCalls, "calls" | "reported">): string {
  if (row.reported === 0) return "Not reported";
  return row.reported >= row.calls ? "Yes" : "Partly";
}

/** A tool row's group key as a person reads it. */
export function toolKeyLabel(
  dimension: ToolDimension,
  key: string | null | undefined,
  labels: UsageLabels,
): { name: string; detail: string | null } {
  if (key == null) {
    return {
      name: labelKeyOf(dimension) !== undefined ? UNLABELLED : "Unattributed",
      detail: null,
    };
  }
  switch (dimension) {
    case "workspace":
    case "user":
    case "origin":
      return labelFor(dimension, key, labels);
    default:
      return { name: key, detail: null };
  }
}

/**
 * The reported cost per currency across the rows, each summed exactly, and how
 * many entries reported none. Rows partition the entries, so summing their
 * costs counts each entry once.
 */
export function toolCostTotals(tools: UsageToolEntry[]): {
  costs: { amount: string; unit: string }[];
  unpriced: number;
} {
  const byCurrency = new Map<string, string>();
  let unpriced = 0;
  for (const row of tools) {
    unpriced += row.unpricedEntries;
    if (!row.cost) continue;
    const sum = byCurrency.get(row.cost.unit);
    byCurrency.set(row.cost.unit, sum ? addDecimalStrings(sum, row.cost.amount) : row.cost.amount);
  }
  const costs = [...byCurrency]
    .map(([unit, amount]) => ({ amount, unit }))
    .sort((a, b) => a.unit.localeCompare(b.unit));
  return { costs, unpriced };
}

/** Exported for the render test in web/src/__tests__/usage-totals-cards.test.tsx. */
export function ToolUsageSection({
  calls,
  tools,
  servers,
  labels,
  groupBy,
  selected,
  labelKeys = [],
  onGroupByChange,
}: {
  calls: UsageToolCalls[];
  tools: UsageToolEntry[];
  servers: UsageReport["servers"];
  labels: UsageLabels;
  /** The dimension `tools` is keyed by. */
  groupBy: ToolDimension;
  /** The dimension the picker shows. */
  selected: ToolDimension;
  /** The run label keys the picker offers, each as a dimension. */
  labelKeys?: readonly string[];
  onGroupByChange: (next: ToolDimension) => void;
}) {
  const dimensionLabel = dimensionName(groupBy, TOOL_DIMENSION_OPTIONS);
  // Grouped by server or meter, the key is already a column of its own.
  const keyColumn = groupBy !== "server" && groupBy !== "meter";

  return (
    <Section
      title="Tool usage"
      action={
        <div className="flex items-center gap-2">
          <Label
            htmlFor="usage-tool-group"
            className="whitespace-nowrap text-xs text-muted-foreground"
          >
            Group by
          </Label>
          <Select
            id="usage-tool-group"
            value={selected}
            onChange={(e) => onGroupByChange(e.target.value as ToolDimension)}
          >
            {withLabelOptions(TOOL_DIMENSION_OPTIONS, labelKeys, selected).map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </Select>
        </div>
      }
    >
      {calls.length === 0 && servers.length === 0 ? (
        <p className="text-sm text-muted-foreground">No connector calls in this period.</p>
      ) : null}
      {calls.length > 0 ? (
        <ToolCallsTable
          calls={calls}
          labels={labels}
          groupBy={groupBy}
          dimensionLabel={keyColumn ? dimensionLabel : null}
        />
      ) : null}
      {servers.length === 0 ? null : (
        <div className={calls.length > 0 ? "mt-6" : undefined}>
          <Table>
            <TableHeader>
              <TableRow>
                {keyColumn ? <TableHead>{dimensionLabel}</TableHead> : null}
                <TableHead>Server</TableHead>
                <TableHead>Meter</TableHead>
                <TableHead className="text-right">Quantity</TableHead>
                <TableHead className="text-right">Cost</TableHead>
                <TableHead className="text-right">Unpriced</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {tools.map((row) => (
                <ToolUsageRow
                  key={JSON.stringify([
                    row.key ?? null,
                    row.server,
                    row.meter,
                    row.unit,
                    row.cost?.unit ?? null,
                  ])}
                  row={row}
                  label={keyColumn ? toolKeyLabel(groupBy, row.key, labels) : null}
                />
              ))}
            </TableBody>
          </Table>
          <ToolUsageCost tools={tools} />
        </div>
      )}
    </Section>
  );
}

/** Calls per server: how many, how many failed, and whether they reported usage. */
function ToolCallsTable({
  calls,
  labels,
  groupBy,
  dimensionLabel,
}: {
  calls: UsageToolCalls[];
  labels: UsageLabels;
  groupBy: ToolDimension;
  /** The group key's column heading, or null when the key has no column. */
  dimensionLabel: string | null;
}) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          {dimensionLabel ? <TableHead>{dimensionLabel}</TableHead> : null}
          <TableHead>Server</TableHead>
          <TableHead className="text-right">Calls</TableHead>
          <TableHead className="text-right">Failed</TableHead>
          <TableHead className="text-right">Usage reported</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {calls.map((row) => {
          const label = dimensionLabel ? toolKeyLabel(groupBy, row.key, labels) : null;
          return (
            <TableRow key={JSON.stringify([row.key ?? null, row.server])}>
              {label ? (
                <TableCell>
                  <div className={row.key == null ? "text-muted-foreground" : "font-medium"}>
                    {label.name}
                  </div>
                  {label.detail ? (
                    <div className="text-xs text-muted-foreground">{label.detail}</div>
                  ) : null}
                </TableCell>
              ) : null}
              <TableCell className="font-mono text-xs">{row.server}</TableCell>
              <TableCell className="text-right tabular-nums">{formatNumber(row.calls)}</TableCell>
              <TableCell className="text-right tabular-nums">{formatNumber(row.failed)}</TableCell>
              <TableCell className="text-right">{usageReportedLabel(row)}</TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

/** One tool row. `label` is the group key's cell, or null when the key has no column. */
function ToolUsageRow({
  row,
  label,
}: {
  row: UsageToolEntry;
  label: { name: string; detail: string | null } | null;
}) {
  return (
    <TableRow>
      {label ? (
        <TableCell>
          <div className={row.key == null ? "text-muted-foreground" : "font-medium"}>
            {label.name}
          </div>
          {label.detail ? (
            <div className="text-xs text-muted-foreground">{label.detail}</div>
          ) : null}
        </TableCell>
      ) : null}
      <TableCell className="font-mono text-xs">{row.server}</TableCell>
      <TableCell className="font-mono text-xs">{row.meter}</TableCell>
      <TableCell className="text-right tabular-nums">
        {formatQuantity(row.quantity, row.unit)}
      </TableCell>
      <TableCell className="text-right tabular-nums">
        {row.cost ? (
          formatCurrencyAmount(row.cost.amount, row.cost.unit)
        ) : (
          <span className="text-muted-foreground">—</span>
        )}
      </TableCell>
      <TableCell className="text-right tabular-nums">{formatNumber(row.unpricedEntries)}</TableCell>
    </TableRow>
  );
}

/** The reported cost, totalled per currency. Shown only when a provider reported one. */
function ToolUsageCost({ tools }: { tools: UsageToolEntry[] }) {
  const { costs } = toolCostTotals(tools);
  if (costs.length === 0) return null;
  return (
    <p className="mt-2 text-xs text-muted-foreground">
      Reported cost: {costs.map((c) => formatCurrencyAmount(c.amount, c.unit)).join(" · ")}
    </p>
  );
}
