/**
 * The conversations contract's authoring data: everything in the published
 * document except the tools' schemas. `contracts/scripts/emit-contracts.ts`
 * joins it with the schemas (`public.ts` and `private.ts` here, gathered in
 * `index.ts`) into `schemas/contracts/conversations/v1/contract.json`. Nothing at
 * runtime imports this file.
 */

import type {
  ContractError,
  ContractToolEntry,
  ToolAnnotations,
  Visibility,
} from "../../scripts/contract-source.ts";

const READ_ONLY: ToolAnnotations = { readOnlyHint: true };
/** `update` replaces a conversation's title, so it is a write that removes what it replaces. */
const REPLACES: ToolAnnotations = { readOnlyHint: false, destructiveHint: true };

export const CONTRACT = {
  /** Where the document is served. Stated, never derived from `contract`. */
  $id: "https://schemas.nimblebrain.ai/contracts/conversations/v1/contract.json",
  title: "Conversations contract",
  description:
    "The ai.nimblebrain.conversations contract: its identity, version, cardinality, its tools with " +
    "their visibility, unattended marking, annotations and schemas, the conversation id grammar " +
    "(conversation_id) and the event vocabulary (event and each event_<type>), " +
    "and the closed list of errors. Every tool error is a tools/call result with isError: " +
    "true whose first text content is JSON {code, error}. A private tool's code is from " +
    "errors.private; a public tool's code, and the answer to a tool name the server does not " +
    "have, is from errors.public. code is the API; error is free text for people and models, " +
    "never matched on. A request refused before any tool runs is the transport's answer and " +
    "outside this list.",
  /** The contract's identity, the name a plugin's `implements[].contract` uses. */
  contract: "ai.nimblebrain.conversations",
  version: "1.0",
  cardinality: "singleton",
  tools: {
    list: { visibility: "public", unattended: "allowed", annotations: READ_ONLY },
    get: { visibility: "public", unattended: "allowed", annotations: READ_ONLY },
    search: { visibility: "public", unattended: "allowed", annotations: READ_ONLY },
    update: { visibility: "public", unattended: "refused", annotations: REPLACES },
    stats: { visibility: "public", unattended: "allowed", annotations: READ_ONLY },
    export: { visibility: "public", unattended: "allowed", annotations: READ_ONLY },
    create: { visibility: "private" },
    events: { visibility: "private" },
    append_events: { visibility: "private" },
    delete: { visibility: "private" },
    delete_workspace: { visibility: "private" },
  } satisfies Record<string, ContractToolEntry>,
  errors: {
    public: [
      {
        code: "conversation_not_found",
        meaning: "get, update or export named a conversation outside the caller's scope or absent.",
      },
      {
        code: "no_current_conversation",
        meaning: 'id was omitted, or "current", on a call made outside a chat.',
      },
      {
        code: "scope_missing",
        meaning:
          "tools/call reached a public tool with no workspace, no authenticated identity or no now in its host context. Nothing was read or written.",
      },
      {
        code: "unattended_refused",
        meaning:
          'A tool marked unattended "refused" (update) was called with unattended: true in its host context. Nothing was read or written.',
      },
      {
        code: "invalid_input",
        meaning: "The arguments do not match the tool's input schema. Nothing was written.",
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
      {
        code: "internal_error",
        meaning:
          "Anything else, such as storage the implementation could not read. Nothing was written. The error text is diagnostic only.",
      },
    ],
    private: [
      {
        code: "forbidden",
        meaning:
          "A private tool was called by a principal other than host (a person, directly or through an agent, or a call that names no principal). Checked before the input and the scope, so the answer reveals nothing about either. Nothing was read or written.",
      },
      {
        code: "invalid_input",
        meaning: "The arguments do not match the tool's input schema. Nothing was written.",
      },
      {
        code: "scope_missing",
        meaning:
          "The call reached the server with no workspace, no owner (on any tool but delete_workspace) or no now in its host context. Nothing was read or written.",
      },
      {
        code: "conversation_not_found",
        meaning:
          "append_events named a conversation absent from the caller's scope: another owner's, another workspace's and a missing one answer alike. Nothing was written. events answers an empty page instead, and delete answers false.",
      },
      {
        code: "conversation_exists",
        meaning:
          "create named an id already stored in the caller's workspace, for any owner. Nothing was written.",
      },
      {
        code: "seq_conflict",
        meaning:
          "append_events named an expectedSeq other than the conversation's last seq: another write landed first, or the batch did on an earlier try. Nothing was written. events tells which.",
      },
      {
        code: "conversation_corrupted",
        meaning: "The stored conversation cannot be read.",
      },
      {
        code: "quota_exceeded",
        meaning:
          "The implementation refused for a limit of its own configuration (a count, a size or a rate it allows, not one this contract states). Nothing was written.",
      },
      {
        code: "internal_error",
        meaning:
          "Anything else, such as storage the implementation could not read. Nothing was written. The error text is diagnostic only.",
      },
    ],
  } satisfies Record<Visibility, ContractError[]>,
} as const;
