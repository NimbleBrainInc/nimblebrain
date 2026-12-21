/**
 * The agent runtime seam.
 *
 * `Runtime.startRun` decides a run: the workspace, the membership gate, the
 * composed prompt, the walled tool router, the history, the model and the
 * limits. An {@link AgentRuntime} executes what the door decided and reports
 * back through the same event sink every runtime writes to. It may narrow what
 * the run allows and never widens it, so the door stays the only place a run's
 * reach is decided (ADR-0021, ADR-0056).
 *
 * Nothing here names a protocol or a vendor. An agent reached over ACP, and a
 * runtime that runs elsewhere, are implementations;
 * which one runs a run is installation configuration (`execution` in
 * `nimblebrain.json`), never the task author's or the model's choice.
 */

import type { Message } from "../conversation/message.ts";
import type {
  EngineConfig,
  EngineResult,
  EventSink,
  ToolRouter,
  ToolSchema,
} from "../run/types.ts";
import type { TokenUsage } from "../usage/types.ts";

/**
 * What a runtime does on its own, so the door can refuse a run it cannot hold
 * to its limits instead of running it on weaker terms.
 */
export interface RuntimeCapabilities {
  /**
   * Which model credential the runtime's agent takes (ADR-0057). `session`:
   * the door mints the turn's credential as the run starts
   * (`ResolvedRun.modelCredential`). `process`: the agent's worker was started
   * with a pool credential, so nothing is minted per turn. Absent, the
   * runtime takes none.
   */
  modelCredential?: "session" | "process";
  /**
   * Who counts the runtime's model calls. `measured`: NimbleBrain, from the
   * calls it makes itself. `reported`: the agent, whose count the door
   * records as its own, naming the runtime on each usage ledger line
   * (ADR-0056).
   */
  usage: "measured" | "reported";
  /**
   * The runtime starts a run with the door's surfaced tools (`ResolvedRun.tools`)
   * and lets the model add a proxied one with `nb__manage_tools`. Without it,
   * the run gets a fixed list (the kernel tools and `nb__call_tool`) and calls
   * every other tool it may call through `nb__call_tool`, so its list, and the
   * agent's cached prompt, never change during a conversation (ADR-0080).
   */
  promotesTools: boolean;
  /**
   * The model id the runtime's runs are recorded under, for an agent that
   * brings its own access to models (a vendor's CLI signed in to a person's
   * subscription), which bills its calls elsewhere: the catalog has no rates
   * for the id, so it costs $0 (`costBreakdown`), and a run the agent reports
   * no per-call usage for is not priced at a provider's rates. It holds whether the agent runs a model of its own or the
   * run's (`modelProvider`). The door's own model work (a title, a history
   * fold's summary) on such a runtime keeps the model its agent picks for that
   * work (`src/runtime/aux-run.ts`). Absent: the runtime calls the run's model.
   */
  ownModel?: string;
  /**
   * The provider whose catalog models the agent runs, each run on the one the
   * run names (ACP's `model` session config option, `chooseModel`), for an
   * agent that brings its own access to them. Its provider is then the only
   * one runs on it can use (`Runtime.getProviderConfigs`). Absent: the agent
   * runs the model it was started on, or calls the run's model through the
   * installation's providers.
   */
  modelProvider?: string;
}

/**
 * One run, as the door resolved it. Every field is NimbleBrain's own type;
 * a runtime that speaks a protocol translates at its own edge.
 */
