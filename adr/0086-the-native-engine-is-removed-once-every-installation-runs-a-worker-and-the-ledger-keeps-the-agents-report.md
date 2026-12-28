# 0086. The native engine is removed once every installation runs a worker, and the ledger keeps the agent's report

- Status: Accepted; amended by ADR-0088
- Date: 2026-12-17
- Serves: orchestrate remote MCP, secure RBAC
- Amends: [ADR-0082](./0082-the-runtime-decides-and-records-every-run-and-a-worker-pool-runs-every-turn.md) (the conditions for removing the in-process engine)

## Context

ADR-0082 makes nimblebrain-agent the one engine and removes the in-process engine
once a worker holds every term it holds. It names three conditions: the gateway
charges each call against one count per run whichever replica serves it; on an
installation with a gateway, the usage ledger takes the gateway's count of each
call, including an estimate for a stream cut off before its usage; and the worker
caps the sessions it holds.

The worker caps its sessions (`NB_AGENT_MAX_SESSIONS`), and the runtime routes each
ACP connection to one worker it chooses.

The ledger condition is costly for what it buys. A worker's agent reports each
model call's usage with its response, and those numbers are the provider's own,
the same ones the gateway reads. The two counts differ only for the call a cancel
cuts off, which the agent cannot report because the provider never sent its usage,
for a turn whose agent never answers the cancel, and for an agent that misreports.
The gateway cannot hand its count to the runtime (it calls nothing in the
installation), so taking it means a store the gateway writes and the runtime
imports, with its own provisioning, network path, retention and import job.

One count per run already holds in practice. The gateway's Service pins each caller
to one replica so a run's budget lives in one replica's memory, and a run's calls
come from the one worker its connection is routed to.

The in-process engine also serves every installation that runs no worker: the
local install and the development launcher.

## Decision

**The in-process engine is removed once every installation runs a worker.** Hosted
installations run a pool; the Compose file a release ships runs one worker beside
the runtime, and the development launcher starts one. The worker caps its sessions.
Removal waits on nothing else.

**The ledger takes the agent's report of each call.** Usage is recorded whichever
runtime ran the turn, from the calls the agent reports with its response
(ADR-0056 stands). When the agent answers a cancel, the call the cancel cuts off
goes unpriced and every other call in the turn is recorded as the provider counted
it; an agent that never answers the cancel reports nothing, so none of that turn is
priced. Making the gateway's count the ledger's source of record is a later
decision, not a condition for removing the engine.

**A budgeted run is held by its gateway, or refused.** On an installation with a
gateway, a run with spend accounts or an input-token cap runs on the worker under
its credential's grant (ADR-0063), counted on the one replica its calls reach. The
grant is an admission threshold, so a run can pass it by the calls in flight as it
crosses it (ADR-0063), and a split count (a replica lost mid-run, an affinity pin
that lapses, calls from a second pod) adds up to one grant per split (ADR-0067);
those gaps are accepted. On an installation without a gateway, the door refuses such
a run before it starts, naming the fix: configure a model gateway. The gateway bounds
each run whatever the agent reports, but settlement debits the reported usage, so an
agent that under-reports can misstate a shared account by up to one grant per run
plus that overrun (ADR-0063).

## Consequences

- The engine's removal depends only on local and development installs running a
  worker, not on a store for the gateway's records.
- A cancelled turn whose agent answers the cancel is undercounted by at most the
  call it cut off; a turn whose agent never answers is not priced at all. The
  ledger is otherwise exact for an agent that reports truthfully, because both
  counts are the provider's numbers.
- The ledger trusts the agent's report. A runtime that drives an agent it does not
  trust needs the gateway's count; that is the later decision this one leaves open.
- A single-user local install that sets a budget needs a gateway, where today the
  in-process engine checks each call.

## Alternatives considered

- **Keep the ledger condition.** It prices what a cancel loses: the cut-off call or,
  when the agent never answers the cancel, the whole turn. The cost is a database
  per installation, an import job, a network path and retention. Rejected for now;
  it remains open.
- **Keep the in-process engine for budgeted runs without a gateway.** That keeps a
  second engine, with its own loop, tests and model layer, for a case local installs
  rarely use. Rejected.
- **Add a spend gate to the agent's contract.** The worker would check each call
  against the run's accounts itself. It moves budget enforcement into the agent,
  which ADR-0082 keeps in the runtime and the gateway. Rejected.
