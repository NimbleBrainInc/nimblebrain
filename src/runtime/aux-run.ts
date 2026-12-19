/**
 * The door's own model work as an internal run on an agent runtime: a system
 * prompt and one user text, no tools, one iteration, thinking off (ADR-0088).
 * The runtime never calls a model itself, so a conversation's title and a
 * history fold's summary run on the default runtime, as a turn does.
 *
 * - **Its id names its cause.** A run made for a turn is `<turnRunId>.title`
 *   or `<turnRunId>.fold`, so the worker's logs line up with the ledger. Work
 *   outside any run takes an id of its own.
 * - **Its model credential is minted by the door**, as a turn's, for a
 *   runtime that takes one per session: naming the turn's run (the gateway
 *   counts by subject, and one turn's cost stays one), with no grant (the
 *   door's own work is not checked against a run's accounts), and expiring at
 *   the work's own bound, not the turn's deadline.
 * - **It never waits for a worker** (`src/execution/acp/http-connection.ts`):
 *   a pool at capacity fails it at once, and the caller falls back.
 * - **A failure its runtime names is counted** in
 *   `nb_agent_runtime_failures_total` under the work's `source`, since the
 *   run's events reach no turn's sink.
 *
 * The run belongs to no conversation and records nothing in one: its events go
 * to a sink that keeps only the model the agent reported and its failure, and
 * the caller bills its usage as the door's own (`aux.usage`). It takes no
 * admission slot and no spend account: it is work the door does for the turn
 * that caused it (`src/runtime/AGENTS.md`).
 */

import { recordAgentRuntimeFailure } from "../api/metrics.ts";
import type { ToolRouter } from "../engine/types.ts";
import type { AgentRuntime } from "../execution/types.ts";
import type { Complete, CompletionSource } from "../history/completion.ts";
import { DEFAULT_MAX_INPUT_TOKENS } from "../limits.ts";
import { getRequestContext, runWithRequestContext } from "./request-context.ts";

/** A run's router with no tools: an internal run calls none. */
const NO_TOOLS: ToolRouter = {
  availableTools: async () => [],
  execute: async (call) => ({
    content: [{ type: "text", text: `no tools on this run: ${call.name}` }],
    isError: true,
  }),
};

/** The suffix an internal run's id takes after its cause's, per work. */
const RUN_ID_SUFFIX: Record<CompletionSource, string> = {
  title: "title",
  compaction: "fold",
};

/** The workspace a credential for work outside any workspace names. */
const NO_WORKSPACE = "none";

/** What the door mints an internal run's model credential from. */
export interface InternalRunCredential {
  /** The run the gateway counts the call against: the cause's, else the internal run's own. */
  subject: string;
  workspaceId: string;
  /** The work's own bound: the credential expires with it. */
  boundMs: number;
}

export interface InternalRunOptions {
  /** The runtime the work runs on: the installation's default. */
  runtime: AgentRuntime;
  /** The model the run names: the slot's, or the agent's own (`ownModel`). */
  model: string;
  source: CompletionSource;
  /**
   * Mint the run's model credential, or `undefined` where the runtime takes
   * none or the installation has no run key.
   */
  credential?: (subject: InternalRunCredential) => string | undefined;
}

/**
 * The id of the internal run for `source`: derived from the run that caused it
 * (`RequestContext.credentialSubject`), else one of its own.
 */
export function internalRunId(source: CompletionSource, cause: string | undefined): string {
  return `${cause ?? `run_${crypto.randomUUID().slice(0, 12)}`}.${RUN_ID_SUFFIX[source]}`;
}

export function completeOnRuntime(opts: InternalRunOptions): Complete {
  const { runtime, model, source } = opts;
  return async ({ system, text, maxOutputTokens, boundMs, signal }) => {
    const ctx = getRequestContext();
    const cause = ctx?.credentialSubject;
    const runId = internalRunId(source, cause);
    const modelCredential = opts.credential?.({
      subject: cause ?? runId,
      workspaceId: ctx?.workspaceId ?? NO_WORKSPACE,
      boundMs,
    });
    const reported = runtime.capabilities.usage === "reported";
    let answeredBy: string | undefined;
    const execute = () =>
      runtime.execute(
        {
          runId,
          conversationId: null,
          internal: true,
          system,
          messages: [{ role: "user", content: [{ type: "text", text }] }],
          tools: [],
          ...(modelCredential ? { modelCredential } : {}),
          config: {
            runId,
            model,
            maxIterations: 1,
            maxInputTokens: DEFAULT_MAX_INPUT_TOKENS,
            maxOutputTokens,
            // Explicitly off: an absent `thinking` leaves the provider's
            // default, and some models reason by default.
            thinking: { mode: "off" },
            signal,
          },
        },
        {
          tools: NO_TOOLS,
          events: {
            emit(event) {
              if (event.type === "llm.done" && !event.data.transcriptOnly) {
                answeredBy ??= event.data.model;
              } else if (event.type === "run.error" && event.data.code !== undefined) {
                recordAgentRuntimeFailure(event.data.code, source);
              }
            },
          },
          billSummary: () => {},
        },
      );
    // The runtime executes in the cause's context, stamped with its id when its
    // agent reports its own usage, as a turn's `execute` is.
    const result =
      ctx && reported
        ? await runWithRequestContext({ ...ctx, agentRuntime: runtime.id }, execute)
        : await execute();
    return {
      text: result.output,
      usage: result.usage,
      model: answeredBy ?? model,
      ...(reported ? { runtime: runtime.id } : {}),
    };
  };
}
