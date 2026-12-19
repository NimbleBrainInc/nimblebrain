# 0088. The runtime never calls a model, and its own model work runs on the worker

- Status: Proposed
- Date: 2026-12-19
- Serves: orchestrate remote MCP, secure RBAC
- Amends: [ADR-0086](./0086-the-native-engine-is-removed-once-every-installation-runs-a-worker-and-the-ledger-keeps-the-agents-report.md) (what removing the in-process engine takes, and in what order), [ADR-0082](./0082-the-runtime-decides-and-records-every-run-and-a-worker-pool-runs-every-turn.md) (the door's own model calls leave the runtime's model client)

## Context

ADR-0082 makes nimblebrain-agent the one engine, and ADR-0086 removes the in-process
engine once every installation runs a worker. Removing the loop does not remove the
runtime's model client. The door makes model calls of its own for a turn: a
conversation's title and the summary that folds old turns between turns. Both go
through one narrow call (`Complete`, `src/history/completion.ts`), which
`Runtime.auxCompletion` supplies. When the default runtime brings its own model
(`RuntimeCapabilities.ownModel`, a subscription CLI), the call is an internal run on
that runtime (`completeOnRuntime`, `src/runtime/aux-run.ts`): no tools, one iteration,
no conversation. On every other runtime the runtime resolves the slot's model through
its own provider registry and calls it in-process (`completeWithModel`).

That registry is a second implementation of every provider protocol. The agent speaks
each provider's API for its turns; the runtime builds an AI SDK client per provider
for the same APIs (`buildRegistry`, `src/model/registry.ts`), with its own provider
workarounds, key handling and failure mapping. A provider fix lands twice, and a
provider the agent adds is unreachable for door work until the runtime adds a client.

The two paths also reach the model differently. A turn on a worker carries a model
credential the door mints once for the run, carrying the run's deadline and its grant
(ADR-0063), and the worker hands it to the gateway. A door call on a hosted
installation goes from the runtime to the gateway through `modelGatewayFetch`
(`src/runtime/model-gateway-fetch.ts`), which mints a credential per call with the run
key, naming the turn's run when the call runs in its context and a single-use subject
otherwise, lasting a minute and carrying no grant. Without a gateway, the runtime
calls the provider directly with the installation's key, the same key it hands a
worker over `providers/set`. So the installation has two doors to a model, two
credential shapes at the gateway, and two places usage is measured.

What the runtime already owns is the part that is not protocol: the decision that the
work happens and on which model (the `fast` slot), the keys and endpoints a model is
reached with (`providerEndpoints`, routed to the agent over `providers/set`), and the
usage record (`aux.usage`, with the source `title` or `compaction`).

The title starts as the turn is established and is not awaited
(`maybeGenerateTitle`); it falls back to a title cut from the message on any failure.
The fold between turns is awaited before the turn executes, and only when the history
passes the budget (`planCompaction`); on any failure the turn keeps its full history.
The fold inside a turn belongs to whoever runs the loop: the native loop calls the
slot's model through the runtime's registry, and an agent folds on its own and bills
the summary through `RunIO.billSummary`.

A worker connection that finds every worker at its session cap backs off and retries
for up to `AGENT_BUSY_BUDGET_MS` (15 s) before failing `agent_busy`
(`src/execution/acp/http-connection.ts`). The gateway limits a run's calls by the
grant its credential carries and counts them by the credential's subject (ADR-0063);
settlement debits a run's accounts from the usage reported for the run itself.

## Decision

**The runtime never calls a model.** Every model call an installation makes is made by
an agent runtime, for a turn or for the door.

**The door's own model work is an internal run on the default runtime, for every
runtime.** `auxCompletion` always returns `completeOnRuntime` on the default runtime.
The door names the model its slot resolves to; a runtime that brings its own model
keeps the one its agent picks for internal work, as now. Door work sends thinking
explicitly off (`thinking: { mode: "off" }`) on every runtime: nimblebrain-agent
treats an absent `thinking` as no request, which leaves the provider's default, and
some models reason by default.

**An internal run is named for its cause and bounded by its own work.** Its run id is
derived from the turn that caused it (`<turnRunId>.title`, `<turnRunId>.fold`), so the
worker's logs line up with the ledger. Door work outside any run takes an id of its
own. Where the runtime takes a per-session credential (`modelCredential: "session"`),
the door mints one naming the turn's run as its subject, carrying no grant, and
expiring at the door work's own bound (the title's and the summary's 45 s timeouts),
not at the turn's deadline. The subject is the turn's because the gateway counts by
subject and a separate one would split one turn's cost in two. There is no grant
because a grant would count door work against the run's budget at the gateway while
settlement never debits it from the run's accounts; the door's own work is not
checked against a run's accounts (`src/runtime/AGENTS.md`). Without a gateway the run
reaches the installation's own providers over `providers/set`, as a turn does.

