/**
 * The files contract's authoring data: everything in the published document
 * except the tools' schemas. `contracts/scripts/emit-contracts.ts` joins it with
 * the schemas (`public.ts` and `private.ts`, gathered in `index.ts`) into
 * `schemas/contracts/files/v1/contract.json`. Nothing at runtime imports this
 * file.
 */

import type { ContractMeta, ToolAnnotations } from "../../scripts/contract-source.ts";

const READ_ONLY: ToolAnnotations = { readOnlyHint: true };
const ADDITIVE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false };
const DESTRUCTIVE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true };

export const CONTRACT = {
  $id: "https://schemas.nimblebrain.ai/contracts/files/v1/contract.json",
  title: "Files contract",
  description:
    "The ai.nimblebrain.files contract: its identity, version, cardinality, its tools with " +
    "their visibility, unattended marking, annotations and schemas, " +
    "and the closed list of errors. Every tool error is a tools/call result with isError: " +
    "true whose first text content is JSON {code, error}. A private tool's code is from " +
    "errors.private; a public tool's code, and the answer to a tool name the server does not " +
    "have, is from errors.public. code is the API; error is free text for people and models, " +
    "never matched on. A request refused before any tool runs is the transport's answer and " +
    "outside this list. " +
    "Normative rules: contracts/files/CONTRACT.md in the NimbleBrain repository.",
  contract: "ai.nimblebrain.files",
  version: "1.0",
  cardinality: "singleton",
  tools: {
    list: { visibility: "public", unattended: "allowed", annotations: READ_ONLY },
    search: { visibility: "public", unattended: "allowed", annotations: READ_ONLY },
    info: { visibility: "public", unattended: "allowed", annotations: READ_ONLY },
    read: { visibility: "public", unattended: "allowed", annotations: READ_ONLY },
    create: {
      visibility: "public",
      unattended: "allowed",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    tag: { visibility: "public", unattended: "allowed", annotations: DESTRUCTIVE },
    move: { visibility: "public", unattended: "allowed", annotations: DESTRUCTIVE },
    delete: { visibility: "public", unattended: "allowed", annotations: DESTRUCTIVE },
    create_folder: { visibility: "public", unattended: "allowed", annotations: ADDITIVE },
    update_folder: { visibility: "public", unattended: "allowed", annotations: DESTRUCTIVE },
    delete_folder: { visibility: "public", unattended: "allowed", annotations: DESTRUCTIVE },
    begin_upload: { visibility: "private", unattended: "refused" },
    complete_upload: { visibility: "private", unattended: "refused" },
    resolve: { visibility: "private", unattended: "refused" },
    delete_workspace: { visibility: "private", unattended: "refused" },
  },
  errors: {
    public: [
      {
        code: "file_not_found",
        meaning:
          "An id names no file in the caller's scope: another owner's, another workspace's, a deleted and a missing one answer alike. For move, any one id; nothing moved.",
      },
      {
        code: "folder_not_found",
        meaning: "A folder id names no folder in the caller's scope. Nothing was written.",
      },
      {
        code: "conflict",
        meaning:
          "The call contradicts what is stored: a folder name already taken beside it, a folder moved into itself or a folder inside it, a folder deleted while it holds files or folders. Nothing was written.",
      },
      {
        code: "not_paged",
        meaning: "read named pages of a file whose type has none (1.0 pages PDFs only).",
      },
      {
        code: "extraction_failed",
        meaning:
          "read named pages, and the document's text could not be extracted within the implementation's bounds. A read without pages answers extractedText: null instead.",
      },
      {
        code: "too_large",
        meaning:
          "create's body, decoded, is over the contract's limit (CONTRACT.md §7). Nothing was written.",
      },
      {
        code: "type_not_allowed",
        meaning:
          "create named a type the implementation does not accept, judged on the type it would record; which types it accepts is its configuration (CONTRACT.md §5). Nothing was written.",
      },
      {
        code: "scope_missing",
        meaning:
          "tools/call reached a public tool with no workspace, no authenticated identity or no now in its host context. Nothing was read or written.",
      },
      {
        code: "invalid_input",
        meaning:
          "The arguments do not match the tool's input schema, or a rule the schema cannot state (a body that is not the base64 its encoding names, a folder path with an empty segment or more than 32 names, a folder placed deeper than 32 levels, a file that would carry more than 50 tags). Nothing was written.",
      },
      {
        code: "quota_exceeded",
        meaning:
          "The implementation refused for a limit of its own configuration (a count, a size or a rate it allows, such as the bytes one owner's files may hold; not one this contract states). Nothing was written.",
      },
      {
        code: "unknown_tool",
        meaning: "No tool by that name, public or private.",
      },
    ],
    private: [
      {
        code: "forbidden",
        meaning:
          "A private tool was called by a principal other than host. Checked before the input and the scope, so the answer reveals nothing about either. Nothing was read or written.",
      },
      {
        code: "invalid_input",
        meaning:
          "The arguments do not match the tool's input schema, or begin_upload's folder breaks a rule the schema cannot state (an empty segment, more than 32 names). Nothing was written.",
      },
      {
        code: "scope_missing",
        meaning:
          "The call reached the server with no workspace or no now in its host context, or begin_upload, complete_upload or resolve with no owner. Nothing was read or written.",
      },
      {
        code: "too_large",
        meaning:
          "begin_upload declared a size over the implementation's per-file limit. Nothing was written.",
      },
      {
        code: "type_not_allowed",
        meaning:
          "begin_upload named a type the implementation does not accept, judged on the type it would record (CONTRACT.md §5). Nothing was written.",
      },
      {
        code: "upload_not_found",
        meaning:
          "complete_upload named no open upload in the caller's scope: unknown, past its completion window, ended by the implementation (a restart), or another owner's or workspace's. Nothing was written; the host begins the upload once more.",
      },
      {
        code: "upload_incomplete",
        meaning:
          "complete_upload found no body at the upload URL, or one whose length is not the declared size. No record was made; the upload stays open until it expires.",
      },
      {
        code: "quota_exceeded",
        meaning:
          "The implementation refused for a limit of its own configuration (a count, a size or a rate it allows, such as the bytes one owner's files may hold; not one this contract states). Nothing was written; from complete_upload, the upload stays open until it expires.",
      },
      {
        code: "internal_error",
        meaning: "Anything else. The error text is diagnostic only.",
      },
    ],
  },
} as const satisfies ContractMeta;
