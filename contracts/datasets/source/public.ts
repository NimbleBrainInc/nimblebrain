/**
 * The public tools' schemas: the TypeBox authoring source for the `$defs`
 * entries of every tool `contract.ts` marks public.
 *
 * `contracts/scripts/emit-contracts.ts` turns this file into the published
 * document (`schemas/contracts/datasets/v1/contract.json`), and `--check` fails
 * when the committed document differs. Nothing at runtime imports this file.
 *
 * Scope and principal are never arguments: they are carried by the call's host
 * context (CONTRACT.md §2). Outputs are open: a client ignores a field it does
 * not know.
 */

import { type TSchema, Type } from "@sinclair/typebox";

const Nullable = <T extends TSchema>(t: T, options: { description?: string } = {}) =>
  Type.Union([t, Type.Null()], options);

/** A bare `files://<id>` URI, with the files contract's id grammar. */
export const FILE_URI_PATTERN = "^files://[a-z0-9][a-z0-9_-]{0,63}$";

/** The most tables one query reads. */
export const MAX_TABLES = 5;
/** The most rows one query answers (CONTRACT.md §4). */
export const MAX_ROWS = 200;
/** The longest SQL text a query takes. */
const MAX_SQL = 20_000;

const FileUri = () =>
  Type.String({
    pattern: FILE_URI_PATTERN,
    description: "The file holding the table: files://<id>.",
  });

const Sheet = () =>
  Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 255,
      description: "A workbook's sheet, by name. The first when absent.",
    }),
  );

const HeaderRow = () =>
  Type.Optional(
    Type.Integer({
      minimum: 0,
      description:
        "The file's row holding the column names, counted from 1; 0 when no row does. Found when absent: pass it only to correct the one describe answers.",
    }),
  );

/** A string that is one of `values`: a closed set the caller chooses from. */
function StringEnum<T extends string>(values: readonly T[], options: { description?: string }) {
  return Type.Unsafe<T>({ type: "string", enum: [...values], ...options });
}

/** The tables one statement reads, each under the name the SQL uses. */
const Tables = () =>
  Type.Array(
    Type.Object({
      name: Type.String({
        pattern: "^[a-z][a-z0-9_]{0,31}$",
        description: "The name the SQL reads this table by. Unique in the call.",
      }),
      file: FileUri(),
      sheet: Sheet(),
      headerRow: HeaderRow(),
    }),
    { minItems: 1, maxItems: MAX_TABLES, description: "The tables the SQL reads." },
  );

const Sql = (description: string) => Type.String({ minLength: 1, maxLength: MAX_SQL, description });

/** Each table a statement read, with the rows it was read with. */
const TablesRead = () =>
  Type.Array(
    Type.Object({
      name: Type.String(),
      rows: Type.Integer({ minimum: 0, description: "The rows the table was read with." }),
    }),
  );

/** The most columns one chart draws as measures (CONTRACT.md §4). */
export const MAX_MEASURES = 4;

const ResultColumn = (description: string) =>
  Type.String({ minLength: 1, maxLength: 255, description });

const Cells = (description: string) =>
  Type.Array(Nullable(Type.String()), {
    description: `${description} One value per column, in the order of columns; a long one is cut, ending in "…".`,
  });

const SampleRow = Type.Object({
  row: Type.Integer({
    minimum: 0,
    description: "The row's place in the table, from 0: what a query reads as rowid.",
  }),
  cells: Cells("The row's cells."),
});

