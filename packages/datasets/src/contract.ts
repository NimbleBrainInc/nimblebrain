/**
 * The datasets contract as this plugin serves it: the published document (tools, visibility,
 * unattended marking, annotations, schemas, errors), read once, and each tool's input validator
 * compiled from it. Nothing here restates the document; the descriptions are this server's own
 * words.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Ajv2020, { type ValidateFunction } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import type { Tools } from "../../../schemas/contracts/datasets/v1/types.d.ts";
import type { ContractDocument } from "../../server-sdk/src/index.ts";

/** A tool the contract names. */
export type Tool = keyof Tools;
/** A tool's input and output, as the document types them (`types.d.ts`, emitted from it). */
export type Input<T extends Tool> = Tools[T]["input"];
export type Output<T extends Tool> = Tools[T]["output"];

/** Where the document lives in this repository: the published schema tree. */
const CONTRACT_PATH = resolve(
  import.meta.dir,
  "../../../schemas/contracts/datasets/v1/contract.json",
);

export const CONTRACT = JSON.parse(readFileSync(CONTRACT_PATH, "utf-8")) as ContractDocument;

/** Whether the contract names `tool`. */
export function isTool(tool: string): tool is Tool {
  return Object.hasOwn(CONTRACT.tools, tool);
}

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(CONTRACT);

function validatorOf<T = unknown>(tool: Tool, kind: "input" | "output"): ValidateFunction<T> {
  const ref = CONTRACT.tools[tool]?.[kind].$ref;
  const validate = ref ? ajv.getSchema<T>(new URL(ref, CONTRACT.$id).href) : undefined;
  if (!validate) throw new Error(`the contract has no ${kind} schema for ${tool}`);
  return validate;
}

/** A tool's arguments checked against its input schema: the input, or why they fail. */
export function checkInput<T extends Tool>(
  tool: T,
  args: unknown,
): { input: Input<T> } | { error: string } {
  const validate = validatorOf<Input<T>>(tool, "input");
  return validate(args) ? { input: args } : { error: ajv.errorsText(validate.errors) };
}

/** Check a tool's answer against its output schema; the error text when it fails. */
export function outputError(tool: Tool, value: unknown): string | null {
  const validate = validatorOf(tool, "output");
  return validate(value) ? null : ajv.errorsText(validate.errors);
}

/** Each tool's description in `tools/list`: an agent finds the public ones by searching these. */
export const DESCRIPTIONS: Record<Tool, string> = {
  describe:
    "Look at a table in a file before you query it: a spreadsheet, CSV, TSV or Excel (XLSX) " +
    "export of any size. Answers its columns and what each looks like, example values, how many " +
    "rows it has, its first and last rows, the rows that look like totals or headings, and an " +
    "Excel workbook's sheets. Reads the whole file, not a preview of it.",
  query:
    "Answer a question about the rows of a spreadsheet, CSV, TSV or Excel (XLSX) file of any " +
    "size with SQL: sums and totals, counts, averages, the largest or smallest, by month or " +
    "category, filters, comparisons, and joins across up to 5 files or sheets. One read-only " +
    "SELECT (DuckDB) over the tables you name; it answers only the result. Every column is " +
    "text, so cast what you compute with. Call describe first for the column names. " +
    "tables[].rows is each input table's total row count before filtering, not the filtered count.",
  chart:
    "Draw a chart of a spreadsheet, CSV, TSV or Excel (XLSX) file for the person: a bar chart, " +
    "a line chart or a scatter plot (graph, plot, trend, comparison, by month or category) of " +
    "the result of one read-only SELECT (DuckDB), as query takes it. Name the result column " +
    "for the x axis and up to 4 numeric columns for y, or one y split by a series column. The " +
    "person sees the chart; it answers the rows it drew. Call describe first for the column " +
    "names.",
  begin_load: "Whether a file's bytes are held; when not, a short-lived URL to PUT them to.",
  complete_load: "Hold the body stored for a load.",
  delete_workspace: "Drop every held file of the workspace, across every owner.",
};
