/**
 * The conversations contract's whole authoring source, as
 * `contracts/scripts/emit-contracts.ts` reads it: the metadata in
 * `contract.ts`, every tool's schemas by visibility, and the schemas they share
 * (the id grammar and the event vocabulary). Nothing at runtime
 * imports this file.
 */

import type { ContractSource } from "../../scripts/contract-source.ts";
import { CONTRACT } from "./contract.ts";
import { PRIVATE_SCHEMAS, SHARED } from "./private.ts";
import * as Public from "./public.ts";

export const SOURCE: ContractSource = {
  meta: CONTRACT,
  schemas: {
    public: {
      list: { input: Public.ConversationsListInput, output: Public.ConversationsListOutput },
      get: { input: Public.ConversationsGetInput, output: Public.ConversationsGetOutput },
      search: { input: Public.ConversationsSearchInput, output: Public.ConversationsSearchOutput },
      update: { input: Public.ConversationsUpdateInput, output: Public.ConversationsUpdateOutput },
      stats: { input: Public.ConversationsStatsInput, output: Public.ConversationsStatsOutput },
      export: { input: Public.ConversationsExportInput, output: Public.ConversationsExportOutput },
    },
    private: PRIVATE_SCHEMAS,
  },
  shared: SHARED,
};