/** Every public tool: name → input and output schema. */
export const PUBLIC_SCHEMAS = {
  describe: {
    input: Type.Object({ file: FileUri(), sheet: Sheet(), headerRow: HeaderRow() }),
    output: Type.Object({
      file: Type.String({ description: "The file read: files://<id>." }),
      sheet: Nullable(Type.String(), {
        description: "The sheet read; null for a delimited file.",
      }),
      sheets: Type.Array(
        Type.Object({
          name: Type.String(),
          rows: Type.Integer({
            minimum: 0,
            description: "Its rows below the header row found for it.",
          }),
        }),
        { description: "Every sheet of a workbook, in its order; empty for a delimited file." },
      ),
      headerRow: Type.Integer({
        minimum: 0,
        description:
          "The file's row the column names were read from, counted from 1; 0 when none was.",
      }),
      rows: Type.Integer({ minimum: 0, description: "The table's rows, below the header row." }),
      columns: Type.Array(
        Type.Object({
          name: Type.String({ description: "The name a query uses, quoted as an identifier." }),
          looksLike: Type.String({
            description:
              "What most of its values look like. Advice, not a type: every cell is text. Known values: number, date, text, empty. Any other is unknown.",
          }),
          formats: Type.Optional(
            Type.Array(Type.String(), {
              description:
                "For a date, the strptime formats that read it best. More than one means the values do not say which is meant (day or month first).",
            }),
          ),
          filled: Type.Integer({ minimum: 0, description: "Rows with a value." }),
          distinct: Type.Integer({ minimum: 0, description: "Different values." }),
          examples: Type.Array(Type.String(), {
            description:
              "Values from the column: for a number or a date, one of each way its values are written, the commonest first; otherwise the commonest values.",
          }),
        }),
      ),
      columnsOmitted: Type.Optional(
        Type.Integer({
          minimum: 1,
          description: "How many columns, from the last, this answer leaves out for its size.",
        }),
      ),
      firstRows: Type.Array(SampleRow),
      lastRows: Type.Array(SampleRow),
      oddRows: Type.Array(SampleRow, {
        description:
          "Rows that look like headings, subtotals or totals, not records: the first of them. They are in the table, so a sum counts them unless the query leaves them out.",
      }),
      oddRowCount: Type.Integer({ minimum: 0, description: "How many such rows there are." }),
      dialect: Type.String({
        description: "The SQL dialect query accepts. Known values: duckdb. Any other is unknown.",
      }),
    }),
  },
  query: {
    input: Type.Object({
      tables: Tables(),
      sql: Sql(
        "One SELECT over the named tables. Every column is text: cast what you compute with.",
      ),
    }),
    output: Type.Object({
      columns: Type.Array(Type.String(), { description: "The result's column names, in order." }),
      rows: Type.Array(Type.Array(Nullable(Type.String())), {
        maxItems: MAX_ROWS,
        description: "The result's rows: one value per column, as text.",
      }),
      rowCount: Type.Integer({ minimum: 0, description: "The rows answered here." }),
      truncated: Type.Boolean({ description: "Whether the result had more rows than these." }),
      tables: TablesRead(),
    }),
  },
  chart: {
    input: Type.Object({
      tables: Tables(),
      sql: Sql(
        "One SELECT over the named tables, whose result is drawn: a row per mark, in the order to draw them. Cast each y column to a number.",
      ),
      mark: StringEnum(["bar", "line", "point"] as const, {
        description:
          "bar: a bar per row. line: a line through the rows. point: a point per row, a scatter plot when every x is a number.",
      }),
      x: ResultColumn(
        "The result column along the horizontal axis: a category, a date or a period. Drawn in the result's order.",
      ),
      y: Type.Array(ResultColumn("A result column of numbers."), {
        minItems: 1,
        maxItems: MAX_MEASURES,
        description:
          "The result columns drawn against the vertical axis. More than one draws each as its own series.",
      }),
      series: Type.Optional(
        ResultColumn(
          "A result column that splits one y into a series per value, for a result with a row per x and series. Only with one y.",
        ),
      ),
      title: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 120,
          description: "The chart's heading. Written from the columns when absent.",
        }),
      ),
    }),
    output: Type.Object({
      title: Type.String({ description: "The chart's heading." }),
      columns: Type.Array(Type.String(), { description: "The result's column names, in order." }),
      rowCount: Type.Integer({ minimum: 0, description: "The rows drawn." }),
      truncated: Type.Boolean({ description: "Whether the result had more rows than these." }),
      tables: TablesRead(),
      view: Type.Object(
        {},
        {
          description:
            "What the tool's layout draws, holding the result's rows. Its shape is the implementation's: a caller that draws nothing ignores it.",
        },
      ),
    }),
  },
};
