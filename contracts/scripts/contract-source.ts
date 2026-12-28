/**
 * The shape every contract's authoring source takes: what `emit-contracts.ts`
 * reads from `contracts/<name>/source/index.ts` to write one published
 * document. Nothing at runtime imports this file.
 */

import type { TSchema } from "@sinclair/typebox";

/** Who may call a tool: either principal (`public`) or only the host (`private`). */
export type Visibility = "public" | "private";

/**
 * Whether a call made inside an unattended run (a call whose host context
 * carries `unattended: true`) may reach a public tool. A private tool carries
 * none: no run ever reaches one.
 */
export type Unattended = "allowed" | "refused";

/**
 * One error a contract's tools may answer. `code` is the API a caller decides on; the
 * `error` text beside it is free, so the document states none.
 */
export interface ContractError {
  code: string;
  meaning: string;
}

/** One tool's entry in the document, less its schemas. */
export interface ContractToolEntry {
  visibility: Visibility;
  /** Required on every public tool; absent on a private one, which no run reaches. */
  unattended?: Unattended;
  /**
   * After a successful `person` call to this tool that states its tools, made outside
   * any run, the host records the caller's run consent for what the call saved
   * (`contracts/host-context/CONTEXT.md` §6). Only on a public tool marked
   * `unattended: "refused"`, so no run ever causes one.
   */
  consent?: ConsentMarking;
  /**
   * The MCP tool annotations an implementation lists for this tool, stated
   * where the document can be checked against what a server lists. Required on
   * every public tool (`readOnlyHint`, and `destructiveHint` beside
   * `readOnlyHint: false`), never derived from another marking; absent on a
   * private one, which is never listed to an agent.
   */
  annotations?: ToolAnnotations;
  /**
   * Where a public tool's arguments name files: JSON Pointers into them (RFC 6901), in which a
   * `*` segment matches every element of an array. Before the host sends a person's call to the
   * tool it resolves each file named there in the caller's scope and brings its bytes in
   * (`contracts/datasets/CONTRACT.md` §5). Absent on a tool that names none.
   */
  loads?: readonly string[];
}

/**
 * What a run consent admits, and where the host reads what it records, as JSON Pointers
 * (RFC 6901). `scope` names what the consent admits (`definition`: runs of the one
 * definition `subject` names; host-context §6). `subject` points into the call's
 * `structuredContent`: the id of what the consent admits runs of (a string).
 * `statedTools` points into the call's arguments: where the caller states the tool globs
 * those runs may call (an array of strings). Consent is recorded only when both hold a value.
 */
export interface ConsentMarking {
  scope: string;
  subject: string;
  statedTools: string;
}

/** The MCP tool annotations a contract may require of a public tool. */
export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** Everything a contract document holds except its schemas. */
export interface ContractMeta {
  /** Where the document is served. Stated, never derived from `contract`. */
  $id: string;
  title: string;
  description: string;
  /** The contract's identity, the name a plugin's `implements[].contract` uses. */
  contract: string;
  version: string;
  cardinality: "singleton" | "additive";
  tools: Readonly<Record<string, ContractToolEntry>>;
  errors: Readonly<Record<Visibility, readonly ContractError[]>>;
}

export type ToolSchemas = Record<string, { input: TSchema; output: TSchema }>;

/** A contract's whole authoring source. */
export interface ContractSource {
  meta: ContractMeta;
  /** Each tool's input and output schema, by visibility. */
  schemas: Record<Visibility, ToolSchemas>;
  /**
   * Named schemas several tools share, emitted as `$defs` entries under these
   * names. A tool's schema refers to one as `{ "$ref": "#/$defs/<name>" }`; a
   * shared schema refers to no other.
   */
  shared?: Record<string, TSchema>;
}
