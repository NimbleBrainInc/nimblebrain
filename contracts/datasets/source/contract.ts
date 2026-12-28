/**
 * The datasets contract's authoring data: everything in the published document
 * except the tools' schemas. `contracts/scripts/emit-contracts.ts` joins it with
 * the schemas (`public.ts` and `private.ts`, gathered in `index.ts`) into
 * `schemas/contracts/datasets/v1/contract.json`. Nothing at runtime imports this
 * file.
 */

import type { ContractMeta, ToolAnnotations } from "../../scripts/contract-source.ts";

const READ_ONLY: ToolAnnotations = { readOnlyHint: true };

export const CONTRACT = {
  $id: "https://schemas.nimblebrain.ai/contracts/datasets/v1/contract.json",
  title: "Datasets contract",
  description:
    "The ai.nimblebrain.datasets contract: its identity, version, cardinality, its tools with " +
    "their visibility, unattended marking, annotations, loads marking and schemas, " +
    "and the closed list of errors. Every tool error is a tools/call result with isError: " +
    "true whose first text content is JSON {code, error}. A private tool's code is from " +
    "errors.private; a public tool's code, and the answer to a tool name the server does not " +
    "have, is from errors.public. code is the API; error is free text for people and models, " +
    "never matched on. A tool's loads names, as JSON Pointers into its arguments (a * segment " +
    "matches every element of an array), the files the host brings in before it sends the call. " +
    "Normative rules: contracts/datasets/CONTRACT.md in the NimbleBrain repository.",
  contract: "ai.nimblebrain.datasets",
  version: "1.1",
  cardinality: "singleton",
  tools: {
    describe: {
      visibility: "public",
      unattended: "allowed",
      annotations: READ_ONLY,
      loads: ["/file"],
    },
    query: {
      visibility: "public",
      unattended: "allowed",
      annotations: READ_ONLY,
      loads: ["/tables/*/file"],
    },
    chart: {
      visibility: "public",
      unattended: "allowed",
      annotations: READ_ONLY,
      loads: ["/tables/*/file"],
    },
    begin_load: { visibility: "private" },
    complete_load: { visibility: "private" },
    delete_workspace: { visibility: "private" },
  },
  errors: {
    public: [
      {
        code: "file_not_found",
        meaning:
          "A URI names no file in the caller's scope. Answered by the host, which resolves every file before the call (CONTRACT.md §5); an implementation never answers it.",
      },
      {
        code: "unsupported_type",
        meaning: "The file is not a type the implementation reads as a table (CONTRACT.md §3).",
      },
      { code: "too_large", meaning: "The file is larger than the implementation loads." },
      {
        code: "load_failed",
        meaning: "The file could not be brought in, or what it holds could not be read as a table.",
      },
      {
        code: "sheet_not_found",
        meaning:
          "The file has no sheet by that name; a delimited file has none at all. The error names those it has.",
      },
      {
        code: "query_refused",
        meaning:
          "The SQL is not exactly one SELECT, or it reaches past the tables the call names. Nothing ran.",
      },
      {
        code: "query_failed",
        meaning:
          "The engine rejected the statement or failed running it, or one row of the result is over the answer's bound. The error says why, so the caller can correct it.",
      },
      {
        code: "limit_exceeded",
        meaning: "The load or the query was stopped at the implementation's time or memory limit.",
      },
      {
        code: "busy",
        meaning:
          "As many loads and queries are running as the implementation allows, and this one did not start in time. Nothing ran; the same call may succeed later.",
      },
      {
        code: "not_loaded",
        meaning:
          "The implementation does not hold a file the call names, for this owner in this workspace. Answered to the host, which brings the file in and never passes this on (CONTRACT.md §5).",
      },
      {
        code: "scope_missing",
        meaning:
          "tools/call reached a public tool with no workspace, no authenticated identity or no now in its host context. Nothing was read.",
      },
      {
        code: "invalid_input",
        meaning:
          "The arguments do not match the tool's input schema, or a rule the schema cannot state (two tables of one name, a headerRow past the last row, a chart column the result does not have or a y value that is not a number).",
      },
      { code: "unknown_tool", meaning: "No tool by that name, public or private." },
    ],
    private: [
      {
        code: "forbidden",
        meaning:
          "A private tool was called by a principal other than host. Checked before the input and the scope, so the answer reveals nothing about either.",
      },
      { code: "invalid_input", meaning: "The arguments do not match the tool's input schema." },
      {
        code: "scope_missing",
        meaning:
          "The call reached the server with no workspace or no now in its host context, or begin_load or complete_load with no owner.",
      },
      {
        code: "unsupported_type",
        meaning:
          "begin_load named a file that is not a type the implementation reads, judged from mimeType and filename. No load was opened.",
      },
      {
        code: "too_large",
        meaning:
          "begin_load declared a size over the implementation's per-file limit. No load was opened.",
      },
      {
        code: "load_not_found",
        meaning:
          "complete_load named no open load in the caller's scope: unknown, past its completion window, ended by the implementation (a restart), or another owner's or workspace's. The host begins the load once more.",
      },
      {
        code: "load_incomplete",
        meaning:
          "complete_load found no body at the upload URL, or one whose length is not the declared size. Nothing is held.",
      },
      { code: "internal_error", meaning: "Anything else. The error text is diagnostic only." },
    ],
  },
} as const satisfies ContractMeta;
