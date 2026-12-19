import type { ReactA2uiComponentProps } from "@a2ui/react";
import type { ReactNode } from "react";

/**
 * The `Table` component: records as rows, under a header row. Every cell is
 * written as text, so a value that looks like markup is shown, not parsed.
 */

type Align = "left" | "center" | "right";

export interface TableColumn {
  key: string;
  label?: string;
  align?: Align;
}

interface TableProps {
  rows?: unknown;
  columns?: TableColumn[];
}

/** The most rows drawn. A longer array says how many it left out. */
export const MAX_TABLE_ROWS = 500;

type Row = Record<string, unknown>;

function isRow(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The records of a `rows` value: its object entries, in order. */
export function tableRows(rows: unknown): Row[] {
  return Array.isArray(rows) ? rows.filter(isRow) : [];
}

/** The columns to draw: the layout's, else one per key of the first row. */
export function tableColumns(columns: TableColumn[] | undefined, rows: Row[]): TableColumn[] {
  if (columns && columns.length > 0) return columns;
  const first = rows[0];
  return first ? Object.keys(first).map((key) => ({ key })) : [];
}

/** A cell's text. A nested value is written as JSON, an absent one as nothing. */
export function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

/** A column's alignment: the layout's, else right when every value it has is a number. */
export function columnAlign(column: TableColumn, rows: Row[]): Align {
  if (column.align) return column.align;
  const values = rows.map((row) => row[column.key]).filter((v) => v !== null && v !== undefined);
  return values.length > 0 && values.every((v) => typeof v === "number") ? "right" : "left";
}

export function TableView({ props }: ReactA2uiComponentProps<TableProps>): ReactNode {
  const rows = tableRows(props.rows);
  const columns = tableColumns(props.columns, rows);
  if (columns.length === 0) return <p className="nb-view-note">No rows.</p>;

  const aligns = columns.map((column) => columnAlign(column, rows));
  const shown = rows.slice(0, MAX_TABLE_ROWS);
  return (
    <div className="nb-table-wrap">
      <div className="nb-table-scroll">
        <table className="nb-table">
          <thead>
            <tr>
              {columns.map((column, c) => (
                <th key={column.key} scope="col" className={`nb-align-${aligns[c]}`}>
                  {column.label ?? column.key}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((row, r) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a record has no identity but its position, and the rows are replaced whole.
              <tr key={r}>
                {columns.map((column, c) => (
                  <td key={column.key} className={`nb-align-${aligns[c]}`}>
                    {cellText(row[column.key])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length === 0 ? <p className="nb-view-note">No rows.</p> : null}
      {rows.length > shown.length ? (
        <p className="nb-view-note">
          Showing the first {shown.length} of {rows.length} rows.
        </p>
      ) : null}
    </div>
  );
}