export interface ResolvedRun {
  /** The door's run id. Every runtime stamps it on every event it emits. */
  runId: string;
  /** The conversation the run belongs to, or `null` for a one-shot run. */
  conversationId: string | null;
  /** The system prompt the door composed (its cached prefix). */
  system: string;
  /**
   * The history the model is given, oldest first, ending with the message
   * that opened this run. The door owns it: it is read back from the
   * conversation log, windowed and compacted before any runtime sees it.
   */
  messages: Message[];
  /**
   * The tools the model is sent at the start of the run: the surfaced set when
   * the runtime promotes, else the fixed list with `nb__call_tool`.
   */
  tools: ToolSchema[];
  /**
   * The run's model, limits, thinking and cancellation signal, plus its tool
   * policy (`hooks`, `toolPromotion`, the supervisor, bound skills). A runtime
   * reads `model`, `maxIterations`,
   * `maxInputTokens`, `maxOutputTokens`, `thinking` and `signal`; of the
   * policy, only what applies at the tool boundary reaches it
   * (`src/execution/tool-projection.ts`).
   */
  config: EngineConfig;
  /**
   * Whether the run may fold its own history mid-turn, and with which model.
   * Absent, it may not: the door allows a fold only where there is a
   * conversation to bill the summary to and compaction is on.
   */
  compaction?: { model: string };
  /**
   * The turn's model credential, minted by the door when the run starts, for
   * a runtime that takes one per session (`RuntimeCapabilities.modelCredential`).
   * Held in memory only. Absent for any other runtime and where there is no
   * run key.
   */
  modelCredential?: string;
  /**
   * The tokens, input and output, the run's model calls may spend: the grant
   * its model credential carries, the least of its accounts' shares and its
   * input-token cap (`openSpendAccounts`). The gateway enforces it; a runtime
   * whose agent can stop short of it passes it on as the session's token
   * budget, so the agent writes its answer before the gateway refuses a call.
   * Present only beside the credential that carries it, so only on a run the
   * gateway holds.
   */
  tokenBudget?: number;
  /**
   * The door's own model work (a title, a history summary), not a turn: no
   * tools, one iteration, no conversation, thinking off
   * (`src/runtime/aux-run.ts`). It never waits for a worker with room: a pool
   * at capacity fails it at once, and the door falls back. A runtime may run
   * it on a cheaper path (a faster model, no tool connection).
   */
  internal?: boolean;
}

/** How a runtime reaches the platform for the length of one run. */
export interface RunIO {
  /**
   * The run's walled, bounded router: every tool call goes through it, so the
   * workspace wall, `allowedTools`, the unattended policy and connector
   * permissions apply whichever runtime made the call.
   */
  tools: ToolRouter;
  /**
   * The run's sinks: the conversation log, the browser stream, telemetry. A
   * runtime emits the engine's event vocabulary here (`EngineEventPayloads`),
   * stamped with {@link ResolvedRun.runId}.
   */
  events: EventSink;
  /**
   * Bill a summary the runtime wrote to fold its history mid-turn, as the door
   * bills its own folds: to the conversation and the usage ledger.
   */
  billSummary(model: string, usage: TokenUsage, llmMs: number): void;
}

/** What a runtime's agent says about itself when asked, for a person to read. */
export interface RuntimeDescription {
  /** The plan its model calls are billed to (`Claude Max`), when it bills one. */
  plan?: string;
  /** The model its turns run on, as a person names it (`Sonnet`), when it chooses its own. */
  model?: string;
  /** The agent as it names itself at `initialize` (ACP's `agentInfo`), when it does. */
  agent?: { name: string; version: string };
  /**
   * The version of what its driver takes beyond ACP that the agent announces
   * (`MAJOR.MINOR`), for a driver whose agent announces one.
   */
  contract?: string;
  /**
   * Why this runtime will not drive the agent that answered, when it will not:
   * the driver's `admit` reason, and the message a run refused for it ends
   * with (`agent_contract_mismatch`).
   */
  refusal?: { reason: string; message: string };
}

export interface AgentRuntime {
  /** The name `execution.runtimes` gives it. */
  readonly id: string;
  /** The name a person knows it by (`Claude Code`); absent, its id. */
  readonly title?: string;
  readonly capabilities: RuntimeCapabilities;
  /**
   * Ask the runtime's agent to describe itself, for a runtime whose agent runs
   * elsewhere. Rejects when the agent does not answer, so the caller can say
   * so before a run fails on it. An agent that answers but cannot be driven
   * resolves, with its `refusal`.
   */
  probe?(): Promise<RuntimeDescription>;
  /**
   * Execute one run to its end. Resolves with the run's outcome; rejects on a
   * failure, after emitting `run.error`, and on cancellation after emitting
   * `run.done` with stopReason `cancelled`, as the engine does.
   */
  execute(run: ResolvedRun, io: RunIO): Promise<EngineResult>;
}
