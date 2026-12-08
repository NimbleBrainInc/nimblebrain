/**
 * The tasks contract's authoring data: everything in the published document
 * except the tools' schemas. `contracts/scripts/emit-contracts.ts` joins it with
 * the schemas (`public.ts` and `private.ts`, gathered in `index.ts`) into
 * `schemas/contracts/tasks/v1/contract.json`. Nothing at runtime imports this
 * file.
 */

import type { ContractMeta, ToolAnnotations } from "../../scripts/contract-source.ts";

const READ_ONLY: ToolAnnotations = { readOnlyHint: true };
/** Saves or starts work and removes nothing. */
const ADDITIVE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false };
/** Changes, stops or removes what is stored. */
const DESTRUCTIVE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true };

/**
 * What a run consent records, read from a saved definition's call: the id its result
 * answers for the definition, and where the caller stated its tools; and what the consent
 * admits: runs of the one definition (CONTRACT.md §9).
 */
const SAVED = {
  scope: "definition",
  subject: "/task/id",
  statedTools: "/manifest/allowedTools",
} as const;
/** The same, for an inline one-off's definition. */
const INLINE = { ...SAVED, statedTools: "/definition/manifest/allowedTools" } as const;

export const CONTRACT = {
  $id: "https://schemas.nimblebrain.ai/contracts/tasks/v1/contract.json",
  title: "Tasks contract",
  description:
    "The ai.nimblebrain.tasks contract: its identity, version, cardinality, its tools with " +
    "their visibility, unattended marking, consent marking, annotations and schemas, the schemas tools share, " +
    "and the closed list of errors. Every tool error is a tools/call result with isError: " +
    "true whose first text content is JSON {code, error}. A private tool's code is from " +
    "errors.private; a public tool's code, and the answer to a tool name the server does not " +
    "have, is from errors.public. code is the API; error is free text for people and models, " +
    "never matched on. A request refused before any tool runs is the transport's answer and " +
    "outside this list. " +
    "Normative rules: contracts/tasks/CONTRACT.md in the NimbleBrain repository.",
  contract: "ai.nimblebrain.tasks",
  version: "1.0",
  cardinality: "singleton",
  tools: {
    create: { visibility: "public", unattended: "refused", consent: SAVED, annotations: ADDITIVE },
    update: {
      visibility: "public",
      unattended: "refused",
      consent: SAVED,
      annotations: DESTRUCTIVE,
    },
    delete: { visibility: "public", unattended: "refused", annotations: DESTRUCTIVE },
    list: { visibility: "public", unattended: "allowed", annotations: READ_ONLY },
    status: { visibility: "public", unattended: "allowed", annotations: READ_ONLY },
    run: { visibility: "public", unattended: "refused", consent: INLINE, annotations: ADDITIVE },
    run_result: { visibility: "public", unattended: "allowed", annotations: READ_ONLY },
    runs: { visibility: "public", unattended: "allowed", annotations: READ_ONLY },
    cancel: { visibility: "public", unattended: "refused", annotations: DESTRUCTIVE },
    upcoming: { visibility: "public", unattended: "allowed", annotations: READ_ONLY },
    stats: { visibility: "public", unattended: "allowed", annotations: READ_ONLY },
    run_batch: {
      visibility: "public",
      unattended: "refused",
      consent: INLINE,
      annotations: ADDITIVE,
    },
    batch: { visibility: "public", unattended: "allowed", annotations: READ_ONLY },
    batches: { visibility: "public", unattended: "allowed", annotations: READ_ONLY },
    batch_control: { visibility: "public", unattended: "refused", annotations: DESTRUCTIVE },
    due: { visibility: "private" },
    begin_run: { visibility: "private" },
    end_run: { visibility: "private" },
    offer_event: { visibility: "private" },
    record_delivery: { visibility: "private" },
    delete_runs: { visibility: "private" },
    delete_workspace: { visibility: "private" },
  },
  errors: {
    public: [
      {
        code: "task_not_found",
        meaning:
          "The taskId names no task in the caller's scope: another owner's, another workspace's and a missing one answer alike.",
      },
      {
        code: "task_exists",
        meaning:
          "create, or update renaming a task, gave a name another of the owner's saved tasks in this workspace already has. Nothing was written.",
      },
      {
        code: "run_not_found",
        meaning: "The runId names no run in the caller's scope.",
      },
      {
        code: "batch_not_found",
        meaning: "The batchId names no batch in the caller's scope.",
      },
      {
        code: "conflict",
        meaning:
          "The call contradicts what is stored: an idempotencyKey repeated with another definition, a run of a task that already has one running or queued, a batch action its state refuses, a budget at or below what is spent. Nothing was written.",
      },
      {
        code: "unattended_refused",
        meaning:
          'A tool marked unattended "refused" was called with unattended: true in its host context. Nothing was read or written.',
      },
      {
        code: "scope_missing",
        meaning:
          "tools/call reached a public tool with no workspace, no authenticated identity, or no now in its host context.",
      },
      {
        code: "invalid_input",
        meaning:
          "The arguments do not match the tool's input schema, or a rule the schema cannot state (an unknown timezone, a cron that does not parse, an input that fails the task's inputSchema, a cursor this implementation did not give). Nothing was written.",
      },
      {
        code: "quota_exceeded",
        meaning:
          "The implementation refused for a limit of its own configuration (a count, a size or a rate it allows, not one this contract states). Nothing was written.",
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
          "The arguments do not match the tool's input schema, or a rule of this contract the schema cannot state (such as a cursor this implementation did not give, delete_runs' endedBefore after the call's now, or record_delivery for a run not yet ended or an index its work spec did not deliver). Nothing was written.",
      },
      {
        code: "scope_missing",
        meaning:
          "The call reached the server with no workspace or no now in its host context, or offer_event with no owner. Nothing was read or written.",
      },
      {
        code: "token_stale",
        meaning:
          "begin_run carried a token lower than one already seen for its ref, or end_run a token other than the one whose begin_run received the run's work spec: another claim holds it. Nothing was written.",
      },
      {
        code: "run_not_found",
        meaning:
          "end_run or record_delivery named a run that begin_run never answered with a work spec in scope, or that delete_runs removed.",
      },
      {
        code: "task_not_found",
        meaning: "offer_event named a task absent from the caller's scope. Nothing was written.",
      },
      {
        code: "quota_exceeded",
        meaning:
          "The implementation refused for a limit of its own configuration (a count, a size or a rate it allows, not one this contract states). Nothing was written.",
      },
      {
        code: "internal_error",
        meaning: "Anything else. The error text is diagnostic only.",
      },
    ],
  },
} as const satisfies ContractMeta;
