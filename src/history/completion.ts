/**
 * The door's own model work (a conversation's title, a history fold's summary)
 * as one narrow call: a system prompt and one user text, answered with text.
 *
 * The door decides that this work happens; an agent runtime executes it, as
 * for a turn: an internal run on the default runtime (`Runtime.auxCompletion`,
 * `src/runtime/aux-run.ts`), because the runtime itself never calls a model
 * (ADR-0088).
 */

import type { TokenUsage } from "../usage/types.ts";

/** What the door's model work is, for its run id, its failures and its usage. */
export type CompletionSource = "title" | "compaction";

export interface CompletionRequest {
  system: string;
  text: string;
  maxOutputTokens: number;
  /**
   * The longest the work may take: the caller aborts `signal` at it. A model
   * credential minted for the work expires with it.
   */
  boundMs: number;
  signal: AbortSignal;
}

export interface Completion {
  /** The answer's text, untrimmed; empty when the model answered none. */
  text: string;
  usage: TokenUsage;
  /** The model that answered, when it is not the one the caller named. */
  model?: string;
  /**
   * The agent runtime that counted the usage, when its agent reports its own
   * (`RuntimeCapabilities.usage: "reported"`): the usage's ledger line names it.
   */
  runtime?: string;
}

export type Complete = (req: CompletionRequest) => Promise<Completion>;