**An internal run never waits for a worker.** It tries each worker of the pool once,
with no backoff, and fails at once when none takes it. A fold that fails is skipped
for that turn; a title that fails falls back to the one cut from the message. A title
is never worth delaying a turn for, and a fold is not worth 15 s of a turn's start.

**Door work that fails is counted.** A failed internal run counts in
`nb_agent_runtime_failures_total` with a `source` label (`turn`, `title`,
`compaction`), since it emits no `run.error` into a run's sink.

**Usage keeps its source.** An internal run's usage is the agent's report of its
calls, recorded as `aux.usage` with the source `title` or `compaction`, and the ledger
keeps the agent's report (ADR-0086 stands).

**The runtime owns what is not protocol.** The decision that door work happens and on
which model, the keys and endpoints (`providerEndpoints`, the one table of where each
provider is and which header carries its key), the model catalog it reads (ADR-0082),
and the usage record. Adding a provider is an agent adapter and one `providerEndpoints`
row.

**New door model work is text in, text out, or it is a connector.** Work the door
needs a model for is a `Complete` (a system prompt and one text, answered with text)
run as an internal run. Anything else (embeddings, classification with its own
model, structured extraction) is a connector's tool, not a model call of the
runtime's.

**The in-process engine is removed in six steps, each shippable on its own.** Each
names what must hold before it lands.

1. **Door work runs on the default runtime for every runtime.** `auxCompletion` drops
   its `completeWithModel` branch, and `completeWithModel` goes. On a native default
   the internal run executes on the native engine in place of a raw `doGenerate`.
   Before it lands: the native engine runs an internal run as one plain call (no
   tools, no skill delivery, one iteration, no thinking); the internal run's id,
   credential, bound and thinking are as decided above; an internal run tries the
   pool once with no backoff; its failure counts under its `source`; and the door
   stamps the runtime on the context it runs `execute` in, so its ledger lines name it
   as a turn's do. The nimblebrain-agent driver passes the run's model and
   `maxIterations` through, which it does.
2. **Tests run on the scripted agent.** Tests that start a runtime on the native engine
   (an injected `languageModel`, the echo model) move to the scripted ACP agent
   (`test/helpers/acp/`), injected as an agent runtime and made the default, and the
   in-process end-to-end scenarios run on it. Before it lands: the scripted agent plays
   every script those tests give the echo model, including folds and reported usage.
   The parity tests and the live parity eval stay while the native engine does.
