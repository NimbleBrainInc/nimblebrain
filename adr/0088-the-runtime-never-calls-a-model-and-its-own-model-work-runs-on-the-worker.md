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

## Decision

**The runtime never calls a model.** Every model call an installation makes is made by
an agent runtime, for a turn or for the door.

**The door's own model work is an internal run on the default runtime, for every
runtime.** `auxCompletion` always returns `completeOnRuntime` on the default runtime.
The door names the model its slot resolves to; a runtime that brings its own model
keeps the one its agent picks for internal work, as now. The door mints the internal
run's model credential as it does a turn's, for a runtime that takes one
(`modelCredential: "session"`), naming the turn that caused the work and carrying no
grant: the door's own work is not checked against a run's accounts
(`src/runtime/AGENTS.md`). Without a gateway the run reaches the installation's own
providers over `providers/set`, as a turn does.

**Usage keeps its source.** An internal run's usage is the agent's report of its
calls, recorded as `aux.usage` with the source `title` or `compaction`, and the ledger
keeps the agent's report (ADR-0086 stands).

**The runtime owns what is not protocol.** The decision that door work happens and on
which model, the keys and endpoints (`providerEndpoints`, the one table of where each
provider is and which header carries its key), the model catalog it reads (ADR-0082),
and the usage record. Adding a provider is an agent adapter and one `providerEndpoints`
row.

**The in-process engine is removed in four steps, each shippable on its own.** Each
names what must hold before it lands.

1. **Door work runs on the default runtime for every runtime.** `auxCompletion` drops
   its `completeWithModel` branch, and `completeWithModel` goes. On a native default
   the internal run executes on the native runtime, so nothing changes for it until
   step 4. Before it lands: the internal run carries a model credential minted by the
   door where the runtime takes one, since `completeOnRuntime` calls `execute` outside
   the run-start door that mints a turn's; the door stamps the runtime on the context
   it runs `execute` in, so the internal run's ledger lines name it as a turn's do; and
   the nimblebrain-agent driver passes the run's model and `maxIterations` through,
   which it does.
2. **Tests run on the scripted agent.** Tests that start a runtime on the native engine
   (an injected `languageModel`, the echo model) move to the scripted ACP agent
   (`test/helpers/acp/`), injected as an agent runtime and made the default, and the
   in-process end-to-end scenarios run on it. Before it lands: the scripted agent plays
   every script those tests give the echo model, including folds and reported usage.
   The parity tests and the live parity eval stay while the native engine does.
3. **The runtime refuses to start without a worker runtime.** `execution.default`
   unset or `native`, and `NB_AGENT_RUNTIME=native`, fail the boot with an error that
   names the fix: set `NB_AGENT_RUNTIME` and `NB_AGENT_RUNTIME_URL`, or `execution` in
   `nimblebrain.json`, to a worker. The dev launcher loses `--native`. Before it lands:
   every install path starts a worker and names it. A hosted installation configures
   its pool in `execution`; the Compose file a release ships runs the `agent` service
   and defaults `NB_AGENT_RUNTIME` to it, which also covers the CLI, which installs
   that file and empties the variable to return to it; the dev launchers start one
   unless `nimblebrain.json` sets `execution`. Running the runtime with no
   configuration (`bun run start`, an embedder) then needs a worker named, which the
   error says.
4. **The native engine and the runtime's model client are deleted.** That is the loop
   in `src/engine/` and the modules only it imports, `src/execution/native-runtime.ts`,
   the stream and model-call code in `src/model/` (`stream.ts` and the provider
   workarounds it and the clients carry), the provider client builders in
   `registry.ts` (`buildRegistry`, `buildModelResolver`; `providerEndpoints`, the
   provider list and key lookups stay, as does the catalog), `modelGatewayFetch`, the
   mid-turn fold's native summarizer, `RuntimeConfig.languageModel`, the
   `spendGate` capability, which only the native runtime declares, and every
   `@ai-sdk/*` package and `ai` no longer imported. The engine's vocabulary that the
   door, the tool projection and the recorder share (its types, events, content
   helpers, `nb__call_tool` unwrapping, skill delivery, token estimates) stays, moved
   to the layer that owns it. `budgetHolder` loses its native branch: a budgeted run
   the default cannot hold is refused, with a gateway or without, and
   `nb_native_fallback_total` and the `native` value of `nb__about`'s `budgetedRuns`
   go. `needsConnectionCredential` goes: `provisionRunKey` makes a run key whenever
   none is loaded and `secrets.runKeyEnv` is unset. The parity tests become the record
   the scripted agent must leave, and native wording leaves the CLI and the docs.
   Before it lands: steps 1 to 3, and `nb_native_fallback_total` at zero on every
   hosted installation, so no budgeted run still needs the native runtime.

## Consequences

- One implementation of each provider protocol, in the agent. A provider fix or a new
  provider lands once, and the runtime's image carries no provider SDK.
- On a hosted installation every model call carries a credential the door minted for
  a run and crosses the gateway the same way: one door, one budget mechanism, one
  ledger source.
- A self-hoster configures nothing new: the worker that runs turns runs door work.
- Each title and each fold is a short worker session. A title runs in the background.
  A fold between turns is on the turn's path when it runs, and adds a session's setup
  (milliseconds) to a summary call that takes the model seconds.
- Door work holds a session slot for its length, so it counts against the worker's
  session cap (`NB_AGENT_MAX_SESSIONS`) and can be refused `agent_busy` at capacity.
- Door work fails when the worker is down, as turns already do. A title then falls
  back to one cut from the message, and a fold is skipped for that turn.
- A runtime that cannot start without a worker cannot run a turn by itself. A local
  install runs one more process, which ADR-0082 already requires.
- The package stops exporting the engine and the model client (`AgentEngine`,
  `callModel`, `buildRegistry`, `buildModelResolver`); an embedder that drove a model
  through the runtime drives an agent runtime instead.

## Alternatives considered

- **A thin runtime-side HTTP client per protocol for door work**: rejected. It is
  smaller than the AI SDK but keeps a second copy of each provider's protocol, its
  errors and its key handling.
- **Titles without a model** (the first words of the message): rejected. A worse
  product, and a fold's summary still needs a model.
- **Keep door work on the runtime's client until the engine goes, then delete both at
  once**: rejected. Moving door work first is shippable on its own and leaves the
  deletion with nothing that still calls a model.
