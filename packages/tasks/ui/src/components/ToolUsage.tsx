import { moneyText, toolUsageLine } from "../lib/tool-usage.ts";
import type { ToolUsageRow } from "../types.ts";

/** What tool calls reported using, one line per row; nothing when there is none. */
export function ToolUsageList({ rows, compact }: { rows?: ToolUsageRow[]; compact?: boolean }) {
  if (!rows?.length) return null;
  return (
    <div className={compact ? "tool-usage tool-usage-compact" : "tool-usage"}>
      <h3 className="sub-heading">Tool usage</h3>
      <ul className="tool-usage-list">
        {rows.map((row) => (
          <li key={`${row.server}\u0000${row.meter}\u0000${row.unit}\u0000${row.cost?.unit ?? ""}`}>
            <span>{toolUsageLine(row)}</span>
            {row.cost && <span className="tool-usage-cost">{moneyText(row.cost)}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}