3. **A native default is deprecated.** A boot whose default is the native engine
   (`execution.default` unset or `native`, `NB_AGENT_RUNTIME=native`) succeeds, logs a
   warning that names the fix (set `NB_AGENT_RUNTIME` and `NB_AGENT_RUNTIME_URL`, or
   `execution` in `nimblebrain.json`, to a worker), and `nb__about` shows it. The
   CHANGELOG names the deprecation and the minor release that removes it. The docs
   stop calling the native engine the default or a worker runtime experimental:
   `execution` in `nimblebrain.json`, `NB_AGENT_RUNTIME` in the environment reference,
   the `serve` page, and the README's `bun run start`, each saying that the runtime
   alone (the image's `serve`, `bun run start`) needs a worker named. Before it lands:
   every install path that ships already starts and names a worker. Every hosted
   installation already sets `execution.default` to a worker pool with a model
   gateway. The Compose file a release ships runs the `agent` service and defaults
   `NB_AGENT_RUNTIME` to it, which also covers the CLI, which installs that file and
   empties the variable to return to it. Every `dev:*` launcher that serves the API
   goes through `scripts/dev.ts`, which starts the worker unless `--native`,
   `NB_AGENT_RUNTIME` or the config's `execution` says otherwise.
4. **The runtime refuses to start without a worker runtime,** in the next minor
   release after step 3. The same configurations fail the boot with the step 3
   warning's text as the error. The dev launcher loses `--native`.
5. **NimbleBrain owns its message types.** The subset of the AI SDK's V4 message,
   content-part and usage types the runtime uses becomes NimbleBrain's own, in one
   module every layer may import, structurally compatible with V4. They describe the
   persisted conversation log (`StoredMessage`), the history a runtime is handed
   (`ResolvedRun.messages`) and the agent contract's history, so they are the
   runtime's, not a client library's, and today they arrive only transitively. Every
   import of `@ai-sdk/provider` outside the code step 6 deletes moves to that module.
   Before it lands: nothing; it is a type-only change with no stored-data change.
6. **The native engine and the runtime's model client are deleted.** That is:
   - the loop in `src/engine/` and the modules only it imports, and
     `src/execution/native-runtime.ts`;
   - the stream and model-call code in `src/model/` (`stream.ts` and the provider
     workarounds it and the clients carry), the provider client builders in
     `registry.ts` (`buildRegistry`, `buildModelResolver`; `providerEndpoints`, the
     provider list and key lookups stay, as does the catalog), and
     `modelGatewayFetch`;
   - `Runtime.resolveModel`, the `resolveModelFn` the `Runtime` constructor takes and
     stores, the `resolveModel` dependency `createAgentRuntimes` is handed,
     `RuntimeConfig.languageModel`, the mid-turn fold's native summarizer, and the
     `spendGate` capability, which only the native runtime declares;
   - every `@ai-sdk/*` package and `ai` no longer imported;
   - `nb_native_fallback_total` and the `native` value of `nb__about`'s
     `budgetedRuns`.

   The engine's vocabulary that the door, the tool projection and the recorder share
   (its types, events, content helpers, `nb__call_tool` unwrapping, skill delivery,
   token estimates) stays, moved to the layer that owns it.

   `budgetHolder` loses its native branch, and the door refuses a budgeted run the
   default cannot hold. Without a gateway it refuses with `BudgetNeedsGatewayError`,
   which names configuring one. With a gateway that does not enforce grants it
   refuses with an error of its own that says so, since configuring a gateway is not
   the fix there. The boot check (`assertRunCapIsHeld`) still refuses only with no
   gateway: whether a gateway enforces grants is learned from its `GET /providers`
   answer after boot, so the boot reads every gateway as one that may.

   `needsConnectionCredential` goes: `provisionRunKey` makes a run key whenever none
   is loaded and `secrets.runKeyEnv` is unset. An install whose only worker is a
   subscription CLI then holds a run key it does not use, which costs nothing.

   The parity tests become the record the scripted agent must leave, and native
   wording leaves the CLI and the docs. The root package (version `0.0.0-dev`, which
   exports `src/` to source consumers; the published package is the CLI) stops
   exporting `AgentEngine`, `callModel`, `buildRegistry` and `buildModelResolver`, a
   CHANGELOG Breaking line with no deprecation window.

   Before it lands: steps 1 to 5, and `nb_native_fallback_total` at zero on every
   hosted installation, so no budgeted run still needs the native runtime.

## Consequences

- One implementation of each provider protocol, in the agent. A provider fix or a new
  provider lands once, and the runtime's image carries no provider SDK.
- On a hosted installation every model call carries a credential the door minted and
  crosses the gateway the same way: one door, one budget mechanism, one ledger source.
- A self-hoster configures nothing new: the worker that runs turns runs door work.
- Each title and each fold is a short worker session. A title runs in the background.
  A fold between turns is on the turn's path when it runs and adds a session's setup
  (milliseconds) to a summary call that takes the model seconds.
- Door work holds a session slot for its length, so it counts against the worker's
  session cap (`NB_AGENT_MAX_SESSIONS`). A title starts as its turn is established and
  can hold the slot a turn needs. At capacity an internal run fails at once rather
  than wait, so the cost is a fallback title or a skipped fold, never a delayed turn;
  a turn that loses the race to a title waits as any turn does at capacity.
- Door work fails when the worker is down, as turns already do, with the same
  fallbacks, and the failures are counted by source.
- A runtime cannot start without a worker after step 4. An installation that runs the
  runtime alone has one minor release of warnings to name one. A local install runs
  one more process, which ADR-0082 already requires.
- The root package stops exporting the engine and the model client; a source consumer
  that drove a model through the runtime drives an agent runtime instead.

## Alternatives considered

- **A thin runtime-side HTTP client per protocol for door work**: rejected. It is
  smaller than the AI SDK but keeps a second copy of each provider's protocol, its
  errors and its key handling.
- **Titles without a model** (the first words of the message): rejected. A worse
  product, and a fold's summary still needs a model.
- **Let the agent fold between turns on its own**: rejected. Which turns fold, when,
  and what the record keeps is a decision about the conversation's record, which the
  door owns; the agent only writes the summary.
- **Keep door work on the runtime's client until the engine goes, then delete both at
  once**: rejected. Moving door work first is shippable on its own and leaves the
  deletion with nothing that still calls a model.
- **Fold after a turn ends, in the background**, so no fold is on a turn's path: a
  possible follow-up, outside this decision.
